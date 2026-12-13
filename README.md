# Polaris 2: Kalshi crypto prediction-market bot

Polaris 2 trades Kalshi's short-term **Bitcoin and Ethereum price markets** ("Will BTC be above $X at 3 pm?"). It works out the probability of each outcome from live Kraken and Coinbase prices, compares that with Kalshi's price, and buys only when the gap (the "edge") clears your settings after fees.

It is built to be **tuned by you, not by itself**:

- **Every parameter can be changed** through a small JSON API, so any dashboard can drive it.
- **It suggests improvements but never applies them on its own.** Every 6 hours it replays its rules on the last 21 days of real Kalshi prices. When it finds rules that would have done better, it files a *suggestion* with the evidence. Nothing changes until you approve it.
- **Safe by default.** It starts paused, on Kalshi's demo exchange, with every desk on paper. Real money needs a Kalshi key, `KALSHI_ENV=prod`, and a desk you turned live by hand.

> ⚠️ **This is real-money trading software and comes with no promise of profit.** Results in replays and on paper do not predict live results, and earlier versions of these rules have lost money over some weeks. Start on demo or paper, keep the risk limits small, and only trade money you can afford to lose. Nothing here is financial advice.

---

## 1. Quick start: paste this prompt into Claude

Open **Claude Code** (claude.ai/code, the desktop app, or `claude` in a terminal) in an empty folder and paste this prompt:

```text
Set up the Polaris 2 Kalshi trading bot for me from https://github.com/OWNER/polaris-2.

1. Clone the repo and read README.md and CLAUDE.md fully before doing anything else. Follow CLAUDE.md's rules for the whole session.
2. Check that Node.js 22.13 or newer is installed; if it isn't, tell me how to install it.
3. Create .env from .env.example. Generate POLARIS_TOKEN with `openssl rand -hex 24`. Keep KALSHI_ENV=demo.
   Leave the Kalshi key blank for now unless I give you a key ID and key file path. Never ask me to paste my private key into the chat.
4. Start the bot with `npm start` in the background. Check /health, then /status with the token. Confirm that it is paused and every desk is on paper.
5. Explain in plain English what each parameter in the README's parameter table does and what the current values are.
6. Then build me a dashboard (see "Build your own dashboard" in the README) that shows status, P&L, open trades, the bot's thinking for each desk, the parameters (editable), the risk limits (editable), and the pending suggestions with Approve and Reject buttons.
7. Do not start trading, turn any desk live, switch to KALSHI_ENV=prod, raise limits, or approve any suggestion. Show me what you would do, and wait for me to say yes each time.
```

Replace `OWNER` with the GitHub account that hosts this repo. Claude reads this README and `CLAUDE.md`, installs everything, and builds the dashboard with you.

**Want to build your own version instead of installing this one?** Use this prompt:

```text
Read https://github.com/OWNER/polaris-2 (README.md, CLAUDE.md and everything in src/) to understand how Polaris 2 works.
Then help me build my own Kalshi prediction-market bot based on it. Start by asking me which markets I want to trade, how much money I want to risk, and which parts I want to change.
Keep the same safety rules: paper and demo first, hard risk limits, and self-improvement that only suggests changes until I approve them.
```

---

## 2. Manual install

Requires **Node.js 22.13+** (it uses the built-in `node:sqlite`; there are no npm dependencies).

```bash
git clone https://github.com/OWNER/polaris-2.git
cd polaris-2
cp .env.example .env          # then edit .env
openssl rand -hex 24          # paste the result into POLARIS_TOKEN
npm start
```

Check it is running:

```bash
curl http://127.0.0.1:4900/health
curl -H "Authorization: Bearer $POLARIS_TOKEN" http://127.0.0.1:4900/status
```

**Docker** (optional):

```bash
docker build -t polaris-2 .
docker run -d --name polaris-2 --env-file .env -v "$PWD/data:/data" -v "$PWD/secrets:/secrets:ro" \
  -e KALSHI_PRIVATE_KEY_FILE=/secrets/kalshi.pem -p 127.0.0.1:4900:4900 polaris-2
```

