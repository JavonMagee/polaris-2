// Polaris 2 trading loop on Kalshi's crypto markets: four desks (BTC hourly KXBTCD, BTC 15-min
// KXBTC15M, ETH hourly KXETHD, ETH 15-min KXETH15M) sharing one pot and one set of risk limits.
// Every 15 seconds it prices the coin, judges each desk's open markets with strategy.js, and buys the
// best that passes.
//
// Nothing changes itself. Every desk starts on paper and only trades real money after the owner
// turns it live. Self-improvement (evolve.js) and the paper record only SUGGEST changes; a
// suggestion is applied only when the owner approves it (POST /suggestions/:id).
//   Start: each desk's live rules.
//   Slow down: the same rules, plus only near-certain outcomes, smaller size, one trade an hour.
// Positions are held to settlement. Orders are immediate-or-cancel, so nothing rests on the book.
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import * as kalshi from './kalshi.js';
import { spot, candles, volatility } from './model.js';
import { DESKS, PAPER_TO_LIVE, judge, slowed, contractsFor, orderFee, clampGenome } from './strategy.js';
import * as evolve from './evolve.js';

const DATA = path.resolve(process.env.POLARIS_DATA || 'data');
fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'polaris.db'));
db.exec(`PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, ticker TEXT NOT NULL, kind TEXT NOT NULL, outcome TEXT NOT NULL,
    strike REAL, spot REAL, count REAL NOT NULL, price REAL NOT NULL, fee REAL NOT NULL, cost REAL NOT NULL,
    p REAL, edge REAL, mode TEXT, reason TEXT, paper INTEGER NOT NULL, order_id TEXT,
    close_ts INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open', payout REAL, pnl REAL, settled_ts INTEGER);
  CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS suggestions (
    id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, desk TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
    detail TEXT NOT NULL, changes TEXT, evidence TEXT, status TEXT NOT NULL DEFAULT 'pending', decided_ts INTEGER);`);
evolve.setup(db);

const TICK_MS = 15_000;
// The most money Polaris may ever put at risk. Only a server setting can raise it.
export const BANKROLL_CAP = Number(process.env.POLARIS_BANKROLL_CAP) || 200;

export const DEFAULT_LIMITS = {
  bankroll: Math.min(200, BANKROLL_CAP), // dollars Polaris may trade with
  max_trade: 20,       // most one trade can cost
  max_open: 60,        // most at risk in open positions at once
  daily_loss: 40,      // no trade that could take today's loss past this
  total_loss: 100,     // stop for good once total losses could pass this
};
const LIMIT_RANGE = { bankroll: [10, BANKROLL_CAP], max_trade: [1, 100], max_open: [1, 500], daily_loss: [1, 500], total_loss: [1, 1000] };

const getState = (k, d) => { const r = db.prepare('SELECT value FROM state WHERE key = ?').get(k); return r ? JSON.parse(r.value) : d; };
const setState = (k, v) => db.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(k, JSON.stringify(v));

export const limits = () => ({ ...DEFAULT_LIMITS, ...getState('limits', {}) });
export function setLimits(input) {
  const next = limits();
  for (const [k, [lo, hi]] of Object.entries(LIMIT_RANGE)) {
    if (input[k] === undefined || input[k] === null || input[k] === '') continue;
    const v = Number(input[k]);
    if (!Number.isFinite(v) || v < lo || v > hi) throw Object.assign(new Error(`${k} must be between ${lo} and ${hi}`), { status: 400 });
    next[k] = v;
  }
  setState('limits', next);
  log('control', 'Limits changed');
  return next;
}

// status: 'paused' (no new trades) | 'running'. slow: sure-fire trades only. New installs start paused.
const control = () => ({ status: 'paused', slow: false, ...getState('control', {}) });
export function setControl(action) {
  const c = control();
  if (action === 'start') { c.status = 'running'; c.slow = false; }
  else if (action === 'pause') c.status = 'paused';
  else if (action === 'slow') { c.status = 'running'; c.slow = true; }
  else throw Object.assign(new Error('action must be start, pause or slow'), { status: 400 });
  setState('control', c);
  log('control', action === 'start' ? 'Started: normal trading' : action === 'slow' ? 'Slowed down: sure-fire trades only' : 'Paused: no new trades');
  return c;
}

