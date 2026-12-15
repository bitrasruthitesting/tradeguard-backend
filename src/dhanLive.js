'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dhan = require('./dhanApi');
const master = require('./dhanInstrumentMaster');
const dhanCandles = require('./dhanCandles');
const { strategyProfile } = require('./strategyProfile');
const { assessEarlyBreak } = require('./earlyBreak');
const { assessGoldmReentry, candleObjects } = require('./dhanLiveReentry');
const paper = require('./paperTrading');
const risk = require('./tradeRisk');
// Keep Dhan live strategy events separate from the legacy SAHI monitor history.
const history = require('./dhanPlanHistory');

const file = process.env.DHAN_LIVE_STATE_FILE || path.join(__dirname, '..', 'data', 'dhan-live-plan.json');
const IST = 'Asia/Kolkata';
const todayIST = () => new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const marketName = market => String(market).replace(/^DHAN_/, '').toUpperCase();
// NIFTY live execution belongs to SAHI. Retain any old Dhan NIFTY
// records on disk for reconciliation, but never monitor or report them as live.
const markets = ['GOLDM'];
const closedMarketChecks = { GOLDM: 0 };
const marketClock = (at = Date.now()) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: IST, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at)).map(part => [part.type, part.value]));
function orderWindow(market, at = Date.now()) {
  const clock = marketClock(at);
  if (clock.weekday === 'Sat' || clock.weekday === 'Sun') return { open: false, label: String(market).toUpperCase() === 'GOLDM' ? '11:30 pm' : '3:30 pm' };
  const minute = Number(clock.hour) * 60 + Number(clock.minute);
  const start = String(market).toUpperCase() === 'GOLDM' ? 9 * 60 : 9 * 60 + 15;
  const close = String(market).toUpperCase() === 'GOLDM' ? 23 * 60 + 30 : 15 * 60 + 30;
  return { open: minute >= start && minute < close, label: String(market).toUpperCase() === 'GOLDM' ? '11:30 pm' : '3:30 pm' };
}
let plans = { GOLDM: null };
// The monitor processes plans sequentially through this context pointer. All
// mutating API actions are rejected while a monitor tick is in progress.
let plan = null; let busy = false; let armBusy = false; let actionBusy = false;
let latest = { state: 'DISARMED', message: 'No Dhan live plan is armed.' };
try {
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (saved?.plans) plans = { ...plans, ...saved.plans };
  else if (saved?.public && saved?.pair) plans[saved.public.underlying] = saved; // migrate single-plan file
} catch {}
// A restart must never replay an old authorization or silently adopt an order.
if (plans.GOLDM) {
  plans.GOLDM.paused = true;
  plans.GOLDM.state = 'RECONCILE_REQUIRED';
  plans.GOLDM.message = 'Backend restarted. Reconcile GOLDM orders and positions in Dhan before resuming.';
}

