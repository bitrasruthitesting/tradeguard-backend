require('dotenv').config();
// SAHI is the only broker integration for NIFTY and GOLDM. Polling/live workers
// start only when the VPS explicitly sets SAHI_POLLING_ENABLED=true.
const express = require('express');
const cors = require('cors');
const sahi = require('./sahi');
const scripMaster = require('./scripMaster');
const guardian = require('./guardian');
const paperTrading = require('./paperTrading');
const backtestRunner = require('./backtestRunner');
const giftNiftyCandles = require('./giftNiftyCandles');
const giftNiftyLive = require('./giftNiftyLive');
const tradeRisk = require('./tradeRisk');
const liveNifty = require('./liveNifty');
const mongoStore = require('./mongoStore');
const niftyOrderLedger = require('./niftyOrderLedger');
const livePlanHistory = require('./livePlanHistory');
const appAuth = require('./appAuth');
const sahiPollingEnabled = () => String(process.env.SAHI_POLLING_ENABLED || '').toLowerCase() === 'true';
const anyLivePlanArmed = () => liveNifty.status().armed;
function niftyOrderWindowOpen(at = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(at)).map(part => [part.type, part.value]));
  if (['Sat', 'Sun'].includes(parts.weekday)) return false;
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return minute >= 9 * 60 + 15 && minute < 15 * 60 + 30;
}
function sahiOrderWindowOpen(at = Date.now()) {
  return niftyOrderWindowOpen(at) || goldmMonitorSessionOpen(at);
}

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
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Paper-Archive-Key', 'X-Live-Order-Key', 'X-App-Data-Key', 'X-App-CSRF'],
  exposedHeaders: ['Retry-After'],
  credentials: true
}));
app.use(express.json({ limit: '2mb' }));
const config = {
  maxDailyLossInr: Number(process.env.MAX_DAILY_LOSS_INR || 2000),
  maxTradeRiskNiftyInr: tradeRisk.marketRiskLimits().NIFTY,
  maxTradeRiskGoldmInr: tradeRisk.marketRiskLimits().GOLDM,
  maxLotsNifty: Number(process.env.MAX_LOTS_NIFTY || 1),
  maxLotsGold: Number(process.env.MAX_LOTS_GOLD || 1),
  lotSizes: (() => { try { return JSON.parse(process.env.LOT_SIZE_MAP_JSON || '{}'); } catch { return {}; } })()
};
const cache = { positions: [], orders: [], quotes: {}, multipliers: {}, times: { positions: 0, orders: 0, quotes: 0 }, attempted: { positions: 0, orders: 0, quotes: 0 }, errors: {}, polling: false };
let paperBacktestBusy = false;
const GOLDM_SAHI_MONITOR_KEY = 'sahi-goldm-live-monitor';
const goldmSahiMonitor = { active: false, input: null, startedAt: null, startedDate: null, lastAttemptAt: null, lastSuccessAt: null, snapshot: null, error: null, timer: null, inFlight: false };
function goldmMonitorSessionOpen(at = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at)).map(part => [part.type, part.value]));
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return !['Sat', 'Sun'].includes(parts.weekday) && minute >= 9 * 60 && minute < 23 * 60 + 20;
}
function goldmMonitorStatus() {
  const readPause = sahi.readPauseStatus();
  const paused = Boolean(readPause.manualPaused || readPause.cooldownActive);
  const lastSuccessAt = goldmSahiMonitor.lastSuccessAt;
  const stale = goldmSahiMonitor.active && goldmMonitorSessionOpen() && !paused && !goldmSahiMonitor.error && Date.now() - (lastSuccessAt || goldmSahiMonitor.startedAt || Date.now()) > 90_000;
  return { active: goldmSahiMonitor.active, state: !goldmSahiMonitor.active ? 'STOPPED' : paused ? 'PAUSED' : !goldmMonitorSessionOpen() ? 'OUTSIDE_SESSION' : goldmSahiMonitor.error ? 'ERROR' : stale ? 'STALE' : 'MONITORING', pollIntervalMs: Math.max(30000, Number(process.env.SAHI_GOLDM_MONITOR_INTERVAL_MS || 30000)), input: goldmSahiMonitor.input, startedAt: goldmSahiMonitor.startedAt, lastAttemptAt: goldmSahiMonitor.lastAttemptAt, lastSuccessAt, error: goldmSahiMonitor.error, snapshot: goldmSahiMonitor.snapshot, readPause };
}

async function refreshPositions() {
  cache.positions = await sahi.positions();
  const result = await scripMaster.forPositions(cache.positions);
  cache.multipliers = result.multipliers;
  cache.errors.scripMaster = result.error;
}
async function refreshOrders() {
  cache.orders = await sahi.orders();
  try {
    const records = cache.orders.map(order => niftyOrderLedger.normalizeOrder(order)).filter(Boolean);
    const changed = await mongoStore.saveNiftyOrderRecords(records);
    if (changed) {
      for (const date of new Set(records.map(item => item.date))) {
        const dayOrders = await mongoStore.getSahiOrderRecords(date, date);
        const { matches } = niftyOrderLedger.summarize(dayOrders);
        await mongoStore.saveNiftyOrderRealizedPnl(dayOrders, matches);
      }
    }
    cache.niftyLedgerSaveError = null;
  } catch (error) {
    cache.niftyLedgerSaveError = error.message;
    console.error(`Could not persist the SAHI order snapshot: ${error.message}`);
  }
}
async function refreshOrdersForStatistics() {
  const now = Date.now();
  if (!sahi.configured() || cache.polling || now - (cache.attempted.orders || 0) < 15000) return;
  const readPause = sahi.readPauseStatus();
  if (readPause.manualPaused || readPause.cooldownActive) return;
  // Statistics can be opened outside the live trading window. Refresh just
  // the read-only, current-day order book here; the normal poller is session
  // gated. The shared SAHI read queue still enforces the endpoint rate limit.
  cache.polling = true;
  cache.attempted.orders = now;
  try {
    await refreshOrders();
    cache.times.orders = Date.now();
    cache.errors.orders = null;
  } catch (error) {
    cache.errors.orders = error.message;
  } finally {
    cache.polling = false;
  }
}
async function refreshQuotes() {
  const ids = [...new Set(cache.positions.filter(p => Number(p.net_qty)).map(p => Number(p.instrument_id)).filter(Number.isInteger))];
  cache.quotes = { ...cache.quotes, ...await sahi.quotes(ids) };
}
async function poll() {
  const readPause = sahi.readPauseStatus();
  if (!sahiPollingEnabled() || !sahiOrderWindowOpen() || !sahi.configured() || cache.polling || readPause.manualPaused || readPause.cooldownActive) return;
  cache.polling = true;
  try {
    const now = Date.now();
    const jobs = [
      // SAHI allows 10,000 reads per day for each of these endpoints. Clamp
      // shorter VPS settings so an always-on process cannot exhaust that quota.
      ['positions', Math.max(15000, Number(process.env.POLL_POSITIONS_MS || 15000)), refreshPositions],
      ['orders', Math.max(15000, Number(process.env.POLL_ORDERS_MS || 15000)), refreshOrders],
      ['quotes', Math.max(15000, Number(process.env.POLL_QUOTES_MS || 15000)), refreshQuotes]
    ];
    for (const [name, interval, job] of jobs) {
      if (now - cache.attempted[name] < interval) continue;
      cache.attempted[name] = now;
      try { await job(); cache.times[name] = Date.now(); cache.errors[name] = null; }
      catch (error) { cache.errors[name] = error.message; }
    }
  }
  finally { cache.polling = false; }
}
// Dashboard routes refresh snapshots on demand. The live NIFTY worker has its
// own schedule, so an idle VPS should not spend the account's daily read quota.