// Each desk's live entry rules ("genome"), with a lineage of the rules it replaced. (The hourly
// desk keeps the original state keys.)
const keyOf = (base, desk) => (desk.id === 'hourly' ? base : `${base}:${desk.id}`);
const deskOf = id => { const d = DESKS[id || 'hourly']; if (!d) throw Object.assign(new Error(`Unknown desk "${id}" (use ${Object.keys(DESKS).join(', ')})`), { status: 400 }); return d; };
export const genome = (desk = DESKS.hourly) => getState(keyOf('genome', desk), { ...desk.seed, born: null });
export const lineage = (desk = DESKS.hourly) => getState(keyOf('lineage', desk), []);
// Whether a desk sends real orders: only with a Kalshi key AND after the owner turned that desk live
// (POST /desks/:id/mode, or by approving a go_live suggestion). Every desk starts on paper.
export const deskLive = desk => kalshi.hasKeys() && getState(keyOf('live', desk), false) === true;
export function setDeskMode(deskId, liveOn) {
  const desk = deskOf(deskId);
  if (typeof liveOn !== 'boolean') throw Object.assign(new Error('live must be true or false'), { status: 400 });
  if (liveOn && !kalshi.hasKeys()) throw Object.assign(new Error(`Cannot go live: ${kalshi.keyProblem()}`), { status: 400 });
  setState(keyOf('live', desk), liveOn);
  log('control', `${desk.label} desk set to ${liveOn ? 'LIVE (real money)' : 'paper'} by the owner`);
}

// ---------- suggestions: the bot proposes, the owner decides

const parseRow = r => r && { ...r, changes: r.changes ? JSON.parse(r.changes) : null, evidence: r.evidence ? JSON.parse(r.evidence) : null };
export const suggestions = (status = 'pending') => db.prepare(
  status === 'all' ? 'SELECT * FROM suggestions ORDER BY id DESC LIMIT 100' : 'SELECT * FROM suggestions WHERE status = ? ORDER BY id DESC LIMIT 100',
).all(...(status === 'all' ? [] : [status])).map(parseRow);