function persist() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  if (plan?.public) plans[plan.public.underlying] = plan;
  fs.writeFileSync(temp, JSON.stringify({ plans }));
  fs.renameSync(temp, file);
}
function setState(state, message, details = {}) {
  latest = { state, message, updatedAt: Date.now(), ...details };
  if (plan) {
    if (plan.state !== state || plan.message !== message || !plan.updatedAt) plan.updatedAt = Date.now();
    plan.state = state; plan.message = message; plans[plan.public.underlying] = plan; try { persist(); } catch {}
  }
  history.append(plan ? marketName(plan.public.underlying) : 'GOLDM', state, message, details);
}
function keyMatches(value) {
  const expected = Buffer.from(String(process.env.DHAN_LIVE_ARM_KEY || '').trim());
  const supplied = Buffer.from(String(value || '').trim());
  return expected.length > 0 && expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
}
function liveEnabled() {
  return process.env.DHAN_LIVE_ORDERS_ENABLED === 'true' && process.env.DHAN_LIVE_CONFIRMATION === 'true' && Boolean(String(process.env.DHAN_LIVE_ARM_KEY || '').trim()) && dhan.status().configured;
}
function publicPlan(value, market = value?.public?.underlying || 'GOLDM') {
  if (!value) return { enabled: liveEnabled(), armed: false, state: 'DISARMED', message: 'No Dhan plan is armed for this market.', plan: null, history: history.get(market) };
  return { enabled: liveEnabled(), armed: true, state: value.state, message: value.message, updatedAt: value.updatedAt || null, lastMarketDataAt: value.lastMarketDataAt || null,
    plan: { ...value.public, activeOrderId: value.activeOrderId, activeEntryAt: value.activeEntryAt, currentStop: value.currentStop, nextTargetIndex: value.nextTargetIndex, lastEvent: value.lastEvent, paused: Boolean(value.paused), armedAt: value.armedAt, updatedAt: value.updatedAt },
    history: history.get(marketName(market)) };
}
function status() {
  const livePlans = Object.fromEntries(markets.map(market => [market, publicPlan(plans[market], market)]));
  const armedPlans = markets.map(market => plans[market]).filter(Boolean);
  const primary = armedPlans.at(-1) || null;
  const summary = publicPlan(primary);
  return { ...summary, armed: armedPlans.length > 0, livePlans,
    state: primary?.state || latest.state, message: primary?.message || latest.message,
    history: history.get('GOLDM').slice(0, 100).reverse() };
}
function quotePrice(payload, segment, securityId) {
  const row = payload?.data?.[segment]?.[String(securityId)] || payload?.[segment]?.[String(securityId)] || {};
  const value = Number(row.last_price ?? row.LTP ?? row.ltp);
  return Number.isFinite(value) && value > 0 ? value : null;
}
function positionQty(positions, securityId) {
  const row = (Array.isArray(positions) ? positions : []).find(item => String(item.securityId ?? item.security_id ?? '') === String(securityId));
  return Number(row?.netQty ?? row?.net_qty ?? row?.netQuantity ?? 0);
}
function orderRow(superOrders, orderId) { return (Array.isArray(superOrders) ? superOrders : []).find(row => String(row.orderId ?? row.order_id ?? '') === String(orderId)); }
function orderStatus(row) { return String(row?.orderStatus ?? row?.order_status ?? '').toUpperCase(); }
function pendingOrder(row) {
  return ['PENDING', 'TRANSIT', 'PART_TRADED', 'OPEN', 'TRIGGER_PENDING', 'TRIGGERED', 'OPEN_PENDING'].includes(orderStatus(row));
}
function legStatus(row, legName) { const leg = row?.legDetails?.find?.(item => String(item.legName ?? item.leg_name).toUpperCase() === legName); return String(leg?.orderStatus ?? leg?.order_status ?? '').toUpperCase(); }
function inactiveLeg(status) { return ['CANCELLED', 'REJECTED', 'TRADED', 'FILLED', 'EXPIRED', 'INACTIVE'].includes(String(status || '').toUpperCase()); }
function protectionConfirmed(row) {
  const active = ['PENDING', 'OPEN', 'TRANSIT', 'TRIGGER_PENDING', 'TRIGGERPENDING', 'ACTIVE', 'OPEN_PENDING'];
  return ['TARGET_LEG', 'STOP_LOSS_LEG'].every(leg => active.includes(legStatus(row, leg)));
}
function isGoldmPair(pair) {
  return pair?.underlying === 'GOLDM' && pair.exchangeSegment === 'MCX_COMM'
    && ['CE', 'PE'].every(side => /^\d+$/.test(String(pair[side]?.securityId || '')) && /GOLDM/i.test(String(pair[side]?.symbol || '')));
}
function latestStop(run, after) {
  return (run.events || []).filter(event => Number(event.timestamp || 0) >= Number(after || 0) && ['STOP_MOVE', 'TARGET_TRAIL_ARMED'].includes(event.type) && Number(event.stop) > 0).at(-1) || null;
}
function latestExit(run, after) {
  return (run.events || []).filter(event => Number(event.timestamp || 0) >= Number(after || 0) && ['OPPOSITE_LEG_REVERSAL_EXIT', 'TARGET_REJECTION_EXIT', 'TRAIL_EXIT', 'PER_TRADE_RISK_EXIT', 'STOP_EXIT', 'FIXED_TAKE_PROFIT_EXIT', 'SESSION_EXIT'].includes(event.type)).at(-1) || null;
}
function confirmedAverage(row, side = 'BUY') {
  const value = Number(row?.averageTradedPrice ?? row?.average_traded_price ?? row?.averagePrice ?? (side === 'SELL' ? row?.sellAvg : row?.buyAvg ?? row?.costPrice));
  return Number.isFinite(value) && value > 0 ? value : null;
}
function finishConfirmedExit(reason, exitAverage = null, targetIndex = null) {
  const entrySide = plan.entrySide;
  const entryAverage = plan.entryAverage;
  plan.reentry = null;
  if (['CE', 'PE'].includes(entrySide)) {
    if (reason === 'TARGET_REJECTION_EXIT' || reason === 'TRAIL_EXIT') {
      const index = targetIndex ?? Math.max(0, Number(plan.nextTargetIndex || 1) - 1);
      if (entryAverage && exitAverage > entryAverage && index < plan.public.targets.length - 1) {
        plan.reentry = { kind: 'TARGET', entrySide, targetIndex: index, stop: plan.currentStop,
          exitCandle: Math.floor(Date.now() / 300000) * 300000 };
      }
    } else if (['STOP_EXIT', 'PER_TRADE_RISK_EXIT', 'BROKER_LOSS_STOP'].includes(reason)) {
      plan.reentry = { kind: 'BREAK', entrySide };
    }
  }
  // Never reuse a replay entry from before the broker-confirmed exit.
  plan.lastEntryHandledAt = Math.max(Number(plan.lastEntryHandledAt || 0), Date.now());
  plan.activeOrderId = null; plan.exitOrderId = null; plan.activeEntryAt = 0;
  plan.currentStop = null; plan.exitContext = null; plan.entryAverage = null; plan.updatedAt = Date.now();
  persist();
}
// Older armed plans did not save re-entry context. Recover it only from a
// matched strategy exit and broker-confirmed fills for the same contract.
async function restoreLegacyReentry(run) {
  if (plan.reentry !== undefined || plan.activeOrderId || plan.lastEvent?.type !== 'DHAN_EXIT_CONFIRMED') return;
  const exit = latestExit(run, 0);
  if (!exit || Number(exit.timestamp) !== Number(plan.lastExitHandledAt)) return;
  const events = history.get('GOLDM');
  const exitEvent = events.find(item => item.state === 'EXIT_SUBMITTED' && item.message.startsWith(exit.type));
  const submitted = events.find(item => item.state === 'ORDER_SUBMITTED' && (!exitEvent || item.at <= exitEvent.at));
  const orderId = submitted?.message.match(/Dhan Super Order (\d+) submitted/)?.[1];
  if (!exitEvent || !orderId) return;
  const [orders, supers, positions] = await Promise.all([dhan.orders(), dhan.superOrders(), dhan.positions()]);
  // Avoid repeated broker reads for an older plan whose history cannot be
  // matched. Such a plan continues with the existing replay path.
  plan.reentry = null; persist();
  const entry = orderRow(supers, orderId);
  const exitOrder = orderRow(orders, plan.lastEvent.orderId);
  const security = String(entry?.securityId ?? '');
  const side = security === String(plan.pair.CE.securityId) ? 'CE' : security === String(plan.pair.PE.securityId) ? 'PE' : null;
  if (!side || String(exitOrder?.securityId ?? '') !== security || positionQty(positions, security) !== 0
    || !['TRADED', 'FILLED', 'COMPLETE', 'COMPLETED'].includes(orderStatus(exitOrder))) return;
  const entryLeg = entry?.legDetails?.find(leg => String(leg.legName ?? leg.leg_name).toUpperCase() === 'ENTRY_LEG');
  const entryAverage = confirmedAverage(entryLeg) || confirmedAverage(entry);
  const exitAverage = confirmedAverage(exitOrder, 'SELL');
  if (!entryAverage || !exitAverage) return;
  plan.entrySide = side; plan.entryAverage = entryAverage;
  const stop = latestStop(run, 0);
  plan.currentStop = Number(stop?.stop || plan.public.low);
  finishConfirmedExit(exit.type, exitAverage, exit.target ? Number(exit.target) - 1 : null);
}

