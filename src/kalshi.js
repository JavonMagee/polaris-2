// Kalshi Trade API v2: public market data, and signed portfolio/order calls.
// Auth: KALSHI_KEY_ID plus the private key (PEM) in KALSHI_PRIVATE_KEY_FILE. Each request is signed
// over timestamp + METHOD + path (no query) with RSA-PSS SHA-256 (or Ed25519 for Ed25519 keys).
import crypto from 'node:crypto';
import fs from 'node:fs';

const HOSTS = { prod: 'https://api.elections.kalshi.com', demo: 'https://demo-api.kalshi.co' };
// Demo (Kalshi's test exchange, fake money) unless KALSHI_ENV=prod is set on purpose.
export const ENV = process.env.KALSHI_ENV === 'prod' ? 'prod' : 'demo';
const HOST = HOSTS[ENV];
const ROOT = '/trade-api/v2';

let key = null;
let keyError = null;
function loadKey() {
  if (key || keyError) return key;
  const id = process.env.KALSHI_KEY_ID;
  const file = process.env.KALSHI_PRIVATE_KEY_FILE;
  if (!id || !file) { keyError = 'No Kalshi API key set'; return null; }
  try { key = { id, pem: crypto.createPrivateKey(fs.readFileSync(file)) }; } catch (err) { keyError = `Could not read the Kalshi key: ${err.message}`; }
  return key;
}
export const hasKeys = () => !!loadKey();
export const keyProblem = () => (loadKey() ? null : keyError);

export function sign(pem, timestamp, method, path) {
  const msg = Buffer.from(`${timestamp}${method}${path.split('?')[0]}`);
  const sig = pem.asymmetricKeyType === 'ed25519'
    ? crypto.sign(null, msg, pem)
    : crypto.sign('sha256', msg, { key: pem, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST });
  return sig.toString('base64');
}

export class KalshiError extends Error {
  constructor(status, body) { super(`Kalshi ${status}: ${body?.error?.message || body?.message || JSON.stringify(body).slice(0, 200)}`); this.status = status; }
}

async function call(method, path, { body, auth = false, query } = {}) {
  const full = ROOT + path + (query ? `?${new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== ''))}` : '');
  const headers = { accept: 'application/json', 'user-agent': 'polaris2/1.0' };
  if (body) headers['content-type'] = 'application/json';
  if (auth) {
    const k = loadKey();
    if (!k) throw new Error(keyError);
    const ts = String(Date.now());
    Object.assign(headers, { 'KALSHI-ACCESS-KEY': k.id, 'KALSHI-ACCESS-TIMESTAMP': ts, 'KALSHI-ACCESS-SIGNATURE': sign(k.pem, ts, method, ROOT + path) });
  }
  let res = await fetch(HOST + full, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  // Reads retry after a rate limit (the history download shares the limit); orders never retry here.
  for (let i = 1; res.status === 429 && method === 'GET' && i <= 3; i++) {
    await new Promise(r => setTimeout(r, 700 * i));
    if (auth) { const k = loadKey(); const ts = String(Date.now()); Object.assign(headers, { 'KALSHI-ACCESS-TIMESTAMP': ts, 'KALSHI-ACCESS-SIGNATURE': sign(k.pem, ts, method, ROOT + path) }); }
    res = await fetch(HOST + full, { method, headers, signal: AbortSignal.timeout(10000) });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new KalshiError(res.status, data);
  return data;
}

const num = v => (v === undefined || v === null || v === '' ? null : Number(v));

// Normalised market: prices in dollars (0..1), sizes in contracts.
export function market(m) {
  return {
    ticker: m.ticker, event: m.event_ticker, status: m.status, result: m.result || '',
    strike: num(m.floor_strike), strikeType: m.strike_type,
    open: Date.parse(m.open_time), close: Date.parse(m.close_time),
    yesBid: num(m.yes_bid_dollars) ?? 0, yesAsk: num(m.yes_ask_dollars) ?? 1,
    bidSize: num(m.yes_bid_size_fp) ?? 0, askSize: num(m.yes_ask_size_fp) ?? 0,
    volume: num(m.volume_fp) ?? 0,
  };
}

export async function markets(query) {
  const out = [];
  let cursor = '';
  for (let i = 0; i < 5; i++) {
    const d = await call('GET', '/markets', { query: { limit: 1000, status: 'open', ...query, cursor } });
    out.push(...(d.markets || []).map(market));
    cursor = d.cursor || '';
    if (!cursor) break;
  }
  return out;
}

export const getMarket = async ticker => market((await call('GET', `/markets/${encodeURIComponent(ticker)}`)).market);

// Kalshi splits cash across exchange shards and an order can only spend cash on its market's shard
// (KXBTCD is on index 2), so `cash` is that shard's balance; `total` is the whole account.
export const BTC_SHARD = 2;
export async function balance() {
  const d = await call('GET', '/portfolio/balance', { auth: true });
  const shard = d.balance_breakdown?.find(b => b.exchange_index === BTC_SHARD);
  const total = d.balance / 100;
  const others = (d.balance_breakdown || []).filter(b => b.exchange_index !== BTC_SHARD && Number(b.balance) > 0).map(b => ({ shard: b.exchange_index, dollars: Number(b.balance) }));
  return { cash: shard ? Number(shard.balance) : total, total, elsewhere: shard ? +(total - Number(shard.balance)).toFixed(2) : 0, others, portfolio: (d.portfolio_value ?? 0) / 100 };
}

// Move cash between shards of the same account (amounts go to Kalshi in centicents). Asynchronous on
// Kalshi's side: the money shows up on the next balance read.
export async function moveCash({ dollars, from, to = BTC_SHARD }) {
  const d = await call('POST', '/portfolio/intra_exchange_instance_transfer', { auth: true, body: {
    source: 'event_contract', destination: 'event_contract', amount: Math.floor(dollars * 10000),
    source_exchange_shard: from, destination_exchange_shard: to, client_transfer_id: crypto.randomUUID(),
  } });
  return d.transfer_id;
}

export async function positions() {
  const d = await call('GET', '/portfolio/positions', { auth: true, query: { limit: 200 } });
  return d.market_positions || [];
}

// Buy YES (side "bid" at the YES price) or NO (side "ask": sell YES at `yesPrice`, which costs
// 1 - yesPrice per NO contract). Immediate-or-cancel, so nothing is ever left resting.
export async function buy({ ticker, outcome, count, yesPrice, clientId }) {
  const d = await call('POST', '/portfolio/events/orders', {
    auth: true,
    body: {
      ticker, client_order_id: clientId, side: outcome === 'yes' ? 'bid' : 'ask',
      count: count.toFixed(2), price: yesPrice.toFixed(4),
      time_in_force: 'immediate_or_cancel', self_trade_prevention_type: 'taker_at_cross',
    },
  });
  const filled = Number(d.fill_count) || 0;
  const avgYes = num(d.average_fill_price) ?? yesPrice;
  return {
    orderId: d.order_id, filled,
    price: outcome === 'yes' ? avgYes : 1 - avgYes,
    fee: (num(d.average_fee_paid) ?? 0) * filled,
  };
}
