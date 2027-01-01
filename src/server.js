require('dotenv').config();

const crypto = require('node:crypto');
const express = require('express');
const cors = require('cors');
const mongoStore = require('./mongoStore');
const appAuth = require('./appAuth');
const marketData = require('./sahiMarketData');
const sahiOrders = require('./sahiOrders');
const liveArm = require('./liveArm');
const liveExecution = require('./liveExecution');
const scalperLive = require('./scalperLive');
const { normalizeConfig: normalizeScalperConfig } = require('./scalperEngine');
const { normalizeS1Config } = require('./scalperStrategy1');
const { LAB_ROUND, LAB_STRATEGIES, normalizeLabConfig, normalizeDonchian10Config } = require('./scalperLab');

const app = express();
const allowedOrigins = (process.env.CLIENT_ORIGIN || 'http://localhost:5173')
  .split(',').map(value => {
    try { return new URL(value.trim()).origin; } catch { return null; }
  }).filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-App-Data-Key', 'X-App-CSRF'],
  credentials: true
}));
app.use(express.json({ limit: '2mb' }));

function validMarket(value) { return ['NIFTY', 'GOLDM'].includes(String(value || '').toUpperCase()); }
function validDate(value) { return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')); }

app.get('/api/health', (_req, res) => res.json({
  ok: true,
  mode: 'Trade Guardian rebuild',
  storage: mongoStore.status(),
  marketData: marketData.status(),
  liveTrading: { enabled: liveArm.status(mongoStore.todayIST()).armed && sahiOrders.status().writeEnabled, armed: liveArm.status(mongoStore.todayIST()).armed, orderWriteApiEnabled: sahiOrders.status().writeEnabled, automaticStrategyExecutionEnabled: liveExecution.status().length > 0, plans: liveExecution.status(), orderJournal: sahiOrders.status() },
  backtesting: { enabled: true, mode: 'PAPER_ONLY', source: 'uploaded_or_SAHI_historical_candles' }
}));

app.get('/api/auth/session', (req, res) => {
  const configured = Boolean(process.env.APP_OWNER_PASSWORD && (process.env.APP_SESSION_SECRET || process.env.DATABASE_ACCESS_KEY || process.env.APP_DATA_KEY));
  if (!configured) return res.status(503).json({ authenticated: false, configured: false, error: 'Private sign-in is not configured on the backend.' });
  const session = appAuth.sessionFromRequest(req);
  if (!session) return res.json({ authenticated: false, configured: true });
  res.json({ authenticated: true, configured: true, csrfToken: session.csrf, expiresAt: session.exp });
});

app.post('/api/auth/login', (req, res) => {
  const configured = Boolean(process.env.APP_OWNER_PASSWORD && (process.env.APP_SESSION_SECRET || process.env.DATABASE_ACCESS_KEY || process.env.APP_DATA_KEY));
  if (!configured) return res.status(503).json({ error: 'Set APP_OWNER_PASSWORD and APP_SESSION_SECRET on the backend.' });
  if (!appAuth.safeEqual(process.env.APP_OWNER_PASSWORD, req.body?.password)) return res.status(401).json({ error: 'Password is incorrect.' });
  try {
    const session = appAuth.issueSession();
    appAuth.setCookie(res, session.token, session.maxAge);
    res.json({ authenticated: true, csrfToken: session.csrf, expiresAt: Date.now() + session.maxAge * 1000 });
  } catch (error) { res.status(503).json({ error: error.message }); }
});

app.post('/api/auth/logout', appAuth.requireOwnerSession, (_req, res) => {
  appAuth.clearCookie(res);
  res.json({ ok: true });
});

app.use('/api/storage', appAuth.requireOwnerSession);
app.get('/api/storage/status', (_req, res) => res.json(mongoStore.status()));
app.get('/api/storage/inputs', async (req, res) => {
  try {
    const scope = String(req.query.scope || '');
    const market = String(req.query.market || '').toUpperCase();
    const date = String(req.query.date || '');
    if (scope !== 'paper' || !validMarket(market) || !validDate(date)) return res.status(400).json({ error: 'Supply a valid paper scope, market and date.' });
    res.json({ scope, market, date, input: await mongoStore.getInput(scope, market, date) });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.put('/api/storage/inputs', async (req, res) => {
  try {
    const { scope, date, input } = req.body || {};
    const market = String(req.body?.market || '').toUpperCase();
    if (scope !== 'paper' || !validMarket(market) || !validDate(date) || !input || typeof input !== 'object' || Array.isArray(input)) return res.status(400).json({ error: 'Supply a valid paper scope, market, date and input object.' });
    await mongoStore.putInput(scope, market, date, input);
    res.json({ ok: true });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.post('/api/storage/inputs/import', async (req, res) => {
  try {
    const records = req.body?.records;
    if (!Array.isArray(records) || records.length > 500) return res.status(400).json({ error: 'Supply up to 500 dated input records.' });
    for (const record of records) {
      const scope = String(record?.scope || '');
      const market = String(record?.market || '').toUpperCase();
      const date = String(record?.date || '');
      if (scope !== 'paper' || !validMarket(market) || !validDate(date) || !record?.input || typeof record.input !== 'object') continue;
      await mongoStore.importInputIfMissing(scope, market, date, record.input);
    }
    res.json({ ok: true, imported: records.length });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.delete('/api/storage/inputs', async (req, res) => {
  try {
    const scope = String(req.query.scope || '');
    const market = String(req.query.market || '').toUpperCase();
    const date = String(req.query.date || '');
    if (scope !== 'paper' || !validMarket(market) || !validDate(date)) return res.status(400).json({ error: 'Supply a valid paper scope, market and date.' });
    await mongoStore.deleteInput(scope, market, date);
    res.json({ ok: true });
  } catch (error) { res.status(503).json({ error: error.message }); }
});
app.get('/api/paper/runs', appAuth.requireOwnerSession, async (_req, res) => {
  try { res.json({ runs: await mongoStore.recentPaperRuns() }); }
  catch (error) { res.status(503).json({ error: error.message }); }
});
app.post('/api/paper/runs', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const run = req.body;
    if (!run || typeof run !== 'object' || Array.isArray(run)) return res.status(400).json({ error: 'Supply a run record.' });
    await mongoStore.savePaperRun({ ...run, id: String(run.id || crypto.randomUUID()) });
    res.json({ ok: true });
  } catch (error) { res.status(503).json({ error: error.message }); }
});

app.get('/api/settings/risk', appAuth.requireOwnerSession, async (_req, res) => {
  try {
    const defaults = await mongoStore.getRiskDefaults();
    res.json({ defaults, persisted: mongoStore.status().connected });
  } catch (error) { res.status(503).json({ error: error.message }); }
});

app.put('/api/settings/risk', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const saved = await mongoStore.saveRiskDefaults(req.body || {});
    res.json({ defaults: saved, persisted: saved.persisted });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.get('/api/reports', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const reports = await mongoStore.listBacktestReports({
      kind: req.query.kind ? String(req.query.kind) : null,
      keyDate: req.query.date ? String(req.query.date) : null,
      limit: Number(req.query.limit) || 30,
    });
    res.json({ reports, persisted: mongoStore.status().connected });
  } catch (error) { res.status(503).json({ error: error.message }); }
});

app.get('/api/reports/:id', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const report = await mongoStore.getBacktestReportById(req.params.id);
    if (!report) return res.status(404).json({ error: 'Saved report not found.' });
    res.json({ report, cached: true });
  } catch (error) { res.status(503).json({ error: error.message }); }
});

app.delete('/api/reports/:id', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const result = await mongoStore.deleteBacktestReportById(req.params.id);
    if (!result.persisted) return res.status(503).json({ error: 'MongoDB persistence is unavailable.' });
    if (!result.deletedCount) return res.status(404).json({ error: 'Saved report not found.' });
    res.json({ ok: true, deletedCount: result.deletedCount });
  } catch (error) { res.status(503).json({ error: error.message }); }
});

app.post('/api/reports/bulk-delete', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : null;
    const kind = req.body?.kind ? String(req.body.kind) : null;
    if ((!ids || !ids.length) && !kind) {
      return res.status(400).json({ error: 'Supply report ids or a report kind to delete.' });
    }
    const result = await mongoStore.deleteBacktestReports({ ids, kind });
    if (!result.persisted) return res.status(503).json({ error: 'MongoDB persistence is unavailable.' });
    res.json({ ok: true, deletedCount: result.deletedCount });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/paper/nifty-v2', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const payload = req.body || {};
    const forceRefresh = Boolean(payload.forceRefresh);
    const cacheParams = { ...payload };
    delete cacheParams.forceRefresh;
    delete cacheParams.ceCandles;
    delete cacheParams.peCandles;
    const keyDate = String(payload.date || mongoStore.todayIST());
    const paramsHash = mongoStore.hashReportParams('NIFTY_V2', {
      ...cacheParams,
      ceCount: Array.isArray(payload.ceCandles) ? payload.ceCandles.length : 0,
      peCount: Array.isArray(payload.peCandles) ? payload.peCandles.length : 0,
    });
    if (!forceRefresh) {
      const cached = await mongoStore.findBacktestReport('NIFTY_V2', paramsHash);
      if (cached?.result) {
        return res.json({ ...cached.result, cached: true, reportId: cached.id, savedAt: cached.createdAt });
      }
    }
    const result = require('./niftyV2/replay').replay(payload);
    const saved = await mongoStore.saveBacktestReport({
      kind: 'NIFTY_V2',
      keyDate,
      label: `NIFTY V2 · ${keyDate}`,
      paramsHash,
      params: cacheParams,
      metrics: result?.metrics || result?.summary || null,
      result,
    });
    res.json({ ...result, cached: false, reportId: saved.id, savedAt: saved.createdAt, persisted: saved.persisted });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/paper/backtest', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const { runBacktest } = require('./backtestEngine');
    const requestBody = req.body || {};
    const forceRefresh = Boolean(requestBody.forceRefresh);
    const market = String(requestBody.config?.market || '').toUpperCase();
    const kind = market === 'GOLDM' ? 'GOLDM_V1' : 'NIFTY_V1';
    const keyDate = String(requestBody.date || mongoStore.todayIST());
    const lots = Math.max(1, Number(requestBody.config?.lots || 1));
    const defaults = mongoStore.getRiskDefaultsSync();
    const capitalProtection = market === 'NIFTY' ? {
      enabled: true,
      maxDailyLossInr: Math.max(defaults.v1MaxLossPerLotInr, lots * defaults.v1MaxLossPerLotInr),
      profitFloorActivationInr: Math.max(defaults.v1ProfitFloorPerLotInr, lots * defaults.v1ProfitFloorPerLotInr),
      profitFloorPct: defaults.v1ProfitFloorPct,
      maxConsecutiveLosses: defaults.v1MaxConsecutiveLosses,
      maxTradesPerDay: defaults.v1MaxTradesPerDay,
    } : null;
    const cacheParams = { date: keyDate, market, config: requestBody.config || {}, capitalProtection, source: requestBody.source || '' };
    const paramsHash = mongoStore.hashReportParams(kind, cacheParams);
    if (!forceRefresh) {
      const cached = await mongoStore.findBacktestReport(kind, paramsHash);
      if (cached?.result) {
        return res.json({ result: cached.result, persisted: true, cached: true, reportId: cached.id, savedAt: cached.createdAt });
      }
    }
    const otherMarket = market === 'NIFTY' ? 'GOLDM' : market === 'GOLDM' ? 'NIFTY' : null;
    const otherRun = otherMarket ? await mongoStore.latestPaperRunForDateMarket(requestBody.date, otherMarket) : null;
    const otherLossInr = Math.max(0, -Number(otherRun?.metrics?.netPnlInr || 0));
    const effectiveRequest = {
      ...requestBody,
      config: {
        ...(requestBody.config || {}),
        dailyLossSoFarInr: otherLossInr,
        ...(capitalProtection ? { capitalProtection } : {}),
      },
    };
    const result = runBacktest(effectiveRequest);
    result.dailyRiskContext = { combinedDailyLossCapInr: 5000, otherMarketLossCountedInr: otherLossInr, otherMarket: otherRun ? otherMarket : null };
    if (otherLossInr > 0) result.assumptions.push(`Combined NIFTY/GOLDM daily loss budget counts ₹${otherLossInr.toFixed(2)} net loss from the latest ${otherMarket} replay saved for this date.`);
    const saved = { id: crypto.randomUUID(), ...result, configuration: effectiveRequest.config };
    await mongoStore.savePaperRun(saved);
    const report = await mongoStore.saveBacktestReport({
      kind,
      keyDate,
      label: `${market} V1 · ${keyDate} · Lots ${requestBody.config?.lots || 1}`,
      paramsHash,
      params: cacheParams,
      metrics: result.metrics || null,
      result: saved,
    });
    res.json({ result: saved, persisted: mongoStore.status().connected, cached: false, reportId: report.id, savedAt: report.createdAt });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/paper/monitor', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const { runBacktest } = require('./backtestEngine');
    const requestBody = req.body || {};
    const market = String(requestBody.config?.market || '').toUpperCase();
    if (!validMarket(market) || requestBody.date !== mongoStore.todayIST()) return res.status(400).json({ error: 'Live read-only monitoring requires NIFTY or GOLDM candles from today in IST.' });
    const otherMarket = market === 'NIFTY' ? 'GOLDM' : 'NIFTY';
    const otherRun = await mongoStore.latestPaperRunForDateMarket(requestBody.date, otherMarket);
    const config = { ...(requestBody.config || {}), dailyLossSoFarInr: Math.max(0, -Number(otherRun?.metrics?.netPnlInr || 0)) };
    const isCompleted = row => {
      const timestamp = Number(Array.isArray(row) ? row[0] : row?.timestamp);
      return Number.isSafeInteger(timestamp) && timestamp + 5 * 60 * 1000 <= Date.now();
    };
    const ceCandles = (requestBody.ceCandles || []).filter(isCompleted);
    const peCandles = (requestBody.peCandles || []).filter(isCompleted);
    if (!ceCandles.length || !peCandles.length) return res.status(425).json({ error: 'Waiting for completed paired SAHI 5-minute candles for today.' });
    const result = runBacktest({ ...requestBody, config, ceCandles, peCandles, source: 'SAHI_LIVE_READ_ONLY' });
    res.json({ monitoring: true, brokerOrdersEnabled: false, result });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.get('/api/market/contracts', appAuth.requireOwnerSession, async (req, res) => {
  try { res.json(await marketData.contracts(req.query.market, req.query.date || null, req.query.v2==='1')); }
  catch (error) { res.status(Number(error.status) || 400).json({ error: error.message, code: error.code || 'CONTRACTS_UNAVAILABLE' }); }
});

app.get('/api/market/candles', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const candles = await marketData.candles({ instrumentId: req.query.instrumentId, size: req.query.size, from: Number(req.query.from), to: Number(req.query.to), oi: req.query.oi === 'true' });
    res.json(candles);
  } catch (error) { res.status(Number(error.status) || 400).json({ error: error.message, code: error.code || 'CANDLES_UNAVAILABLE', ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) }); }
});

app.post('/api/market/quotes', appAuth.requireOwnerSession, async (req, res) => {
  try { res.json(await marketData.quotes(req.body?.instrumentIds)); }
  catch (error) { res.status(Number(error.status) || 400).json({ error: error.message, code: error.code || 'QUOTES_UNAVAILABLE', ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) }); }
});