// A new suggestion replaces any pending one of the same kind for the same desk.
export function suggest({ desk, kind, title, detail, changes = null, evidence = null }) {
  db.prepare("UPDATE suggestions SET status = 'superseded', decided_ts = ? WHERE desk = ? AND kind = ? AND status = 'pending'").run(Date.now(), desk.id, kind);
  db.prepare('INSERT INTO suggestions (ts, desk, kind, title, detail, changes, evidence) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(Date.now(), desk.id, kind, title, detail, changes && JSON.stringify(changes), evidence && JSON.stringify(evidence));
  log('suggest', `${desk.label}: ${title} (waiting for approval)`);
}

export function decide(id, action) {
  const s = parseRow(db.prepare('SELECT * FROM suggestions WHERE id = ?').get(Number(id)));
  if (!s) throw Object.assign(new Error('No such suggestion'), { status: 404 });
  if (s.status !== 'pending') throw Object.assign(new Error(`Suggestion is already ${s.status}`), { status: 409 });
  if (!['approve', 'reject'].includes(action)) throw Object.assign(new Error('action must be approve or reject'), { status: 400 });
  const desk = deskOf(s.desk);
  if (action === 'approve') {
    if (s.kind === 'rules') setGenome(desk, { ...genome(desk), ...s.changes }, `Approved suggestion #${s.id}: ${s.title}`);
    else if (s.kind === 'go_live') setDeskMode(desk.id, true);
  }
  db.prepare('UPDATE suggestions SET status = ?, decided_ts = ? WHERE id = ?').run(action === 'approve' ? 'approved' : 'rejected', Date.now(), s.id);
  log('control', `Suggestion #${s.id} ${action === 'approve' ? 'approved and applied' : 'rejected'}: ${s.title}`);
  return parseRow(db.prepare('SELECT * FROM suggestions WHERE id = ?').get(s.id));
}

// A paper desk whose own paper record clears PAPER_TO_LIVE gets a go_live suggestion (once).
function paperToLive(now) {
  for (const desk of Object.values(DESKS)) {
    if (!kalshi.hasKeys() || deskLive(desk) || getState(keyOf('live', desk), null) === false) continue;
    if (db.prepare("SELECT 1 FROM suggestions WHERE desk = ? AND kind = 'go_live' AND status IN ('pending', 'rejected')").get(desk.id)) continue;
    const rows = db.prepare("SELECT ts, pnl FROM trades WHERE kind = ? AND paper = 1 AND status IN ('won', 'lost') ORDER BY settled_ts").all(desk.id);
    if (rows.length < PAPER_TO_LIVE.trades || now - rows[0].ts < PAPER_TO_LIVE.days * 86400_000) continue;
    const total = rows.reduce((a, t) => a + t.pnl, 0);
    const last = rows.slice(-PAPER_TO_LIVE.last).reduce((a, t) => a + t.pnl, 0);
    if (total <= 0 || last <= 0) continue;
    const days = Math.floor((now - rows[0].ts) / 86400_000);
    suggest({
      desk, kind: 'go_live', title: `Turn the ${desk.label} desk live (real money)`,
      detail: `${rows.length} paper trades over ${days} days made $${total.toFixed(2)} (last ${PAPER_TO_LIVE.last}: $${last.toFixed(2)}). Approving makes this desk trade real money under the shared risk limits.`,
      evidence: { trades: rows.length, days, pnl: +total.toFixed(2), last: +last.toFixed(2) },
    });
  }
}
function setGenome(desk, g, why) {
  const prev = genome(desk);
  const n = lineage(desk).length + 1;
  const next = { ...clampGenome(g, desk), name: `${desk.prefix}.${n}`, born: Date.now(), why };
  setState(keyOf('lineage', desk), [{ ...prev, retired: Date.now() }, ...lineage(desk)].slice(0, 30));
  setState(keyOf('genome', desk), next);
}
// The owner sets parameters by hand: any of the desk's tunable rules, clamped to its bounds.
export function setRules(deskId, changes) {
  const desk = deskOf(deskId);
  const allowed = [...Object.keys(desk.bounds), 'stake_pct'];
  const bad = Object.keys(changes || {}).filter(k => !allowed.includes(k));
  if (!changes || !Object.keys(changes).length || bad.length) throw Object.assign(new Error(`Send { desk, changes } with any of: ${allowed.join(', ')}`), { status: 400 });
  for (const [k, v] of Object.entries(changes)) if (!Number.isFinite(Number(v))) throw Object.assign(new Error(`${k} must be a number`), { status: 400 });
  setGenome(desk, { ...genome(desk), ...Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, Number(v)])) }, `Set by the owner: ${JSON.stringify(changes)}`);
  log('control', `${desk.label} rules changed by the owner: ${JSON.stringify(changes)}`);
}
export function useGenome(which, deskId) {
  const desk = deskOf(deskId);
  if (which !== 'original') throw Object.assign(new Error(`Only a reset to the original ${desk.seed.name} is supported`), { status: 400 });
  setGenome(desk, desk.seed, `Reset to the original ${desk.seed.name} by the owner`);
  const g = genome(desk); g.name = desk.seed.name; setState(keyOf('genome', desk), g);
  log('control', `${desk.label} rules reset to the original ${desk.seed.name}`);
}
const improvers = Object.fromEntries(Object.values(DESKS).map(d => [d.id, { cycle: 0, ...getState(keyOf('improver', d), {}), running: false, phase: null, next: null }]));

