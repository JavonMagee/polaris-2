// Polaris 2: runs the trading loop 24/7 and serves a small JSON API for your own dashboard.
// Every call except /health needs `Authorization: Bearer $POLARIS_TOKEN`. See README.md for the API.
//   PORT (4900)  HOST (127.0.0.1)  POLARIS_DATA (./data)  POLARIS_TOKEN  POLARIS_CORS_ORIGIN
//   KALSHI_KEY_ID  KALSHI_PRIVATE_KEY_FILE  KALSHI_ENV (demo | prod)  POLARIS_BANKROLL_CAP (200)
//   POLARIS_EVOLVE (on | off)  POLARIS_SWEEP_SHARDS (on | off)
import http from 'node:http';
import crypto from 'node:crypto';
import * as engine from './engine.js';

const PORT = Number(process.env.PORT) || 4900;
const HOST = process.env.HOST || '127.0.0.1';
const TOKEN = process.env.POLARIS_TOKEN || '';
const CORS = process.env.POLARIS_CORS_ORIGIN || '';
if (TOKEN.length < 16) { console.error('POLARIS_TOKEN is not set (use at least 16 random characters)'); process.exit(1); }

const authorized = req => {
  const got = Buffer.from(/^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '');
  const want = Buffer.from(TOKEN);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
};

const send = (res, status, body) => {
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (CORS) Object.assign(headers, { 'access-control-allow-origin': CORS, vary: 'origin' });
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
};

async function readJson(req) {
  let raw = '';
  for await (const c of req) { raw += c; if (raw.length > 100_000) throw Object.assign(new Error('Body too large'), { status: 413 }); }
  try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (req.method === 'OPTIONS' && CORS) {
      res.writeHead(204, { 'access-control-allow-origin': CORS, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, PUT', 'access-control-max-age': '600' });
      return res.end();
    }
    if (p === '/health') return send(res, 200, { ok: true });
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });

    if (p === '/status' && req.method === 'GET') return send(res, 200, engine.status());
    // { action: "start" | "pause" | "slow" }
    if (p === '/control' && req.method === 'POST') { engine.setControl((await readJson(req)).action); return send(res, 200, engine.status()); }
    // Tune a desk's parameters: { desk: "hourly", changes: { edge_bar_c: 7, ... } }
    if (p === '/rules' && req.method === 'PUT') { const b = await readJson(req); engine.setRules(b.desk, b.changes); return send(res, 200, engine.status()); }
    // Reset a desk to its starting rules: { desk: "hourly", which: "original" }
    if (p === '/rules' && req.method === 'POST') { const b = await readJson(req); engine.useGenome(b.which, b.desk); return send(res, 200, engine.status()); }
    // Risk limits: { bankroll, max_trade, max_open, daily_loss, total_loss } (any subset)
    if (p === '/limits' && req.method === 'PUT') { engine.setLimits(await readJson(req)); return send(res, 200, engine.status()); }
    // Paper or live, per desk: { live: true | false }
    let m = /^\/desks\/([a-z0-9]+)\/mode$/.exec(p);
    if (m && req.method === 'POST') { engine.setDeskMode(m[1], (await readJson(req)).live); return send(res, 200, engine.status()); }
    // Suggestions the bot has made. ?status=pending (default) | approved | rejected | superseded | all
    if (p === '/suggestions' && req.method === 'GET') return send(res, 200, engine.suggestions(url.searchParams.get('status') || 'pending'));
    // Approve or reject one: { action: "approve" | "reject" }. Nothing is applied without this call.
    m = /^\/suggestions\/(\d+)$/.exec(p);
    if (m && req.method === 'POST') return send(res, 200, engine.decide(m[1], (await readJson(req)).action));

    send(res, 404, { error: 'Not found' });
  } catch (err) {
    send(res, err.status || 500, { error: err.status ? err.message : 'Server error' });
    if (!err.status) console.error(err);
  }
}).listen(PORT, HOST, () => {
  console.log(`Polaris 2 API on http://${HOST}:${PORT}`);
  engine.start();
});