app.get('/api/live/orders', appAuth.requireOwnerSession, async (_req, res) => {
  try {
    const result = await sahiOrders.orders();
    const orders = liveExecution.extractOrders(result);
    if (!orders) throw Error('Unrecognized SAHI order book response. Check orders directly in SAHI.');
    res.json({ orders, fetchedAt: Date.now(), liveExecutionEnabled: false, orderWriteApiEnabled: sahiOrders.status().writeEnabled });
  } catch (error) {
    res.status(Number(error.status) || 503).json({ error: error.message, code: error.code || 'SAHI_ORDER_BOOK_UNAVAILABLE' });
  }
});
app.get('/api/live/arm', appAuth.requireOwnerSession, (_req, res) => res.json(liveArm.status(mongoStore.todayIST())));
app.get('/api/live/status', appAuth.requireOwnerSession, (_req, res) => res.json({ arm: liveArm.status(mongoStore.todayIST()), plans: liveExecution.status(), orderWriteApiEnabled: sahiOrders.status().writeEnabled }));
app.post('/api/live/sync', appAuth.requireOwnerSession, async (req, res) => {
  try { res.json(await liveExecution.syncBrokerOrders(req.body?.market || 'NIFTY')); }
  catch (error) { res.status(Number(error.status) || 503).json({ error: error.message, code: error.code || 'SAHI_ORDER_SYNC_FAILED', ...(error.details ? { details: error.details } : {}) }); }
});
app.post('/api/live/arm', appAuth.requireOwnerSession, async (req, res) => {
  if(liveExecution.status().some(p=>p.date===mongoStore.todayIST() && p.market===req.body?.plan?.market))
    return res.status(409).json({error:'A plan is already active for this market. Check the live monitor.'});
  try {
    if (!sahiOrders.status().writeEnabled) return res.status(503).json({ error: 'Configure the SAHI order credentials and LIVE_ORDER_ARM_KEY in the backend environment before arming.' });
    const armed = liveArm.arm(mongoStore.todayIST(), req.body?.key);
    const plan = await liveExecution.armMarket(req.body?.plan || {});
    res.json({ ...armed, plan });
  }
  catch (error) { liveArm.disarm(); res.status(error.status || 400).json({ error: error.message }); }
});
app.delete('/api/live/arm', appAuth.requireOwnerSession, async (_req, res) => {
  try { const execution = await liveExecution.disarm(); res.json({ ...liveArm.disarm(), execution }); }
  catch (error) { res.status(error.status || 503).json({ error: error.message }); }
});

