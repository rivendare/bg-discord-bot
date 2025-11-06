import 'dotenv/config'
import express from 'express'
import crypto from 'node:crypto'
import fs from 'node:fs'
import {
  Client,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  Events,
  Colors,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} from 'discord.js'

// ---------- ENV ----------
const TOKEN = process.env.DISCORD_TOKEN
const CLIENT_ID = process.env.DISCORD_CLIENT_ID
const GUILD_ID = process.env.DISCORD_GUILD_ID
const PLAYTEST_ROLE_ID = process.env.PLAYTEST_ROLE_ID

const OAUTH_CLIENT_ID = process.env.OAUTH_CLIENT_ID || CLIENT_ID
const OAUTH_CLIENT_SECRET = process.env.OAUTH_CLIENT_SECRET
const OAUTH_REDIRECT_URI = process.env.OAUTH_REDIRECT_URI
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL
const PORT = Number(process.env.PORT || 3000)

const SHEET_ID = process.env.SHEET_ID
const GOOGLE_SA_JSON_PATH = process.env.GOOGLE_SA_JSON_PATH
const GOOGLE_SA_JSON = process.env.GOOGLE_SA_JSON
const ALLOWLIST_COLUMN = (process.env.ALLOWLIST_COLUMN || 'email').toLowerCase()

const VERIFY_COOLDOWN_MS = Number(process.env.VERIFY_COOLDOWN_MS || 15000)
const VERIFY_CHANNEL_ID = process.env.VERIFY_CHANNEL_ID || null
const ADMIN_CHANNEL_ID = process.env.ADMIN_CHANNEL_ID || null

// Validate required environment variables
const requiredVars = {
  DISCORD_TOKEN: TOKEN,
  DISCORD_CLIENT_ID: CLIENT_ID,
  DISCORD_GUILD_ID: GUILD_ID,
  PLAYTEST_ROLE_ID,
  OAUTH_CLIENT_ID,
  OAUTH_CLIENT_SECRET,
  OAUTH_REDIRECT_URI,
  PUBLIC_BASE_URL,
  SHEET_ID,
}

for (const [k, v] of Object.entries(requiredVars)) {
  if (!v) {
    console.error(`Missing env: ${k}`)
    process.exit(1)
  }
}

// ---------- Discord client ----------
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  partials: [Partials.Channel],
})

const commands = [
  new SlashCommandBuilder().setName('verify').setDescription('Verify playtest access via Discord email.').toJSON(),
]

async function registerGuildCommands() {
  const rest = new REST({ version: '10' }).setToken(TOKEN)
  await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands })
  console.log('[Commands] Registered guild commands.')
}

const lastVerify = new Map() // userId -> timestamp

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`)
  await registerGuildCommands()
  app.listen(PORT, () => console.log(`[HTTP] Listening on :${PORT}`))
})

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (!interaction.isChatInputCommand()) return
    if (interaction.commandName !== 'verify') return

    // Check if command is used in the correct channel
    if (VERIFY_CHANNEL_ID && interaction.channelId !== VERIFY_CHANNEL_ID) {
      await interaction.reply({
        ephemeral: true,
        content: `This command can only be used in <#${VERIFY_CHANNEL_ID}>.`
      })
      return
    }

    const last = lastVerify.get(interaction.user.id) || 0
    const now = Date.now()
    if (now - last < VERIFY_COOLDOWN_MS) {
      await interaction.reply({ ephemeral: true, content: 'You are doing that too fast. Please wait a moment and try again.' })
      return
    }
    lastVerify.set(interaction.user.id, now)

    // Reply first to get the interaction token
    const embed = new EmbedBuilder()
      .setTitle('Playtest Verification')
      .setDescription('Click the button below to verify with your Discord account email.')
      .setColor(Colors.Green)

    await interaction.reply({ ephemeral: true, embeds: [embed], components: [] })

    // Generate state with interaction token for later message editing
    const state = newState(interaction.user.id, interaction.guildId, interaction.token)
    const url = new URL('/start', PUBLIC_BASE_URL)
    url.searchParams.set('uid', interaction.user.id)
    url.searchParams.set('guild_id', interaction.guildId)
    url.searchParams.set('state', state)

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel('Verify with Discord').setStyle(ButtonStyle.Link).setURL(url.toString())
    )

    // Edit to add the button
    await interaction.editReply({ embeds: [embed], components: [row] })
  } catch (e) {
    console.error('Interaction error', e)
    if (interaction.isRepliable()) {
      try { await interaction.reply({ ephemeral: true, content: 'Something went wrong.' }) } catch {}
    }
  }
})

// ---------- Google Sheets ----------
async function makeSheets() {
  const { google } = await import('googleapis')
  let creds
  if (GOOGLE_SA_JSON) creds = JSON.parse(GOOGLE_SA_JSON)
  else if (GOOGLE_SA_JSON_PATH && fs.existsSync(GOOGLE_SA_JSON_PATH)) {
    creds = JSON.parse(fs.readFileSync(GOOGLE_SA_JSON_PATH, 'utf8'))
  } else {
    throw new Error('Provide GOOGLE_SA_JSON or GOOGLE_SA_JSON_PATH')
  }
  const auth = new google.auth.GoogleAuth({
    credentials: creds,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  })
  return google.sheets({ version: 'v4', auth })
}