### Connecting Kalshi

1. On kalshi.com (or demo.kalshi.co for the demo exchange), go to **Account → API keys** and create a key.
2. Save the downloaded private key as `secrets/kalshi.pem` (it's git-ignored), and put the key ID in `KALSHI_KEY_ID`.
3. Restart the bot. With a key, desks still trade on **paper** until you turn each one live.
4. Real money needs **all three**: a production key, `KALSHI_ENV=prod` in `.env`, and `POST /desks/<id>/mode {"live": true}`.

Never commit `.env`, `secrets/` or any `.pem` file. `.gitignore` already excludes them.

---

## 3. How it trades

Every 15 seconds, for each desk:

1. **Price.** BTC or ETH spot = the average of Kraken and Coinbase. If they disagree by more than about 0.055%, it skips the round (Kalshi settles on the CF Benchmarks index average of the last 60 seconds).
2. **Volatility.** An EWMA (30-minute half-life) of 1-minute log returns from Kraken candles.
3. **Probability.** For each strike K near the price: `our_p = Φ( ln(S/K) / (σ · vol_mult · √minutes) )`.
4. **Edge.** For the better side (YES or NO): `edge = (our_p − haircut_pts/100) − ask − Kalshi fee`. The fee is `0.07 · p · (1−p)`, rounded up to the cent.
5. **Filters.** Minutes left inside `[min_minutes, max_minutes]`, price inside `[min_price, max_price]`, the price at least `cushion_sigma` expected moves on our side of the strike, and `edge ≥ edge_bar_c` cents.
6. **Order.** It buys the best passing strike with an immediate-or-cancel order (nothing rests on the book), sized at `stake_pct` of the bankroll and capped by the risk limits and 25% of the visible size. Positions are held to settlement.

### Desks

| id | Market | Kalshi series | Starting rules |
|---|---|---|---|
| `hourly` | BTC above/below, hourly | `KXBTCD` | Polaris #2 |
| `m15` | BTC up/down, 15-min | `KXBTC15M` | m15 value |
| `eth` | ETH above/below, hourly | `KXETHD` | Polaris #2 |
| `eth15` | ETH up/down, 15-min | `KXETH15M` | m15 value |

All desks share one bankroll and one set of risk limits.

---

## 4. Parameters you can tune

### Entry rules (per desk) — `PUT /rules`

| Parameter | What it does | Polaris #2 (hourly) | m15 value (15-min) | Allowed range (step) |
|---|---|---|---|---|
| `edge_bar_c` | Minimum edge in cents after haircut and fees. Higher means fewer, pickier trades. | 6 | 3 | 2–20 (hourly), 0–20 (15-min), step 1 |
| `haircut_pts` | Percentage points subtracted from our probability, as a safety margin on the model. | 3 | 3 | 0–15, step 1 |
| `cushion_sigma` | The price must sit this many expected moves on our side of the strike. | 0.5 | 0 | 0–3, step 0.25 |
| `vol_mult` | Multiplies volatility. Above 1 makes the model less confident. | 1.2 | 1.0 | 0.8–2, step 0.1 |
| `min_minutes` | Don't enter with fewer minutes than this left. | 2 | 2 | 1–30 (hourly), 1–10 (15-min) |
| `max_minutes` | Don't enter with more minutes than this left. | 20 | 12 | 5–55 (hourly), 3–14 (15-min) |
| `min_price` | Cheapest contract it will buy (dollars). | 0.35 | 0.35 | 0.20–0.80 |
| `max_price` | Most expensive contract it will buy (dollars). | 0.79 | 0.80 | 0.50–0.95 |
| `max_trades_per_event` | Most trades per hour or quarter-hour. | 2 | 1 | 1–3 (hourly), 1–2 (15-min) |
| `stake_pct` | Fraction of the bankroll per trade. | 0.10 | 0.05 | 0.01 to 0.10 (hourly) or 0.05 (15-min) |

Out-of-range values are clamped to the range. `POST /rules {"desk":"hourly","which":"original"}` resets a desk to its starting rules. Every change is kept in the desk's `lineage`.

### Risk limits (shared) — `PUT /limits`

| Limit | Meaning | Default | Range |
|---|---|---|---|
| `bankroll` | Dollars the bot may trade with | 200 | 10 to `POLARIS_BANKROLL_CAP` |
| `max_trade` | Most one trade can cost | 20 | 1–100 |
| `max_open` | Most at risk in open positions at once | 60 | 1–500 |
| `daily_loss` | No trade that could push today's loss past this | 40 | 1–500 |
| `total_loss` | Stop for good once total losses could pass this | 100 | 1–1000 |

`POLARIS_BANKROLL_CAP` in `.env` is a hard ceiling that the API can't raise. Self-improvement never touches the risk limits.

### Modes — `POST /control`

- `start`: trade normally with each desk's rules.
- `slow`: only near-certain trades (≥90% after haircut, prices 70–95¢, 1.5σ cushion, half stake, one trade per event).
- `pause`: no new trades. Open positions still settle.

### Server settings (`.env`)

`POLARIS_TOKEN`, `KALSHI_KEY_ID`, `KALSHI_PRIVATE_KEY_FILE`, `KALSHI_ENV` (`demo`/`prod`), `POLARIS_BANKROLL_CAP`, `PORT` (4900), `HOST` (127.0.0.1), `POLARIS_CORS_ORIGIN`, `POLARIS_EVOLVE` (`on`/`off`), `POLARIS_SWEEP_SHARDS` (`on`/`off`: moves cash between your own Kalshi shards so crypto markets can use it), `POLARIS_DATA` (`./data`).

---

## 5. Suggestions: the bot proposes, you decide

Polaris 2 produces two kinds of suggestion:

| kind | When | What approving does |
|---|---|---|
| `rules` | Every 6 hours, per desk, it replays the current rules on the **last 7 days** and the **14 days before**. It breeds about 30 candidates: fixes for where the rules lose money, small tweaks, other proven bots' rules, and crosses of those. A candidate is suggested only if it **beats the current rules in both periods, makes money in both, and has at least 6 trades in each**. | Applies the listed parameter `changes` to that desk |
| `go_live` | A paper desk has traded at least 7 days with 30+ settled trades, is profitable overall, and is profitable on its last 15 trades | Turns that desk live (real money) |

Each suggestion includes a `title`, a plain-English `detail`, the exact `changes`, and `evidence` (replay P&L, trades, win rate and max drawdown for the candidate vs the current rules). A newer suggestion of the same kind for the same desk replaces the old one (`superseded`). A rejected `go_live` is not suggested again for that desk. The latest replay grades and "where the current rules lose money" findings are also in `status.desks[].improver`.

```bash
curl -H "Authorization: Bearer $POLARIS_TOKEN" http://127.0.0.1:4900/suggestions
curl -X POST -H "Authorization: Bearer $POLARIS_TOKEN" -d '{"action":"approve"}' http://127.0.0.1:4900/suggestions/3
curl -X POST -H "Authorization: Bearer $POLARIS_TOKEN" -d '{"action":"reject"}'  http://127.0.0.1:4900/suggestions/4
```

---

## 6. API reference

Base URL `http://127.0.0.1:4900`. Every route except `/health` needs `Authorization: Bearer <POLARIS_TOKEN>`. Request bodies are JSON. Errors come back as `{ "error": "..." }` with status 400, 401, 404 or 409.

| Method | Path | Body | Purpose |
|---|---|---|---|
| GET | `/health` | none | `{ ok: true }` |
| GET | `/status` | none | Everything a dashboard needs (below) |
| POST | `/control` | `{ "action": "start" \| "pause" \| "slow" }` | Run mode |
| PUT | `/rules` | `{ "desk": "hourly", "changes": { "edge_bar_c": 7 } }` | Tune parameters |
| POST | `/rules` | `{ "desk": "hourly", "which": "original" }` | Reset a desk's rules |
| PUT | `/limits` | `{ "max_trade": 15, ... }` | Risk limits |
| POST | `/desks/:id/mode` | `{ "live": true \| false }` | Paper or live per desk |
| GET | `/suggestions?status=pending` | none | `pending` (default), `approved`, `rejected`, `superseded`, `all` |
| POST | `/suggestions/:id` | `{ "action": "approve" \| "reject" }` | Decide a suggestion |

**`GET /status`** returns:

- `state` (`paused` / `running` / `slow` / `limited`), `blocked` (why it can't trade, if anything stops it), `control`
- `live` (key loaded), `env` (`demo`/`prod`), `keyProblem`, `account` (`cash`, `portfolio`, `elsewhere`)
- `pnl` (`today`, `total`, `open`) and `stats` (`trades`, `settled`, `wins`, `losses`, `winRate`)
- `limits`, `bankrollCap`, and `bounds` (allowed range per desk and parameter, for building sliders)
- `desks[]`: `id`, `label`, `series`, `asset`, `live`, `rules`, `slowRules`, `lineage`, `stats` (real and paper), `improver` (last replay, findings, top candidates, next run), and `thinking` (what it's looking at right now: price, minutes left, note, and the top 8 `candidates` with our odds, edge, pass/fail and reason)
- `open[]`, `recent[]` (trades), `curve[]` (cumulative P&L points), `suggestions[]` (pending), `log[]` (last 80 events)

---

## 7. Build your own dashboard

The bot ships with no UI on purpose, so you can build the one you want. Give Claude this prompt from inside the repo folder:

```text
Build me a dashboard for Polaris 2 using the API in README.md section 6. Keep it a single page that I can run locally.
- Header: state, mode buttons (Start, Slow, Pause), demo/prod badge, cash, P&L today, total and open, win rate.
- Equity curve from status.curve.
- One card per desk: paper/LIVE badge with a toggle that asks for confirmation before going live, current rules, and its "thinking" (note plus the candidate strikes table).
- Parameters panel per desk: sliders or inputs bounded by status.bounds, a Save button (PUT /rules), and Reset to original.
- Risk limits form (PUT /limits).
- Suggestions inbox: each pending suggestion's title, detail, changes as a before→after table, the replay evidence, and Approve and Reject buttons. Approve asks "Are you sure?" first.
- Open trades, recent trades and the log.
- Refresh every 10 seconds. Ask me for the API URL and token on first load and keep them in localStorage. Never hard-code the token.
If the page runs in a browser on a different origin from the API, set POLARIS_CORS_ORIGIN in .env to its origin.
```

A plain HTML file with `fetch` is enough. React, a Claude artifact, Grafana, a spreadsheet or a phone shortcut all work too, since everything is JSON.

---

## 8. Project layout

```
src/index.js     HTTP API and auth
src/engine.js    Trading loop, risk limits, paper/live, suggestions, status
src/strategy.js  Entry rules (judge), desks, parameter bounds, sizing
src/model.js     Prices (Kraken + Coinbase), volatility, probability
src/evolve.js    History backfill, replays, grading, candidate breeding -> suggestions
src/kalshi.js    Kalshi Trade API v2 client (RSA-PSS or Ed25519 request signing)
data/            SQLite database (created on first run; git-ignored)
```

## 9. Troubleshooting

- **`POLARIS_TOKEN is not set`**: put a token of 16+ characters in `.env`.
- **"Price history is thin or stale"**: Kraken candles are temporarily unavailable. It waits.
- **"Kraken and Coinbase are $X apart"**: the exchanges disagree. It skips that round on purpose.
- **"No room under the risk limits"**: open trades or the daily/total loss limits are using the budget.
- **`Cannot go live`**: no Kalshi key loaded. Check `KALSHI_KEY_ID` and the key file path.
- **Rate limits (429)**: history backfill shares Kalshi's limit. The first self-improvement run can take a while.

## License

MIT. Use at your own risk.