// === Live NIFTY Scalping Machine & Backtest (isolated from V1) ===
app.get('/api/scalper/status', appAuth.requireOwnerSession, (_req, res) => {
  res.json({
    ...scalperLive.status(),
    orderWriteApiEnabled: sahiOrders.status().writeEnabled,
    globalArmed: liveArm.status(mongoStore.todayIST()).armed,
  });
});
app.get('/api/scalper/recommend', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const rec = await scalperLive.recommendDynamicStrike({
      expiry: req.query.expiry || null,
      v1Plans: liveExecution.status(),
    });
    res.json(rec);
  } catch (error) {
    res.status(Number(error.status) || 400).json({ error: error.message });
  }
});
app.post('/api/scalper/arm', appAuth.requireOwnerSession, async (req, res) => {
  try {
    if (!sahiOrders.status().writeEnabled) {
      return res.status(503).json({ error: 'Configure SAHI order credentials and LIVE_ORDER_ARM_KEY in backend env before arming Live Scalper.' });
    }
    if (!liveArm.status(mongoStore.todayIST()).armed) {
      liveArm.arm(mongoStore.todayIST(), req.body?.key);
    }
    const status = await scalperLive.arm({
      contract: req.body?.contract || null,
      expiry: req.body?.expiry || null,
      dynamicStrike: Boolean(req.body?.dynamicStrike),
      config: req.body?.config || {},
      v1Plans: liveExecution.status(),
    });
    res.json({ ...status, orderWriteApiEnabled: true, globalArmed: true });
  } catch (error) {
    res.status(Number(error.status) || 400).json({ error: error.message });
  }
});
app.delete('/api/scalper/arm', appAuth.requireOwnerSession, async (_req, res) => {
  try { res.json(await scalperLive.disarm()); }
  catch (error) { res.status(Number(error.status) || 503).json({ error: error.message }); }
});
app.post('/api/scalper/exit', appAuth.requireOwnerSession, async (_req, res) => {
  try { res.json(await scalperLive.exitNow()); }
  catch (error) { res.status(Number(error.status) || 400).json({ error: error.message }); }
});
app.post('/api/scalper/sync', appAuth.requireOwnerSession, async (req, res) => {
  try { res.json(await scalperLive.sync(req.body || {})); }
  catch (error) { res.status(Number(error.status) || 400).json({ error: error.message }); }
});
app.post('/api/scalper/backtest', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const payload = req.body || {};
    const forceRefresh = Boolean(payload.forceRefresh);
    const keyDate = String(payload.date || mongoStore.todayIST());
    const strike = payload.contract?.strike ?? payload.contract?.CE?.strike ?? '';
    const expiry = payload.contract?.expiry ?? payload.contract?.CE?.expiry ?? '';
    const effectiveCfg = normalizeScalperConfig(payload.config || {});
    const cacheParams = { date: keyDate, expiry, strike, config: effectiveCfg };
    const paramsHash = mongoStore.hashReportParams('SCALPER', cacheParams);
    if (!forceRefresh) {
      const cached = await mongoStore.findBacktestReport('SCALPER', paramsHash);
      if (cached?.result) {
        return res.json({ ...cached.result, cached: true, reportId: cached.id, savedAt: cached.createdAt });
      }
    }
    const result = await scalperLive.backtest({ ...payload, config: effectiveCfg });
    const mlTag = payload.config?.maxDailyLossInr > 0 ? `ML ₹${Math.round(effectiveCfg.maxDailyLossInr / 1000 * 10) / 10}k` : `ML auto ₹${effectiveCfg.maxDailyLossInr}`;
    const roTag = effectiveCfg.enableRollover ? `RO:${effectiveCfg.maxRolloversPerDay}` : 'RO:OFF';
    const saved = await mongoStore.saveBacktestReport({
      kind: 'SCALPER',
      keyDate,
      label: `Scalper ${keyDate} · ${strike || '—'} · ${result.candleSize} · ${effectiveCfg.lots}L · ${mlTag} · ${roTag}`,
      paramsHash,
      params: cacheParams,
      metrics: result.metrics || null,
      result,
    });
    res.json({ ...result, cached: false, reportId: saved.id, savedAt: saved.createdAt, persisted: saved.persisted });
  } catch (error) { res.status(Number(error.status) || 400).json({ error: error.message }); }
});
app.post('/api/scalper/backtest-expiry', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const payload = req.body || {};
    const forceRefresh = Boolean(payload.forceRefresh);
    const keyDate = mongoStore.todayIST();
    const expiry = String(payload.expiry || '');
    const days = Number(payload.days || 5);
    const fromDate = payload.fromDate ? String(payload.fromDate) : null;
    const toDate = payload.toDate ? String(payload.toDate) : null;
    const effectiveCfg = normalizeScalperConfig(payload.config || {});
    const cacheParams = fromDate && toDate
      ? { fromDate, toDate, expiry, config: effectiveCfg }
      : { asOfDate: keyDate, expiry, days, config: effectiveCfg };
    const paramsHash = mongoStore.hashReportParams('SCALPER_EXPIRY', cacheParams);
    if (!forceRefresh) {
      const cached = await mongoStore.findBacktestReport('SCALPER_EXPIRY', paramsHash);
      if (cached?.result) {
        return res.json({ ...cached.result, cached: true, reportId: cached.id, savedAt: cached.createdAt });
      }
    }
    const result = await scalperLive.backtestExpiryDays({ ...payload, fromDate, toDate, config: effectiveCfg });
    const mlTag = payload.config?.maxDailyLossInr > 0 ? `ML ₹${Math.round(effectiveCfg.maxDailyLossInr / 1000 * 10) / 10}k` : `ML auto ₹${effectiveCfg.maxDailyLossInr}`;
    const roTag = effectiveCfg.enableRollover ? `RO:${effectiveCfg.maxRolloversPerDay}` : 'RO:OFF';
    const rangeTag = fromDate && toDate ? `${fromDate}..${toDate}` : `${days}d`;
    const saved = await mongoStore.saveBacktestReport({
      kind: 'SCALPER_EXPIRY',
      keyDate: toDate || keyDate,
      label: `Expiry ${result.expiry} · ${rangeTag} · ${result.candleSize} · ${effectiveCfg.lots}L · ${mlTag} · ${roTag}`,
      paramsHash,
      params: cacheParams,
      metrics: result.summary || null,
      result,
    });
    res.json({ ...result, cached: false, reportId: saved.id, savedAt: saved.createdAt, persisted: saved.persisted });
  } catch (error) { res.status(Number(error.status) || 400).json({ error: error.message }); }
});