export function log(kind, text) {
  db.prepare('INSERT INTO log (ts, kind, text) VALUES (?, ?, ?)').run(Date.now(), kind, text);
  db.prepare('DELETE FROM log WHERE id <= (SELECT max(id) - 1000 FROM log)').run();
  console.log(`[${kind}] ${text}`);
}

// ---------- money

const localDay = ts => new Date(ts).toLocaleDateString('en-CA');
const sumOf = (sql, ...a) => db.prepare(sql).get(...a).v || 0;

// Real money only once the key is set, so paper trades on a desk that isn't live never use up the limits.
function books() {
  const day = localDay(Date.now());
  const paper = kalshi.hasKeys() ? 0 : 1;
  const settled = db.prepare("SELECT pnl, settled_ts FROM trades WHERE status != 'open' AND paper = ?").all(paper);
  return {
    openCost: sumOf("SELECT sum(cost) AS v FROM trades WHERE status = 'open' AND paper = ?", paper),
    realized: settled.reduce((s, t) => s + t.pnl, 0),
    today: settled.filter(t => localDay(t.settled_ts) === day).reduce((s, t) => s + t.pnl, 0),
  };
}

// How much the next trade may cost, or why it may not happen.
function room(L) {
  const b = books();
  const worstToday = b.today - b.openCost; // if every open position lost
  const worstTotal = b.realized - b.openCost;
  if (worstTotal <= -L.total_loss) return { budget: 0, why: `Total loss limit ($${L.total_loss}) reached` };
  if (b.today <= -L.daily_loss) return { budget: 0, why: `Daily loss limit ($${L.daily_loss}) reached; trading resumes tomorrow` };
  const budget = Math.min(
    L.max_trade,
    L.max_open - b.openCost,
    L.bankroll + b.realized - b.openCost,
    L.daily_loss + worstToday,
    L.total_loss + worstTotal,
    live.balance ?? Infinity,
  );
  return budget >= 1 ? { budget } : { budget: 0, why: 'No room under the risk limits until open trades settle' };
}

// ---------- the loop

const live = { balance: null, portfolio: null, balanceAt: 0, error: null };
const vols = {}, volAts = {}; // asset -> volatility, and when it was computed
const thinking = Object.fromEntries(Object.keys(DESKS).map(id => [id, { ts: 0, note: 'Starting up' }]));
const lastTrade = Object.fromEntries(Object.keys(DESKS).map(id => [id, 0]));

const nextClose = (now, period) => Math.floor(now / period) * period + period;
async function settle(now) {
  for (const t of db.prepare("SELECT * FROM trades WHERE status = 'open' AND close_ts < ?").all(now - 30_000)) {
    let m;
    try { m = await kalshi.getMarket(t.ticker); } catch { continue; }
    if (!['yes', 'no'].includes(m.result)) {
      if (now - t.close_ts > 6 * 3600_000 && m.status === 'finalized') {
        db.prepare("UPDATE trades SET status = 'void', payout = cost, pnl = 0, settled_ts = ? WHERE id = ?").run(now, t.id);
        log('settle', `${t.ticker} settled with no result; counted as void`);
      }
      continue;
    }
    const won = m.result === t.outcome;
    const payout = won ? t.count : 0;
    const pnl = payout - t.cost;
    db.prepare('UPDATE trades SET status = ?, payout = ?, pnl = ?, settled_ts = ? WHERE id = ?').run(won ? 'won' : 'lost', payout, pnl, now, t.id);
    log(won ? 'win' : 'loss', `${won ? 'Won' : 'Lost'} ${t.count} ${t.outcome.toUpperCase()} on ${t.ticker}: ${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)}`);
  }
}

