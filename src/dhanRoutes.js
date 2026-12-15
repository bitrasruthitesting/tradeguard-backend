'use strict';

const express = require('express');
const appAuth = require('./appAuth');
const dhan = require('./dhanApi');
const sahi = require('./sahi');
const scripMaster = require('./scripMaster');
const paperTrading = require('./paperTrading');
const backtestRunner = require('./backtestRunner');
const dhanMaster = require('./dhanInstrumentMaster');
const dhanCandles = require('./dhanCandles');
const { strategyProfile } = require('./strategyProfile');
const dhanLive = require('./dhanLive');
const dhanTicket = require('./dhanOrderTicket');

const router = express.Router();

function addCandleScanTimeline(run, ceCandles, peCandles, levels, sessionStart, sessionClose) {
  const peByTimestamp = new Map(peCandles.map(candle => [Number(candle[0]), candle]));
  const scans = [];
  const eligibleTimes = new Set();
  const deepThreshold = strategyProfile(levels.underlying).deepBreak;
  for (const ce of ceCandles) {
    const timestamp = Number(ce[0]);
    const pe = peByTimestamp.get(timestamp);
    if (!pe || timestamp < sessionStart || timestamp + 5 * 60_000 > sessionClose) continue;
    eligibleTimes.add(timestamp);
    const ceHigh = Number(ce[2]) / 100; const ceLow = Number(ce[3]) / 100; const ceClose = Number(ce[4]) / 100;
    const peHigh = Number(pe[2]) / 100; const peLow = Number(pe[3]) / 100; const peClose = Number(pe[4]) / 100;
    const ceBroke = Number(ce[5]) > 0 && ceHigh < levels.low;
    const peBroke = Number(pe[5]) > 0 && peHigh < levels.low;
    scans.push({
      timestamp,
      type: 'CANDLE_SCAN',
      message: `Completed 5-minute bar checked. CE close ₹${ceClose.toFixed(2)} (range ₹${ceLow.toFixed(2)}–₹${ceHigh.toFixed(2)}); PE close ₹${peClose.toFixed(2)} (range ₹${peLow.toFixed(2)}–₹${peHigh.toFixed(2)}). Full-range break below Low ₹${Number(levels.low).toFixed(2)}: CE ${ceBroke ? 'yes' : 'no'}, PE ${peBroke ? 'yes' : 'no'}. Deep break more than ₹${deepThreshold.toFixed(2)} below Low: CE ${Number(ce[5]) > 0 && ceLow < Number(levels.low) - deepThreshold ? 'yes' : 'no'}, PE ${Number(pe[5]) > 0 && peLow < Number(levels.low) - deepThreshold ? 'yes' : 'no'}.`
    });
  }
  run.events = [...(run.events || []), ...scans]
    .map((event, index) => ({ event, index }))
    .sort((left, right) => (Number(left.event.timestamp) || Number.POSITIVE_INFINITY) - (Number(right.event.timestamp) || Number.POSITIVE_INFINITY) || left.index - right.index)
    .map(item => item.event);
  run.timelineCandleCount = eligibleTimes.size;
}
let backtestBusy = false;
const contractSnapshotCache = new Map();
const contractSnapshotRequests = new Map();
let contractQuoteQueue = Promise.resolve();
let lastContractQuoteAt = 0;

function queuedContractQuote(contract) {
  const request = contractQuoteQueue.then(async () => {
    const waitMs = Math.max(0, 1100 - (Date.now() - lastContractQuoteAt));
    if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
    lastContractQuoteAt = Date.now();
    return dhan.ltp([contract]);
  });
  contractQuoteQueue = request.catch(() => {});
  return request;
}

