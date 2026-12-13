// Polaris #2's entry rules from the BTC Team Dashboard (and the 15-minute desk's), used by both the live loop and the
// replays that self-improvement runs, so what is tested is exactly what trades.
//
//   our_p  = P(BTC >= strike at close) = Phi( ln(S/K) / (sigma_min * vol_mult * sqrt(minutes)) )
//   adj    = our odds for the side - haircut_pts / 100
//   edge   = adj - price - fee per contract (Kalshi fee 0.07 x p x (1-p), rounded up to the cent)
//   cushion: BTC must sit at least cushion_sigma expected moves on our side of the strike
//   trade when minutes left and price are inside the window and edge >= edge_bar_c cents.
// Positions are held to settlement (Polaris #2 runs with exits off).
import { phi } from './model.js';

// Polaris #2 exactly as the dashboard runs it (stake 100 of a 1,000 bankroll = 10%).
export const POLARIS_2 = {
  edge_bar_c: 6, haircut_pts: 3, cushion_sigma: 0.5, vol_mult: 1.2,
  min_minutes: 2, max_minutes: 20, min_price: 0.35, max_price: 0.79,
  stake_pct: 0.10, max_trades_per_event: 2,
};

// Slow down: only near-certain trades. Applied on top of whichever rules are live.
export function slowed(g) {
  return {
    ...g, slow: true, min_adj: 0.9, cushion_sigma: Math.max(g.cushion_sigma, 1.5),
    min_price: Math.max(g.min_price, 0.7), max_price: 0.95, edge_bar_c: Math.max(3, Math.min(g.edge_bar_c, 4)),
    max_trades_per_event: 1, stake_pct: g.stake_pct / 2, max_minutes: Math.min(g.max_minutes, 20),
  };
}

// The range self-improvement may move each rule within. Risk limits are not here and never change.
export const BOUNDS = {
  edge_bar_c: [2, 20, 1], haircut_pts: [0, 15, 1], cushion_sigma: [0, 3, 0.25], vol_mult: [0.8, 2, 0.1],
  min_minutes: [1, 30, 1], max_minutes: [5, 55, 5], min_price: [0.2, 0.8, 0.05], max_price: [0.5, 0.95, 0.02],
  max_trades_per_event: [1, 3, 1],
};
// 15-minute markets: windows in minutes of a quarter hour, and the dashboard's 15-min bots run edge bars down to 0.
const BOUNDS_15 = { ...BOUNDS, edge_bar_c: [0, 20, 1], min_minutes: [1, 10, 1], max_minutes: [3, 14, 1], max_trades_per_event: [1, 2, 1] };

// The 15-minute desk starts on m15_value, the dashboard's best 15-min bot (+$180 over 208 paper
// trades), with a smaller stake than the hourly desk because it trades several times as often.
export const M15_VALUE = {
  edge_bar_c: 3, haircut_pts: 3, cushion_sigma: 0, vol_mult: 1,
  min_minutes: 2, max_minutes: 12, min_price: 0.35, max_price: 0.8,
  stake_pct: 0.05, max_trades_per_event: 1,
};

// Each desk is one Kalshi series with its own live rules, lineage and breeding stock: the entry
// rules of the dashboard bots that made money on that market (their exits and councils don't come over).
export const DESKS = {
  hourly: {
    id: 'hourly', label: 'Hourly', asset: 'BTC', series: 'KXBTCD', period: 3600_000, cadence: 'hourly', prefix: 'Polaris 2',
    seed: { ...POLARIS_2, name: 'Polaris #2' }, bounds: BOUNDS, maxStake: 0.10,
    stock: {
      'Polaris #5/#6': { ...POLARIS_2, min_price: 0.4 },
      'Polaris #7': { ...POLARIS_2, haircut_pts: 0, max_minutes: 30, min_price: 0.4 },
      'Polaris #9': { ...POLARIS_2, haircut_pts: 2, vol_mult: 1.05, min_minutes: 4, max_minutes: 30, min_price: 0.4 },
      'Polaris #10': { ...POLARIS_2, haircut_pts: 0, vol_mult: 1.35, max_minutes: 30, min_price: 0.4 },
      'Vega': { ...POLARIS_2, edge_bar_c: 2, max_minutes: 30, min_price: 0.4, max_trades_per_event: 3 },
      'Rules (original)': { ...POLARIS_2, edge_bar_c: 5, haircut_pts: 15, cushion_sigma: 1, vol_mult: 1, min_minutes: 5, min_price: 0.6, max_trades_per_event: 1 },
    },
  },
  m15: {
    id: 'm15', label: '15-min', asset: 'BTC', series: 'KXBTC15M', period: 900_000, cadence: 'fifteen_min', single: true, prefix: 'Polaris 15',
    seed: { ...M15_VALUE, name: 'm15 value' }, bounds: BOUNDS_15, maxStake: 0.05,
    stock: {
      'm15 value': M15_VALUE,
      'm15 value v2 / Polaris #12': { ...M15_VALUE, edge_bar_c: 0, min_price: 0.7, max_price: 0.85, max_minutes: 14 },
      'Polaris #2 (hourly)': { ...M15_VALUE, edge_bar_c: 6, cushion_sigma: 0.5, vol_mult: 1.2, max_minutes: 12, max_price: 0.79 },
    },
  },
};