async function armUnsafe(input, key) {
  if (busy) throw Object.assign(new Error('The Dhan monitor is reconciling the other live plan. Retry arming in a few seconds.'), { status: 409 });
  if (!liveEnabled()) throw new Error('Dhan live order execution is locked. Verify DHAN_LIVE_ORDERS_ENABLED, DHAN_LIVE_CONFIRMATION, Dhan credentials and DHAN_LIVE_ARM_KEY on the VPS first.');
  if (!keyMatches(key)) throw new Error('The Dhan live arm key is missing or incorrect.');
  const market = String(input.underlying || '').toUpperCase();
  if (!markets.includes(market)) throw new Error('Dhan live order placement is enabled only for GOLDM. NIFTY live orders are routed through SAHI.');
  if (!orderWindow(market).open || paper.isEntryCutoffReached(market)) throw new Error('GOLDM new entries are closed for this session. Arm during the next entry window.');
  if (plans[market]) throw new Error(`A Dhan ${market} plan is already armed. Manage that market’s plan before replacing it.`);
  const date = todayIST();
  const levels = paper.validate({ ...input, date, underlying: market });
  if (!Number.isFinite(levels.takeProfit) || levels.takeProfit <= levels.high) throw new Error('Enter a separate fixed TP price above High before arming a Dhan live plan.');
  const maxLots = Number(process.env[`DHAN_MAX_LOTS_${market}`] || 1);
  if (levels.lots > maxLots) throw new Error(`Lots exceed DHAN_MAX_LOTS_${market} (${maxLots}).`);
  const pairs = await master.pairs(market);
  const pair = pairs.find(row => row.expiry === levels.expiry && row.strike === levels.strike);
  if (!pair) throw new Error('The current Dhan security master has no matching CE/PE contracts for this expiry and strike. Refresh the instrument master and select an active contract.');
  if (market === 'GOLDM' && !isGoldmPair(pair)) throw new Error('The selected contracts could not be verified as Dhan MCX GOLDM options. No plan was armed.');
  if (market === 'GOLDM' && (pair.lotSize !== 1 || pair.priceMultiplier !== 10)) throw new Error('Unexpected Dhan GOLDM quantity or multiplier. Verify the contract specification before arming.');
  if (levels.lotSize !== pair.lotSize) throw new Error(`Units per lot must match Dhan's current contract master (${pair.lotSize}).`);
  const tick = Number(pair.tickSize);
  const priceLevels = [levels.high, levels.low, ...levels.targets, levels.takeProfit].filter(value => value != null);
  if (!priceLevels.every(value => Math.abs((value / tick) - Math.round(value / tick)) < 1e-6)) throw new Error(`All option prices must align to Dhan's ${tick} price tick.`);
  const profile = await dhan.profile();
  if (String(profile?.dhanClientId || '') !== dhan.credentials().clientId) throw new Error('The connected Dhan profile does not match DHAN_CLIENT_ID. No plan was armed.');
  const [positions, superOrders, orders] = await Promise.all([dhan.positions(), dhan.superOrders(), dhan.orders()]);
  const ids = [pair.CE.securityId, pair.PE.securityId];
  if (ids.some(id => positionQty(positions, id) !== 0)) throw new Error('Dhan already reports a position in the selected CE/PE. Reconcile it before arming; no order was placed.');
  const busyOrder = (Array.isArray(superOrders) ? superOrders : []).find(row => ids.includes(String(row.securityId)) && !['CLOSED', 'CANCELLED', 'REJECTED', 'EXPIRED', 'TRADED'].includes(orderStatus(row)));
  if (busyOrder) throw new Error(`Dhan has an active Super Order ${busyOrder.orderId}. Reconcile it before arming; no duplicate order was placed.`);
  if ((Array.isArray(orders) ? orders : []).some(row => ids.includes(String(row.securityId ?? row.security_id)) && pendingOrder(row))) {
    throw new Error('Dhan has a pending order for the selected GOLDM options. Reconcile it before arming.');
  }
  plan = { public: { underlying: market, date, expiry: levels.expiry, strike: levels.strike, lots: levels.lots, lotSize: pair.lotSize, quantity: levels.lots * pair.lotSize, high: levels.high, low: levels.low, targets: levels.targets, takeProfit: levels.takeProfit, ce: pair.CE, pe: pair.PE, exchangeSegment: pair.exchangeSegment, tickSize: pair.tickSize }, pair, levels, activeOrderId: null, activeEntryAt: 0, currentStop: null, lastEntryHandledAt: 0, lastExitHandledAt: 0, nextTargetIndex: 0, reentry: null, lastEvent: null, armedAt: Date.now(), updatedAt: Date.now(), paused: false };
  plans[market] = plan;
  setState('ARMED_WAITING_SIGNAL', 'Dhan plan armed. Waiting for the shared strategy to confirm a completed 5-minute setup; no order has been sent.');
  return status();
}

async function arm(input, key) {
  if (busy || armBusy || actionBusy) throw Object.assign(new Error('The Dhan monitor or another plan action is in progress. Retry in a few seconds.'), { status: 409 });
  armBusy = true;
  try { return await armUnsafe(input, key); }
  finally { armBusy = false; }
}

async function candlePair() {
  return dhanCandles.goldmPair(plan.pair, `${plan.public.date} 09:00:00`, dhanCandles.completedBoundaryIST());
}

