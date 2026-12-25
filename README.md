# Siggy — Safe Transparency Bot (@siggytheparrotbot)

A Telegram bot that monitors Gnosis Safe multisig wallets and posts human-readable transaction notifications to Telegram groups.

## Features

- 🔔 **Real-time notifications** for new pending transactions
- ✅ **Execution alerts** when transactions go on-chain
- ❌ **Cancellation notices** when transactions are rejected
- 🧠 **Plain-language explanations** — what a transaction does to the Safe's money and control, before you sign and after it runs
- 🔍 **Human-readable decoding** — ERC-20 transfers, approvals, and unknown calldata via 4byte.directory
- 🚫 **No history spam** — only announces activity after a Safe is added
- 🔐 **Admin-only management** — only group admins can add/remove Safes
- 🌐 **Multi-chain** — Ethereum, Base, Optimism, Arbitrum, Polygon, Gnosis, Robinhood Chain

## Tech Stack

- **Runtime**: Node.js 22 + TypeScript 5
- **Telegram**: Grammy (webhook mode)
- **Database**: PostgreSQL via Drizzle ORM (Neon recommended)
- **Hosting**: Vercel (serverless functions + cron)
- **Blockchain**: viem

## Self-hosting (current production setup)

Siggy runs as one long-lived process that receives Telegram updates by long polling and checks Safes every 60 seconds. It needs PostgreSQL but no public URL. Vercel only serves the homepage.

```bash
npm install
npm run db:migrate   # requires DATABASE_URL
npm run build
npm start            # requires DATABASE_URL and TELEGRAM_BOT_TOKEN
```

Starting it removes the bot's Telegram webhook, so don't run it alongside a webhook deployment. To run fully on Vercel instead, follow the steps below and add a cron for `/api/poll` to `vercel.json`.

## How explanations work

`src/notifier/evidence.ts` collects facts for any transaction, with nothing specific to one contract: decoded calls (including nested ones), a simulation of the real Safe transaction while it is pending or the receipt once it ran, token movements and prices, Safe signers, modules and guard, contract state, and the relevant parts of the verified source.

`src/notifier/explain.ts` asks a model through Surplus Intelligence to answer fixed questions from those facts, then has a second pass check each claim. Code then rejects links and corrects or rejects any address that is not in the evidence. If anything fails, the alert falls back to the decoded call.

- Key: `~/.openclaw/credentials/surplus/siggy.key`
- Models, tried in order: `SURPLUS_MODELS` (default `claude-sonnet-5.6,gpt-6.2-sol`)

### Evaluating changes

Cases are real Safe transactions, graded against an answer key built from receipts and source code without using Siggy's code. Case data stays local in `eval/data`.

```bash
npm run build && node eval/unit.mjs
export THIRDWEB_RPC_URL=...            # needs archive access
node eval/sample.mjs && node eval/truth.mjs
node eval/run.mjs --split dev          # tune on this
node eval/run.mjs --split holdout      # look at this only for a final score
```

## Setup (Vercel)

### 1. Clone and install

```bash
git clone <repo>
cd safe-transparency-bot
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

Fill in `.env`:
```
TELEGRAM_BOT_TOKEN=your_bot_token_from_botfather
DATABASE_URL=postgresql://user:pass@host/db
WEBHOOK_SECRET=random_secret_string  # optional but recommended
CRON_SECRET=random_cron_secret       # optional, for /api/poll protection
NODE_ENV=production
```

### 3. Set up database

Using Neon (recommended for Vercel):

1. Create a project at [neon.tech](https://neon.tech)
2. Copy the connection string to `DATABASE_URL` in `.env`
3. Run migrations:

```bash
npm run db:generate
npm run db:migrate
```

### 4. Deploy to Vercel

```bash
npm install -g vercel
vercel
```

Set environment variables in Vercel dashboard or via CLI:
```bash
vercel env add TELEGRAM_BOT_TOKEN
vercel env add DATABASE_URL
vercel env add WEBHOOK_SECRET
vercel env add CRON_SECRET
```

### 5. Register webhook

After deployment, register the webhook with Telegram:

```bash
curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -d "url=https://your-project.vercel.app/api/telegram" \
  -d "secret_token=<WEBHOOK_SECRET>"
```

## Bot Commands

| Command | Description |
|---------|-------------|
| `/start` | Welcome message |
| `/addsafe <address> [chain] [label]` | Add a Safe to monitor |
| `/listsafes` | Show monitored Safes |
| `/removesafe <address>` | Remove a Safe |
| `/status` | Bot status and stats |
| `/help` | Command reference |

### Adding a Safe

```
/addsafe 0x1234...abcd
```
If no chain is specified, Siggy will ask you to select one via inline buttons.

With chain and optional label:
```
/addsafe 0x1234...abcd base Treasury
```

## Supported Chains

| Chain | Chain ID |
|-------|----------|
| Ethereum | 1 |
| Base | 8453 |
| Optimism | 10 |
| Arbitrum | 42161 |
| Polygon | 137 |
| Gnosis | 100 |
| Robinhood Chain | 4663 |

## Architecture

Every 60 seconds Siggy:

1. Reads multisig and module executions from each chain's public RPC (`src/poller/onchain.ts`). This uses no Safe API quota.
2. Reads pending transactions and signatures from the Safe Queue Service (`src/poller/safeApi.ts`), up to 100 Safes per request.

The Safe API has a 30-day request quota, and rejected requests count against it. Siggy reads the quota headers and spreads the remaining requests over the time left. Without `SAFE_API_KEY` the quota is 5,000 requests, or roughly one check every 6 to 10 minutes. With a free Builder key it is 50,000, enough for one check a minute.

## Database Schema

See `src/db/schema.ts` for the full Drizzle schema.

Key tables:
- `communities` — Telegram chats using the bot
- `monitored_safes` — (community, safe_address, chain_id) pairs
- `safe_transactions` — All known transactions with decoded data
- `notifications_sent` — Dedup table (prevents duplicate messages)

## Development

Run locally with polling (not webhook):
```bash
npm run dev
```

Type check:
```bash
npm run typecheck
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `TELEGRAM_BOT_TOKEN` | ✅ | From @BotFather |
| `DATABASE_URL` | ✅ | PostgreSQL connection string |
| `SAFE_API_KEY` | Recommended | Free key from developer.safe.global for faster proposal alerts |
| `REDIS_URL` | ❌ | For future BullMQ queue support |
| `WEBHOOK_SECRET` | Recommended | Validates Telegram webhook requests |
| `CRON_SECRET` | Recommended | Protects /api/poll endpoint |
| `NODE_ENV` | ✅ | `production` or `development` |