async function getDhanContractSnapshot(underlying) {
  const cached = contractSnapshotCache.get(underlying);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (contractSnapshotRequests.has(underlying)) return contractSnapshotRequests.get(underlying);
  const request = (async () => {
    const pairs = await dhanMaster.pairs(underlying);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const activePairs = pairs.filter(pair => pair.expiry >= today);
    const referenceContract = await dhanMaster.referenceContract(underlying);
    const quoteResult = await queuedContractQuote(referenceContract);
    const quote = quoteResult?.data?.[referenceContract.exchangeSegment]?.[referenceContract.securityId]
      || quoteResult?.[referenceContract.exchangeSegment]?.[referenceContract.securityId];
    const referencePrice = Number(quote?.last_price ?? quote?.lastPrice ?? quote?.LTP);
    if (!Number.isFinite(referencePrice) || referencePrice <= 0) throw new Error(`Dhan did not return a valid ${underlying} underlying quote to locate ATM strikes.`);
    const value = { underlying, expiries: [...new Set(activePairs.map(pair => pair.expiry))], pairs: activePairs, reference: { price: referencePrice, securityId: referenceContract.securityId, exchangeSegment: referenceContract.exchangeSegment }, source: 'Dhan security master and live underlying quote' };
    contractSnapshotCache.set(underlying, { value, expiresAt: Date.now() + 30000 });
    return value;
  })();
  contractSnapshotRequests.set(underlying, request);
  try { return await request; }
  finally { if (contractSnapshotRequests.get(underlying) === request) contractSnapshotRequests.delete(underlying); }
}

function requireAppDataKey(req, res, next) {
  if (appAuth.isOwnerSession(req, true)) { req.ownerAuthenticated = true; return next(); }
  const expected = [process.env.DATABASE_ACCESS_KEY, process.env.APP_DATA_KEY].map(value => Buffer.from(String(value || ''))).filter(value => value.length);
  const supplied = Buffer.from(String(req.get('X-App-Data-Key') || ''));
  if (!expected.length) return res.status(503).json({ error: 'Set DATABASE_ACCESS_KEY (or APP_DATA_KEY) on the backend to protect strategy and trade data.' });
  if (!expected.some(key => key.length === supplied.length && crypto.timingSafeEqual(key, supplied))) return res.status(401).json({ error: 'Database access key is missing or incorrect.' });
  next();
}

function requireDhanAppKey(req, res, next) {
  if (appAuth.isOwnerSession(req, true)) { req.ownerAuthenticated = true; return next(); }
  const expected = [process.env.DHAN_APP_ACCESS_KEY, process.env.DATABASE_ACCESS_KEY, process.env.APP_DATA_KEY].map(value => Buffer.from(String(value || ''))).filter(value => value.length);
  const supplied = [req.get('X-Dhan-App-Key'), req.get('X-App-Data-Key')].map(value => Buffer.from(String(value || ''))).filter(value => value.length);
  if (!expected.length) return res.status(503).json({ error: 'Set DATABASE_ACCESS_KEY (or DHAN_APP_ACCESS_KEY) on the backend to protect Dhan account data.' });
  if (!expected.some(key => supplied.some(candidate => key.length === candidate.length && crypto.timingSafeEqual(key, candidate)))) return res.status(401).json({ error: 'Dhan account data key is missing or incorrect.' });
  next();
}