async function sendEntry(run, entry, liveQuote) {
  if (paper.isEntryCutoffReached(plan.public.underlying)) { setState('ENTRY_CUTOFF', 'GOLDM new entries and re-entries stop at 11:15 pm IST. No Dhan order was sent.'); return; }
  if (!orderWindow(plan.public.underlying).open) { setState('ENTRY_CUTOFF', `${plan.public.underlying} order placement is closed for today. No Dhan order was sent.`); return; }
  const timestamp = Number(entry.timestamp || 0);
  if (timestamp <= plan.lastEntryHandledAt) return;
  plan.lastEntryHandledAt = timestamp; persist();
  const side = /\bPE\b/.test(entry.message) ? 'PE' : /\bCE\b/.test(entry.message) ? 'CE' : run.entry?.optionType || null;
  if (!side) { plan.paused = true; setState('ENTRY_SIDE_UNKNOWN', 'The shared strategy did not identify CE or PE for this signal. The plan paused without submitting an order.'); return; }
  const contract = side === 'CE' ? plan.pair.CE : plan.pair.PE;
  const entryPrice = Number(entry.price);
  const trade = (run.trades || []).find(item => Number(item.entry?.timestamp) === timestamp);
  const riskEvent = (run.events || []).find(event => event.type === 'TRADE_RISK_ESTIMATE' && Number(event.timestamp) === timestamp);
  const stop = Number(riskEvent?.stop ?? trade?.entry?.stop ?? plan.public.low);
  if (!(entryPrice > stop && plan.public.takeProfit > entryPrice)) { plan.lastEvent = 'ENTRY_PRICE_INVALID'; setState('ENTRY_SKIPPED', 'Strategy entry, stop, and fixed TP do not form a valid long-option order. No Dhan order was placed.'); return; }
  const riskLimit = risk.marketRiskLimits()[plan.public.underlying];
  const stopPlan = risk.limitStopAtRisk({ entryPrice, referenceStop: stop, quantity: plan.public.quantity, multiplier: plan.pair.priceMultiplier, maxLoss: riskLimit, tickSize: plan.public.tickSize, exitBufferPrice: 0.5 });
  if (!stopPlan?.thresholdMet) { plan.lastEvent = 'RISK_BLOCKED'; setState('RISK_BLOCKED', `Estimated live stop risk is above the configured ₹${riskLimit} per-trade limit. No Dhan order was placed.`); return; }
  if (!(Number(liveQuote) > Number(stopPlan.stop) && Number(liveQuote) < Number(plan.public.takeProfit))) { setState('ENTRY_QUOTE_OUTSIDE_PROTECTION', `Current quote ₹${Number(liveQuote).toFixed(2)} is not safely between the calculated SL ₹${Number(stopPlan.stop).toFixed(2)} and fixed TP ₹${Number(plan.public.takeProfit).toFixed(2)}. No order was placed.`); return; }
  if (plan.public.underlying === 'GOLDM' && entryPrice >= Number(plan.public.targets[4])) { plan.lastEvent = 'T5_ENTRY_BLOCKED'; setState('T5_ENTRY_BLOCKED', 'GOLDM entry is already at or above T5. No Dhan order was placed.'); return; }
  const [positions, superOrders, orders] = await Promise.all([dhan.positions(), dhan.superOrders(), dhan.orders()]);
  const dailyLimit = Math.max(1, Number(process.env.DHAN_MAX_DAILY_LOSS_INR || process.env.MAX_DAILY_LOSS_INR || 2000));
  const marketTag = plan.public.underlying === 'GOLDM' ? 'GOLDM' : 'NIFTY';
  const realizedPnl = (Array.isArray(positions) ? positions : []).filter(row => String(row.tradingSymbol ?? row.trading_symbol ?? row.symbol ?? '').toUpperCase().includes(marketTag)).reduce((sum, row) => sum + Number(row.realizedProfit ?? row.realized_profit ?? 0), 0);
  if (realizedPnl <= -dailyLimit) { setState('DAILY_RISK_BLOCKED', `Dhan reports realized ${marketTag} P&L ₹${realizedPnl.toFixed(2)}, at/below the configured daily-loss guard ₹${dailyLimit.toFixed(2)}. No new order was placed.`); return; }
  const pairIds = [plan.pair.CE.securityId, plan.pair.PE.securityId];
  if (pairIds.some(id => positionQty(positions, id) !== 0)
    || (Array.isArray(orders) && orders.some(row => pairIds.includes(String(row.securityId ?? row.security_id)) && pendingOrder(row)))
    || (Array.isArray(superOrders) && superOrders.some(row => pairIds.includes(String(row.securityId ?? row.security_id)) && !['CLOSED', 'CANCELLED', 'REJECTED', 'EXPIRED', 'TRADED'].includes(orderStatus(row))))) {
    setState('BROKER_STATE_BLOCKED', 'Dhan reports an existing position or active order for this option. The strategy paused without placing a duplicate.'); return;
  }
  if (!orderWindow(plan.public.underlying).open || paper.isEntryCutoffReached(plan.public.underlying)) { setState('ENTRY_CUTOFF', `${plan.public.underlying} entry cutoff was reached while broker state was being checked. No Dhan order was sent.`); return; }
  plan.pendingCorrelationId = `TG${plan.public.underlying}${timestamp}`.slice(0, 30); persist();
  const response = await dhan.placeSuperOrder({ correlationId: plan.pendingCorrelationId, transactionType: 'BUY', exchangeSegment: plan.pair.exchangeSegment, productType: 'INTRADAY', orderType: 'LIMIT', securityId: contract.securityId, quantity: plan.public.quantity, price: entryPrice, targetPrice: plan.public.takeProfit, stopLossPrice: stopPlan.stop, trailingJump: 0 });
  plan.activeOrderId = String(response.orderId || response.order_id || '');
  if (!plan.activeOrderId) { plan.paused = true; setState('EXECUTION_UNCERTAIN', 'Dhan did not return an order ID. The plan paused; check the Dhan order book before retrying.'); return; }
  plan.pendingCorrelationId = null; plan.activeEntryAt = timestamp; plan.currentStop = stopPlan.stop; plan.updatedAt = Date.now();
  if (['REJECTED', 'CANCELLED', 'EXPIRED'].includes(orderStatus(response))) {
    plan.paused = true;
    setState('ORDER_REJECTED', `Dhan reports Super Order ${plan.activeOrderId} as ${orderStatus(response)}. Check the broker order book before resuming.`);
    return;
  }
  plan.entrySide = side; plan.entryAverage = null; plan.nextTargetIndex = Number(entry.targetIndex ?? 0);
  plan.reentry = null;
  plan.lastEvent = { type: 'DHAN_SUPER_ORDER_SUBMITTED', at: Date.now(), orderId: plan.activeOrderId, contract: contract.symbol, price: entryPrice, stop: stopPlan.stop, takeProfit: plan.public.takeProfit };
  setState('ORDER_SUBMITTED', `Dhan Super Order ${plan.activeOrderId} submitted for ${contract.symbol}; entry limit ₹${entryPrice.toFixed(2)}, broker TP ₹${plan.public.takeProfit.toFixed(2)}, SL ₹${stopPlan.stop.toFixed(2)}.`);
}

