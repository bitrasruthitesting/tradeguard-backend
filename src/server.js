require('dotenv').config();
const express = require('express');
const cors = require('cors');
const sahi = require('./sahi');
const scripMaster = require('./scripMaster');
const guardian = require('./guardian');

const app = express();
const allowedOrigins = (process.env.CLIENT_ORIGIN || 'http://localhost:5173,https://meteoric-forestgreen-cassowary-34.hostingersite.com')
  .split(',')
  .map(value => {
    try { return new URL(value.trim()).origin; } catch { return null; }
  })
  .filter(Boolean);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({ limit: '32kb' }));
const config = {
  maxDailyLossInr: Number(process.env.MAX_DAILY_LOSS_INR || 1000),
  maxTradeRiskInr: Number(process.env.MAX_TRADE_RISK_INR || 500),
  maxLotsNifty: Number(process.env.MAX_LOTS_NIFTY || 1),
  maxLotsGold: Number(process.env.MAX_LOTS_GOLD || 1),
  lotSizes: (() => { try { return JSON.parse(process.env.LOT_SIZE_MAP_JSON || '{}'); } catch { return {}; } })()
};
const cache = { positions: [], orders: [], quotes: {}, multipliers: {}, times: { positions: 0, orders: 0, quotes: 0 }, errors: {}, polling: false };

async function refreshPositions() {
  cache.positions = await sahi.positions();
  const result = await scripMaster.forPositions(cache.positions);
  cache.multipliers = result.multipliers;
  cache.errors.scripMaster = result.error;
}
async function refreshOrders() { cache.orders = await sahi.orders(); }
async function refreshQuotes() {
  const ids = [...new Set(cache.positions.filter(p => Number(p.net_qty)).map(p => Number(p.instrument_id)).filter(Number.isInteger))];
  cache.quotes = { ...cache.quotes, ...await sahi.quotes(ids) };
}
async function poll() {
  if (!sahi.configured() || cache.polling) return;
  cache.polling = true;
  try {
    const now = Date.now();
    const jobs = [
      ['positions', Number(process.env.POLL_POSITIONS_MS || 5000), refreshPositions],
      ['orders', Number(process.env.POLL_ORDERS_MS || 3000), refreshOrders],
      ['quotes', Number(process.env.POLL_QUOTES_MS || 1200), refreshQuotes]
    ];
    for (const [name, interval, job] of jobs) {
      if (now - cache.times[name] < interval) continue;
      cache.times[name] = now;
      try { await job(); cache.errors[name] = null; }
      catch (error) { cache.errors[name] = error.message; }
    }
  }
  finally { cache.polling = false; }
}
setInterval(poll, 500);

function snapshot() {
  const staleMs = Number(process.env.STALE_DATA_MS || 10000);
  const relevantTimes = [cache.times.positions, cache.times.orders, ...(cache.positions.some(p => Number(p.net_qty)) ? [cache.times.quotes] : [])];
  const stale = relevantTimes.some(t => !t || Date.now() - t > staleMs);
  const error = Object.entries(cache.errors).filter(([, value]) => value).map(([name, value]) => `${name}: ${value}`).join(' · ') || null;
  const status = { connected: Boolean(relevantTimes.every(Boolean) && !error), configured: sahi.configured(), fetchedAt: Math.min(...relevantTimes.filter(Boolean)) || null, errors: cache.errors, error, stale };
  const result = guardian.evaluate({ positions: cache.positions, orders: cache.orders, quotes: cache.quotes, multipliers: cache.multipliers, status, config });
  return { status, config, orders: cache.orders, ...result };
}
app.get('/api/health', (_req, res) => res.json({ ok: true, mode: 'read-only' }));
app.get('/api/dashboard', async (_req, res) => { await poll(); res.json(snapshot()); });
app.get('/api/orders', async (_req, res) => { await poll(); res.json({ orders: cache.orders, status: snapshot().status }); });
app.get('/api/engines', (_req, res) => res.json([
  { name: 'Position and risk', state: cache.times.positions ? 'active' : 'waiting' },
  { name: 'Premium and liquidity', state: cache.times.quotes ? 'active' : 'waiting' },
  { name: 'Options, IV and Greeks', state: 'limited', note: 'Scrip and underlying mapping needed for option-chain enrichment.' },
  { name: 'OI and market structure', state: 'limited', note: 'Price, OI and depth fields are read when supplied by SAHI quotes.' },
  { name: 'Emotion and discipline', state: cache.times.positions ? 'limited' : 'waiting', note: 'Daily loss is monitored automatically; FOMO and revenge reminders use manual check-ins.' },
  { name: 'Order execution', state: 'read-only', note: 'Orders are observed; no writes are enabled.' },
  { name: 'One-lot rule', state: Object.keys(config.lotSizes).length ? 'active' : 'needs-setup', note: 'Provide current scrip-master units per lot for each tracked symbol.' }
]));
app.put('/api/protections/:key', async (req, res) => {
  await poll();
  try { res.json({ protection: guardian.saveProtection(decodeURIComponent(req.params.key), req.body, cache.positions) }); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.post('/api/alerts/:id/acknowledge', (req, res) => {
  const alert = guardian.acknowledge(req.params.id);
  alert ? res.json({ alert }) : res.status(404).json({ error: 'Alert not found.' });
});
app.post('/api/discipline/event', (req, res) => {
  const messages = {
    loss: ['Your loss is part of trading. Do not recover it immediately.', 'EMOTIONAL'],
    fomo: ['Missing a trade is not losing money. Wait for your next planned setup.', 'EMOTIONAL'],
    reversal: ['Your stop is your decision boundary. Do not negotiate with the market.', 'EMOTIONAL'],
    profit: ["Don't interfere with a healthy trend. Keep to your trailing plan.", 'PROFIT']
  };
  const entry = messages[req.body?.type];
  if (!entry) return res.status(400).json({ error: 'Use loss, fomo, reversal, or profit.' });
  guardian.pushAlert({ type: entry[1], priority: 'P1', title: 'Discipline reminder', message: entry[0], action: 'Pause and follow your written trading rules.' });
  res.json({ ok: true });
});

const port = Number(process.env.PORT || 4000);
const host = process.env.HOST || '127.0.0.1';
app.listen(port, host, () => console.log(`SAHI Trade Guardian API listening on http://${host}:${port}`));
