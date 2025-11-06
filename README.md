# Discord Playtest Verifier

Bot that grants a Discord role if the user's Discord email is in a Google Sheet allowlist.

## Setup

1. Copy `.env.example` to `.env` and fill in all values
2. Set up Google Sheets API and service account
3. Share your Google Sheet with the service account email
4. Deploy to Railway or another hosting service
5. Update Discord OAuth redirect URI with your deployment URL
6. Run `npm install` and `npm start`

## Usage

In Discord: `/verify` → click **Verify with Discord** → authorize → role granted if email is on the Sheet