async function manageOrder(run) {
  if (!plan.activeOrderId) return false;
  const [orders, positions] = await Promise.all([dhan.superOrders(), dhan.positions()]);
  const row = orderRow(orders, plan.activeOrderId);
  if (!row) { plan.paused = true; setState('ORDER_UNRESOLVED', 'Dhan did not return the armed Super Order during reconciliation. The plan paused; check Dhan before resuming.'); return true; }
  if (!plan.entrySide) plan.entrySide = String(row.securityId) === String(plan.pair.CE.securityId) ? 'CE' : String(row.securityId) === String(plan.pair.PE.securityId) ? 'PE' : null;
  const position = positionQty(positions, row.securityId);
  if (position > 0) {
    const positionRow = (Array.isArray(positions) ? positions : []).find(item => String(item.securityId ?? item.security_id) === String(row.securityId));
    const average = confirmedAverage(positionRow) || confirmedAverage(row) || plan.entryAverage || null;
    if (average && average !== plan.entryAverage) { plan.entryAverage = average; persist(); }
  }
  if (plan.exitOrderId) {
    const exitOrders = await dhan.orders();
    const exitOrder = (Array.isArray(exitOrders) ? exitOrders : []).find(item => String(item.orderId ?? item.order_id ?? '') === String(plan.exitOrderId));
    const exitStatus = String(exitOrder?.orderStatus ?? exitOrder?.order_status ?? '').toUpperCase();
    if (position === 0 && ['TRADED', 'FILLED', 'COMPLETE', 'COMPLETED'].includes(exitStatus)) {
      plan.lastEvent = { type: 'DHAN_EXIT_CONFIRMED', at: Date.now(), orderId: plan.exitOrderId };
      const context = plan.exitContext || {};
      finishConfirmedExit(context.reason, confirmedAverage(exitOrder, 'SELL'), context.targetIndex);
      setState('POSITION_CLOSED', 'Dhan confirms the strategy exit is filled and the selected option is flat. Waiting for the next eligible shared-strategy setup.');
      return true;
    }
    if (['REJECTED', 'CANCELLED', 'EXPIRED'].includes(exitStatus)) { plan.paused = true; setState('EXIT_UNCONFIRMED', `Dhan exit order ${plan.exitOrderId} is ${exitStatus}. Plan paused; reconcile the position manually before resuming.`); return true; }
    setState('EXIT_SUBMITTED', `Dhan market exit ${plan.exitOrderId} is ${exitStatus || 'pending'}; waiting for broker fill confirmation.`);
    return true;
  }
  // An entry acknowledgement alone does not confirm protective legs.
  if (position > 0 && !protectionConfirmed(row)) {
    plan.paused = true;
    setState('PROTECTION_UNCONFIRMED', 'Dhan has an open GOLDM position but both target and stop legs could not be confirmed active. Check and protect the position in Dhan immediately.');
    return true;
  }
  const orderPending = ['PENDING', 'TRANSIT', 'PART_TRADED'].includes(orderStatus(row)) || ['PENDING', 'TRANSIT', 'PART_TRADED'].includes(legStatus(row, 'ENTRY_LEG'));
  const signalReversed = (run.events || []).some(event => event.type === 'OPPOSITE_LEG_REVERSAL_EXIT' && Number(event.timestamp || 0) > Number(plan.activeEntryAt || 0));
  if (position === 0 && orderPending && (!run.entry || signalReversed || paper.isEntryCutoffReached(plan.public.underlying))) {
    await dhan.cancelSuperOrderLeg(plan.activeOrderId, 'ENTRY_LEG');
    const afterCancel = orderRow(await dhan.superOrders(), plan.activeOrderId);
    if (!afterCancel || (!['CANCELLED', 'REJECTED', 'EXPIRED'].includes(orderStatus(afterCancel)) && !['CANCELLED', 'REJECTED', 'EXPIRED'].includes(legStatus(afterCancel, 'ENTRY_LEG')))) throw new Error('The pending Dhan entry was invalidated but cancellation is not confirmed. Plan paused; reconcile the broker order before continuing.');
    plan.lastEvent = { type: 'DHAN_ENTRY_CANCELLED', at: Date.now(), orderId: plan.activeOrderId };
    plan.activeOrderId = null; plan.activeEntryAt = 0; plan.currentStop = null; persist();
    setState('ENTRY_CANCELLED', 'The strategy no longer confirms the pending entry. Dhan confirmed entry cancellation; awaiting a fresh signal.');
    return true;
  }
  if (!position) {
    if (['CLOSED', 'CANCELLED', 'REJECTED', 'EXPIRED', 'TRADED'].includes(orderStatus(row))) {
      plan.lastEvent = { type: 'DHAN_ORDER_CLOSED', at: Date.now(), orderId: plan.activeOrderId, status: orderStatus(row) };
      const stopFilled = ['TRADED', 'FILLED', 'COMPLETED', 'COMPLETE'].includes(legStatus(row, 'STOP_LOSS_LEG'));
      const lossStop = stopFilled && plan.entryAverage && Number(plan.currentStop) < plan.entryAverage;
      finishConfirmedExit(lossStop ? 'BROKER_LOSS_STOP' : 'BROKER_CLOSED');
      setState('POSITION_CLOSED', `Dhan Super Order is ${orderStatus(row)} and the selected option has no open position. The strategy will wait for a new eligible signal.`);
    }
    return true;
  }
  const exit = latestExit(run, plan.activeEntryAt);
  if (exit && Number(exit.timestamp) > plan.lastExitHandledAt) {
    plan.lastExitHandledAt = Number(exit.timestamp); persist();
    const targetStatus = legStatus(row, 'TARGET_LEG'); const stopStatus = legStatus(row, 'STOP_LOSS_LEG');
    if (!['CANCELLED', 'REJECTED', 'TRADED', 'FILLED'].includes(targetStatus)) await dhan.cancelSuperOrderLeg(plan.activeOrderId, 'TARGET_LEG');
    if (!['CANCELLED', 'REJECTED', 'TRADED', 'FILLED'].includes(stopStatus)) await dhan.cancelSuperOrderLeg(plan.activeOrderId, 'STOP_LOSS_LEG');
    const after = orderRow(await dhan.superOrders(), plan.activeOrderId);
    if (!after || !inactiveLeg(legStatus(after, 'TARGET_LEG')) || !inactiveLeg(legStatus(after, 'STOP_LOSS_LEG'))) throw new Error('Dhan has not confirmed both exit legs are inactive. No market exit was sent; verify the Super Order in Dhan.');
    const currentPositions = await dhan.positions(); const liveQty = Math.max(0, positionQty(currentPositions, after.securityId));
    if (liveQty > 0) {
      plan.exitContext = { reason: exit.type, targetIndex: exit.target ? Number(exit.target) - 1 : null };
      persist();
      const result = await dhan.placeMarketExit({ correlationId: `TGX${plan.public.underlying}${Date.now()}`.slice(0, 30), exchangeSegment: plan.pair.exchangeSegment, securityId: after.securityId, quantity: liveQty });
      plan.exitOrderId = String(result.orderId || result.order_id || '');
      if (!plan.exitOrderId) throw new Error('Dhan did not return the market exit order ID; check the broker order book before any further action.');
      plan.lastEvent = { type: 'DHAN_STRATEGY_EXIT_SUBMITTED', at: Date.now(), orderId: plan.exitOrderId, reason: exit.type }; persist();
      setState('EXIT_SUBMITTED', `${exit.type} confirmed by the shared strategy; Dhan market exit submitted. Checking the broker position before allowing any re-entry.`);
      return true;
    }
  }
  const stopEvent = latestStop(run, plan.activeEntryAt);
  if (stopEvent && Number(stopEvent.stop) > Number(plan.currentStop || 0)) {
    await dhan.modifySuperOrder(plan.activeOrderId, { legName: 'STOP_LOSS_LEG', stopLossPrice: Number(stopEvent.stop), trailingJump: 0 });
    plan.currentStop = Number(stopEvent.stop); plan.nextTargetIndex = Math.max(0, Number(stopEvent.target || 1)); plan.lastEvent = { type: 'DHAN_TRAIL_UPDATED', at: Date.now(), stop: plan.currentStop, source: stopEvent.type };
    setState('TRAIL_UPDATED', `Dhan stop-loss leg raised to ₹${plan.currentStop.toFixed(2)} after the shared strategy checkpoint/trail rule.`);
  } else if (plan.state !== 'EXIT_SUBMITTED') setState('POSITION_MONITORING', `Dhan confirms ${position} units open. Broker TP ₹${plan.public.takeProfit.toFixed(2)} and SL ₹${Number(plan.currentStop).toFixed(2)} are being reconciled.`);
  return true;
}