router.get('/status', requireAppDataKey, async (_req, res) => {
  const result = dhan.status();
  const live = dhanLive.status();
  if (result.rateLimit.cooldownActive) return res.json({ ...result, liveOrdersEnabled: live.enabled, livePlan: live, livePlans: live.livePlans, message: `Dhan API is cooling down after a rate limit. Read polling resumes in about ${result.rateLimit.retryAfterSeconds} seconds. Check any open orders in Dhan.` });
  if (!result.configured) return res.json({ ...result, liveOrdersEnabled: live.enabled, livePlan: live, livePlans: live.livePlans, message: 'Add Dhan credentials to the backend VPS environment to check the connection.' });
  try {
    const profile = await dhan.profile();
    const clientIdMatches = String(profile?.dhanClientId || '') === dhan.credentials().clientId;
    const currentLive = dhanLive.status();
    res.json({ ...result, connected: true, dataPlan: profile?.dataPlan || 'unknown', dataValidity: profile?.dataValidity || null, tokenValidity: profile?.tokenValidity || null, activeSegment: profile?.activeSegment || null, clientIdMatches, liveOrdersEnabled: live.enabled, liveOrderWritesImplemented: true, liveReady: Boolean(live.enabled && live.armed && clientIdMatches), livePlan: currentLive, livePlans: currentLive.livePlans, message: !clientIdMatches ? 'Connected Dhan profile does not match the configured client ID.' : live.enabled ? (live.armed ? 'Dhan strategy plan(s) are armed and monitoring broker state.' : 'Dhan order path is implemented. Configure the VPS live gates and arm a market-specific plan to enable it.') : 'Dhan account is connected. Live order placement is locked by the VPS gates; no order can be sent.' });
  } catch (error) {
    const currentLive = dhanLive.status();
    res.status(error.statusCode || 502).json({ ...result, livePlan: currentLive, livePlans: currentLive.livePlans, error: error.message, code: error.code || 'DHAN_API_ERROR' });
  }
});

router.get('/orders', requireDhanAppKey, async (_req, res) => {
  try { res.json({ orders: await dhan.orders() }); }
  catch (error) { res.status(error.statusCode || 502).json({ error: error.message, code: error.code }); }
});

router.get('/positions', requireDhanAppKey, async (_req, res) => {
  try { res.json({ positions: await dhan.positions() }); }
  catch (error) { res.status(error.statusCode || 502).json({ error: error.message, code: error.code }); }
});

router.get('/super-orders', requireDhanAppKey, async (_req, res) => {
  try { res.json({ superOrders: await dhan.superOrders() }); }
  catch (error) { res.status(error.statusCode || 502).json({ error: error.message, code: error.code }); }
});

router.get('/account-snapshot', requireDhanAppKey, async (_req, res) => {
  try {
    const [orders, positions, superOrders] = await Promise.all([dhan.orders(), dhan.positions(), dhan.superOrders()]);
    res.json({ orders, positions, superOrders, livePlans: dhanLive.status().livePlans, polledAt: Date.now(), source: 'Dhan API' });
  } catch (error) { res.status(error.statusCode || 502).json({ error: error.message, code: error.code || 'DHAN_ACCOUNT_POLL_ERROR' }); }
});

router.get('/trade-history/:from/:to/:page?', requireDhanAppKey, async (req, res) => {
  const { from, to } = req.params;
  const page = Number(req.params.page || 0);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to || !Number.isInteger(page) || page < 0 || page > 100) {
    return res.status(400).json({ error: 'Provide a valid date range and a trade-history page from 0 to 100.' });
  }
  try {
    const trades = await dhan.tradeHistory(from, to, page);
    res.json({ trades: Array.isArray(trades) ? trades : trades?.data || [], from, to, page, source: 'Dhan trade history' });
  } catch (error) { res.status(error.statusCode || 502).json({ error: error.message, code: error.code || 'DHAN_TRADE_HISTORY_ERROR' }); }
});

router.post('/options/expiries', requireDhanAppKey, async (req, res) => {
  const { underlyingSecurityId, exchangeSegment } = req.body || {};
  if (!/^\d+$/.test(String(underlyingSecurityId || '')) || !['IDX_I', 'NSE_FNO', 'MCX_COMM', 'BSE_FNO'].includes(String(exchangeSegment || ''))) {
    return res.status(400).json({ error: 'Provide a Dhan underlying security ID and a supported derivative segment.' });
  }
  try { res.json(await dhan.optionExpiryList({ underlyingSecurityId, exchangeSegment })); }
  catch (error) { res.status(error.statusCode || 502).json({ error: error.message, code: error.code }); }
});