app.post('/api/scalper/backtest-s1', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const payload = req.body || {};
    const forceRefresh = Boolean(payload.forceRefresh);
    const keyDate = mongoStore.todayIST();
    const expiry = String(payload.expiry || '');
    const days = Number(payload.days || 5);
    const fromDate = payload.fromDate ? String(payload.fromDate) : null;
    const toDate = payload.toDate ? String(payload.toDate) : null;
    const effectiveCfg = normalizeS1Config(payload.config || {});
    const cacheParams = fromDate && toDate
      ? { fromDate, toDate, expiry, config: effectiveCfg }
      : { asOfDate: keyDate, expiry, days, config: effectiveCfg };
    const paramsHash = mongoStore.hashReportParams('SCALPER_S1', cacheParams);
    if (!forceRefresh) {
      const cached = await mongoStore.findBacktestReport('SCALPER_S1', paramsHash);
      if (cached?.result) {
        return res.json({ ...cached.result, cached: true, reportId: cached.id, savedAt: cached.createdAt });
      }
    }
    const result = await scalperLive.backtestStrategy1({ ...payload, fromDate, toDate, config: effectiveCfg });
    const rangeTag = fromDate && toDate ? `${fromDate}..${toDate}` : `${days}d`;
    const saved = await mongoStore.saveBacktestReport({
      kind: 'SCALPER_S1',
      keyDate: toDate || keyDate,
      label: `S1 15m ${result.expiry} · ${rangeTag} · ${effectiveCfg.lots}L · T+${effectiveCfg.targetPts}`,
      paramsHash,
      params: cacheParams,
      metrics: result.summary || null,
      result,
    });
    res.json({ ...result, cached: false, reportId: saved.id, savedAt: saved.createdAt, persisted: saved.persisted });
  } catch (error) { res.status(Number(error.status) || 400).json({ error: error.message }); }
});