async function tickPlan() {
  if (!plan || plan.paused || !liveEnabled()) return;
  try {
    if (plan.public.underlying !== 'GOLDM' || !isGoldmPair(plan.pair)) {
      plan.paused = true;
      setState('CONTRACT_REVIEW_REQUIRED', 'The saved Dhan plan is not a verified MCX GOLDM option pair. Monitoring and new orders are paused. Reconcile any existing orders in Dhan before proceeding.');
      return;
    }
    if (plan.pair.lotSize !== 1 || plan.pair.priceMultiplier !== 10) {
      plan.paused = true;
      setState('CONTRACT_REVIEW_REQUIRED', 'The saved GOLDM plan uses an unverified contract multiplier. Reconcile any Dhan orders and disarm this plan before creating a new one.');
      return;
    }
    if (plan.public.date !== todayIST()) { plan.paused = true; setState('PLAN_DATE_EXPIRED', 'The armed Dhan plan is from a previous IST trading day. It was paused; reconcile broker orders before arming a new day.'); return; }
    const window = orderWindow(plan.public.underlying);
    if (!window.open) {
      await reconcileOutsideOrderWindow(window);
      return;
    }
    const [candles, quoteData] = await Promise.all([candlePair(), dhan.quotes([{ exchangeSegment: plan.pair.exchangeSegment, securityId: plan.pair.CE.securityId }, { exchangeSegment: plan.pair.exchangeSegment, securityId: plan.pair.PE.securityId }])]);
    plan.lastMarketDataAt = Date.now();
    const now = Date.now();
    const ce = candles.ce.filter(c => c[0] + 5 * 60_000 <= now); const pe = candles.pe.filter(c => c[0] + 5 * 60_000 <= now);
    const shared = [...new Set(ce.map(c => c[0]))].filter(t => pe.some(c => c[0] === t)).sort((a, b) => a - b);
    if (!shared.length) { setState('WAITING_FOR_CANDLES', 'Waiting for aligned completed Dhan 5-minute candles for both option legs. No order has been sent.'); return; }
    const alignedCe = ce.filter(c => shared.includes(c[0])); const alignedPe = pe.filter(c => shared.includes(c[0]));
    const inputs = dhanCandles.goldmStrategyInputs({ ...plan.levels, lots: plan.public.lots, lotSize: plan.public.lotSize }, plan.pair);
    const run = paper.simulate({ ceCandles: alignedCe, peCandles: alignedPe, ...inputs, finalize: false });
    const hadOrder = await manageOrder(run);
    if (hadOrder || plan.activeOrderId || plan.paused) return;
    await restoreLegacyReentry(run);
    if (paper.isEntryCutoffReached(plan.public.underlying)) {
      setState('ENTRY_CUTOFF', 'GOLDM new entries and re-entries stop at 11:15 pm IST. Existing positions remain under protection monitoring.');
      return;
    }
    if (plan.reentry) {
      const byTime = rows => new Map(rows.map(row => [row[0], row]));
      const ceByTime = byTime(alignedCe), peByTime = byTime(alignedPe);
      const ceQuote = quotePrice(quoteData, plan.pair.exchangeSegment, plan.pair.CE.securityId);
      const peQuote = quotePrice(quoteData, plan.pair.exchangeSegment, plan.pair.PE.securityId);
      const decision = assessGoldmReentry({ context: plan.reentry,
        ce: candleObjects(shared.map(time => ceByTime.get(time))), pe: candleObjects(shared.map(time => peByTime.get(time))),
        ceQuote, peQuote, levels: plan.public, tickSize: Number(plan.public.tickSize),
        quantity: plan.public.quantity, multiplier: plan.pair.priceMultiplier, maxRisk: risk.marketRiskLimits().GOLDM });
      if (decision.state === 'INVALIDATED') {
        plan.reentry = null; plan.earlyBreakSide = null; plan.lastEntryHandledAt = Date.now(); persist();
        setState('SIGNAL_INVALIDATED', `${decision.reason} Waiting for a fresh strategy setup.`);
        return;
      }
      if (decision.state !== 'READY') {
        setState('WAITING_FOR_CONTINUATION', `GOLDM live re-entry: ${decision.reason || 'Waiting for a qualifying completed candle.'}`);
        return;
      }
      const timestamp = Date.now();
      const quote = decision.entrySide === 'CE' ? ceQuote : peQuote;
      setState('REENTRY_CONFIRMED', `GOLDM ${decision.entrySide} re-entry confirmed by live quote and completed-candle filters. Limit ₹${decision.limit.toFixed(2)}, next target T${decision.targetIndex + 1}; broker and risk checks follow.`);
      await sendEntry({ events: [{ type: 'TRADE_RISK_ESTIMATE', timestamp, stop: decision.confirmation.stop }] },
        { timestamp, price: decision.limit, targetIndex: decision.targetIndex, message: `GOLDM live re-entry BUY ${decision.entrySide}` }, quote);
      return;
    }
    // Match NIFTY's initial deep-break rule using fresh broker quotes. A
    // marketable Dhan limit is sent only after the opposite leg reaches High.
    // Re-entries continue through the shared completed-candle confirmation.
    if (!run.entry && !plan.lastEntryHandledAt && !plan.lastExitHandledAt && !plan.pendingCorrelationId) {
      const ceQuote = quotePrice(quoteData, plan.pair.exchangeSegment, plan.pair.CE.securityId);
      const peQuote = quotePrice(quoteData, plan.pair.exchangeSegment, plan.pair.PE.securityId);
      const early = assessEarlyBreak({ ce: ceQuote, pe: peQuote, low: plan.public.low, high: plan.public.high,
        threshold: strategyProfile('GOLDM').deepBreak, previousSide: plan.earlyBreakSide });
      if (early.state === 'INVALIDATED' || early.state === 'AMBIGUOUS') {
        plan.earlyBreakSide = null;
        setState('EARLY_BREAK_INVALIDATED', 'The GOLDM deep-break signal is invalid or ambiguous. Waiting for a fresh setup.');
        return;
      }
      if (early.breakSide) {
        plan.earlyBreakSide = early.breakSide;
        if (early.state === 'WAITING_HIGH') {
          setState('EARLY_DEEP_BREAK_SIGNAL', `${early.breakSide} is more than ₹${strategyProfile('GOLDM').deepBreak} below Low. Waiting for ${early.entrySide} to reach High ₹${plan.public.high.toFixed(2)}.`);
          return;
        }
        const offset = strategyProfile('GOLDM').entryOffset;
        const rawLimit = early.entryQuote > plan.public.high ? early.entryQuote + offset : plan.public.high;
        const tick = Number(plan.public.tickSize);
        const limit = Number((Math.ceil(rawLimit / tick - 1e-8) * tick).toFixed(2));
        if (limit >= plan.public.targets[0]) {
          setState('WAITING_FOR_CONTINUATION', 'The GOLDM entry limit has reached T1. Waiting for the shared completed-candle continuation checks.');
          return;
        }
        await sendEntry({ trades: [], events: [] }, { timestamp: Date.now(), price: limit, message: `Early deep-break BUY ${early.entrySide}` }, early.entryQuote);
        return;
      }
    }
    const entries = (run.events || []).filter(event => ['ENTRY', 'CONTINUATION_ENTRY', 'BREAK_REENTRY_ENTRY'].includes(event.type) && Number(event.timestamp || 0) > Number(plan.lastEntryHandledAt || 0));
    const entry = entries.at(-1);
    if (!entry) {
      const message = (run.events || []).at(-1)?.message || 'Waiting for the shared strategy to confirm an eligible completed-candle setup.';
      setState(run.status || 'ARMED_WAITING_SIGNAL', `GOLDM ${plan.public.expiry} · strike ${plan.public.strike} · MCX_COMM. ${message}`);
      return;
    }
    const newestCandle = shared.at(-1);
    if (Number(entry.timestamp) !== Number(newestCandle) || now - (Number(entry.timestamp) + 5 * 60_000) > 5 * 60_000) {
      plan.lastEntryHandledAt = Math.max(Number(plan.lastEntryHandledAt || 0), Number(entry.timestamp || 0)); persist();
      setState('ENTRY_SIGNAL_EXPIRED', 'The most recent strategy entry signal is stale. Dhan will only act on a newly completed eligible candle; no late order was sent.'); return;
    }
    const side = /\bPE\b/.test(entry.message) ? 'PE' : /\bCE\b/.test(entry.message) ? 'CE' : run.entry?.optionType || null;
    if (!side) { plan.paused = true; setState('ENTRY_SIDE_UNKNOWN', 'The shared strategy did not identify CE or PE for this signal. The plan paused without submitting an order.'); return; }
    const contract = side === 'CE' ? plan.pair.CE : plan.pair.PE;
    const ltp = quotePrice(quoteData, plan.pair.exchangeSegment, contract.securityId);
    if (ltp == null) { setState('ENTRY_QUOTE_UNAVAILABLE', 'The strategy signal is valid, but Dhan did not return a current option quote. Waiting without submitting an order.'); return; }
    if (ltp > Number(entry.price)) { setState('ENTRY_PRICE_NOT_AVAILABLE', `Current ${side} quote ₹${ltp.toFixed(2)} is above strategy limit ₹${Number(entry.price).toFixed(2)}. No chase order was sent; waiting for an eligible price/signal.`); return; }
    await sendEntry(run, entry, ltp);
  } catch (error) {
    if (plan && error.code === 'DHAN_RATE_LIMITED' && !error.writeAttempted && !plan.pendingCorrelationId) {
      setState('RATE_LIMIT_WAIT', 'Dhan read polling is cooling down after a rate limit. The monitor will retry reads after the cooldown. Verify any open position and its protection in Dhan while data is unavailable.');
      return;
    }
    if (plan) { plan.paused = true; setState('EXECUTION_ERROR', `${error.message} The Dhan plan is paused; reconcile positions and orders in Dhan before resuming.`); }
  }
}