router.post('/options/chain', requireDhanAppKey, async (req, res) => {
  const { underlyingSecurityId, exchangeSegment, expiry } = req.body || {};
  if (!/^\d+$/.test(String(underlyingSecurityId || '')) || !['IDX_I', 'NSE_FNO', 'MCX_COMM', 'BSE_FNO'].includes(String(exchangeSegment || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(expiry || ''))) {
    return res.status(400).json({ error: 'Provide a Dhan underlying security ID, derivative segment and expiry date.' });
  }
  try { res.json(await dhan.optionChain({ underlyingSecurityId, exchangeSegment, expiry })); }
  catch (error) { res.status(error.statusCode || 502).json({ error: error.message, code: error.code }); }
});

router.post('/quotes', requireDhanAppKey, async (req, res) => {
  try { res.json(await dhan.quotes(req.body?.instruments)); }
  catch (error) { res.status(error.statusCode || 502).json({ error: error.message, code: error.code }); }
});

router.get('/contracts', requireAppDataKey, async (req, res) => {
  try {
    const underlying = String(req.query.market || '').toUpperCase();
    if (!['NIFTY', 'GOLDM'].includes(underlying)) return res.status(400).json({ error: 'Choose NIFTY or GOLDM.', code: 'INVALID_MARKET' });
    res.json(await getDhanContractSnapshot(underlying));
  } catch (error) {
    const rateLimited = /805|too many requests/i.test(String(error.message || ''));
    if (rateLimited) res.set('Retry-After', '5');
    res.status(rateLimited ? 429 : (error.statusCode || 503)).json({ error: rateLimited ? 'Dhan is rate-limiting contract quotes. Wait briefly, then retry; the app will avoid parallel duplicate quote requests.' : error.message, code: rateLimited ? 'DHAN_RATE_LIMITED' : (error.code || 'DHAN_CONTRACTS_ERROR'), retryAfterSeconds: rateLimited ? 5 : undefined });
  }
});

router.get('/live-plan', requireAppDataKey, (_req, res) => res.json(dhanLive.status()));
router.post('/super-order-ticket/preview', requireAppDataKey, async (req, res) => {
  try { res.json(await dhanTicket.preview(req.body || {}, req.get('X-Dhan-Live-Order-Key'))); }
  catch (error) { res.status(error.status || error.statusCode || 400).json({ error: error.message, code: error.code }); }
});
router.post('/super-order-ticket/submit', requireAppDataKey, async (req, res) => {
  try { res.json(await dhanTicket.submit(req.body?.token, req.get('X-Dhan-Live-Order-Key'))); }
  catch (error) { res.status(error.status || error.statusCode || 400).json({ error: error.message, code: error.code }); }
});
router.post('/super-order-ticket/reconcile', requireAppDataKey, async (req, res) => {
  try { res.json(await dhanTicket.reconcile(req.get('X-Dhan-Live-Order-Key'), req.body?.reviewedCorrelationId)); }
  catch (error) { res.status(error.status || error.statusCode || 400).json({ error: error.message, code: error.code }); }
});
router.post('/live-plan/arm', requireAppDataKey, async (req, res) => {
  try { res.json(await dhanLive.arm(req.body || {}, req.get('X-Dhan-Live-Order-Key'))); }
  catch (error) { res.status(Number(error.status) >= 400 ? error.status : 400).json({ error: error.message, livePlan: dhanLive.status() }); }
});
router.post('/live-plan/disarm', requireAppDataKey, async (req, res) => {
  try { res.json(await dhanLive.disarm(req.get('X-Dhan-Live-Order-Key'), req.body?.underlying)); }
  catch (error) { res.status(Number(error.status) >= 400 ? error.status : 400).json({ error: error.message }); }
});
router.post('/live-plan/resume', requireAppDataKey, async (req, res) => {
  try { res.json(await dhanLive.resume(req.get('X-Dhan-Live-Order-Key'), req.body?.underlying)); }
  catch (error) { res.status(Number(error.status) >= 400 ? error.status : 400).json({ error: error.message }); }
});

router.post('/strategy/backtest', requireAppDataKey, async (req, res) => {
  if (backtestBusy) return res.status(429).json({ error: 'A Dhan strategy backtest is already running. Wait for it to finish.', code: 'BACKTEST_ALREADY_RUNNING' });
  backtestBusy = true;
  try {
    const input = paperTrading.validate(req.body || {});
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    if (input.date > today) return res.status(400).json({ error: 'A backtest date cannot be in the future.' });
    const isNifty = input.underlying === 'NIFTY';
    const from = paperTrading.istTimestamp(input.date, isNifty ? '09:15:00' : '09:00:00');
    const to = paperTrading.istTimestamp(input.date, isNifty ? '15:30:00' : '23:30:00');
    let pair, ceCandles, peCandles, inputs, dataSource;
    const currentGoldm = !isNifty && input.date === today;
    if (currentGoldm) {
      const selected = (await dhanMaster.pairs('GOLDM')).find(item => item.expiry === input.expiry && item.strike === input.strike);
      if (!selected) throw new Error('The selected GOLDM expiry and strike are not in the current Dhan contract master.');
      inputs = dhanCandles.goldmStrategyInputs(input, selected);
      if (Date.now() < from + 300000) throw new Error('No completed GOLDM session candle is available yet.');
      const end = Date.now() >= to ? `${input.date} 23:30:00` : dhanCandles.completedBoundaryIST();
      const candles = await dhanCandles.goldmPair(selected, `${input.date} 09:00:00`, end);
      const completed = candle => candle[0] >= from && candle[0] + 300000 <= Math.min(Date.now(), to);
      ceCandles = candles.ce.filter(completed); peCandles = candles.pe.filter(completed);
      pair = { ...selected, ce: selected.CE, pe: selected.PE, market: 'MCX_COMM' };
      dataSource = 'Dhan completed GOLDM option candles. Replay uses the same strategy inputs as live monitoring.';
    } else {
      if (!sahi.configured()) return res.status(503).json({ error: 'Archived historical option-candle data is not configured on the backend for expired-contract replay.' });
      pair = await scripMaster.optionPair(input.underlying, input.strike, input.expiry, input.date);
      [ceCandles, peCandles] = await Promise.all([
        sahi.candles(pair.ce.id, '5m', from, to, true),
        sahi.candles(pair.pe.id, '5m', from, to, true)
      ]);
      inputs = { levels: { ...input, expiry: input.expiry, lotSize: input.lotSize || pair.lotSize, priceMultiplier: pair.priceMultiplier, ...(!isNifty ? { checkpointOnly: true } : {}) }, instruments: pair };
      dataSource = 'Archived option candles; broker orders are not used in replay.';
    }
    if (!ceCandles.some(candle => Number(candle[5]) > 0) || !peCandles.some(candle => Number(candle[5]) > 0)) throw new Error(`No archived 5-minute option candles were found for both selected ${input.underlying} legs on ${input.date}.`);
    const run = await backtestRunner.simulateIsolated({ ceCandles, peCandles, ...inputs, finalize: !currentGoldm || Date.now() >= to });
    addCandleScanTimeline(run, ceCandles, peCandles, input, from, to);
    run.mode = 'DHAN_STRATEGY_BACKTEST';
    run.levels.takeProfit = input.takeProfit ?? null;
    paperTrading.saveRun(run);
    res.json({ run, contract: { underlying: pair.underlying, market: pair.market, ce: pair.ce, pe: pair.pe, lotSize: pair.lotSize, tickSize: pair.tickSize, priceMultiplier: pair.priceMultiplier }, dataSource });
  } catch (error) { res.status(Number(error.statusCode) >= 400 && Number(error.statusCode) < 600 ? error.statusCode : 400).json({ error: String(error.message || 'Backtest failed.').replace(/\bSAHI\b/gi, 'historical data service'), ...(error.code ? { code: error.code } : {}) }); }
  finally { backtestBusy = false; }
});

module.exports = router;