// ETH desks: the same two kinds of market on Ethereum, starting from the BTC desks'
// original rules and bred the same way. They paper trade until their own paper record earns real
// money: see PAPER_TO_LIVE (which only creates a suggestion; the owner decides).
DESKS.eth = {
  ...DESKS.hourly, id: 'eth', label: 'ETH hourly', asset: 'ETH', series: 'KXETHD', prefix: 'Polaris ETH', paperFirst: true,
  seed: { ...POLARIS_2, name: 'Polaris #2 (ETH)' },
};
DESKS.eth15 = {
  ...DESKS.m15, id: 'eth15', label: 'ETH 15-min', asset: 'ETH', series: 'KXETH15M', prefix: 'Polaris ETH 15', paperFirst: true,
  seed: { ...M15_VALUE, name: 'm15 value (ETH)' },
};
// When a paper desk's own record shows at least a week and 30 settled trades, a profit overall and
// a profit on its last 15, the bot suggests turning it live. It never goes live by itself.
export const PAPER_TO_LIVE = { days: 7, trades: 30, last: 15 };

export function clampGenome(g, desk = DESKS.hourly) {
  const out = { ...g };
  const B = desk.bounds;
  for (const [k, [lo, hi]] of Object.entries(B)) out[k] = +Math.min(hi, Math.max(lo, Number(out[k]))).toFixed(4);
  if (out.min_minutes >= out.max_minutes) out.max_minutes = Math.min(B.max_minutes[1], out.min_minutes + B.max_minutes[2]);
  if (out.min_minutes >= out.max_minutes) out.min_minutes = Math.max(B.min_minutes[0], out.max_minutes - 1);
  if (out.min_price >= out.max_price - 0.05) out.min_price = +(out.max_price - 0.1).toFixed(2);
  out.stake_pct = Math.min(desk.maxStake, Math.max(0.01, Number(out.stake_pct) || desk.maxStake));
  return out;
}

export const feeCents = p => Math.ceil(0.07 * p * (1 - p) * 100 - 1e-9) / 100;
export const orderFee = (count, p) => Math.ceil(0.07 * count * p * (1 - p) * 100 - 1e-9) / 100;

// One market at one moment. q = { strike, yesBid, yesAsk }, all prices in dollars.
export function judge(g, { S, sigma, minutes }, q) {
  if (minutes < g.min_minutes || minutes > g.max_minutes) return { pass: false, why: `${minutes.toFixed(1)} min left, outside the ${g.min_minutes}-${g.max_minutes} min window` };
  const sd = sigma * g.vol_mult * Math.sqrt(Math.max(minutes, 0.1));
  const ourP = phi(Math.log(S / q.strike) / sd);
  const move = sd * S; // one expected move, in dollars
  const sides = [];
  if (q.yesAsk > 0 && q.yesAsk < 1) sides.push({ side: 'yes', price: q.yesAsk, our: ourP, cushion: S - q.strike });
  if (q.yesBid > 0 && q.yesBid < 1) sides.push({ side: 'no', price: +(1 - q.yesBid).toFixed(4), our: 1 - ourP, cushion: q.strike - S });
  let best = null;
  for (const s of sides) {
    s.adj = s.our - g.haircut_pts / 100;
    s.fee = feeCents(s.price);
    s.edge = s.adj - s.price - s.fee;
    s.need = g.cushion_sigma * move;
    if (!best || s.edge > best.edge) best = s;
  }
  if (!best) return { pass: false, why: 'No prices on the book' };
  const out = { ...best, ourP, strike: q.strike };
  if (best.price < g.min_price || best.price > g.max_price) return { ...out, pass: false, why: `Price ${Math.round(best.price * 100)}¢ outside ${Math.round(g.min_price * 100)}-${Math.round(g.max_price * 100)}¢` };
  if (best.cushion < best.need) return { ...out, pass: false, why: `Cushion $${best.cushion.toFixed(0)} short of $${best.need.toFixed(0)}` };
  if (g.min_adj && best.adj < g.min_adj) return { ...out, pass: false, why: `Not sure-fire: ${Math.round(best.adj * 100)}% after haircut` };
  if (best.edge * 100 < g.edge_bar_c) return { ...out, pass: false, why: `Edge ${(best.edge * 100).toFixed(1)}¢ under the ${g.edge_bar_c}¢ bar` };
  return { ...out, pass: true, why: `Our odds ${Math.round(best.our * 100)}% (${Math.round(best.adj * 100)}% after haircut) vs ${Math.round(best.price * 100)}¢: edge ${(best.edge * 100).toFixed(1)}¢` };
}

// Contracts for a stake: as many as the money covers, fee included.
export function contractsFor(stake, price) {
  let n = Math.floor(stake / (price + feeCents(price)));
  while (n > 0 && n * price + orderFee(n, price) > stake) n--;
  return n;
}

// EWMA volatility of 1-minute log returns, 30-minute half-life, for every minute of a close series.
export function sigmaSeries(closes) {
  const lambda = Math.pow(0.5, 1 / 30);
  const out = new Array(closes.length).fill(null);
  let v = null;
  for (let i = 1; i < closes.length; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    v = v === null ? r * r : lambda * v + (1 - lambda) * r * r;
    if (i >= 60) out[i] = Math.sqrt(v);
  }
  return out;
}
