// Self-improvement, the way the dashboard's Polaris overseer works, run for each desk (hourly and
// 15-minute): every 6 hours replay the live rules on real Kalshi prices for the last 7 days and the
// 14 days before, grade them, find where they lose, and breed candidates: repairs, tweaks, the
// dashboard's winning bots, and crosses of the live rules with them; then a second generation that
// crosses the best of the first. When a candidate beats the live rules in BOTH periods and makes
// money in both, it becomes a SUGGESTION for the owner; the live rules never change until the owner
// approves it. Risk limits are never touched.
//
// History comes from Kalshi minute candlesticks for settled markets, the 15-second quotes the live
// loop records, and Coinbase 1-minute candles for each desk's coin (tables btc and eth), kept in
// polaris.db and topped up each cycle.
import { judge, contractsFor, orderFee, sigmaSeries, clampGenome, POLARIS_2 } from './strategy.js';

const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2';
const DAYS = 21;
const CYCLE_MS = 6 * 3600_000;
const REPLAY_BANK = 1000; // replays size every trade off a fixed $1,000 so results compare
const MIN_TRADES = 6;     // each period, for a candidate to count

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url) {
  for (let i = 0; i < 4; i++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'polaris2/1.0', accept: 'application/json' } });
    if (res.status === 429) { await sleep(1500 * (i + 1)); continue; }
    if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
    return res.json();
  }
  throw new Error('rate limited');
}