async function place(desk, c, budget, g, S, now) {
  const L = limits();
  const stake = Math.min(budget, (L.bankroll + books().realized) * g.stake_pct);
  const count = Math.min(contractsFor(stake, c.v.price), Math.floor((c.v.side === 'yes' ? c.m.askSize : c.m.bidSize) * 0.25));
  if (count < 1) return log('skip', `${c.m.ticker}: size rounds to zero ($${stake.toFixed(2)} stake)`);
  const paper = !deskLive(desk);
  let fill;
  if (paper) fill = { orderId: null, filled: count, price: c.v.price, fee: orderFee(count, c.v.price) };
  else {
    try {
      fill = await kalshi.buy({ ticker: c.m.ticker, outcome: c.v.side, count, yesPrice: c.v.side === 'yes' ? c.m.yesAsk : c.m.yesBid, clientId: crypto.randomUUID() });
    } catch (err) {
      return log('error', `Order failed on ${c.m.ticker}: ${err.message}`);
    }
    if (!fill.filled) return log('skip', `${c.m.ticker}: price moved, nothing filled`);
  }
  const cost = fill.filled * fill.price + fill.fee;
  const reason = `${g.slow ? 'Slow: ' : ''}${c.v.why}`;
  db.prepare(`INSERT INTO trades (ts, ticker, kind, outcome, strike, spot, count, price, fee, cost, p, edge, mode, reason, paper, order_id, close_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(now, c.m.ticker, desk.id, c.v.side, c.m.strike, S, fill.filled, fill.price, fill.fee, cost, c.v.our, c.v.edge, `${g.slow ? 'slow' : 'normal'}:${g.name}`, reason, paper ? 1 : 0, fill.orderId, c.m.close);
  lastTrade[desk.id] = now;
  log('trade', `${desk.label}: ${paper ? 'paper: bought' : 'bought'} ${fill.filled} ${c.v.side.toUpperCase()} ${c.m.ticker} at ${Math.round(fill.price * 100)}¢ ($${cost.toFixed(2)}). ${reason}`);
}

async function tick() {
  const now = Date.now();
  const ctl = control();
  await settle(now).catch(err => log('error', `Settlement check failed: ${err.message}`));
  paperToLive(now);

  if (kalshi.hasKeys() && now - live.balanceAt > 60_000) {
    try { Object.assign(live, await kalshi.balance(), { balanceAt: now, error: null }); } catch (err) { live.error = err.message; live.balanceAt = now; }
    if (live.cash !== undefined) live.balance = live.cash;
    // New deposits land on shard 0; sweep anything over $1 to the crypto shard so it can be traded
    // (moves money only between the owner's own Kalshi shards; POLARIS_SWEEP_SHARDS=off disables it).
    for (const o of process.env.POLARIS_SWEEP_SHARDS === 'off' ? [] : live.others || []) {
      if (o.dollars < 1) continue;
      try { await kalshi.moveCash({ dollars: o.dollars, from: o.shard }); log('system', `Moved $${o.dollars.toFixed(2)} from Kalshi exchange ${o.shard} to the BTC exchange`); }
      catch (err) { log('error', `Could not move $${o.dollars.toFixed(2)} from exchange ${o.shard}: ${err.message}`); }
    }
  }

  const prices = {};
  for (const desk of Object.values(DESKS)) {
    try {
      const a = desk.asset;
      prices[a] ||= await spot(a);
      if (!vols[a] || now - volAts[a] > 60_000) { vols[a] = volatility(await candles(a)); volAts[a] = now; }
      await tickDesk(desk, ctl, prices[a], vols[a], now);
    } catch (err) {
      thinking[desk.id] = { ts: now, note: `Error: ${err.message}` };
      if (now - (tickDesk.lastErr?.[desk.id] || 0) > 300_000) { log('error', `${desk.label}: ${err.message}`); (tickDesk.lastErr ||= {})[desk.id] = now; }
    }
  }
}

async function tickDesk(desk, ctl, px, vol, now) {
  const g = ctl.slow ? slowed(genome(desk)) : genome(desk);
  const close = nextClose(now, desk.period);
  const minutes = (close - now) / 60000;
  const window = desk.period === 900_000 ? 'quarter hour' : 'hour';
  const think = { ts: now, asset: desk.asset, mode: ctl.slow ? 'slow' : 'normal', rules: g.name, price: px.price, kraken: px.kraken, coinbase: px.coinbase, minutes: +minutes.toFixed(1), sigma: vol ? +(vol.sigma * px.price).toFixed(1) : null };
  if (!vol || now - vol.lastT > 3 * 60_000) { thinking[desk.id] = { ...think, note: 'Price history is thin or stale; not trading' }; return; }
  if (Math.abs(px.gap) > px.price * 0.00055) { thinking[desk.id] = { ...think, note: `Kraken and Coinbase are $${Math.abs(px.gap).toFixed(px.price > 10_000 ? 0 : 2)} apart; not trading` }; return; }

  const ms = await kalshi.markets({ series_ticker: desk.series, min_close_ts: close / 1000 - 60, max_close_ts: close / 1000 + 60 });
  const near = ms.filter(m => m.strike && Math.abs(m.strike - px.price) < px.price * 0.015);
  evolve.record(db, now, near);
  if (minutes < g.min_minutes || minutes > g.max_minutes) { thinking[desk.id] = { ...think, note: `${minutes.toFixed(1)} min left in the ${window}, outside the ${g.min_minutes}-${g.max_minutes} min window` }; return; }
  const held = db.prepare("SELECT ticker FROM trades WHERE status = 'open'").all().map(r => r.ticker);
  const event = ms[0]?.event;
  const taken = db.prepare('SELECT count(*) AS n FROM trades WHERE close_ts = ? AND kind = ?').get(close, desk.id).n;
  const judged = near
    .map(m => ({ m, v: judge(g, { S: px.price, sigma: vol.sigma, minutes }, { strike: m.strike, yesBid: m.yesBid, yesAsk: m.yesAsk }) }))
    .sort((x, y) => (y.v.pass - x.v.pass) || ((y.v.edge ?? -9) - (x.v.edge ?? -9)));
  const pick = judged.find(x => x.v.pass && !held.includes(x.m.ticker));

  let note;
  const r = deskLive(desk) || !kalshi.hasKeys() ? room(limits()) : { budget: limits().max_trade }; // a paper desk sizes as if it had room
  if (ctl.status !== 'running') note = pick ? `Paused. Would buy ${pick.v.side.toUpperCase()} ${pick.m.ticker}` : 'Paused';
  else if (!pick) note = judged.length ? `Watching ${judged.length} strike${judged.length > 1 ? 's' : ''}; none clears the ${g.slow ? 'slow-mode ' : ''}rules` : 'No open markets near the price';
  else if (taken >= g.max_trades_per_event) note = `Already ${taken} trade${taken > 1 ? 's' : ''} this ${window} (limit ${g.max_trades_per_event})`;
  else if (!r.budget) note = r.why;
  else if (now - lastTrade[desk.id] < 30_000) note = 'Cooling down after the last trade';
  else { await place(desk, pick, r.budget, g, px.price, now); note = 'Placed a trade'; }
  thinking[desk.id] = {
    ...think, note, event,
    candidates: judged.slice(0, 8).map(({ m, v }) => ({
      ticker: m.ticker, strike: m.strike, yesBid: m.yesBid, yesAsk: m.yesAsk, side: v.side, price: v.price,
      our: v.our !== undefined ? +v.our.toFixed(3) : null, edge: v.edge !== undefined ? +v.edge.toFixed(3) : null, pass: v.pass, why: v.why,
    })),
  };
}

let timer = null;
let busy = false;
export function start() {
  if (timer) return;
  log('system', `Polaris 2 up (${kalshi.hasKeys() ? `Kalshi ${kalshi.ENV} key loaded` : 'no Kalshi key: paper only'}; live desks: ${Object.values(DESKS).filter(deskLive).map(d => d.id).join(', ') || 'none'}), ${control().status}`);
  const run = async () => {
    if (busy) return;
    busy = true;
    try { await tick(); } catch (err) {
      for (const id of Object.keys(thinking)) thinking[id] = { ts: Date.now(), note: `Error: ${err.message}` };
      if (Date.now() - (run.lastErr || 0) > 300_000) { log('error', err.message); run.lastErr = Date.now(); }
    } finally { busy = false; }
  };
  run();
  timer = setInterval(run, TICK_MS);
  if (process.env.POLARIS_EVOLVE !== 'off') evolve.schedule(db, Object.values(DESKS).map(desk => ({
    desk, log, state: improvers[desk.id],
    getGenome: () => genome(desk), suggest: s => suggest({ ...s, desk }),
    save: () => setState(keyOf('improver', desk), { ...improvers[desk.id], running: false, phase: null }),
  })));
}

// ---------- dashboard data

function deskStats(desk) {
  const rows = db.prepare("SELECT status, pnl, paper FROM trades WHERE kind = ? AND status IN ('won', 'lost')").all(desk.id);
  const sum = list => +list.reduce((s, t) => s + t.pnl, 0).toFixed(2);
  const real = rows.filter(t => !t.paper), paper = rows.filter(t => t.paper);
  return { settled: real.length, wins: real.filter(t => t.status === 'won').length, pnl: sum(real), paper: { settled: paper.length, wins: paper.filter(t => t.status === 'won').length, pnl: sum(paper) } };
}

export function status() {
  const L = limits();
  const b = books();
  const trades = db.prepare('SELECT * FROM trades ORDER BY id DESC LIMIT 200').all();
  const settled = db.prepare("SELECT * FROM trades WHERE status IN ('won', 'lost') AND paper = ? ORDER BY settled_ts").all(kalshi.hasKeys() ? 0 : 1);
  let run = 0;
  const curve = settled.map(t => ({ ts: t.settled_ts, pnl: +(run += t.pnl).toFixed(2) }));
  const wins = settled.filter(t => t.status === 'won').length;
  const ctl = control();
  const r = room(L);
  return {
    control: ctl,
    state: ctl.status !== 'running' ? 'paused' : r.budget ? (ctl.slow ? 'slow' : 'running') : 'limited',
    blocked: r.budget ? null : r.why,
    live: kalshi.hasKeys(), env: kalshi.ENV, keyProblem: kalshi.keyProblem(),
    account: kalshi.hasKeys() ? { cash: live.cash ?? null, elsewhere: live.elsewhere ?? 0, portfolio: live.portfolio ?? null, error: live.error } : null,
    pnl: { today: +b.today.toFixed(2), total: +b.realized.toFixed(2), open: +b.openCost.toFixed(2) },
    stats: { trades: trades.length, settled: settled.length, wins, losses: settled.length - wins, winRate: settled.length ? wins / settled.length : null },
    limits: L, bankrollCap: BANKROLL_CAP,
    // The hourly desk at the top level (as before), and every desk in `desks`.
    rules: genome(), slowRules: slowed(genome()), lineage: lineage().slice(0, 10),
    improver: { ...improvers.hourly },
    thinking: thinking.hourly,
    desks: Object.values(DESKS).map(d => ({
      id: d.id, label: d.label, series: d.series, asset: d.asset, quarter: d.period === 900_000, seed: d.seed.name, paperFirst: !!d.paperFirst, rules: genome(d), slowRules: slowed(genome(d)), lineage: lineage(d).slice(0, 10),
      improver: { ...improvers[d.id] }, thinking: thinking[d.id], parents: Object.keys(d.stock),
      live: deskLive(d), stats: deskStats(d),
    })),
    open: trades.filter(t => t.status === 'open'),
    recent: trades.slice(0, 60),
    curve,
    suggestions: suggestions('pending'),
    bounds: Object.fromEntries(Object.values(DESKS).map(d => [d.id, { ...d.bounds, stake_pct: [0.01, d.maxStake, 0.01] }])),
    log: db.prepare('SELECT ts, kind, text FROM log ORDER BY id DESC LIMIT 80').all(),
  };
}