app.post('/api/scalper/backtest-donchian10', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const payload = req.body || {};
    const forceRefresh = Boolean(payload.forceRefresh);
    const keyDate = mongoStore.todayIST();
    const expiry = String(payload.expiry || '');
    const days = Number(payload.days || 5);
    const fromDate = payload.fromDate ? String(payload.fromDate) : null;
    const toDate = payload.toDate ? String(payload.toDate) : null;
    const effectiveCfg = normalizeDonchian10Config(payload.config || {});
    const cacheParams = fromDate && toDate
      ? { fromDate, toDate, expiry, config: effectiveCfg }
      : { asOfDate: keyDate, expiry, days, config: effectiveCfg };
    const paramsHash = mongoStore.hashReportParams('SCALPER_DONCHIAN10', cacheParams);
    if (!forceRefresh) {
      const cached = await mongoStore.findBacktestReport('SCALPER_DONCHIAN10', paramsHash);
      if (cached?.result) {
        return res.json({ ...cached.result, cached: true, reportId: cached.id, savedAt: cached.createdAt });
      }
    }
    const result = await scalperLive.backtestDonchian10({ ...payload, fromDate, toDate, config: effectiveCfg });
    const rangeTag = fromDate && toDate ? `${fromDate}..${toDate}` : `${days}d`;
    const saved = await mongoStore.saveBacktestReport({
      kind: 'SCALPER_DONCHIAN10',
      keyDate: toDate || keyDate,
      label: `Donchian-10 ${result.expiry} · ${rangeTag} · ${effectiveCfg.lots}L · SL ${effectiveCfg.stopLossPts}`,
      paramsHash,
      params: cacheParams,
      metrics: result.summary || null,
      result,
    });
    res.json({ ...result, cached: false, reportId: saved.id, savedAt: saved.createdAt, persisted: saved.persisted });
  } catch (error) { res.status(Number(error.status) || 400).json({ error: error.message }); }
});