export function setup(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS btc (ts INTEGER PRIMARY KEY, close REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS eth (ts INTEGER PRIMARY KEY, close REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS hist_events (event TEXT PRIMARY KEY, close_ts INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS hist_markets (ticker TEXT PRIMARY KEY, event TEXT NOT NULL, strike REAL NOT NULL, close_ts INTEGER NOT NULL, result TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS hist_quotes (ticker TEXT NOT NULL, ts INTEGER NOT NULL, bid REAL, ask REAL, PRIMARY KEY (ticker, ts));`);
}

// ---------- history

const PRICES = { BTC: { table: 'btc', product: 'BTC-USD' }, ETH: { table: 'eth', product: 'ETH-USD' } };
const tableOf = desk => PRICES[desk.asset || 'BTC'].table;

async function backfillPrices(db, from, to, asset) {
  const { table, product } = PRICES[asset];
  const have = new Set(db.prepare(`SELECT ts FROM ${table} WHERE ts >= ?`).all(from).map(r => r.ts));
  const ins = db.prepare(`INSERT OR REPLACE INTO ${table} (ts, close) VALUES (?, ?)`);
  for (let t = from; t < to; t += 300 * 60_000) {
    const end = Math.min(t + 300 * 60_000, to);
    let missing = false;
    for (let m = t; m < end; m += 60_000 * 20) if (!have.has(Math.floor(m / 60_000) * 60_000)) { missing = true; break; }
    if (!missing) continue;
    const rows = await get(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=60&start=${new Date(t).toISOString()}&end=${new Date(end).toISOString()}`);
    db.exec('BEGIN');
    for (const r of rows) ins.run(r[0] * 1000, r[4]);
    db.exec('COMMIT');
    await sleep(250);
  }
}

async function backfillEvents(db, from, to, desk) {
  let cursor = '';
  const ins = db.prepare('INSERT OR IGNORE INTO hist_events (event, close_ts) VALUES (?, ?)');
  for (let i = 0; i < 30; i++) {
    const d = await get(`${KALSHI}/events?series_ticker=${desk.series}&status=settled&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    let older = false;
    for (const e of d.events || []) {
      const close = Date.parse(e.strike_date);
      if (close < from) { older = true; continue; }
      if (close <= to && e.product_metadata?.cadence === desk.cadence) ins.run(e.event_ticker, close);
    }
    cursor = d.cursor || '';
    if (!cursor || older) break;
  }
  const btcAt = db.prepare(`SELECT close FROM ${tableOf(desk)} WHERE ts <= ? ORDER BY ts DESC LIMIT 1`);
  const insM = db.prepare('INSERT OR REPLACE INTO hist_markets (ticker, event, strike, close_ts, result) VALUES (?, ?, ?, ?, ?)');
  const insQ = db.prepare('INSERT OR REPLACE INTO hist_quotes (ticker, ts, bid, ask) VALUES (?, ?, ?, ?)');
  const todo = db.prepare('SELECT * FROM hist_events WHERE done = 0 AND close_ts >= ? AND event LIKE ? ORDER BY close_ts DESC').all(from, `${desk.series}-%`);
  for (const ev of todo) {
    const px = btcAt.get(ev.close_ts - desk.period)?.close;
    if (!px) continue;
    const d = await get(`${KALSHI}/markets?event_ticker=${ev.event}&limit=1000`);
    const ms = (d.markets || []).filter(m => ['yes', 'no'].includes(m.result) && Math.abs(m.floor_strike - px) < px * 0.015);
    db.exec('BEGIN');
    for (const m of ms) insM.run(m.ticker, ev.event, m.floor_strike, ev.close_ts, m.result);
    db.exec('COMMIT');
    for (let i = 0; i < ms.length; i += 12) {
      const batch = ms.slice(i, i + 12).map(m => m.ticker);
      const c = await get(`${KALSHI}/markets/candlesticks?market_tickers=${batch.join(',')}&start_ts=${(ev.close_ts - desk.period) / 1000}&end_ts=${ev.close_ts / 1000}&period_interval=1`);
      db.exec('BEGIN');
      for (const m of c.markets || []) for (const k of m.candlesticks || []) {
        insQ.run(m.market_ticker, k.end_period_ts * 1000, Number(k.yes_bid?.close_dollars) || null, Number(k.yes_ask?.close_dollars) || null);
      }
      db.exec('COMMIT');
      await sleep(400);
    }
    db.prepare('UPDATE hist_events SET done = 1 WHERE event = ?').run(ev.event);
    await sleep(100);
  }
}

// One market per event (the 15-minute series): list the settled markets directly and fetch their
// candles 12 at a time, one 3-hour window per batch, instead of one event at a time.
async function backfillSingles(db, from, to, desk) {
  const insE = db.prepare('INSERT OR IGNORE INTO hist_events (event, close_ts) VALUES (?, ?)');
  const insM = db.prepare('INSERT OR REPLACE INTO hist_markets (ticker, event, strike, close_ts, result) VALUES (?, ?, ?, ?, ?)');
  const insQ = db.prepare('INSERT OR REPLACE INTO hist_quotes (ticker, ts, bid, ask) VALUES (?, ?, ?, ?)');
  const known = new Set(db.prepare('SELECT event FROM hist_events WHERE event LIKE ? AND done = 1').all(`${desk.series}-%`).map(r => r.event));
  const fresh = [];
  let cursor = '';
  for (let i = 0; i < 20; i++) {
    const d = await get(`${KALSHI}/markets?series_ticker=${desk.series}&status=settled&limit=1000&min_close_ts=${Math.floor(from / 1000)}&max_close_ts=${Math.floor(to / 1000)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const m of d.markets || []) {
      if (!['yes', 'no'].includes(m.result) || !(m.floor_strike > 0) || known.has(m.event_ticker)) continue;
      fresh.push({ ticker: m.ticker, event: m.event_ticker, strike: m.floor_strike, close: Date.parse(m.close_time), result: m.result });
    }
    cursor = d.cursor || '';
    if (!cursor) break;
    await sleep(400);
  }
  fresh.sort((a, b) => b.close - a.close);
  for (let i = 0; i < fresh.length; i += 12) {
    const batch = fresh.slice(i, i + 12);
    const start = Math.min(...batch.map(m => m.close)) - desk.period;
    const end = Math.max(...batch.map(m => m.close));
    const c = await get(`${KALSHI}/markets/candlesticks?market_tickers=${batch.map(m => m.ticker).join(',')}&start_ts=${start / 1000}&end_ts=${end / 1000}&period_interval=1`);
    db.exec('BEGIN');
    for (const m of batch) { insE.run(m.event, m.close); insM.run(m.ticker, m.event, m.strike, m.close, m.result); }
    for (const m of c.markets || []) for (const k of m.candlesticks || []) {
      insQ.run(m.market_ticker, k.end_period_ts * 1000, Number(k.yes_bid?.close_dollars) || null, Number(k.yes_ask?.close_dollars) || null);
    }
    for (const m of batch) db.prepare('UPDATE hist_events SET done = 1 WHERE event = ?').run(m.event);
    db.exec('COMMIT');
    await sleep(400);
  }
}

function prune(db, from) {
  db.prepare('DELETE FROM hist_quotes WHERE ts < ?').run(from - 86400_000);
  db.prepare('DELETE FROM hist_markets WHERE close_ts < ?').run(from - 86400_000);
  db.prepare('DELETE FROM hist_events WHERE close_ts < ?').run(from - 86400_000);
  for (const { table } of Object.values(PRICES)) db.prepare(`DELETE FROM ${table} WHERE ts < ?`).run(from - 2 * 86400_000);
}

// The live loop calls this every tick so future replays see what it saw.
export function record(db, ts, markets) {
  const ins = db.prepare('INSERT OR REPLACE INTO hist_quotes (ticker, ts, bid, ask) VALUES (?, ?, ?, ?)');
  db.exec('BEGIN');
  for (const m of markets) ins.run(m.ticker, ts, m.yesBid || null, m.yesAsk < 1 ? m.yesAsk : null);
  db.exec('COMMIT');
}

export async function refreshHistory(db, desks) {
  const to = Date.now();
  const from = to - DAYS * 86400_000;
  for (const asset of new Set(desks.map(d => d.asset || 'BTC'))) await backfillPrices(db, from - 6 * 3600_000, to, asset);
  for (const desk of desks) await (desk.single ? backfillSingles : backfillEvents)(db, from, to, desk);
  prune(db, from);
}

// Everything a replay needs for one period, loaded once.
function loadPeriod(db, from, to, desk) {
  const like = `${desk.series}-%`;
  const btc = db.prepare(`SELECT ts, close FROM ${tableOf(desk)} WHERE ts >= ? AND ts <= ? ORDER BY ts`).all(from - 6 * 3600_000, to);
  const sig = sigmaSeries(btc.map(b => b.close));
  const minute = new Map(btc.map((b, i) => [b.ts, { S: b.close, sigma: sig[i] }]));
  const markets = db.prepare('SELECT * FROM hist_markets WHERE close_ts > ? AND close_ts <= ? AND ticker LIKE ?').all(from, to, like);
  const quotes = new Map();
  for (const q of db.prepare('SELECT q.* FROM hist_quotes q JOIN hist_markets m ON m.ticker = q.ticker WHERE m.close_ts > ? AND m.close_ts <= ? AND m.ticker LIKE ?').all(from, to, like)) {
    quotes.set(`${q.ticker}@${q.ts}`, q);
  }
  const events = new Map();
  for (const m of markets) { if (!events.has(m.event)) events.set(m.event, { close: m.close_ts, markets: [], times: new Set() }); events.get(m.event).markets.push(m); }
  const eventOf = new Map(markets.map(m => [m.ticker, events.get(m.event)]));
  for (const q of quotes.values()) eventOf.get(q.ticker)?.times.add(q.ts);
  for (const ev of events.values()) ev.times = [...ev.times].sort((a, b) => a - b);
  return { minute, quotes, events: [...events.values()].sort((a, b) => a.close - b.close) };
}

// ---------- replay and grading

export function replay(g, period) {
  const trades = [];
  for (const ev of period.events) {
    const taken = new Set();
    // Every moment there are quotes for: minute candles from Kalshi, plus the 15-second quotes
    // Polaris records while it runs live.
    for (const ts of ev.times) {
      if (taken.size >= g.max_trades_per_event) break;
      const mins = (ev.close - ts) / 60000;
      if (mins > g.max_minutes || mins < g.min_minutes) continue;
      const at = period.minute.get(Math.floor(ts / 60_000) * 60_000 - 60_000); // last complete BTC candle
      if (!at || !at.sigma) continue;
      let pick = null;
      for (const m of ev.markets) {
        if (taken.has(m.ticker)) continue;
        const q = period.quotes.get(`${m.ticker}@${ts}`);
        if (!q || q.bid === null || q.ask === null) continue;
        const v = judge(g, { S: at.S, sigma: at.sigma, minutes: mins }, { strike: m.strike, yesBid: q.bid, yesAsk: q.ask });
        if (v.pass && (!pick || v.edge > pick.v.edge)) pick = { m, v };
      }
      if (!pick) continue;
      const { m, v } = pick;
      const count = contractsFor(REPLAY_BANK * g.stake_pct, v.price);
      if (count < 1) continue;
      const cost = count * v.price + orderFee(count, v.price);
      const pnl = (m.result === v.side ? count : 0) - cost;
      taken.add(m.ticker);
      trades.push({ ts, side: v.side, price: v.price, minutes: Math.floor(mins), cost, pnl });
    }
  }
  return grade(trades);
}

function grade(trades) {
  const pnl = trades.reduce((s, t) => s + t.pnl, 0);
  const staked = trades.reduce((s, t) => s + t.cost, 0);
  let run = 0, peak = 0, dd = 0;
  for (const t of trades) { run += t.pnl; peak = Math.max(peak, run); dd = Math.max(dd, peak - run); }
  const n = trades.length;
  const wins = trades.filter(t => t.pnl > 0).length;
  // Return per dollar staked, shrunk toward zero for small samples.
  const score = staked ? (pnl / staked) * (n / (n + 10)) : 0;
  return { trades: n, wins, pnl: +pnl.toFixed(2), staked: +staked.toFixed(2), win_rate: n ? +(wins / n).toFixed(3) : null, max_drawdown: +dd.toFixed(2), score: +score.toFixed(4), list: trades };
}

// Where the rules lose money: by price band, minutes left and side.
function findings(list) {
  const buckets = new Map();
  const add = (key, t) => { const b = buckets.get(key) || { key, n: 0, pnl: 0 }; b.n++; b.pnl += t.pnl; buckets.set(key, b); };
  for (const t of list) {
    add(`price:${Math.floor(t.price * 10) / 10}`, t);
    add(`minutes:${t.minutes < 5 ? '0' : t.minutes < 10 ? '5' : t.minutes < 20 ? '10' : '20'}`, t);
    add(`side:${t.side}`, t);
  }
  return [...buckets.values()].filter(b => b.n >= 2 && b.pnl < 0).sort((a, b) => a.pnl - b.pnl);
}

const describeBucket = b => {
  const [kind, v] = b.key.split(':');
  const what = kind === 'price' ? `${Math.round(v * 100)}-${Math.round(v * 100) + 9}¢ contracts` : kind === 'minutes' ? `${v === '0' ? 'under 5' : v === '5' ? '5-10' : v === '10' ? '10-20' : '20+'} min left` : `${v.toUpperCase()} bets`;
  return `loses $${Math.abs(b.pnl).toFixed(2)} on ${what} (${b.n} trades)`;
};

function repairsFor(g, bad) {
  const out = [];
  for (const b of bad.slice(0, 3)) {
    const [kind, v] = b.key.split(':');
    if (kind === 'price') {
      const lo = Number(v);
      if (lo + 0.1 > g.max_price - 0.02) out.push({ what: `repair: cap the price below ${Math.round(lo * 100)}¢`, changes: { max_price: lo - 0.01 } });
      else if (lo <= g.min_price + 0.05) out.push({ what: `repair: raise the price floor past ${Math.round(lo * 100)}¢`, changes: { min_price: lo + 0.1 } });
    }
    if (kind === 'minutes' && v === '0') out.push({ what: 'repair: skip the last 5 minutes', changes: { min_minutes: 5 } });
    if (kind === 'minutes' && v === '20') out.push({ what: 'repair: stop entering with 20+ min left', changes: { max_minutes: 20 } });
    if (kind === 'side') out.push({ what: `repair: demand more edge (${b.key})`, changes: { edge_bar_c: g.edge_bar_c + 2 } });
  }
  return out;
}

function tweak(g, desk) {
  const keys = Object.keys(desk.bounds);
  const changes = {};
  const n = 1 + Math.floor(Math.random() * 2);
  for (let i = 0; i < n; i++) {
    const k = keys[Math.floor(Math.random() * keys.length)];
    const [lo, hi, step] = desk.bounds[k];
    changes[k] = +Math.min(hi, Math.max(lo, g[k] + (Math.random() < 0.5 ? -step : step))).toFixed(4);
  }
  return changes;
}

// Breed two rule sets: each rule comes from one parent, or now and then the midpoint of both
// (snapped to that rule's step). A small chance of one extra mutation keeps the stock from going stale.
function cross(a, b, desk) {
  const child = {};
  for (const [k, [, , step]] of Object.entries(desk.bounds)) {
    const r = Math.random();
    child[k] = r < 0.4 ? a[k] : r < 0.8 ? b[k] : Math.round((a[k] + b[k]) / 2 / step) * step;
  }
  return Math.random() < 0.3 ? { ...child, ...tweak(child, desk) } : child;
}

// The rules that differ from `base`, for the log and the dashboard.
const diff = (g, base) => Object.fromEntries(Object.entries(g).filter(([k, v]) => k in base && typeof v === 'number' && v !== base[k]));

// ---------- the cycle

export async function cycle(db, desks) {
  for (const d of desks) { d.state.running = true; d.state.phase = 'Updating price history'; }
  try {
    await refreshHistory(db, desks.map(d => d.desk));
  } catch (err) {
    for (const d of desks) { d.state.running = false; d.state.phase = null; d.state.next = Date.now() + CYCLE_MS; d.save?.(); }
    throw err;
  }
  for (const d of desks) await improve(db, d).catch(err => { d.state.error = err.message; d.log('error', `${d.desk.label} self-improvement failed: ${err.message}`); });
}

async function improve(db, ctx) {
  const { desk, getGenome, suggest, log, state } = ctx;
  state.running = true;
  state.phase = 'Replaying and breeding';
  try {
    const now = Date.now();
    const recent = loadPeriod(db, now - 7 * 86400_000, now, desk);
    const earlier = loadPeriod(db, now - 21 * 86400_000, now - 7 * 86400_000, desk);
    const live = getGenome();
    const parent = { recent: replay(live, recent), earlier: replay(live, earlier) };
    const bad = findings([...parent.recent.list, ...parent.earlier.list]);
    const stock = Object.entries(desk.stock).map(([name, g]) => ({ name, g: clampGenome({ ...live, ...g }, desk) }));
    const tried = [];
    const seen = new Set([JSON.stringify(clampGenome(live, desk))]);
    const test = async (what, genome) => {
      const g = clampGenome(genome, desk);
      const key = JSON.stringify(g);
      if (seen.has(key)) return;
      seen.add(key);
      const r = { recent: replay(g, recent), earlier: replay(g, earlier) };
      const beats = r.recent.score > parent.recent.score && r.earlier.score > parent.earlier.score
        && r.recent.pnl > 0 && r.earlier.pnl > 0 && r.recent.trades >= MIN_TRADES && r.earlier.trades >= MIN_TRADES;
      tried.push({ what, changes: diff(g, live), genome: g, recent: strip(r.recent), earlier: strip(r.earlier), beats });
      await sleep(0);
    };
    const rank = list => [...list].sort((a, b) => (b.beats - a.beats) || (b.recent.score + b.earlier.score) - (a.recent.score + a.earlier.score));

    // Generation 1: repairs, the dashboard's winners, live x each winner, and tweaks.
    for (const idea of repairsFor(live, bad)) await test(idea.what, { ...live, ...idea.changes });
    for (const p of stock) await test(`rules of ${p.name}`, p.g);
    for (const p of stock) for (let i = 0; i < 2; i++) await test(`bred: live x ${p.name}`, cross(live, p.g, desk));
    for (let i = 0; i < 6; i++) await test('tweak', { ...live, ...tweak(live, desk) });
    // Generation 2: cross the four best so far with each other.
    const top = rank(tried).slice(0, 4);
    for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) {
      await test(`bred: (${top[i].what}) x (${top[j].what})`, cross(top[i].genome, top[j].genome, desk));
    }

    const ranked = rank(tried);
    const win = ranked.find(t => t.beats);
    state.parent = { recent: strip(parent.recent), earlier: strip(parent.earlier), findings: bad.slice(0, 5).map(describeBucket) };
    state.candidates = ranked.slice(0, 10).map(({ genome, ...t }) => t);
    state.tried = tried.length;
    state.cycle = (state.cycle || 0) + 1;
    state.finished = Date.now();
    state.error = null;
    state.events = { recent: recent.events.length, earlier: earlier.events.length };
    const unit = desk.period === 900_000 ? '15-min markets' : 'hours';
    if (win) {
      const changes = diff(win.genome, live);
      suggest({
        kind: 'rules',
        title: `New rules: ${Object.entries(changes).map(([k, v]) => `${k} ${live[k]} → ${v}`).join(', ')}`,
        detail: `${win.what}. Replay at a $${REPLAY_BANK} bank: ${money(win.recent.pnl)} last 7 days and ${money(win.earlier.pnl)} the 14 before, vs ${money(parent.recent.pnl)} / ${money(parent.earlier.pnl)} for the current rules.${bad.length ? ` Current rules ${bad.slice(0, 3).map(describeBucket).join('; ')}.` : ''} Past replays do not guarantee future results.`,
        changes,
        evidence: { candidate: { recent: win.recent, earlier: win.earlier }, current: { recent: state.parent.recent, earlier: state.parent.earlier } },
      });
    } else {
      log('evolve', `${desk.label}: kept the current rules; none of ${tried.length} candidates beat them in both periods (replay ${money(parent.recent.pnl)} recent, ${money(parent.earlier.pnl)} earlier on ${recent.events.length + earlier.events.length} ${unit})`);
    }
  } finally {
    state.running = false;
    state.phase = null;
    state.next = Date.now() + CYCLE_MS;
    ctx.save?.();
  }
}

const strip = ({ list, ...r }) => r;
const money = x => `${x < 0 ? '-' : '+'}$${Math.abs(x).toFixed(2)}`;

export function schedule(db, desks) {
  const run = () => cycle(db, desks).catch(err => { for (const d of desks) d.state.error = err.message; desks[0].log('error', `Self-improvement cycle failed: ${err.message}`); });
  setTimeout(run, 20_000);
  setInterval(run, CYCLE_MS);
}

export { POLARIS_2 };