function snapshot() {
  const staleMs = Number(process.env.STALE_DATA_MS || 10000);
  const relevantTimes = [cache.times.positions, cache.times.orders, ...(cache.positions.some(p => Number(p.net_qty)) ? [cache.times.quotes] : [])];
  const stale = relevantTimes.some(t => !t || Date.now() - t > staleMs);
  const error = Object.entries(cache.errors).filter(([, value]) => value).map(([name, value]) => `${name}: ${value}`).join(' · ') || null;
  const status = { connected: Boolean(relevantTimes.every(Boolean) && !error), configured: sahi.configured(), fetchedAt: Math.min(...relevantTimes.filter(Boolean)) || null, errors: cache.errors, error, stale };
  const result = guardian.evaluate({ positions: cache.positions, orders: cache.orders, quotes: cache.quotes, multipliers: cache.multipliers, status, config });
  return { status, config, orders: cache.orders, readPause: { ...sahi.readPauseStatus(), livePlanArmed: anyLivePlanArmed() }, ...result };
}
app.get('/api/health', (_req, res) => {
  const readPause = { ...sahi.readPauseStatus(), livePlanArmed: anyLivePlanArmed() };

  if (readPause.retryAfterSeconds) res.set('Retry-After', String(readPause.retryAfterSeconds));
  res.json({ ok: true, mode: 'SAHI NIFTY and GOLDM', storage: mongoStore.status(), sahiPollingEnabled: sahiPollingEnabled(), sahiPaused: Boolean(readPause.manualPaused || readPause.cooldownActive || liveNifty.status().plan?.paused), niftySahiLiveOrdersEnabled: liveNifty.status().enabled, manualSahiOrderSyncAvailable: typeof liveNifty.startManualOrderTracking === 'function' && typeof liveNifty.stopManualOrderTracking === 'function', goldmSahiMonitor: goldmMonitorStatus(), readPause });
});
app.get('/api/gift-nifty/live', (_req, res) => res.json(giftNiftyLive.status()));
const loginAttempts = new Map();
app.get('/api/auth/session', (req, res) => {
  const configured = Boolean(process.env.APP_OWNER_PASSWORD && (process.env.APP_SESSION_SECRET || process.env.DATABASE_ACCESS_KEY || process.env.APP_DATA_KEY));
  if (!configured) return res.status(503).json({ authenticated: false, configured: false, error: 'Private owner sign-in is not configured on the backend.' });
  const session = appAuth.sessionFromRequest(req);
  if (!session) return res.json({ authenticated: false, configured: true });
  res.json({ authenticated: true, configured: true, csrfToken: session.csrf, expiresAt: session.exp });
});
app.post('/api/auth/login', (req, res) => {
  const configured = Boolean(process.env.APP_OWNER_PASSWORD && (process.env.APP_SESSION_SECRET || process.env.DATABASE_ACCESS_KEY || process.env.APP_DATA_KEY));
  if (!configured) return res.status(503).json({ error: 'Private owner sign-in is not configured. Set APP_OWNER_PASSWORD and APP_SESSION_SECRET on the backend.' });
  const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
  const now = Date.now();
  const recent = (loginAttempts.get(ip) || []).filter(timestamp => now - timestamp < 15 * 60 * 1000);
  if (recent.length >= 10) return res.status(429).json({ error: 'Too many sign-in attempts. Wait 15 minutes and try again.' });
  if (!appAuth.safeEqual(process.env.APP_OWNER_PASSWORD, req.body?.password)) {
    recent.push(now); loginAttempts.set(ip, recent);
    return res.status(401).json({ error: 'Password is incorrect.' });
  }
  loginAttempts.delete(ip);
  try {
    const session = appAuth.issueSession();
    appAuth.setCookie(res, session.token, session.maxAge);
    res.json({ authenticated: true, csrfToken: session.csrf, expiresAt: Date.now() + session.maxAge * 1000 });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.post('/api/auth/logout', appAuth.requireOwnerSession, (req, res) => {
  appAuth.clearCookie(res);
  res.json({ ok: true });
});
app.use('/api/storage', appAuth.requireOwnerSession, (req, res, next) => {
  next();
});
app.get('/api/storage/status', (_req, res) => res.json(mongoStore.status()));
app.get('/api/storage/inputs', async (req, res) => {
  try {
    const scope = String(req.query.scope || ''); const market = String(req.query.market || '').toUpperCase(); const date = String(req.query.date || '');
      if (!['paper', 'live'].includes(scope) || !['NIFTY', 'GOLDM'].includes(market)) return res.status(400).json({ error: 'Use a supported paper/live scope and market NIFTY/GOLDM.' });
    const input = await mongoStore.getInput(scope, market, date);
    res.json({ scope, market, date, input });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.put('/api/storage/inputs', async (req, res) => {
  try {
    const scope = String(req.body?.scope || ''); const market = String(req.body?.market || '').toUpperCase(); const date = String(req.body?.date || '');
      if (!['paper', 'live'].includes(scope) || !['NIFTY', 'GOLDM'].includes(market) || !req.body?.input || typeof req.body.input !== 'object' || Array.isArray(req.body.input)) return res.status(400).json({ error: 'Supply scope, market, date, and an input object.' });
    await mongoStore.putInput(scope, market, date, req.body.input);
    res.json({ ok: true });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.post('/api/storage/inputs/import', async (req, res) => {
  try {
    const records = req.body?.records;
    if (!Array.isArray(records) || records.length > 500) return res.status(400).json({ error: 'Supply up to 500 dated browser-input records for one-time MongoDB migration.' });
    for (const record of records) {
      const scope = String(record?.scope || ''); const market = String(record?.market || '').toUpperCase(); const date = String(record?.date || '');
      if (!['paper', 'live'].includes(scope) || !['NIFTY', 'GOLDM'].includes(market) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !record?.input || typeof record.input !== 'object' || Array.isArray(record.input)) return res.status(400).json({ error: 'A migration record has invalid scope, market, date, or input data.' });
      await mongoStore.importInputIfMissing(scope, market, date, record.input);
    }
    res.json({ ok: true, migrated: records.length });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.delete('/api/storage/inputs', async (req, res) => {
  try {
    const scope = String(req.query.scope || ''); const market = String(req.query.market || '').toUpperCase(); const date = String(req.query.date || '');
      if (!['paper', 'live'].includes(scope) || !['NIFTY', 'GOLDM'].includes(market)) return res.status(400).json({ error: 'Use a supported paper/live scope and market NIFTY/GOLDM.' });
    await mongoStore.deleteInput(scope, market, date);
    res.json({ ok: true });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.get('/api/storage/timeline/:market', async (req, res) => {
  try {
    const market = String(req.params.market || '').toUpperCase(); const date = String(req.query.date || mongoStore.todayIST());
    if (!['NIFTY', 'GOLDM'].includes(market)) return res.status(400).json({ error: 'Market must be NIFTY or GOLDM.' });
    res.json({ market, date, events: await mongoStore.getTimeline(market, date) });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.get('/api/storage/nifty-trades', async (req, res) => {
  try {
    const from = String(req.query.from || '');
    const to = String(req.query.to || '');
    await poll();
    const orders = await mongoStore.getNiftyOrderRecords(from, to);
    const analytics = niftyOrderLedger.summarize(orders);
    const current = cache.positions.filter(position => /^NIFTY/i.test(String(position.symbol || '')) && Number(position.net_qty || 0) !== 0).map(position => {
      const instrumentId = String(position.instrument_id || '');
      const quote = cache.quotes[instrumentId];
      const averagePaise = Number(position.net_avg_price || 0);
      const quantity = Number(position.net_qty || 0);
      const ltpPaise = Number(quote?.last_trade_price);
      const multiplier = Number(cache.multipliers[instrumentId]);
      return {
        symbol: position.symbol,
        quantity,
        entryPrice: averagePaise / 100,
        lastPrice: Number.isFinite(ltpPaise) ? ltpPaise / 100 : null,
        openPnl: Number.isFinite(ltpPaise) && Number.isFinite(multiplier) ? ((ltpPaise - averagePaise) * quantity * multiplier) / 100 : null,
        brokerRealizedPnl: Number(position.realised_pnl || 0) / 100,
        product: position.product ?? null,
        quoteTime: quote?.last_trade_time ?? null
      };
    });
    res.json({ ...analytics, orders, currentPositions: current, lastOrderSync: cache.times.orders || null, saveWarning: cache.niftyLedgerSaveError || null });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.get('/api/storage/sahi-trades', async (req, res) => {
  try {
    const from = String(req.query.from || '');
    const to = String(req.query.to || '');
    const market = String(req.query.market || 'ALL').toUpperCase();
    await poll();
    await refreshOrdersForStatistics();
    const storedOrders = await mongoStore.getSahiOrderRecords(from, to, market);
    // Include the latest SAHI order book immediately, even when an existing
    // broker order has not yet been captured by the background ledger poll.
    const latestOrders = cache.orders
      .map(order => niftyOrderLedger.normalizeOrder(order))
      .filter(order => order && order.date >= from && order.date <= to && (market === 'ALL' || order.market === market));
    const ordersById = new Map(storedOrders.map(order => [order.orderId, order]));
    for (const order of latestOrders) ordersById.set(order.orderId, { ...ordersById.get(order.orderId), ...order });
    const orders = [...ordersById.values()].sort((a, b) => String(b.orderTime).localeCompare(String(a.orderTime)));
    const analytics = niftyOrderLedger.summarize(orders);
    const currentSnapshot = snapshot();
    const currentPositions = (currentSnapshot.positions || [])
      .filter(position => /^(NIFTY|GOLDM)/i.test(String(position.symbol || '')) && Number(position.net_qty || 0) !== 0)
      .map(position => ({
        market: String(position.symbol).toUpperCase().startsWith('NIFTY') ? 'NIFTY' : 'GOLDM',
        symbol: position.symbol,
        quantity: Number(position.net_qty),
        entryPrice: position.entryPrice,
        lastPrice: position.ltp,
        openPnl: position.pnl,
        brokerRealizedPnl: Number(position.realised_pnl || 0) / 100,
        product: position.product ?? null,
        quoteTime: position.quoteTime ?? null
      }));
    const supportedOrders = cache.orders.filter(order => /^(NIFTY|GOLDM)/i.test(String(order.symbol || order.trading_symbol || order.tradingsymbol || '')));
    const openOrders = supportedOrders.filter(order => /^(OPEN|OPENPENDING|TRIGGERPENDING|AMO|PENDING|PARTIALLYFILLED|OPENPARTIAL)$/i.test(String(order.status || order.order_status || '').replace(/[\s_-]/g, '')));
    res.json({
      ...analytics,
      orders,
      currentPositions: currentPositions.filter(position => market === 'ALL' || position.market === market),
      openOrders: market === 'ALL' ? openOrders : openOrders.filter(order => String(order.symbol || order.trading_symbol || order.tradingsymbol || '').toUpperCase().startsWith(market)),
      lastOrderSync: cache.times.orders || null,
      dataAvailableSince: orders.length ? orders.reduce((earliest, order) => order.date < earliest ? order.date : earliest, orders[0].date) : null,
      saveWarning: cache.niftyLedgerSaveError || null,
      orderReadError: cache.errors.orders || null,
      lastOrderAttempt: cache.attempted.orders || null,
      accountReadAt: currentSnapshot.status?.fetchedAt || null
    });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.put('/api/storage/timeline/:market', async (req, res) => {
  try {
    const market = String(req.params.market || '').toUpperCase(); const date = String(req.body?.date || mongoStore.todayIST());
    if (!['NIFTY', 'GOLDM'].includes(market) || !Array.isArray(req.body?.events)) return res.status(400).json({ error: 'Supply NIFTY/GOLDM market and an events array.' });
    await mongoStore.putTimeline(market, date, req.body.events);
    res.json({ ok: true });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.post('/api/control/read-pause', (req, res) => {
  const paused = Boolean(req.body?.paused);
  if (paused && anyLivePlanArmed()) {
    return res.status(409).json({ error: 'Pause is unavailable while a live plan is armed. Reconcile the live plan and disarm it first.' });
  }
  const state = sahi.setReadCallsPaused(paused);
  if (!paused) for (const name of Object.keys(cache.attempted)) cache.attempted[name] = 0;
  res.json({ ...state, livePlanArmed: anyLivePlanArmed() });
});
app.get('/api/dashboard', async (_req, res) => {
  await poll();
  const result = snapshot();
  if (result.readPause.retryAfterSeconds) res.set('Retry-After', String(result.readPause.retryAfterSeconds));
  res.json(result);
});
app.get('/api/orders', async (_req, res) => { await poll(); res.json({ orders: cache.orders, status: snapshot().status }); });
app.get('/api/engines', (_req, res) => res.json([
  { name: 'Position and risk', state: cache.times.positions ? 'active' : 'waiting' },
  { name: 'Premium and liquidity', state: cache.times.quotes ? 'active' : 'waiting' },
  { name: 'Options, IV and Greeks', state: 'limited', note: 'Scrip and underlying mapping needed for option-chain enrichment.' },
  { name: 'OI and market structure', state: 'limited', note: 'Price, OI and depth fields are read when supplied by SAHI quotes.' },
  { name: 'Emotion and discipline', state: cache.times.positions ? 'limited' : 'waiting', note: 'Daily loss is monitored automatically; FOMO and revenge reminders use manual check-ins.' },
  { name: 'Order execution', state: anyLivePlanArmed() ? 'armed' : liveNifty.status().enabled ? 'available' : 'locked', note: 'SAHI live execution requires backend safety flags, API permissions, the registered static IP, and a daily plan arm key.' },
  { name: 'One-lot rule', state: Object.keys(config.lotSizes).length ? 'active' : 'needs-setup', note: 'Provide current scrip-master units per lot for each tracked symbol.' }
]));
app.get('/api/paper/contracts', async (req, res) => {
  try {
    const date = String(req.query.date || '');
    const underlying = String(req.query.underlying || 'NIFTY').toUpperCase();
    const catalog = await scripMaster.optionPairs(underlying, date);
    const expiry = String(req.query.expiry || '');
    const contracts = expiry ? catalog.pairs.filter(item => item.expiry === expiry) : catalog.pairs;
    let spotReference = null;
    let spotMessage = null;
    if (underlying === 'NIFTY' && catalog.archived && sahi.configured()) {
      try {
        const index = await scripMaster.niftyIndexForDate(date);
        if (!index.instrumentId) throw new Error(index.error || 'NIFTY 50 index is unavailable in this date’s scrip master.');
        const from = new Date(`${date}T09:15:00+05:30`).getTime();
        const to = new Date(`${date}T09:20:00+05:30`).getTime();
        const candles = await sahi.candles(index.instrumentId, '5m', from, to);
        const first = candles.find(candle => candle[5] > 0);
        if (!first) throw new Error('No opening NIFTY 5-minute spot candle was returned for this date.');
        spotReference = { price: first[4] / 100, timestamp: first[0] + 5 * 60_000 };
      } catch (error) { spotMessage = error.message; }
    } else if (underlying === 'NIFTY' && catalog.archived) spotMessage = 'Configure SAHI read-only credentials to locate ATM from the selected date’s NIFTY spot candle.';
    else if (underlying === 'GOLDM' && catalog.archived && expiry && sahi.configured()) {
      try {
        const future = await scripMaster.goldMiniFutureForDate(expiry, date);
        if (!future.instrumentId) throw new Error(future.error || 'GOLDM futures contract is unavailable in this date’s scrip master.');
        const from = new Date(`${date}T09:00:00+05:30`).getTime();
        const to = new Date(`${date}T09:05:00+05:30`).getTime();
        const candles = await sahi.candles(future.instrumentId, '5m', from, to);
        const first = candles.find(candle => candle[5] > 0);
        if (!first) throw new Error(`No opening GOLDM futures candle was returned for ${date}.`);
        spotReference = { price: first[4] / 100, timestamp: first[0] + 5 * 60_000, symbol: future.symbol, expiry: future.expiry };
      } catch (error) { spotMessage = error.message; }
    } else if (underlying === 'GOLDM' && catalog.archived && !expiry) spotMessage = 'Choose a GOLDM expiry to load its futures price and ATM strikes.';
    else if (underlying === 'GOLDM' && catalog.archived) spotMessage = 'Configure SAHI read-only credentials to locate ATM from the selected date’s GOLDM futures candle.';
    res.json({ underlying, contracts, expiries: [...new Set(contracts.map(item => item.expiry))], catalogDate: catalog.catalogDate, requestedDate: catalog.requestedDate || date, archived: catalog.archived, exactSnapshot: catalog.exactSnapshot, message: catalog.error, spotReference, spotMessage });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.put('/api/paper/contracts/archive/:date', express.text({ type: ['text/csv', 'text/plain'], limit: '20mb' }), (req, res) => {
  const archiveKey = process.env.PAPER_ARCHIVE_IMPORT_KEY;
  if (!archiveKey) return res.status(503).json({ error: 'Historical import is disabled. Set PAPER_ARCHIVE_IMPORT_KEY in the backend environment first.' });
  if (req.get('X-Paper-Archive-Key') !== archiveKey) return res.status(401).json({ error: 'The archive import key is missing or incorrect.' });
  try { res.json({ archive: scripMaster.archiveScripMaster(req.params.date, req.body || '') }); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.get('/api/paper/gift-nifty/:date', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const record = await mongoStore.getGiftNiftyCandles(req.params.date);
    const start = paperTrading.istTimestamp(req.params.date, '09:15:00');
    const end = paperTrading.istTimestamp(req.params.date, '15:30:00');
    const alignedNiftySessionCandles = (record?.candles || []).filter(candle => candle[0] >= start && candle[0] < end).length;
    res.json({ date: req.params.date, uploaded: Boolean(record), source: record?.source || null, symbol: record?.symbol || null, candleCount: record?.candles?.length || 0, alignedNiftySessionCandles, uploadedAt: record?.uploadedAt || null, candles: record?.candles || [] });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.put('/api/paper/gift-nifty/:date', appAuth.requireOwnerSession, express.text({ type: ['text/csv', 'text/plain', 'application/octet-stream'], limit: '2mb' }), async (req, res) => {
  try {
    if (!mongoStore.status().connected) return res.status(503).json({ error: 'MongoDB persistence is required to save GIFT Nifty candles.' });
    const parsed = giftNiftyCandles.parseCsv(req.body || '', req.params.date);
    const record = { ...parsed, source: 'User-uploaded 5-minute CSV', uploadedAt: new Date() };
    await mongoStore.putGiftNiftyCandles(record);
    const start = paperTrading.istTimestamp(parsed.date, '09:15:00');
    const end = paperTrading.istTimestamp(parsed.date, '15:30:00');
    const inNiftySession = parsed.candles.filter(candle => candle[0] >= start && candle[0] < end);
    res.json({ ok: true, date: parsed.date, symbol: parsed.symbol, candleCount: parsed.candles.length, alignedNiftySessionCandles: inNiftySession.length, uploadedAt: record.uploadedAt, message: inNiftySession.length ? 'Intraday candles overlap NIFTY cash hours and are available as replay context.' : 'CSV saved. Its candles do not overlap the selected day’s NIFTY cash session, so they will not be used as same-day intraday confirmation.' });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.get('/api/paper/runs', (_req, res) => res.json({ runs: paperTrading.recentRuns() }));
app.post('/api/paper/backtest', async (req, res) => {
  if (paperBacktestBusy) return res.status(429).json({ error: 'A paper backtest is already running. Wait for it to finish before starting another.', code: 'BACKTEST_ALREADY_RUNNING' });
  paperBacktestBusy = true;
  try {
    if (!sahi.configured()) return res.status(503).json({ error: 'Configure SAHI market-data credentials in the backend before requesting historical candles.' });
    const input = paperTrading.validate(req.body || {});
    if (!input.expiry) throw new Error('Choose the option contract expiry.');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    if (input.date > today) throw new Error('A backtest date cannot be in the future.');
    const pair = await scripMaster.optionPair(input.underlying, input.strike, input.expiry, input.date);
    const isNifty = input.underlying === 'NIFTY';
    const from = paperTrading.istTimestamp(input.date, isNifty ? '09:15:00' : '09:00:00');
    const to = paperTrading.istTimestamp(input.date, isNifty ? '15:30:00' : '23:59:59');
    const [ceCandles, peCandles] = await Promise.all([
      sahi.candles(pair.ce.id, '5m', from, to, true),
      sahi.candles(pair.pe.id, '5m', from, to, true)
    ]);
    if (!ceCandles.some(candle => Number(candle[5]) > 0) || !peCandles.some(candle => Number(candle[5]) > 0)) {
      const sourceNote = pair.exactSnapshot ? '' : ` The nearest saved contract snapshot is dated ${pair.catalogDate}.`;
      throw new Error(`SAHI returned no traded historical 5-minute candles for both selected option legs on ${input.date}.${sourceNote} The selected expiry or strike may not have traded on that date, or SAHI may not retain its expired-contract history.`);
    }
    const giftRecord = isNifty ? await mongoStore.getGiftNiftyCandles(input.date) : null;
    const marketCandles = {};
    const riskMarket = isNifty ? await scripMaster.niftyRiskIndicesForDate(input.date) : { indices: {} };
    const marketDataErrors = [];
    if (isNifty) {
      const indexRows = Object.entries(riskMarket.indices || {}).filter(([, instrument]) => Number(instrument?.instrumentId) > 0);
      await Promise.all(indexRows.map(async ([name, instrument]) => {
        try {
          const candles = await sahi.candles(instrument.instrumentId, '5m', from, to, false);
          const valid = Array.isArray(candles) && candles.length <= 500 && candles.every(candle => Array.isArray(candle) && candle.length >= 6 && candle.slice(0, 6).every(value => Number.isFinite(Number(value))));
          if (!valid) { marketCandles[name] = []; marketDataErrors.push(`${name}: invalid or oversized SAHI candle data; ignored`); }
          else marketCandles[name] = candles;
        }
        catch (error) { marketCandles[name] = []; marketDataErrors.push(`${name}: ${error.message}`); }
      }));
    }
    const start = isNifty ? paperTrading.istTimestamp(input.date, '09:15:00') : 0;
    const end = isNifty ? paperTrading.istTimestamp(input.date, '15:30:00') : 0;
    const alignedGiftCandles = (giftRecord?.candles || []).filter(candle => isNifty && candle[0] >= start && candle[0] < end);
    const run = await backtestRunner.simulateIsolated({ ceCandles, peCandles, marketCandles, giftCandles: alignedGiftCandles, levels: { ...input, expiry: input.expiry, lotSize: input.lotSize || pair.lotSize, priceMultiplier: pair.priceMultiplier }, instruments: pair });
    if (isNifty) {
      const earlyExitRan = run.events?.some(event => event.type === 'NIFTY_CROSS_MARKET_EARLY_EXIT');
      const optionTimes = new Set(ceCandles.map(candle => Number(candle[0])).filter(time => peCandles.some(item => Number(item[0]) === time)));
      const niftyTimes = new Set((marketCandles.NIFTY || []).map(candle => Number(candle[0])));
      const guardGiftCandles = alignedGiftCandles.filter(candle => optionTimes.has(Number(candle[0])) && niftyTimes.has(Number(candle[0])));
      const giftAvailableForGuard = guardGiftCandles.length >= 2;
      const exitTriggeredWithGiftConfirmation = Boolean(earlyExitRan && run.events.find(event => event.type === 'NIFTY_CROSS_MARKET_EARLY_EXIT')?.gift?.status === 'ADVERSE');
      run.giftNiftyContext = { status: alignedGiftCandles.length ? 'ALIGNED' : giftRecord ? 'OUTSIDE_SESSION' : 'NOT_UPLOADED', source: giftRecord?.source || null, symbol: giftRecord?.symbol || null, uploadedAt: giftRecord?.uploadedAt || null, totalCandles: giftRecord?.candles?.length || 0, alignedCandles: alignedGiftCandles.length, guardAlignedCandles: guardGiftCandles.length, availableForExitConfirmation: giftAvailableForGuard, appliedToExitDecisions: exitTriggeredWithGiftConfirmation, exitTriggeredWithGiftConfirmation, message: alignedGiftCandles.length ? `${guardGiftCandles.length} uploaded 5-minute candles align with the SAHI NIFTY option and index series used for this replay. When both guard candles align, GIFT direction is an additional adverse-move confirmation; missing or unaligned candles are ignored.` : giftRecord ? 'CSV is saved, but its timestamps do not overlap this replay’s NIFTY session. GIFT was excluded from early-exit decisions to prevent stale/look-ahead confirmation.' : 'Upload a GIFT Nifty 5-minute CSV for this date. No GIFT confirmation was applied.' };
      run.earlyExitMarketData = { available: Object.keys(marketCandles).filter(name => marketCandles[name]?.length), errors: [...marketDataErrors, ...(riskMarket.error ? [riskMarket.error] : [])] };
    }
    paperTrading.saveRun(run);
    res.json({ run, contract: { underlying: pair.underlying, market: pair.market, ce: pair.ce, pe: pair.pe, lotSize: pair.lotSize, tickSize: pair.tickSize, priceMultiplier: pair.priceMultiplier }, catalogDate: pair.catalogDate, exactContractSnapshot: pair.exactSnapshot, dataSource: 'SAHI historical 5-minute candles' });
  } catch (error) { res.status(Number(error.statusCode) >= 400 && Number(error.statusCode) < 600 ? Number(error.statusCode) : 400).json({ error: error.message, ...(error.code ? { code: error.code } : {}) }); }
  finally { paperBacktestBusy = false; }
});
app.post('/api/nifty/live-monitor', async (req, res) => {
  try {
    if (!sahi.configured()) return res.status(503).json({ error: 'Configure SAHI read-only market-data credentials before starting the live monitor.' });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const input = paperTrading.validate({ ...(req.body || {}), date: today });
    const pair = await scripMaster.niftyOptionPair(input.strike, input.expiry, today);
    const from = paperTrading.istTimestamp(today, '09:15:00');
    const to = Date.now();
    let [ceCandles, peCandles, quoteData] = await Promise.all([
      sahi.candles(pair.ce.id, '5m', from, to, true),
      sahi.candles(pair.pe.id, '5m', from, to, true),
      sahi.quotes([pair.ce.id, pair.pe.id])
    ]);
    const monitorSince = Number(req.body?.monitorSince);
    if (Number.isFinite(monitorSince) && monitorSince > 0) {
      ceCandles = ceCandles.filter(candle => candle[0] + 5 * 60_000 >= monitorSince);
      peCandles = peCandles.filter(candle => candle[0] + 5 * 60_000 >= monitorSince);
    }
    const ceTimes = new Set(ceCandles.map(candle => candle[0]));
    const hasAlignedBars = peCandles.some(candle => ceTimes.has(candle[0]));
    if (!hasAlignedBars) {
      return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: quoteData[String(pair.ce.id)] || null, pe: quoteData[String(pair.pe.id)] || null }, recommendation: { state: 'WAITING_FOR_FIRST_CLOSE', breakSide: null, entrySide: null, nextStep: 'Waiting for the first aligned, completed 5-minute CE and PE candles. No order has been placed.' }, run: { status: 'NO_TRADE', events: [] } });
    }
    const run = paperTrading.simulate({ ceCandles, peCandles, levels: { ...input, lotSize: input.lotSize || pair.lotSize }, instruments: pair, finalize: false });
    const signal = run.events.find(event => event.type === 'SIGNAL');
    const breakSide = signal?.message.startsWith('CE ') ? 'CE' : signal?.message.startsWith('PE ') ? 'PE' : null;
    const entrySide = breakSide ? (breakSide === 'CE' ? 'PE' : 'CE') : null;
    const ceQuote = quoteData[String(pair.ce.id)] || null;
    const peQuote = quoteData[String(pair.pe.id)] || null;
    const entryQuote = entrySide === 'CE' ? ceQuote : entrySide === 'PE' ? peQuote : null;
    const entryLtp = entryQuote?.last_trade_price != null ? entryQuote.last_trade_price / 100 : null;
    const recommendation = { state: run.status, breakSide, entrySide, entryLtp, simulatedEntry: run.entry?.price ?? null, simulatedExit: run.exit?.price ?? null, simulatedStop: run.entry ? (run.events.filter(event => event.type === 'STOP_MOVE').at(-1)?.stop ?? run.entry.initialStop) : input.low, nextStep: 'Monitor only · this page does not place or modify SAHI orders.' };
    if (run.entry && run.exit) {
      recommendation.state = 'EXIT_REVIEW';
      recommendation.nextStep = `Completed-candle replay signals an exit near ₹${run.exit.price.toFixed(2)} (${run.exit.reason.replaceAll('_', ' ')}). Verify your actual SAHI position and decide manually.`;
    } else if (run.entry && !run.exit) {
      recommendation.state = 'SIMULATED_POSITION_OPEN';
      recommendation.unrealizedPnl = entryLtp == null ? null : Math.round((entryLtp - run.entry.price) * run.remainingLots * input.lotSize * pair.ce.priceMultiplier * 100) / 100;
      recommendation.nextStep = 'Compare this simulated position and stop with SAHI; manage any real order manually.';
    } else if (!run.entry && signal && entryLtp != null && entryLtp >= input.high) {
      recommendation.state = 'ENTRY_REVIEW';
      recommendation.suggestedEntry = entryLtp > input.high ? Math.round((entryLtp + 5) * 100) / 100 : input.high;
      recommendation.nextStep = 'Entry level is reached. Review the live quote and place any real order yourself in SAHI.';
    } else if (signal && !run.entry) {
      recommendation.state = 'WAITING_FOR_ENTRY';
      recommendation.nextStep = `Signal confirmed; monitor ${entrySide} until it reaches ₹${input.high.toFixed(2)}.`;
    }
    res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
const goldmSahiMonitorHandler = async (req, res) => {
  try {
    if (!sahi.configured()) return res.status(503).json({ error: 'Configure SAHI read-only market-data credentials before starting the GOLDM monitor.' });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const input = paperTrading.validate({ ...(req.body || {}), underlying: 'GOLDM', date: today });
    const pair = await scripMaster.optionPair('GOLDM', input.strike, input.expiry, today);
    const from = paperTrading.istTimestamp(today, '09:00:00');
    let [ceCandles, peCandles, quoteData] = await Promise.all([
      sahi.candles(pair.ce.id, '5m', from, Date.now(), true),
      sahi.candles(pair.pe.id, '5m', from, Date.now(), true),
      sahi.quotes([pair.ce.id, pair.pe.id])
    ]);
    // Replay the full current session for the manual monitor. A valid full-range
    // break can happen before the user opens this page; trimming candles to
    // monitorSince made the guide forget that still-valid signal (and show
    // WAITING_FOR_FIRST_CLOSE) until another setup occurred. simulate() handles
    // subsequent cycles and invalidates a pending signal if the opposite leg
    // recovers Low before entry.
    const ceTimes = new Set(ceCandles.map(candle => candle[0]));
    if (!peCandles.some(candle => ceTimes.has(candle[0]))) {
      return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: quoteData[String(pair.ce.id)] || null, pe: quoteData[String(pair.pe.id)] || null }, recommendation: { state: 'WAITING_FOR_FIRST_CLOSE', breakSide: null, entrySide: null, nextStep: 'Waiting for aligned completed 5-minute GOLDM CE and PE candles. No order has been placed.' }, run: { status: 'NO_TRADE', events: [] } });
    }
    const completedAt = Date.now();
    ceCandles = ceCandles.filter(candle => Number(candle[0]) + 5 * 60_000 <= completedAt);
    peCandles = peCandles.filter(candle => Number(candle[0]) + 5 * 60_000 <= completedAt);
    const run = paperTrading.simulate({ ceCandles, peCandles, levels: { ...input, lotSize: input.lotSize || pair.lotSize, priceMultiplier: pair.priceMultiplier }, instruments: pair, finalize: false });
    const signal = [...run.events].reverse().find(event => ['SIGNAL', 'FRESH_SIGNAL', 'BREAK_REENTRY_SIGNAL', 'MOMENTUM_REENTRY_SIGNAL'].includes(event.type));
    const parsedBreakSide = signal?.message.match(/(?:Fresh GOLDM setup #\d+\. )?(CE|PE) full candle range/)?.[1] || null;
    const breakSide = signal?.breakSide || parsedBreakSide;
    const entrySide = signal?.entrySide || (breakSide ? (breakSide === 'CE' ? 'PE' : 'CE') : null);
    const ceQuote = quoteData[String(pair.ce.id)] || null; const peQuote = quoteData[String(pair.pe.id)] || null;
    const entryQuote = entrySide === 'CE' ? ceQuote : entrySide === 'PE' ? peQuote : null;
    const entryLtp = entryQuote?.last_trade_price != null ? entryQuote.last_trade_price / 100 : null;
    const lastTrade = run.trades?.at(-1) || null;
    const activeEntry = lastTrade?.entry || run.entry;
    const activeExit = lastTrade?.exit || run.exit;
    const signalAfterExit = Boolean(signal && activeExit?.timestamp != null && Number(signal.timestamp) > Number(activeExit.timestamp));
    const pendingFreshEntry = Boolean(signalAfterExit && (!activeEntry || Number(activeEntry.timestamp) <= Number(signal.timestamp)));
    const signalCycleAlreadyEntered = Boolean(signal && activeEntry && Number(activeEntry.timestamp) >= Number(signal.timestamp) && !activeExit);
    const simulatedPositionOpen = Boolean(activeEntry && !activeExit);
    const brokerGoldmPositionOpen = cache.positions.some(position => [pair.ce.symbol, pair.pe.symbol].some(symbol => String(position.symbol || '').toUpperCase() === String(symbol).toUpperCase()) && Number(position.net_qty || 0) !== 0);
    const activeStopMove = activeEntry ? run.events.filter(event => event.type === 'STOP_MOVE' && Number(event.timestamp || 0) >= Number(activeEntry.timestamp || 0)).at(-1) : null;
    const recommendation = { state: run.status, breakSide, entrySide, entryLtp, simulatedEntry: pendingFreshEntry ? null : (activeEntry?.price ?? null), simulatedExit: activeExit?.price ?? null, simulatedStop: pendingFreshEntry ? input.low : activeEntry ? (activeStopMove?.stop ?? activeEntry.initialStop) : input.low, nextStep: 'Waiting for a completed 5-minute setup. This monitor never sends or changes a broker order.' };
    if (paperTrading.isEntryCutoffReached('GOLDM') && !signalCycleAlreadyEntered && !simulatedPositionOpen && !brokerGoldmPositionOpen) {
      recommendation.state = 'ENTRY_CUTOFF';
      recommendation.nextStep = 'GOLDM new entries and re-entries are closed after 11:15 pm IST. No new order is recommended; manage any existing position and protection in SAHI.';
      return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
    }
    const riskBlock = [...run.events].reverse().find(event => ['FRESH_SIGNAL_BLOCKED_DAILY_RISK', 'FRESH_SIGNAL_BLOCKED_TRADE_RISK', 'RISK_BUDGET_TOO_SMALL'].includes(event.type));
    const targetReentryWait = [...run.events].reverse().find(event => ['TARGET_REENTRY_WAIT', 'TARGET_REENTRY_SKIPPED'].includes(event.type));
    const breakReentryWait = [...run.events].reverse().find(event => event.type === 'BREAK_REENTRY_WAIT');
    const momentumReentryWait = [...run.events].reverse().find(event => event.type === 'MOMENTUM_REENTRY_WAIT');
    const manualRiskForEntry = (entryPrice, referenceStop = input.low) => {
      const now = Date.now();
      const snapshotsFresh = cache.times.positions > 0 && cache.times.orders > 0
        && now - cache.times.positions <= 60000 && now - cache.times.orders <= 60000
        && !cache.errors.positions && !cache.errors.orders;
      if (!snapshotsFresh) return { error: 'RISK_DATA_UNAVAILABLE', message: 'Fresh account positions/orders are not available. Verify your combined NIFTY+GOLDM exposure and stops in SAHI before placing a manual order.' };
      const dailyLimit = Number(config.maxDailyLossInr || 2000);
      const perTradeLimit = Number(config.maxTradeRiskGoldmInr || 1000);
      const account = tradeRisk.accountRiskBudget(cache.positions, cache.orders, cache.multipliers, dailyLimit, { GOLDM: config.maxTradeRiskGoldmInr, NIFTY: config.maxTradeRiskNiftyInr });
      if (account.unprotected.length) return { error: 'RISK_RESERVATION_BLOCKED', message: `Open NIFTY/GOLDM position(s) lack confirmed stop coverage: ${account.unprotected.join(', ')}.` };
      const budget = account.remainingDailyRisk;
      if (!(budget > 0)) return { error: 'DAILY_RISK_LOCK', message: `Realized account P&L ₹${account.realizedPnl.toFixed(2)} plus reserved open/pending risk ₹${(account.reservedOpenRisk + account.pendingEntryRisk).toFixed(2)} has used the shared ₹${dailyLimit.toFixed(2)} daily budget.` };
      const strategyStopPlan = tradeRisk.estimateStopRisk({ entryPrice, referenceStop, quantity: input.lotSize * input.lots, multiplier: pair.priceMultiplier, tickSize: pair.tickSize, exitBufferPrice: 0.5 });
      const stopPlan = tradeRisk.limitStopAtRisk({ entryPrice, referenceStop, quantity: input.lotSize * input.lots, multiplier: pair.priceMultiplier, maxLoss: perTradeLimit, tickSize: pair.tickSize, exitBufferPrice: 0.5 });
      if (!strategyStopPlan || !stopPlan) return { error: 'STOP_RISK_CALCULATION_FAILED', message: 'Could not calculate a valid protective stop below the proposed entry. Recheck the entry and Low before placing an order.' };
      return { budget, account, stopPlan, strategyStopPlan, riskLimit: perTradeLimit };
    };
    const goldmT5BlockMessage = proposedEntry => `Proposed GOLDM entry ₹${Number(proposedEntry).toFixed(2)} is at/above T5 ₹${Number(input.targets[4]).toFixed(2)}. No manual entry is recommended once T5 has already been reached; T6/T7 do not override this entry cutoff.`;
    if (riskBlock && (!signal || Number(riskBlock.timestamp || 0) >= Number(signal.timestamp || 0))) {
      recommendation.state = 'RISK_BLOCKED';
      recommendation.nextStep = `${riskBlock.message} No order was placed by this monitor.`;
    } else if ((pendingFreshEntry || signal?.type === 'MOMENTUM_REENTRY_SIGNAL') && entrySide) {
      if (entryLtp == null) {
        recommendation.state = 'SIGNAL_DATA_UNAVAILABLE';
        recommendation.nextStep = `The ${breakSide} full-range break is confirmed. Current ${entrySide} quote is unavailable; check SAHI quotes before deciding anything.`;
      } else if (signal.type === 'MOMENTUM_REENTRY_SIGNAL') {
        if (!(entryLtp >= Number(signal.reference || Infinity))) {
          recommendation.state = 'WAITING_FOR_MOMENTUM_REENTRY';
          recommendation.nextStep = `The completed-candle setup passed earlier, but GOLDM ${entrySide} is now below its reclaim level ₹${Number(signal.reference).toFixed(2)}. No manual order is recommended; wait for another qualifying close.`;
          return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
        }
        const currentOppositeLtp = breakSide === 'CE' ? ceQuote?.last_trade_price / 100 : peQuote?.last_trade_price / 100;
        if (!(currentOppositeLtp < input.low)) {
          recommendation.state = 'SIGNAL_INVALIDATED';
          recommendation.nextStep = `The opposite GOLDM leg is no longer below Low ₹${input.low.toFixed(2)}. The replay candidate is invalid for a live manual entry; wait for a fresh setup.`;
          return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
        }
        const selectedSymbol = entrySide === 'CE' ? pair.ce.symbol : pair.pe.symbol;
        const alreadyOpen = cache.positions.some(position => String(position.symbol || '').toUpperCase() === String(selectedSymbol).toUpperCase() && Number(position.net_qty || 0) > 0);
        if (alreadyOpen) {
          recommendation.state = 'MANUAL_POSITION_OPEN';
          recommendation.nextStep = `SAHI already reports an open ${entrySide} GOLDM position. Do not place a duplicate re-entry; manage its stop and target in SAHI while the monitor continues checking signals.`;
          return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
        }
        const limit = Math.round((entryLtp + 20) * 100) / 100;
        if (limit >= Number(input.targets[4])) {
          recommendation.state = 'T5_ENTRY_BLOCKED';
          recommendation.nextStep = goldmT5BlockMessage(limit);
          return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
        }
        const nextTarget = input.targets.find(target => Number(target) > limit);
        if (!nextTarget) {
          recommendation.state = 'NO_TARGET_ROOM';
          recommendation.nextStep = `The live GOLDM quote plus the manual +₹20 allowance has reached the last configured target T${input.targets.length}. No higher target remains for this entry; no order is recommended.`;
          return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
        }
        const risk = manualRiskForEntry(limit, Number(signal.stop || input.low));
        if (risk.error) {
          recommendation.state = risk.error;
          recommendation.nextStep = `${risk.message} No manual entry is recommended until risk can be calculated.`;
          return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
        }
        recommendation.state = 'MOMENTUM_REENTRY_REVIEW';
        recommendation.suggestedEntry = limit;
        recommendation.suggestedTrigger = Math.round((limit - 0.5) * 100) / 100;
        recommendation.suggestedLimit = limit;
        recommendation.suggestedStop = risk.stopPlan.stop;
        recommendation.nextTarget = nextTarget;
        recommendation.indicators = { rsi: signal.rsi, vwap: signal.vwap, relativeVolume: signal.volumeRatio, oi: signal.oi || 'unavailable', oiSkew: signal.oiSkew ?? null };
        recommendation.nextStep = signal.targetReclaim
          ? `Manual SAHI action: strong target-reclaim re-entry passed above T${Number(signal.target) - 1}: completed candle body/close strength qualified, premium is above VWAP ₹${Number(signal.vwap).toFixed(2)}, volume ${signal.volumeRatio}× average, RSI(14) ${signal.rsi} (rising or at least 60), paired OI ${signal.oi || 'unavailable'}${signal.oiSkew == null ? '' : ` (${signal.oiSkew}pp skew)`}, and the opposite leg stayed below Low. Review a GOLDM BUY SL-LMT with the displayed trigger ₹${recommendation.suggestedTrigger.toFixed(2)} and limit ₹${limit.toFixed(2)}; T${input.targets.findIndex(target => Number(target) === Number(nextTarget)) + 1} is the next checkpoint and T${signal.runnerTarget || input.targets.findIndex(target => Number(target) === Number(nextTarget)) + 1} provides the 1:1 runway. Trail confirmed closes toward T3. Protect the actual fill using a stop near ₹${risk.stopPlan.stop.toFixed(2)} for the ₹${risk.riskLimit.toFixed(2)} per-trade cap; recalculate after the fill. ${risk.stopPlan.thresholdMet ? '' : `Even the nearest valid stop estimates ₹${risk.stopPlan.estimatedRisk.toFixed(2)} risk, above the cap; the current lot size cannot meet it. `}GOLDM orders remain manual.`
          : `Manual SAHI action: a completed-candle momentum re-entry passed: premium above T${Number(signal.target) - 1}, above session VWAP ₹${Number(signal.vwap).toFixed(2)}, rising RSI(14) ${signal.rsi}, relative volume ${signal.volumeRatio}×, paired OI ${signal.oi || 'unavailable'}${signal.oiSkew == null ? '' : ` (${signal.oiSkew}pp skew)`}; opposite leg stayed below Low. Review a GOLDM BUY SL-LMT with trigger ₹${recommendation.suggestedTrigger.toFixed(2)} and limit ₹${limit.toFixed(2)}, then protect the actual fill using a stop near ₹${risk.stopPlan.stop.toFixed(2)} to target the ₹${risk.riskLimit.toFixed(2)} per-trade cap. This cap-based stop can be above strategy Low ₹${risk.strategyStopPlan.stop.toFixed(2)}; recalculate after the fill. ${risk.stopPlan.thresholdMet ? '' : `Even the nearest valid stop estimates ₹${risk.stopPlan.estimatedRisk.toFixed(2)} risk, above the cap; the current lot size cannot meet the threshold. `}Next target ₹${Number(nextTarget).toFixed(2)}. GOLDM orders remain manual.`;
      } else if (entryLtp >= input.high) {
        const limit = entryLtp > input.high ? Math.round((entryLtp + 20) * 100) / 100 : Math.round((input.high + 0.5) * 100) / 100;
        const trigger = Math.round((limit - 0.5) * 100) / 100;
        if (limit >= Number(input.targets[4])) {
          recommendation.state = 'T5_ENTRY_BLOCKED';
          recommendation.nextStep = goldmT5BlockMessage(limit);
          return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
        }
        const risk = manualRiskForEntry(limit);
        if (risk.error) {
          recommendation.state = risk.error;
          recommendation.nextStep = `${risk.message} No manual entry is recommended until risk can be calculated.`;
          return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
        }
        recommendation.state = 'FRESH_ENTRY_REVIEW';
        recommendation.suggestedEntry = limit;
        recommendation.suggestedTrigger = trigger;
        recommendation.suggestedLimit = limit;
        recommendation.suggestedStop = risk.stopPlan.stop;
        recommendation.riskBudget = risk.budget;
        recommendation.nextStep = `Manual SAHI action: review a BUY SL-LMT for GOLDM ${entrySide}, trigger ₹${trigger.toFixed(2)} and limit ₹${limit.toFixed(2)} (₹0.50 gap). If filled, place/verify a protective stop near ₹${risk.stopPlan.stop.toFixed(2)} based on the ₹${risk.riskLimit.toFixed(2)} per-trade loss cap. The strategy Low is ₹${risk.strategyStopPlan.stop.toFixed(2)}; where that stop implies higher risk, the cap-based stop is closer. This is an estimate from the proposed limit—recalculate using your actual average fill and quantity. ${risk.stopPlan.thresholdMet ? '' : `Even the nearest valid stop estimates ₹${risk.stopPlan.estimatedRisk.toFixed(2)} risk, above the cap; the current lot size cannot meet the threshold. `}Trade Guardian cannot place GOLDM orders.`;
      } else {
        const isBreakReentry = signal.type === 'BREAK_REENTRY_SIGNAL';
        recommendation.state = isBreakReentry ? 'WAITING_FOR_BREAK_REENTRY' : 'FRESH_SIGNAL_WAITING';
        recommendation.nextStep = isBreakReentry
          ? `The original ${breakSide} breakout is still valid. Current GOLDM ${entrySide} is ₹${entryLtp.toFixed(2)}; wait until it reaches High ₹${input.high.toFixed(2)}. Then review a fresh risk-checked trigger-limit order, only if the opposite leg remains below Low.`
          : `Fresh ${breakSide} full-range break confirmed after the reset. Watch GOLDM ${entrySide}; if its premium reaches High ₹${input.high.toFixed(2)}, review a BUY SL-LMT with trigger ₹${input.high.toFixed(2)} and limit ₹${(input.high + 0.5).toFixed(2)}. Check SAHI before placing.`;
      }
    } else if (signalCycleAlreadyEntered) {
      recommendation.state = 'SIMULATED_POSITION_OPEN';
      recommendation.unrealizedPnl = entryLtp == null ? null : Math.round((entryLtp - activeEntry.price) * run.remainingLots * input.lotSize * pair.priceMultiplier * 100) / 100;
      recommendation.estimatedRisk = Math.round(Math.max(0, (activeEntry.price - Number(activeEntry.initialStop ?? input.low) + 0.5) * input.lotSize * input.lots * pair.priceMultiplier) * 100) / 100;
      recommendation.suggestedStop = Number(activeEntry.initialStop ?? input.low);
      recommendation.nextStep = `The model shows GOLDM ${entrySide} from ₹${activeEntry.price.toFixed(2)} with active simulated protection at ₹${recommendation.simulatedStop.toFixed(2)} and estimated loss ₹${recommendation.estimatedRisk.toFixed(2)} against the configured per-trade cap. The strategy Low remains a reference; the post-entry cap can set a closer stop. Compare with your actual SAHI fill and verify protection manually; this page sends no GOLDM orders. Monitor opposite-leg recovery and the next target/trail step.`;
    } else if (activeEntry && activeExit) {
      recommendation.state = 'EXIT_REVIEW';
      recommendation.nextStep = `The model indicates an exit near ₹${activeExit.price.toFixed(2)} (${activeExit.reason.replaceAll('_', ' ')}). Reconcile your actual position/orders in SAHI. If flat, wait for both option legs to reset and a fresh full-range break before considering another manual entry.`;
      if (momentumReentryWait && Number(momentumReentryWait.timestamp || 0) >= Number(activeExit.timestamp || 0)) {
        recommendation.state = 'WAITING_FOR_MOMENTUM_REENTRY';
        recommendation.nextStep = `${momentumReentryWait.message} This is a manual-only prompt: when a qualifying entry review appears, verify the current quote, stop, target room and risk in SAHI before placing a trigger-limit order.`;
      } else if (breakReentryWait && Number(breakReentryWait.timestamp || 0) >= Number(activeExit.timestamp || 0)) {
        recommendation.state = 'WAITING_FOR_BREAK_REENTRY';
        recommendation.nextStep = `${breakReentryWait.message} This monitor is manual-only: when it shows an entry review, verify the signal, stop and risk in SAHI before placing the trigger-limit order.`;
      } else if (targetReentryWait && Number(targetReentryWait.timestamp || 0) >= Number(activeExit.timestamp || 0) && targetReentryWait.type === 'TARGET_REENTRY_WAIT') {
        recommendation.state = 'WAITING_FOR_TARGET_REENTRY';
        recommendation.nextStep = `${targetReentryWait.message} This is a manual-only signal: do not enter unless the monitor later confirms the reclaim and displays an entry review; Trade Guardian does not place GOLDM orders.`;
      }
    } else if (!activeEntry && signal && entryLtp != null && entryLtp >= input.high) {
      recommendation.state = 'ENTRY_REVIEW';
      const limit = entryLtp > input.high ? Math.round((entryLtp + 20) * 100) / 100 : Math.round((input.high + 0.5) * 100) / 100;
      if (limit >= Number(input.targets[4])) {
        recommendation.state = 'T5_ENTRY_BLOCKED';
        recommendation.nextStep = goldmT5BlockMessage(limit);
        return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
      }
      const risk = manualRiskForEntry(limit);
      if (risk.error) {
        recommendation.state = risk.error;
        recommendation.nextStep = `${risk.message} No manual entry is recommended until risk can be calculated.`;
        return res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
      }
      recommendation.suggestedEntry = limit;
      recommendation.suggestedTrigger = Math.round((limit - 0.5) * 100) / 100;
      recommendation.suggestedLimit = limit;
      recommendation.suggestedStop = risk.stopPlan.stop;
      recommendation.riskBudget = risk.budget;
      recommendation.nextStep = `Manual SAHI action: review a BUY SL-LMT for GOLDM ${entrySide}, trigger ₹${recommendation.suggestedTrigger.toFixed(2)} and limit ₹${limit.toFixed(2)} (₹0.50 gap). If filled, place/verify a protective stop near ₹${risk.stopPlan.stop.toFixed(2)} based on the ₹${risk.riskLimit.toFixed(2)} per-trade loss cap. The strategy Low is ₹${risk.strategyStopPlan.stop.toFixed(2)}; where that stop implies higher risk, the cap-based stop is closer. This is an estimate from the proposed limit—recalculate using your actual average fill and quantity. ${risk.stopPlan.thresholdMet ? '' : `Even the nearest valid stop estimates ₹${risk.stopPlan.estimatedRisk.toFixed(2)} risk, above the cap; the current lot size cannot meet the threshold. `}Trade Guardian cannot place GOLDM orders.`;
    } else if (signal && !activeEntry) {
      recommendation.state = 'WAITING_FOR_ENTRY';
      recommendation.nextStep = `Signal confirmed; monitor GOLDM ${entrySide}. At High ₹${input.high.toFixed(2)}, review a BUY SL-LMT with trigger at High and limit ₹${(input.high + 0.5).toFixed(2)}. Check SAHI before placing.`;
    }
    res.json({ date: today, expiry: input.expiry, strike: input.strike, levels: { high: input.high, low: input.low, targets: input.targets }, liveQuotes: { ce: ceQuote, pe: peQuote }, recommendation, run });
  } catch (error) { res.status(400).json({ error: error.message }); }
};
async function runGoldmSahiMonitor(input) {
  const captured = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await goldmSahiMonitorHandler({ body: input }, captured);
  if (captured.statusCode >= 400) throw new Error(captured.body?.error || `SAHI GOLDM monitor failed (HTTP ${captured.statusCode}).`);
  return captured.body;
}
async function appendGoldmMonitorTimeline(events, date = mongoStore.todayIST()) {
  if (!events.length) return;
  try {
    const existing = await mongoStore.getTimeline('GOLDM', date);
    const keyOf = event => `${event.type || event.state}:${event.timestamp || event.at || ''}:${event.target || ''}:${event.price || ''}`;
    const known = new Set(existing.map(keyOf));
    const additions = events.filter(event => !known.has(keyOf(event)));
    if (additions.length) await mongoStore.putTimeline('GOLDM', date, [...existing, ...additions].slice(-500));
  } catch (error) { console.error(`Could not save GOLDM monitor timeline: ${error.message}`); }
}
async function tickGoldmSahiMonitor() {
  if (!goldmSahiMonitor.active || goldmSahiMonitor.inFlight) return;
  if (goldmSahiMonitor.startedDate !== mongoStore.todayIST()) {
    goldmSahiMonitor.active = false;
    goldmSahiMonitor.input = null;
    goldmSahiMonitor.snapshot = null;
    if (goldmSahiMonitor.timer) clearInterval(goldmSahiMonitor.timer);
    goldmSahiMonitor.timer = null;
    try { await mongoStore.putTemporary(GOLDM_SAHI_MONITOR_KEY, { active: false }); } catch (error) { console.error(`Could not clear the expired GOLDM SAHI monitor: ${error.message}`); }
    return;
  }
  goldmSahiMonitor.lastAttemptAt = Date.now();
  if (!goldmMonitorSessionOpen()) return;
  const readPause = sahi.readPauseStatus();
  if (readPause.manualPaused || readPause.cooldownActive) return;
  goldmSahiMonitor.inFlight = true;
  try {
    const snapshot = await runGoldmSahiMonitor(goldmSahiMonitor.input);
    if (!goldmSahiMonitor.active) return;
    goldmSahiMonitor.snapshot = snapshot;
    goldmSahiMonitor.lastSuccessAt = Date.now();
    goldmSahiMonitor.error = null;
    const events = goldmSahiMonitor.snapshot?.run?.events || [];
    const now = goldmSahiMonitor.lastSuccessAt;
    const strategyMessage = goldmSahiMonitor.snapshot?.recommendation?.nextStep;
    const statusEvent = { type: 'STRATEGY_CHECK', timestamp: now, message: strategyMessage || 'SAHI market data refreshed; review the current strategy status.' };
    await appendGoldmMonitorTimeline([...events, statusEvent]);
  } catch (error) {
    if (goldmSahiMonitor.active) {
      goldmSahiMonitor.error = error.message || 'GOLDM SAHI monitor refresh failed.';
      console.error(`Background GOLDM SAHI monitor failed: ${goldmSahiMonitor.error}`);
      await appendGoldmMonitorTimeline([{ type: 'MONITOR_POLL_ERROR', timestamp: Date.now(), message: `SAHI market-data check failed: ${goldmSahiMonitor.error}` }]);
    }
  } finally { goldmSahiMonitor.lastAttemptAt = Date.now(); goldmSahiMonitor.inFlight = false; }
}
function startGoldmSahiMonitorScheduler() {
  if (!goldmSahiMonitor.timer) {
    const interval = goldmMonitorStatus().pollIntervalMs;
    goldmSahiMonitor.timer = setInterval(() => { tickGoldmSahiMonitor().catch(error => console.error(`GOLDM SAHI monitor tick failed: ${error.message}`)); }, interval);
    goldmSahiMonitor.timer.unref?.();
    console.log(`Read-only GOLDM SAHI monitor scheduler enabled; polling every ${interval}ms while active and in session.`);
  }
  tickGoldmSahiMonitor().catch(error => console.error(`Initial GOLDM SAHI monitor read failed: ${error.message}`));
}
app.get('/api/sahi/goldm/live-monitor/status', appAuth.requireOwnerSession, (_req, res) => res.json(goldmMonitorStatus()));
app.post('/api/sahi/goldm/live-monitor/start', appAuth.requireOwnerSession, async (req, res) => {
  try {
    if (!sahi.configured()) return res.status(503).json({ error: 'Configure SAHI read-only market-data credentials before starting the GOLDM monitor.' });
    const date = mongoStore.todayIST();
    const input = paperTrading.validate({ ...(req.body || {}), underlying: 'GOLDM', date });
    // Persist the monitor plan until midnight IST. The backend worker keeps
    // refreshing while the browser navigates, reloads, or closes its tab.
    await mongoStore.putTemporary(GOLDM_SAHI_MONITOR_KEY, { active: true, input, date, startedAt: Date.now() }, date);
    goldmSahiMonitor.active = true;
    goldmSahiMonitor.input = input;
    goldmSahiMonitor.startedAt = Date.now();
    goldmSahiMonitor.startedDate = date;
    goldmSahiMonitor.lastAttemptAt = null;
    goldmSahiMonitor.lastSuccessAt = null;
    goldmSahiMonitor.snapshot = null;
    goldmSahiMonitor.error = null;
    startGoldmSahiMonitorScheduler();
    const startedEvent = { type: 'MONITOR_STARTED', timestamp: Date.now(), message: 'Read-only GOLDM monitoring started. SAHI market data is checked every 30 seconds during the session; no broker orders are placed.' };
    try {
      const history = await mongoStore.getTimeline('GOLDM', date);
      await mongoStore.putTimeline('GOLDM', date, [...history, startedEvent].slice(-500));
    } catch (error) { console.error(`Could not save GOLDM monitor start event: ${error.message}`); }
    res.json({ ...goldmMonitorStatus(), startedEvent });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
app.post('/api/sahi/goldm/live-monitor/stop', appAuth.requireOwnerSession, async (_req, res) => {
  goldmSahiMonitor.active = false;
  if (goldmSahiMonitor.timer) clearInterval(goldmSahiMonitor.timer);
  goldmSahiMonitor.timer = null;
  goldmSahiMonitor.input = null;
  goldmSahiMonitor.snapshot = null;
  goldmSahiMonitor.error = null;
  try { await mongoStore.putTemporary(GOLDM_SAHI_MONITOR_KEY, { active: false }, mongoStore.todayIST()); }
  catch (error) { return res.status(503).json({ error: `Monitor stopped in this backend process, but its saved start state could not be cleared: ${error.message}`, ...goldmMonitorStatus() }); }
  res.json(goldmMonitorStatus());
});
// Read-only SAHI market monitor for GOLDM. This endpoint only reads option
// candles and quotes; it never submits, modifies, or cancels broker orders.
app.post('/api/sahi/goldm/live-monitor', appAuth.requireOwnerSession, goldmSahiMonitorHandler);
// Keep the previous path working for already deployed frontend versions.
app.post('/api/goldm/live-monitor', appAuth.requireOwnerSession, goldmSahiMonitorHandler);
app.get('/api/nifty/live-plan', async (_req, res) => {
  const live = liveNifty.status();
  // Reuse the shared account poll while the NIFTY status page is open.
  // A disarmed strategy has no monitor reads of its own.
  if (!live.armed && Date.now() - Math.max(cache.attempted.positions, cache.attempted.orders) >= 60000) {
    await poll();
  }
  const accountReadAt = cache.times.positions && cache.times.orders
    ? Math.min(cache.times.positions, cache.times.orders) : null;
  res.json({ ...live, lastAccountReadAt: accountReadAt });
});
// Read the currently tracked entry from SAHI after a broker-side edit. This
// endpoint updates only the app's local snapshot/history; it never writes an order.
app.post('/api/nifty/live-plan/refresh-order-status', async (req, res) => {
  try {
    res.json(await liveNifty.refreshTrackedEntryOrder(req.get('X-Live-Order-Key')));
  } catch (error) {
    const retryAfterSeconds = Number(error.retryAfterMs) > 0 ? Math.max(1, Math.ceil(Number(error.retryAfterMs) / 1000)) : undefined;
    if (retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
    const statusCode = Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 400;
    res.status(statusCode).json({ error: error.message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}), livePlan: liveNifty.status() });
  }
});
app.post('/api/nifty/live-plan/arm', async (req, res) => {
  try {
    const result = await liveNifty.arm(req.body || {}, req.get('X-Live-Order-Key'));
    res.json(result);
  } catch (error) {
    const rateLimited = error.status === 429;
    const retryAfterSeconds = rateLimited ? Math.max(1, Math.ceil(Number(error.retryAfterMs || 0) / 1000)) : undefined;
    if (retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
    const readPause = { ...sahi.readPauseStatus(), livePlanArmed: anyLivePlanArmed() };
    const statusCode = rateLimited ? 429 : (Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 400);
    res.status(statusCode).json({ error: error.message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}), readPause, livePlan: liveNifty.status() });
  }
});
app.post('/api/nifty/live-plan/disarm', async (req, res) => {
  try { res.json(await liveNifty.disarm(req.get('X-Live-Order-Key'))); }
  catch (error) {
    const rateLimited = error.status === 429;
    const retryAfterSeconds = rateLimited ? Math.max(1, Math.ceil(Number(error.retryAfterMs || 0) / 1000)) : undefined;
    if (retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
    const statusCode = rateLimited ? 429 : (Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 400);
    res.status(statusCode).json({ error: error.message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) });
  }
});
app.post('/api/nifty/live-plan/protection/preview', async (req, res) => {
  try { res.json(await liveNifty.previewProtectionRestore(req.get('X-Live-Order-Key'))); }
  catch (error) {
    const rateLimited = error.status === 429;
    const retryAfterSeconds = rateLimited ? Math.max(1, Math.ceil(Number(error.retryAfterMs || 0) / 1000)) : undefined;
    if (retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
    const statusCode = rateLimited ? 429 : (Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 400);
    res.status(statusCode).json({ error: error.message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}), readPause: { ...sahi.readPauseStatus(), livePlanArmed: anyLivePlanArmed() }, livePlan: liveNifty.status() });
  }
});
app.post('/api/nifty/live-plan/protection/restore', async (req, res) => {
  try { res.json(await liveNifty.restoreProtection(req.get('X-Live-Order-Key'), req.body?.previewId)); }
  catch (error) {
    const rateLimited = error.status === 429;
    const retryAfterSeconds = rateLimited ? Math.max(1, Math.ceil(Number(error.retryAfterMs || 0) / 1000)) : undefined;
    if (retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
    const statusCode = rateLimited ? 429 : (Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 400);
    res.status(statusCode).json({ error: error.message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}), readPause: { ...sahi.readPauseStatus(), livePlanArmed: anyLivePlanArmed() }, livePlan: liveNifty.status() });
  }
});
app.post('/api/nifty/live-plan/recovery/preview', async (req, res) => {
  try { res.json(await liveNifty.previewExistingPosition(req.body || {}, req.get('X-Live-Order-Key'))); }
  catch (error) {
    const rateLimited = error.status === 429;
    const retryAfterSeconds = rateLimited ? Math.max(1, Math.ceil(Number(error.retryAfterMs || 0) / 1000)) : undefined;
    if (retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
    const statusCode = rateLimited ? 429 : (Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 400);
    res.status(statusCode).json({ error: error.message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}), readPause: { ...sahi.readPauseStatus(), livePlanArmed: anyLivePlanArmed() }, livePlan: liveNifty.status() });
  }
});
app.post('/api/nifty/live-plan/recovery/orders', async (req, res) => {
  try { res.json(await liveNifty.listRecoveryOrders(req.body || {}, req.get('X-Live-Order-Key'))); }
  catch (error) {
    const rateLimited = error.status === 429;
    const retryAfterSeconds = rateLimited ? Math.max(1, Math.ceil(Number(error.retryAfterMs || 0) / 1000)) : undefined;
    if (retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
    const statusCode = rateLimited ? 429 : (Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 400);
    res.status(statusCode).json({ error: error.message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}), readPause: { ...sahi.readPauseStatus(), livePlanArmed: anyLivePlanArmed() }, livePlan: liveNifty.status() });
  }
});
app.post('/api/nifty/live-plan/manual-order/start', async (req, res) => {
  try {
    if (typeof liveNifty.startManualOrderTracking !== 'function') {
      const error = new Error('Backend deployment is incomplete: server.js has the manual-order route, but liveNifty.js is missing its tracker. Deploy both files from backend main and restart the service.');
      error.status = 503;
      throw error;
    }
    res.json(await liveNifty.startManualOrderTracking(req.body || {}, req.get('X-Live-Order-Key'), req.body?.orderId));
  }
  catch (error) {
    const rateLimited = error.status === 429;
    const retryAfterSeconds = rateLimited ? Math.max(1, Math.ceil(Number(error.retryAfterMs || 0) / 1000)) : undefined;
    if (retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
    const statusCode = rateLimited ? 429 : (Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 400);
    res.status(statusCode).json({ error: error.message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}), readPause: { ...sahi.readPauseStatus(), livePlanArmed: anyLivePlanArmed() }, livePlan: liveNifty.status() });
  }
});
app.post('/api/nifty/live-plan/manual-order/stop', async (req, res) => {
  try {
    if (typeof liveNifty.stopManualOrderTracking !== 'function') {
      const error = new Error('Backend deployment is incomplete: deploy liveNifty.js and server.js together, then restart the backend.');
      error.status = 503;
      throw error;
    }
    res.json(liveNifty.stopManualOrderTracking(req.get('X-Live-Order-Key')));
  }
  catch (error) { res.status(Number(error.status) >= 400 ? Number(error.status) : 400).json({ error: error.message, livePlan: liveNifty.status() }); }
});
app.post('/api/nifty/live-plan/recovery/confirm', async (req, res) => {
  try { res.json(await liveNifty.recoverExistingPosition(req.get('X-Live-Order-Key'), req.body?.previewId)); }
  catch (error) {
    const rateLimited = error.status === 429;
    const retryAfterSeconds = rateLimited ? Math.max(1, Math.ceil(Number(error.retryAfterMs || 0) / 1000)) : undefined;
    if (retryAfterSeconds) res.set('Retry-After', String(retryAfterSeconds));
    const statusCode = rateLimited ? 429 : (Number(error.status) >= 400 && Number(error.status) < 600 ? Number(error.status) : 400);
    res.status(statusCode).json({ error: error.message, ...(retryAfterSeconds ? { retryAfterSeconds } : {}), readPause: { ...sahi.readPauseStatus(), livePlanArmed: anyLivePlanArmed() }, livePlan: liveNifty.status() });
  }
});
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
async function start() {
  giftNiftyLive.schedule();
  const mongoConnected = await mongoStore.initialize();
  if (process.env.MONGODB_URI && !mongoConnected) throw new Error('MongoDB was configured but could not be initialized.');
  if (mongoConnected) {
    await Promise.all([guardian.initializeMongo(), paperTrading.initializeMongo(), livePlanHistory.initializeMongo()]);
    const savedGoldmMonitor = await mongoStore.getTemporary(GOLDM_SAHI_MONITOR_KEY);
    if (savedGoldmMonitor?.active && savedGoldmMonitor.date === mongoStore.todayIST() && savedGoldmMonitor.input && sahi.configured()) {
      goldmSahiMonitor.active = true;
      goldmSahiMonitor.input = savedGoldmMonitor.input;
      goldmSahiMonitor.startedAt = Number(savedGoldmMonitor.startedAt) || Date.now();
      goldmSahiMonitor.startedDate = savedGoldmMonitor.date;
      startGoldmSahiMonitorScheduler();
      console.log('Restored today’s active read-only GOLDM SAHI monitor from MongoDB.');
    }
  }
  app.listen(port, host, () => {
    console.log(`SAHI Trade Guardian API listening on http://${host}:${port}; MongoDB ${mongoConnected ? 'connected' : 'not configured'}.`);
    if (mongoConnected && sahiPollingEnabled() && sahi.configured()) {
      const ledgerPollMs = Math.max(60000, Number(process.env.NIFTY_LEDGER_POLL_MS || 60000));
      poll().catch(error => console.error(`Initial SAHI order sync failed: ${error.message}`));
      const ledgerTimer = setInterval(() => poll().catch(error => console.error(`Background SAHI order sync failed: ${error.message}`)), ledgerPollMs);
      ledgerTimer.unref();
      console.log(`MongoDB SAHI NIFTY/GOLDM order ledger enabled; background refresh every ${ledgerPollMs}ms during supported sessions.`);
    }
  });
}
start().catch(error => { console.error(`Backend startup failed: ${error.message}`); process.exit(1); });
