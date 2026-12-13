// Prices and the probability model, following the BTC desk's Quant method:
// two models on Kraken 1-minute candles (normal with no drift, and empirical returns rescaled to
// current volatility), averaged. Settlement is the average of CF Benchmarks' BRTI over the final
// 60 seconds, so live price is the mean of Kraken and Coinbase, and both must agree. ETH works the
// same way (CF Benchmarks' ETH index).

const get = async url => {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'polaris2/1.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
};

const PAIRS = { BTC: { kraken: 'XBTUSD', coinbase: 'BTC-USD' }, ETH: { kraken: 'ETHUSD', coinbase: 'ETH-USD' } };

export async function spot(asset = 'BTC') {
  const P = PAIRS[asset];
  const [k, c] = await Promise.all([
    get(`https://api.kraken.com/0/public/Ticker?pair=${P.kraken}`).then(d => Number(Object.values(d.result)[0].c[0])),
    get(`https://api.exchange.coinbase.com/products/${P.coinbase}/ticker`).then(d => Number(d.price)),
  ]);
  if (!(k > 0) || !(c > 0)) throw new Error(`Bad ${asset} price from Kraken or Coinbase`);
  return { kraken: k, coinbase: c, price: (k + c) / 2, gap: k - c };
}

// Complete 1-minute closes, oldest first (the last Kraken row is still forming and is dropped).
export async function candles(asset = 'BTC') {
  const d = await get(`https://api.kraken.com/0/public/OHLC?pair=${PAIRS[asset].kraken}&interval=1`);
  const rows = Object.values(d.result).find(Array.isArray) || [];
  return rows.slice(0, -1).map(r => ({ t: r[0] * 1000, close: Number(r[4]) }));
}

const std = xs => {
  const m = xs.reduce((s, x) => s + x, 0) / xs.length;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, xs.length - 1));
};

// Standard normal CDF (Abramowitz-Stegun 7.1.26, error < 1.5e-7).
export function phi(z) {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

export function volatility(closes) {
  const r = [];
  for (let i = 1; i < closes.length; i++) r.push(Math.log(closes[i].close / closes[i - 1].close));
  if (r.length < 120) return null;
  const s60 = std(r.slice(-60));
  const s240 = std(r.slice(-240));
  const lambda = Math.pow(0.5, 1 / 30); // 30-minute half-life
  let v = r.slice(0, 30).reduce((s, x) => s + x * x, 0) / 30;
  for (const x of r.slice(30)) v = lambda * v + (1 - lambda) * x * x;
  const ewma = Math.sqrt(v);
  const all = [s60, s240, ewma];
  return { returns: r, sigma: ewma, low: Math.min(...all), high: Math.max(...all), full: std(r), lastT: closes.at(-1).t };
}

// P(price at expiry >= strike) for spot S, strike K, `minutes` to go.
export function probability(S, K, minutes, vol) {
  const teff = Math.max(minutes - 0.67, 0.1);
  const modelA = sigma => phi(Math.log(S / K) / (sigma * Math.sqrt(teff)));
  const a = modelA(vol.sigma);
  const n = Math.max(1, Math.round(minutes));
  const r = vol.returns;
  const scale = vol.full > 0 ? vol.sigma / vol.full : 1;
  let hits = 0, total = 0, sum = 0;
  for (let i = 0; i < n && i < r.length; i++) sum += r[i];
  for (let i = n; i <= r.length; i++) {
    total++;
    if (S * Math.exp(sum * scale) >= K) hits++;
    if (i < r.length) sum += r[i] - r[i - n];
  }
  const b = total ? hits / total : a;
  const lo = modelA(vol.high), hi = modelA(vol.low);
  return { p: (a + b) / 2, a, b, low: Math.min(lo, hi, a, b), high: Math.max(lo, hi, a, b) };
}

// Kalshi taker fee per contract at price c (dollars): 0.07 x c x (1 - c).
export const fee = c => 0.07 * c * (1 - c);
