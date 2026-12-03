# FLOWTRACK

Personal transaction ledger that records bank and mobile-money SMS automatically.
Built for Ethiopian providers first (Commercial Bank of Ethiopia, telebirr), with a
modular parser for adding more.

**Website:** https://jotd22.github.io/flowtrack/

## How it works

```
iPhone SMS ──► Shortcuts "Message" automation (runs by itself)
                 │  POST message text
                 ▼
     Supabase Edge Function  flowtrack-sms  (key in the link)
                 │
                 ▼
     flowtrack-ingest ──► flowtrack.sms_inbox  (original message, stored once)
                 │
                 └──► same engine as the website (parser.js + core.js)
                       ──► flowtrack.docs  (ledger: transactions, accounts, contacts…)
                 ◄── alert text shown on the iPhone ("telebirr: −7,361.00 ETB to … · Fuel")

Browser ──► GitHub Pages (this repo) ──► flowtrack-api (password login) ──► flowtrack.docs
```

* iOS does not let any app or website read the SMS inbox. Collection uses an
  iPhone Shortcuts *Message* automation set to *Run Immediately*.
* Messages are recorded on the server the moment they arrive — no browser needs to be open.
* The original SMS is always kept separately from the parsed record.
* Nothing is invented: a field missing from the message stays empty and the
  transaction goes to **Needs review**.

## Accounting rules

* Principal and bank charges are stored separately (CBE: service charge, VAT 15%,
  Disaster Recovery 5%); charges are counted once, as expenses.
* A transfer between two of your own accounts is linked and excluded from income and
  expenses; its fees stay visible as bank charges.
* Currencies are never combined without an exchange rate.
* Bank-reported balances are compared with calculated balances; a break in the
  balance chain flags a probably-missed message.
* Every edit is kept in the transaction's audit history.

## Files

| Path | What |
| --- | --- |
| `index.html`, `ui.js` | Website (built from `tools/shell.html` + `ui.js`) |
| `parser.js` | Provider-modular SMS parser (CBE, telebirr, generic fallback) |
| `core.js` | Ledger engine: ingestion pipeline, duplicates, transfer matching, learning rules, reports, assistant |
| `supabase/migrations/` | Database schema (`flowtrack` schema, not exposed to the public API) |
| `supabase/functions/` | Edge functions: `flowtrack-sms` (easy phone link), `flowtrack-ingest`, `flowtrack-api` |
| `tests/` | `node tests/parser.test.js`, `node tests/core.test.js` (UI smoke test needs `npm i jsdom`) |
| `tools/build.py` | Builds `index.html` and the single-file Claude version `dist/claude-artifact.html` |

### Adding a bank

Add an object to `PROVIDERS` in `parser.js` with `detect(text)` and `parse(text)`
(copy the CBE entry), add test messages to `tests/parser.test.js`, run the tests.
The server functions load `parser.js` and `core.js` from this repository at a pinned
commit (`supabase/functions/*/engine.ts`), so redeploy them after changing the engine.

## Security

* The website password is stored as a bcrypt hash; 8 wrong attempts lock sign-in for 15 minutes.
* Sessions are random tokens stored only as SHA-256 hashes; they expire after 60 days unused.
* The phone key is stored only as a SHA-256 hash and can be replaced from **Phone setup**.
* All tables have row-level security with no public policies; the only access is
  through `security definer` functions that only the service role (edge functions) may run.
* The API only answers browsers on `https://jotd22.github.io`.
* FLOWTRACK never asks for bank PINs, passwords or OTPs.
* This repository contains code only — no financial data, passwords or keys.

## Running costs

* GitHub Pages: free.
* Supabase free plan: free (500 MB database, 500k edge-function calls/month — far above
  personal use). Free projects pause after about a week without activity; the evening
  summary automation calls the server daily, which keeps it active.
* No other paid services.