async function reconcileOutsideOrderWindow(window) {
  const market = plan.public.underlying;
  const now = Date.now();
  if (!plan.activeOrderId && !plan.pendingCorrelationId) {
    if (plan.state !== 'MARKET_CLOSED') setState('MARKET_CLOSED', `${market} order window is closed. Dhan quote and candle polling is paused until the next session; no new order can be placed after ${window.label} IST.`);
    return;
  }
  if (now - Number(closedMarketChecks[market] || 0) < 60_000) return;
  closedMarketChecks[market] = now;
  if (!plan.activeOrderId && plan.pendingCorrelationId) {
    const orders = await dhan.superOrders();
    const found = (Array.isArray(orders) ? orders : []).find(row => String(row.correlationId ?? row.correlation_id ?? '') === String(plan.pendingCorrelationId));
    if (found?.orderId || found?.order_id) {
      plan.activeOrderId = String(found.orderId ?? found.order_id);
      plan.pendingCorrelationId = null;
      setState('ORDER_RECONCILED_AFTER_CLOSE', `Dhan confirmed order ${plan.activeOrderId} after ${market} order hours. Broker order and position checks will continue at a reduced rate.`);
    } else if (plan.state !== 'EXECUTION_UNCERTAIN') {
      plan.paused = true;
      setState('EXECUTION_UNCERTAIN', `The ${market} order submission is still unresolved after market close. The strategy is paused; reconcile the Dhan order book manually. No retry was made.`);
    }
    return;
  }
  const [orders, positions] = await Promise.all([dhan.superOrders(), dhan.positions()]);
  const row = orderRow(orders, plan.activeOrderId);
  if (!row) {
    plan.paused = true;
    setState('ORDER_UNRESOLVED', `Dhan did not return order ${plan.activeOrderId} during after-hours reconciliation. The plan is paused; check the broker before resuming.`);
    return;
  }
  const position = positionQty(positions, row.securityId ?? row.security_id);
  const entryPending = ['PENDING', 'TRANSIT', 'PART_TRADED'].includes(orderStatus(row)) || ['PENDING', 'TRANSIT', 'PART_TRADED'].includes(legStatus(row, 'ENTRY_LEG'));
  if (position === 0 && entryPending) {
    await dhan.cancelSuperOrderLeg(plan.activeOrderId, 'ENTRY_LEG');
    const afterCancel = orderRow(await dhan.superOrders(), plan.activeOrderId);
    if (!afterCancel || !['CANCELLED', 'REJECTED', 'EXPIRED'].includes(orderStatus(afterCancel)) && !['CANCELLED', 'REJECTED', 'EXPIRED'].includes(legStatus(afterCancel, 'ENTRY_LEG'))) {
      plan.paused = true;
      setState('ENTRY_CANCEL_UNCONFIRMED', `Dhan has not confirmed cancellation of the pending ${market} entry after ${window.label}. The plan is paused; verify the broker order manually.`);
      return;
    }
    plan.activeOrderId = null; plan.activeEntryAt = 0; plan.currentStop = null; plan.updatedAt = Date.now(); persist();
    setState('ENTRY_CANCELLED_AFTER_CLOSE', `The unfilled ${market} entry was cancelled after ${window.label} IST. Broker confirmed the cancellation; quote and candle polling is paused.`);
    return;
  }
  if (position === 0 && ['CLOSED', 'CANCELLED', 'REJECTED', 'EXPIRED', 'TRADED'].includes(orderStatus(row))) {
    plan.lastEvent = { type: 'DHAN_ORDER_CLOSED', at: now, orderId: plan.activeOrderId, status: orderStatus(row) };
    plan.activeOrderId = null; plan.activeEntryAt = 0; plan.currentStop = null; plan.updatedAt = now; persist();
    setState('POSITION_CLOSED', `Dhan confirms the ${market} Super Order is ${orderStatus(row)} and no position is open. Market polling remains paused until the next session.`);
    return;
  }
  const nextState = position === 0 ? 'MARKET_CLOSED_ORDER_MONITORING' : 'MARKET_CLOSED_POSITION_PROTECTED';
  if (plan.state !== nextState) setState(nextState, position === 0
    ? `${market} is closed for new orders. Dhan order ${plan.activeOrderId} remains under reduced-rate broker reconciliation.`
    : `${market} is closed for strategy updates. Dhan confirms ${position} units open with broker-side TP ₹${plan.public.takeProfit} and SL ₹${Number(plan.currentStop || 0)}; only broker order/position reconciliation continues every 60 seconds.`);
}