app.post('/api/scalper/backtest-lab', appAuth.requireOwnerSession, async (req, res) => {
  try {
    const payload = req.body || {};
    const forceRefresh = Boolean(payload.forceRefresh);
    const keyDate = mongoStore.todayIST();
    const expiry = String(payload.expiry || '');
    const days = Number(payload.days || 5);
    const fromDate = payload.fromDate ? String(payload.fromDate) : null;
    const toDate = payload.toDate ? String(payload.toDate) : null;
    const effectiveCfg = normalizeLabConfig(payload.config || {});
    const cacheParams = fromDate && toDate
      ? { fromDate, toDate, expiry, config: effectiveCfg, strategyCount: LAB_STRATEGIES.length, labRound: LAB_ROUND }
      : { asOfDate: keyDate, expiry, days, config: effectiveCfg, strategyCount: LAB_STRATEGIES.length, labRound: LAB_ROUND };
    const paramsHash = mongoStore.hashReportParams('SCALPER_LAB', cacheParams);
    if (!forceRefresh) {
      const cached = await mongoStore.findBacktestReport('SCALPER_LAB', paramsHash);
      if (cached?.result) {
        return res.json({ ...cached.result, cached: true, reportId: cached.id, savedAt: cached.createdAt });
      }
    }
    const result = await scalperLive.backtestAllStrategies({ ...payload, fromDate, toDate, config: effectiveCfg });
    const rangeTag = fromDate && toDate ? `${fromDate}..${toDate}` : `${days}d`;
    const saved = await mongoStore.saveBacktestReport({
      kind: 'SCALPER_LAB',
      keyDate: toDate || keyDate,
      label: `All ${LAB_STRATEGIES.length} Lab ${result.expiry} · ${rangeTag} · ${effectiveCfg.lots}L · #1 ${result.winner?.id || '—'}`,
      paramsHash,
      params: cacheParams,
      metrics: result.winner ? { totalNetPnlInr: result.winner.netPnlInr, totalTrades: result.winner.totalTrades, winRatePct: result.winner.winRatePct } : null,
      result,
    });
    res.json({ ...result, cached: false, reportId: saved.id, savedAt: saved.createdAt, persisted: saved.persisted });
  } catch (error) { res.status(Number(error.status) || 400).json({ error: error.message }); }
});