let cacheEmails = null // { set: Set<string>, at: number }
async function isEmailAllowed(email) {
  const now = Date.now()
  if (!cacheEmails || now - cacheEmails.at > 2 * 60_000) {
    const sheets = await makeSheets()
    const meta = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID })
    const title = meta.data.sheets?.[0]?.properties?.title || 'Sheet1'
    const { data } = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${title}!A:Z` })
    const rows = (data.values || [])
    const header = (rows[0] || []).map((h) => String(h).trim().toLowerCase())
    const idx = header.indexOf(ALLOWLIST_COLUMN)
    const set = new Set()
    if (idx === -1) {
      for (const r of rows.slice(1)) set.add(String(r[0] || '').trim().toLowerCase())
    } else {
      for (const r of rows.slice(1)) set.add(String(r[idx] || '').trim().toLowerCase())
    }
    cacheEmails = { set, at: now }
    console.log(`[Sheets] Loaded ${set.size} emails.`)
  }
  return cacheEmails.set.has(String(email).trim().toLowerCase())
}

// ---------- OAuth server ----------
const app = express()
app.get('/healthz', (_req, res) => res.status(200).send('ok'))

// Anti-CSRF + bind to user & guild
const stateStore = new Map() // state -> { uid, guildId, interactionToken, exp }
function newState(uid, guildId, interactionToken) {
  const token = crypto.randomBytes(24).toString('hex')
  stateStore.set(token, { uid, guildId, interactionToken, exp: Date.now() + 10 * 60_000 })
  return token
}
function popState(token) {
  const rec = stateStore.get(token)
  if (!rec) return null
  stateStore.delete(token)
  if (Date.now() > rec.exp) return null
  return rec
}

// Helper to edit the original /verify message
async function editVerifyMessage(interactionToken, content, color) {
  if (!interactionToken) return
  try {
    const rest = new REST({ version: '10' }).setToken(TOKEN)
    const embed = new EmbedBuilder()
      .setDescription(content)
      .setColor(color)
      .setTimestamp()
    await rest.patch(
      Routes.webhookMessage(CLIENT_ID, interactionToken, '@original'),
      { body: { embeds: [embed], components: [] } }
    )
  } catch (err) {
    console.error('Failed to edit verify message:', err)
  }
}

// Step 1: Begin OAuth
app.get('/start', (req, res) => {
  const state = String(req.query.state || '')
  if (!state) return res.status(400).send('Missing state')

  const params = new URLSearchParams({
    client_id: OAUTH_CLIENT_ID,
    response_type: 'code',
    scope: 'identify email',
    redirect_uri: OAUTH_REDIRECT_URI,
    state,
    prompt: 'consent',
  })
  res.redirect(`https://discord.com/api/oauth2/authorize?${params.toString()}`)
})

// Step 2: Callback
app.get('/oauth/callback', async (req, res) => {
  try {
    const code = String(req.query.code || '')
    const state = String(req.query.state || '')
    const rec = popState(state)
    if (!code || !rec) return res.status(400).send('Invalid or expired state/code')

    // Exchange code → token
    const body = new URLSearchParams({
      client_id: OAUTH_CLIENT_ID,
      client_secret: OAUTH_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code,
      redirect_uri: OAUTH_REDIRECT_URI,
    })
    const tokRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    })
    if (!tokRes.ok) return res.status(502).send('Token exchange failed')
    const tok = await tokRes.json()

    // Get user with email
    const meRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    })
    if (!meRes.ok) return res.status(502).send('Failed to fetch Discord user')
    const me = await meRes.json()

    if (me.id !== rec.uid) return res.status(400).send('User mismatch; run /verify again from Discord.')
    if (!me.email) return res.status(400).send('Discord did not return an email; is the account verified?')

    const allowed = await isEmailAllowed(me.email)
    if (!allowed) {
      // Notify admins if configured
      if (ADMIN_CHANNEL_ID) {
        try {
          const guild = client.guilds.cache.get(rec.guildId) || (await client.guilds.fetch(rec.guildId))
          const adminChannel = await guild.channels.fetch(ADMIN_CHANNEL_ID)
          if (adminChannel && adminChannel.isTextBased()) {
            const embed = new EmbedBuilder()
              .setTitle('❌ Verification Failed - Email Not Found')
              .setDescription(`<@${rec.uid}> attempted to verify but their email was not found in the allowlist.`)
              .addFields(
                { name: 'User', value: `<@${rec.uid}> (${me.username})`, inline: true },
                { name: 'Email', value: `\`${me.email}\``, inline: true },
                { name: 'Action Required', value: 'Add their email to the Google Sheet or manually grant the role.' }
              )
              .setColor(Colors.Red)
              .setTimestamp()
            await adminChannel.send({ embeds: [embed] })
          }
        } catch (err) {
          console.error('Failed to send admin notification:', err)
        }
      }

      // Update Discord message
      await editVerifyMessage(
        rec.interactionToken,
        `❌ **Verification Failed**\n\nYour email (\`${me.email}\`) was not found in the allowlist. Please contact a moderator if this is an error.`,
        Colors.Red
      )

      return res
        .status(200)
        .send(`<h2>Not on the list</h2><p>Email <code>${me.email}</code> was not found. Contact a moderator if this is an error.</p>`)
    }

    // Grant role
    const guild = client.guilds.cache.get(rec.guildId) || (await client.guilds.fetch(rec.guildId))
    const member = await guild.members.fetch(rec.uid)
    if (!member) return res.status(400).send('Not a guild member.')

    if (!member.roles.cache.has(PLAYTEST_ROLE_ID)) {
      await member.roles.add(PLAYTEST_ROLE_ID)
    }

    // Update Discord message
    await editVerifyMessage(
      rec.interactionToken,
      `✅ **Verification Successful!**\n\nYour playtester role has been granted. You can dismiss this message.`,
      Colors.Green
    )

    res
      .status(200)
      .send(`<h2>Verified!</h2><p>Your playtester role has been granted in <strong>${guild.name}</strong>. You can close this window.</p>`)
  } catch (e) {
    console.error('OAuth callback error:', e)
    res.status(500).send('Internal error')
  }
})

client.login(TOKEN)