async function tick() {
  if (busy || armBusy || actionBusy || !markets.some(market => plans[market]) || !liveEnabled()) return;
  busy = true;
  const previous = plan;
  try {
    for (const market of markets) {
      plan = plans[market];
      if (!plan || plan.paused) continue;
      await tickPlan();
    }
  } finally {
    plan = previous;
    busy = false;
  }
}

async function disarmUnsafe(key, marketInput) {
  if (busy || armBusy) throw Object.assign(new Error('The Dhan monitor is reconciling a live plan. Retry disarming in a few seconds.'), { status: 409 });
  if (!keyMatches(key)) throw new Error('The Dhan live arm key is missing or incorrect.');
  const market = String(marketInput || '').toUpperCase();
  if (!markets.includes(market) || !plans[market]) throw new Error('No armed Dhan plan was found for the selected market.');
  plan = plans[market];
  if (plan?.activeOrderId) {
    const [positions, orders] = await Promise.all([dhan.positions(), dhan.superOrders()]);
    const row = orderRow(orders, plan.activeOrderId);
    if (row && positionQty(positions, row.securityId) !== 0) throw new Error('A Dhan option position is still open. Keep the plan monitoring it until the broker confirms flat, or flatten and reconcile in Dhan first.');
    if (row && !['CLOSED', 'CANCELLED', 'REJECTED', 'EXPIRED', 'TRADED'].includes(orderStatus(row))) {
      await dhan.cancelSuperOrderLeg(plan.activeOrderId, 'ENTRY_LEG');
      const confirmed = orderRow(await dhan.superOrders(), plan.activeOrderId);
      const allLegsInactive = confirmed && ['ENTRY_LEG', 'TARGET_LEG', 'STOP_LOSS_LEG'].every(name => inactiveLeg(legStatus(confirmed, name)));
      const terminal = ['CLOSED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(orderStatus(confirmed));
      if (!allLegsInactive && !terminal) throw new Error('Dhan has not confirmed the pending entry and attached exit legs are inactive. The plan remains armed so no broker order is orphaned. Check the order in Dhan and retry disarm.');
    }
    if (!row) throw new Error('Dhan cannot confirm the saved Super Order. The plan remains armed until the order is reconciled.');
  }
  if (plan?.pendingCorrelationId && !plan.activeOrderId) throw new Error('A Dhan order submission is unresolved. Check the Dhan order book before disarming to avoid orphaning a live order.');
  history.append(market, 'DISARMED', 'Dhan plan disarmed after broker reconciliation; no Dhan position remains open.');
  plans[market] = null; plan = null;
  try { persist(); } catch {}
  latest = { state: 'DISARMED', message: 'Dhan plan disarmed; no Dhan position remains open.' };
  return status();
}

async function disarm(key, marketInput) {
  if (busy || armBusy || actionBusy) throw Object.assign(new Error('The Dhan monitor or another plan action is in progress. Retry in a few seconds.'), { status: 409 });
  actionBusy = true;
  try { return await disarmUnsafe(key, marketInput); }
  finally { actionBusy = false; }
}

async function resumeUnsafe(key, marketInput) {
  if (busy || armBusy) throw Object.assign(new Error('The Dhan monitor is reconciling a live plan. Retry resuming in a few seconds.'), { status: 409 });
  if (!keyMatches(key)) throw new Error('The Dhan live arm key is missing or incorrect.');
  const market = String(marketInput || '').toUpperCase();
  if (!markets.includes(market) || !plans[market]) throw new Error('There is no persisted Dhan plan for the selected market to resume.');
  plan = plans[market];
  if (!liveEnabled()) throw new Error('Dhan live order execution remains locked by the VPS live gates.');
  if (plan.pair?.lotSize !== 1 || plan.pair?.priceMultiplier !== 10) throw new Error('This saved plan uses an unverified GOLDM multiplier. Reconcile and disarm it before creating a new plan.');
  if (plan.pendingCorrelationId && !plan.activeOrderId) {
    const orders = await dhan.superOrders();
    const found = (Array.isArray(orders) ? orders : []).find(row => String(row.correlationId ?? row.correlation_id ?? '') === String(plan.pendingCorrelationId));
    if (!found) throw new Error('The last Dhan submission is still ambiguous and no matching Super Order is visible. Check the Dhan order book manually before resuming; no retry was made.');
    plan.activeOrderId = String(found.orderId ?? found.order_id ?? '');
    if (!plan.activeOrderId) throw new Error('The matching Dhan order has no order ID. Keep the plan paused and reconcile manually.');
    plan.pendingCorrelationId = null;
  }
  if (plan.activeOrderId) {
    const [positions, orders] = await Promise.all([dhan.positions(), dhan.superOrders()]);
    const row = orderRow(orders, plan.activeOrderId);
    if (!row) throw new Error('Dhan cannot confirm the saved Super Order. Check Dhan before resuming.');
    const qty = positionQty(positions, row.securityId ?? row.security_id);
    if (qty !== 0 && !protectionConfirmed(row)) throw new Error('Dhan did not confirm both protective legs active. Keep the plan paused and reconcile in Dhan.');
    if (plan.exitOrderId) throw new Error('A strategy market exit is unresolved. Reconcile it in Dhan before resuming.');
  }
  plan.paused = false;
  const lastClosedCandle = Math.floor(Date.now() / (5 * 60_000)) * (5 * 60_000) - 5 * 60_000;
  plan.lastEntryHandledAt = Math.max(Number(plan.lastEntryHandledAt || 0), lastClosedCandle);
  setState('RESUMED_WAITING_SIGNAL', 'Dhan plan resumed after broker reconciliation. It will wait for a newly completed signal; no old signal will be replayed.');
  return status();
}

async function resume(key, marketInput) {
  if (busy || armBusy || actionBusy) throw Object.assign(new Error('The Dhan monitor or another plan action is in progress. Retry in a few seconds.'), { status: 409 });
  actionBusy = true;
  try { return await resumeUnsafe(key, marketInput); }
  finally { actionBusy = false; }
}

let timer;
function start() {
  if (timer) return;
  timer = setInterval(tick, Math.max(15000, Number(process.env.DHAN_LIVE_MONITOR_INTERVAL_MS || 30000)));
  timer.unref?.();
}
module.exports = { status, arm, disarm, resume, keyMatches, tick, start };