app.post('/api/live/orders', appAuth.requireOwnerSession, async (req, res) => {
  try {
    if (!liveArm.status(mongoStore.todayIST()).armed) return res.status(403).json({ error: 'Enter today’s LIVE_ORDER_ARM_KEY before sending a live SAHI order.' });
    const result = await sahiOrders.placeOrder(req.body);
    res.status(201).json(result);
  } catch (error) { res.status(Number(error.status) || 400).json({ error: error.message, code: error.code || 'SAHI_ORDER_PLACE_FAILED' }); }
});
app.put('/api/live/orders/:orderId', appAuth.requireOwnerSession, async (req, res) => {
  try {
    res.json(await sahiOrders.modifyOrder(req.params.orderId, req.body));
  } catch (error) { res.status(Number(error.status) || 400).json({ error: error.message, code: error.code || 'SAHI_ORDER_MODIFY_FAILED' }); }
});
app.delete('/api/live/orders/:orderId', appAuth.requireOwnerSession, async (req, res) => {
  try {
    await sahiOrders.cancelOrder(req.params.orderId);
    res.status(204).end();
  } catch (error) { res.status(Number(error.status) || 400).json({ error: error.message, code: error.code || 'SAHI_ORDER_CANCEL_FAILED' }); }
});

app.use((_req, res) => res.status(404).json({ error: 'This endpoint is not part of the current rebuild.' }));

const port = Number(process.env.PORT || 4000);
const host = process.env.HOST || '127.0.0.1';
async function start() {
  const connected = await mongoStore.initialize();
  if (process.env.MONGODB_URI && !connected) throw new Error('MongoDB was configured but could not be initialized.');
  liveExecution.resumeArmedPlans();
  app.listen(port, host, () => console.log(`Trade Guardian API listening on http://${host}:${port}; MongoDB ${connected ? 'connected' : 'not configured'}. Current shared strategy is used for live plans; automatic orders require configured SAHI order credentials and the daily arm key.`));
}

if (require.main === module) start().catch(error => { console.error(error); process.exitCode = 1; });

module.exports = app;
