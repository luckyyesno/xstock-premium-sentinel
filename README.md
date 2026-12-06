# xStock Premium Sentinel

**Tokenized US stocks trade on-chain 24/7. Wall Street doesn't — and nobody can
watch the gap by hand.** xStock Premium Sentinel is an autonomous monitoring
agent for tokenized stocks (xStocks). It runs on a timer, and every cycle it:

1. Pulls the top 30 xStocks (by market cap) from **CoinGecko**,
2. Prices their underlying US equities on **Yahoo Finance** and computes each
   token's premium (token price ÷ underlying price − 1),
3. Reads each token's on-chain supply from **Solana mainnet**,
4. Evaluates three signal rules against the previous cycle, and
5. Writes a timestamped, plain-language **brief** for the cycle.

### Signal rules

| Rule | Fires when |
|---|---|
| **Threshold** | \|premium\| ≥ 2% (configurable via `PREMIUM_THRESHOLD_PCT`) |
| **Flip** | the premium changes sign vs the previous cycle (e.g. −0.4% → +0.3%) |
| **Move** | the premium moves ≥ 1 percentage point vs the previous cycle (configurable via `MOVE_THRESHOLD_PCT`) |

Every brief is generated **only from the numbers fetched in that cycle** and
the persisted previous cycle. If a source fails, the brief says so — data is
never invented to fill a gap. Cycle history is persisted to disk
(`data/history.json`, 7 days retained), so flips and moves are always computed
against real history, even across restarts.

This is a monitoring agent, not a dashboard: its home page is a plain status
page showing the latest brief, the signal feed, and the cycle log, so you can
watch the agent work.

## Install & run

Requires **Node.js 22+**. There are **no dependencies** — the server uses only
Node's built-in modules.

```bash
git clone <this repo>
cd xstock-premium-sentinel
node server.js          # or: npm start
```

Then open <http://localhost:8790>. The first cycle runs immediately at boot;
further cycles run every `CYCLE_MS` (default 5 minutes).

Configuration is entirely optional and read from the environment (copy
`.env.example` to `.env` if you want a reference — the app reads real
environment variables, not the file):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8790` | Port to listen on |
| `CYCLE_MS` | `300000` | Monitoring cadence (one cycle every 5 minutes) |
| `PREMIUM_THRESHOLD_PCT` | `2` | Signal rule (a): fire when \|premium\| ≥ this |
| `MOVE_THRESHOLD_PCT` | `1` | Signal rule (c): fire when a premium moves ≥ this many points between cycles |
| `COINGECKO_API_KEY` | *(unset)* | Optional CoinGecko API key. The agent works fully without it; a key only raises rate limits. |
| `COINGECKO_API_TIER` | `demo` | Tier of the key above: `demo` (Demo/free keys — public host, `x-cg-demo-api-key` header) or `pro` (Analyst/paid keys — `pro-api.coingecko.com`, `x-cg-pro-api-key` header). The Analyst key issued for this hackathon is a **pro**-tier key. |
| `SOLANA_RPC_URL` | `https://api.mainnet-beta.solana.com` | Solana JSON-RPC endpoint |
| `DATA_DIR` | `./data` | Where the cycle history and mint cache are stored |

No API keys are required and none are committed to this repository.

### Endpoints

| Endpoint | Returns |
|---|---|
| `GET /` | Status page: latest brief, signal feed, cycle log |
| `GET /api/briefs` | Every retained brief (plain text + structured JSON: market state, signals, source health) |
| `GET /api/signals` | Every retained signal, newest first |
| `GET /api/cycles` | Cycle log: time, assets scanned, signals found, per-source health |
| `GET /healthz` | Liveness probe |

## How CoinGecko API is used

CoinGecko is the **core data source** of this agent — the xStock universe and
all token market data come from it:

- `GET /coins/markets?category=xstocks-ecosystem` — one batched call per
  cycle returns the whole tokenized-stock universe (~130 coins) with USD
  price, 24h change, 24h volume and market cap. The agent scans the top 30 by
  market cap. The public API is never polled per-coin or per-visitor.
- `GET /coins/{id}` — per-coin detail, fetched lazily in the background
  (top 20 coins, one call at a time, results cached permanently on disk) to
  obtain each xStock's contract/platform addresses — including its **Solana
  mint address**, which keys the on-chain reads below.

Both calls retry inside the cycle on HTTP 429/5xx (waits of 15 s, 30 s, 60 s,
honouring `Retry-After`), and every upstream failure is logged with its status
and URL — public-API throttling delays a cycle's data but never stalls the
agent, and a failed cycle produces an honest brief that says CoinGecko failed.

Underlying equity prices come from Yahoo Finance's public chart API
(`regularMarketPrice`: live during US hours, last close otherwise), which is
the reference leg of the premium calculation.

> Data powered by CoinGecko API — <https://www.coingecko.com>

## How Solana is used

Solana is where xStocks actually live and trade around the clock, so the
agent reads the chain directly (keyless public mainnet JSON-RPC, no
intermediary API):

- Each xStock's **Solana mint address** (from CoinGecko's platform data) is
  queried with `getTokenSupply` every cycle, and the supply is cited in the
  brief as on-chain context for the assets that fired signals — e.g. how many
  tokens actually exist on-chain behind a premium spike.
- On-chain reads are treated as evidence, not decoration: when the RPC fails
  or a mint is not yet resolved, the brief reports Solana as unavailable
  rather than guessing a number.

## Architecture

```
server.js            zero-dependency HTTP server (status page + JSON API)
lib/config.js        env-driven configuration (cadence, thresholds, key tiers)
lib/coingecko.js     markets list + per-coin detail (mint resolution)
lib/yahoo.js         underlying equity quotes + ticker derivation
lib/solana.js        mainnet JSON-RPC: token supply
lib/http.js          fetch helper with in-cycle 429/5xx retry + backoff
lib/agent.js         the agent: cycle loop, signal engine, brief writer, history
public/              vanilla HTML/CSS/JS status page (no build step)
data/                runtime state: history.json, mints.json (git-ignored)
```

A cycle works like this: fetch CoinGecko markets → fetch Yahoo underlyings
(batched) → read Solana supply for resolved mints → compute premiums →
evaluate the three signal rules against the most recent previous cycle with
premium data → write the brief (market state, signals with real numbers, a
one-line "what changed", per-source health) → append the cycle to
`history.json` (7-day retention, pruned on every save).

Ticker derivation: `TSLAX → TSLA` (symbol minus the trailing X), with an
explicit override map for the exceptions — wrapped variants share their base
underlying, SK Hynix maps to `000660.KS` (KRW, so no USD premium is computed),
and private companies (SpaceX, Anthropic) are mapped to *no* underlying at
all: Yahoo has unrelated listings under their would-be tickers, and reporting
a premium against the wrong company would be a fabricated number.

## Screenshots

| Status page — latest brief & signal feed | Cycle log & earlier briefs |
|---|---|
| ![Status page](screenshots/status-page.png) | ![Cycle log](screenshots/cycle-log.png) |

## License

MIT — see [LICENSE](LICENSE).
