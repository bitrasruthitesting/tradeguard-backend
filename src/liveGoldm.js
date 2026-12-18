const sahi = require('./sahi');
const scripMaster = require('./scripMaster');
const paperTrading = require('./paperTrading');
const tradeRisk = require('./tradeRisk');
const guardian = require('./guardian');
const livePlanHistory = require('./livePlanHistory');
const { buyTriggerLimitPrices, sellStopLimitPrice, sellExitLimitPrice } = require('./liveOrderPricing');
const { modifyProtectiveStop } = require('./liveStopModification');
const continuationRules = require('./continuationRules');
const { strategyProfile, oppositeLegRecoveryThreshold } = require('./strategyProfile');

const IST = 'Asia/Kolkata';
const GOLDM_CLOSE_MINUTES = 23 * 60;
const GOLDM_ENTRY_CUTOFF_MINUTES = 23 * 60 + 15;
const GOLDM_MANUAL_ONLY = true;
const goldmStrategy = strategyProfile('GOLDM');
const goldmOppositeRecovery = low => oppositeLegRecoveryThreshold(low, 'GOLDM');
const latestClosedCandleCursor = () => Math.floor(Date.now() / (5 * 60_000)) * (5 * 60_000) - 5 * 60_000 - 1;
let plan = null;
let busy = false;
let latest = { state: 'DISARMED', message: 'No live GOLDM plan is armed.' };
const isoToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const rupeesToPaise = value => Math.round(Number(value) * 100);
const paiseToRupees = value => Number(value) / 100;
const roundToTick = (value, tick, direction = 'nearest') => {
  const units = Number(value) / Number(tick);
  const rounded = direction === 'up' ? Math.ceil(units - 1e-8) : direction === 'down' ? Math.floor(units + 1e-8) : Math.round(units);
  return Number((rounded * Number(tick)).toFixed(2));
};
const normalizeStatus = order => String(order?.status || '').toUpperCase().replaceAll('_', '').replaceAll(' ', '');
const activeOrder = order => ['OPEN', 'OPENPARTIAL'].includes(normalizeStatus(order));
const stopOrder = order => Number(order?.trigger_price || 0) > 0 && String(order?.order_type || '').toUpperCase().startsWith('SL');
const bars = candles => candles.map(c => ({ time: Number(c[0]), open: Number(c[1]) / 100, high: Number(c[2]) / 100, low: Number(c[3]) / 100, close: Number(c[4]) / 100, volume: Number(c[5] || 0), openInterest: Number(c[6]) > 0 ? Number(c[6]) : null }));

function status() {
  const enabled = process.env.SAHI_POLLING_ENABLED === 'true' && !GOLDM_MANUAL_ONLY && process.env.LIVE_ORDERS_ENABLED === 'true' && process.env.LIVE_GOLDM_ORDERS_ENABLED === 'true' && process.env.SAHI_GOLDM_LIVE_CONFIRMED === 'true' && Boolean(process.env.LIVE_ORDER_ARM_KEY) && sahi.configured();
  const lockedReason = GOLDM_MANUAL_ONLY ? 'GOLDM broker automation is disabled. Use the manual signal monitor and place GoldM orders directly in SAHI.'
    : !sahi.configured() ? 'SAHI API credentials are not configured.'
    : process.env.LIVE_ORDERS_ENABLED !== 'true' ? 'Global live orders are disabled on the backend.'
      : process.env.LIVE_GOLDM_ORDERS_ENABLED !== 'true' ? 'GOLDM live order placement is disabled on the backend.'
        : process.env.SAHI_GOLDM_LIVE_CONFIRMED !== 'true' ? 'Confirm with SAHI that MCX option orders are supported for your API key before enabling GOLDM live orders.'
          : !String(process.env.LIVE_ORDER_ARM_KEY || '').trim() ? 'Set LIVE_ORDER_ARM_KEY on the backend before arming.' : null;
  return {
    enabled,
    armed: Boolean(plan),
    plan: plan ? { ...plan.public, brokerStop: plan.currentStop, trailingStop: plan.trailingStop, nextTargetIndex: plan.nextTargetIndex, state: latest.state, message: latest.message, entryOrderIds: plan.entryOrderIds, entryTriggerPrice: plan.pendingEntryTrigger ?? null, entryLimitPrice: plan.pendingEntryLimit ?? null, stopOrderId: plan.stopOrderId, armedAt: plan.armedAt, updatedAt: latest.updatedAt || null } : null,
    state: plan ? latest.state : (!enabled ? 'LOCKED' : latest.state),
    message: plan ? latest.message : (lockedReason || latest.message),
    lastEvent: latest.lastEvent || null,
    history: livePlanHistory.get('GOLDM')
  };
}

function setState(state, message, details = {}) {
  latest = { state, message, updatedAt: Date.now(), ...details };
  livePlanHistory.append('GOLDM', state, message, details);
}

function keyMatches(candidate) {
  const expected = String(process.env.LIVE_ORDER_ARM_KEY || '').trim();
  const supplied = String(candidate || '').trim();
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  if (!expectedBytes.length || suppliedBytes.length !== expectedBytes.length) return false;
  return require('node:crypto').timingSafeEqual(suppliedBytes, expectedBytes);
}

async function arm(input, key) {
  if (GOLDM_MANUAL_ONLY) throw new Error('GOLDM is manual-only in Trade Guardian. Use the GOLDM manual monitor and place orders directly in SAHI.');
  if (process.env.LIVE_ORDERS_ENABLED !== 'true' || process.env.LIVE_GOLDM_ORDERS_ENABLED !== 'true') throw new Error('GOLDM live order placement is locked. Set LIVE_ORDERS_ENABLED=true and LIVE_GOLDM_ORDERS_ENABLED=true after reviewing the broker API support.');
  if (process.env.SAHI_GOLDM_LIVE_CONFIRMED !== 'true') throw new Error('GOLDM API order support is not confirmed in backend settings. Verify SAHI supports MCX options via API before enabling.');
  if (!String(process.env.LIVE_ORDER_ARM_KEY || '').trim()) throw new Error('Set a private LIVE_ORDER_ARM_KEY on the backend before arming a live plan.');
  if (!String(key || '').trim()) throw new Error('The backend did not receive the X-Live-Order-Key header. Check the frontend request and API proxy configuration.');
  if (!keyMatches(key)) throw new Error('The live-order arm key is incorrect.');
  if (plan) throw new Error('A GOLDM live plan is already armed. Disarm it before creating another.');
  if (!sahi.configured()) throw new Error('SAHI credentials are not configured.');
  const date = isoToday();
  const levels = paperTrading.validate({ ...input, date });
  if (levels.lots > Number(process.env.MAX_LOTS_GOLDM || 1)) throw new Error(`Lots exceed MAX_LOTS_GOLD (Gold Mini cap: ${process.env.MAX_LOTS_GOLD || 1}).`);
  const pair = await scripMaster.optionPair('GOLDM', levels.strike, levels.expiry, date);
  if (!Number.isFinite(pair.tickSize) || pair.tickSize <= 0) throw new Error('SAHI scrip master did not provide a valid option tick size.');
  buyTriggerLimitPrices(levels.high, pair.tickSize);
  sellStopLimitPrice({ price: levels.low }, pair.tickSize);
  if (levels.lotSize !== pair.lotSize) throw new Error(`Lot size must match today’s SAHI contract master (${pair.lotSize}).`);
  const [positions, orders] = await Promise.all([sahi.positions(), sahi.orders()]);
  const sameContractPosition = positions.find(position => [pair.ce.symbol, pair.pe.symbol].includes(String(position.symbol || '').toUpperCase()) && Number(position.net_qty || 0) !== 0);
  if (sameContractPosition) throw new Error('There is already an open position in this CE/PE contract. Resolve it in SAHI before arming this strategy.');
  const outstanding = orders.find(order => [pair.ce.symbol, pair.pe.symbol].includes(String(order.symbol || '').toUpperCase()) && activeOrder(order));
  if (outstanding) throw new Error('An active order already exists in this CE/PE contract. Resolve it in SAHI before arming this strategy.');
  const qty = levels.lots * pair.lotSize;
  const product = String(process.env.SAHI_GOLDM_PRODUCT || 'I').toUpperCase();
  if (!['I', 'M'].includes(product)) throw new Error('SAHI_GOLDM_PRODUCT must be I (intraday) or M (carry-forward F&O).');
  plan = {
    public: { date, expiry: levels.expiry, strike: levels.strike, lots: levels.lots, lotSize: pair.lotSize, qty, high: levels.high, low: levels.low, targets: levels.targets, ce: pair.ce.symbol, pe: pair.pe.symbol, product, tickSize: pair.tickSize },
    pair, entryOrderIds: [], stopOrderId: null, stopSubmitStarted: false, signal: null,
    entrySide: null, entrySymbol: null, entryInstrumentId: null, reversalInstrumentId: null, reversalExitTriggered: false, entryPrice: null,
    entryTrigger: levels.high, currentStop: levels.low, awaitingContinuation: false, continuationMinTargetIndex: 0, continuationEntries: 0, lastContinuationCloseTargetIndex: -1, noMoreEntries: false,
    qty, fillQty: 0, processedCandle: 0, managedCandle: 0, nextTargetIndex: 0,
    breakevenArmed: false, t2ConfirmedAt: null, trailingStop: null, structureTrailTriggered: false,
    rejectedTargetExits: [], reentriesByTarget: {}, pendingReentry: null, reentryTargetIndex: null,
    trailingExitAttempted: false, finalExitAttempted: false, freshSignalResetSeen: true,
    armedAt: Date.now(), lastQuotesAt: 0, exitPending: false
  };
  setState('ARMED_WAITING_SIGNAL', 'Armed. Watching completed 5-minute option candles; no order has been sent yet.');
  return status();
}

async function disarm(key) {
  if (!String(key || '').trim()) throw new Error('The backend did not receive the X-Live-Order-Key header. Check the frontend request and API proxy configuration.');
  if (!keyMatches(key)) throw new Error('The live-order arm key is incorrect.');
  if (!plan) return status();
  if (plan.paused && plan.signal && !plan.entryOrderIds.length) throw new Error('Execution paused after an uncertain broker response. Check SAHI orders and positions first; restart the backend only after reconciling them.');
  // Never let disarming strand an entry fill before its broker stop is confirmed.
  if (plan.entryOrderIds.length) {
    const orders = await sahi.orders();
    const entries = orders.filter(item => plan.entryOrderIds.includes(String(item.order_id)));
    const hasFill = entries.some(item => Number(item.filled_qty || 0) > 0);
    if (hasFill) {
      const stop = orders.find(item => String(item.order_id) === String(plan.stopOrderId));
      if (!stop || !activeOrder(stop)) throw new Error('The entry has fills but an active protective stop is not confirmed yet. Do not disarm; check SAHI and wait for protection confirmation.');
    }
    for (const id of plan.entryOrderIds) {
      const order = orders.find(item => String(item.order_id) === String(id));
      if (order && activeOrder(order) && !stopOrder(order)) {
        await sahi.cancelOrder(id);
        const afterCancel = await sahi.orders();
        if (afterCancel.some(item => String(item.order_id) === String(id) && activeOrder(item))) throw new Error(`SAHI has not confirmed cancellation of entry order ${id}; plan remains armed. Check SAHI.`);
      }
    }
  }
  plan = null;
  setState('DISARMED', 'Plan disarmed. Any filled position and broker stop remain in SAHI; review them there.');
  return status();
}

async function findEntryOrder(orders) { return orders.find(order => plan.entryOrderIds.includes(String(order.order_id))); }

function finishOrContinueAfterExit(reason, exitAverage) {
  plan.exitPending = false;
  plan.exitOrderIds = [];
  const wasReversalExit = plan.reversalExitTriggered;
  const rejectedTargetIndex = wasReversalExit ? null : plan.pendingReentry?.targetIndex;
  const targetReentryAllowed = rejectedTargetIndex != null
    && rejectedTargetIndex < plan.public.targets.length - 1
    && exitAverage > Number(plan.entryPrice || 0);
  if (targetReentryAllowed) {
    plan.awaitingContinuation = true;
    plan.continuationMinTargetIndex = rejectedTargetIndex;
    plan.reentryTargetIndex = rejectedTargetIndex;
    plan.currentStop = plan.pendingReentry.stop;
    plan.lastContinuationCloseTargetIndex = -1;
    plan.entryOrderIds = []; plan.stopOrderId = null; plan.stopSubmitStarted = false; plan.fillQty = 0;
    plan.entryPrice = null; plan.entryTrigger = null;
    plan.signal = { type: 'TARGET_REENTRY' };
    plan.processedCandle = latestClosedCandleCursor();
    setState('WAITING_FOR_TARGET_REENTRY', `${reason}; SAHI confirmed a profitable target-rejection exit. Waiting for a later completed close back above T${rejectedTargetIndex + 1}, then rechecking entry room and risk.`);
    return;
  }
  const remainingTargetExists = plan.nextTargetIndex > 0 && plan.nextTargetIndex < plan.public.targets.length;
  if (plan.structureTrailTriggered && exitAverage > Number(plan.entryPrice || 0) && remainingTargetExists) {
    plan.awaitingContinuation = true;
    plan.continuationMinTargetIndex = Math.max(0, plan.nextTargetIndex - 1);
    plan.lastContinuationCloseTargetIndex = -1;
    plan.entryOrderIds = [];
    plan.stopOrderId = null;
    plan.stopSubmitStarted = false;
    plan.fillQty = 0;
    plan.entryPrice = null;
    plan.entryTrigger = null;
    plan.signal = { type: 'CONTINUATION' };
    plan.processedCandle = latestClosedCandleCursor();
    setState('WAITING_FOR_CONTINUATION', `${reason}; SAHI confirmed a profitable exit at ₹${exitAverage.toFixed(2)}. Checking the latest completed candle and live quote for a risk-limited re-entry at the next target.`);
    return;
  }
  plan.noMoreEntries = false;
  plan.awaitingContinuation = false;
  plan.entryOrderIds = []; plan.stopOrderId = null; plan.stopSubmitStarted = false; plan.fillQty = 0;
  plan.entryPrice = null; plan.entryTrigger = plan.public.high; plan.entrySide = null; plan.entrySymbol = null;
  plan.entryInstrumentId = null; plan.reversalInstrumentId = null;
  plan.pendingEntryTrigger = null; plan.pendingEntryLimit = null; plan.signal = null;
  plan.currentStop = plan.public.low; plan.nextTargetIndex = 0;
  plan.breakevenArmed = false; plan.t2ConfirmedAt = null; plan.trailingStop = null; plan.structureTrailTriggered = false;
  plan.rejectedTargetExits = []; plan.reentriesByTarget = {}; plan.pendingReentry = null; plan.reentryTargetIndex = null;
  plan.trailingExitAttempted = false; plan.finalExitAttempted = false;
  plan.reversalExitTriggered = false; plan.freshSignalResetSeen = false;
  // Ignore every bar that was already in progress or completed when the exit
  // was confirmed. Re-arming requires a full post-exit reset candle first.
  plan.processedCandle = Math.floor(Date.now() / (5 * 60_000)) * (5 * 60_000);
  setState('WAITING_FOR_FRESH_SIGNAL', `${reason}; the closed setup is finished. GOLDM will only consider another order after the option legs reset and a fresh full-candle break below Low; entry, trade-risk and daily-loss checks still apply until 11:00 pm IST.`);
}

function skipEntryForTradeRisk(entryPrice) {
  plan.noMoreEntries = false;
  plan.awaitingContinuation = false;
  plan.entryOrderIds = []; plan.stopOrderId = null; plan.stopSubmitStarted = false; plan.fillQty = 0;
  plan.entryPrice = null; plan.entryTrigger = plan.public.high; plan.entrySide = null; plan.entrySymbol = null;
  plan.entryInstrumentId = null; plan.reversalInstrumentId = null; plan.signal = null;
  plan.currentStop = plan.public.low; plan.nextTargetIndex = 0;
  plan.breakevenArmed = false; plan.t2ConfirmedAt = null; plan.trailingStop = null; plan.structureTrailTriggered = false;
  plan.rejectedTargetExits = []; plan.reentriesByTarget = {}; plan.pendingReentry = null; plan.reentryTargetIndex = null;
  plan.trailingExitAttempted = false; plan.finalExitAttempted = false; plan.reversalExitTriggered = false;
  plan.continuationEntries = 0; plan.freshSignalResetSeen = false;
  plan.processedCandle = Math.max(Number(plan.processedCandle) || 0, latestClosedCandleCursor());
  const message = `GOLDM entry skipped: no valid protective stop can be calculated below proposed entry ₹${Number(entryPrice).toFixed(2)}. No order was sent; waiting for a reset and fresh signal.`;
  const event = { type: 'ENTRY_PROTECTION_INVALID', at: Date.now(), entry: Number(entryPrice), stop: Number(plan.public.low) };
  setState(event.type, message, { lastEvent: event });
}

async function placeEntry(quote, reversalQuote, orders = []) {
  if (paperTrading.isEntryCutoffReached('GOLDM')) {
    plan.noMoreEntries = true;
    plan.awaitingContinuation = false;
    setState('ENTRY_CUTOFF', 'GOLDM new entries and re-entries stop at 11:15 pm IST. No order was sent; existing positions remain subject to their normal exit and protection rules.');
    return;
  }
  const ltpPaise = Number(quote?.last_trade_price);
  if (!Number.isFinite(ltpPaise) || ltpPaise <= 0) {
    setState('SIGNAL_DATA_UNAVAILABLE', 'The setup was confirmed, but SAHI returned no usable entry-option quote. No order was sent; the manual monitor will retry on its next refresh.');
    return;
  }
  const reversalLtpPaise = Number(reversalQuote?.last_trade_price);
  if (plan.reversalInstrumentId && (!Number.isFinite(reversalLtpPaise) || reversalLtpPaise <= 0)) {
    setState('SIGNAL_DATA_UNAVAILABLE', 'Cannot verify the opposite signal leg before entry. No trigger order was submitted.');
    return;
  }
  if (plan.reversalInstrumentId && paiseToRupees(reversalLtpPaise) >= goldmOppositeRecovery(plan.public.low)) {
    plan.noMoreEntries = true;
    setState('SIGNAL_INVALIDATED', `The opposite signal leg recovered to ₹${goldmOppositeRecovery(plan.public.low).toFixed(2)} (Low + ₹${goldmStrategy.oppositeLegRecoveryPoints}) before entry. No order was placed.`);
    return;
  }
  const ltp = paiseToRupees(ltpPaise);
  const continuationEntry = ['CONTINUATION', 'TARGET_REENTRY'].includes(plan.signal?.type);
  const lateEntry = ltp > plan.entryTrigger || continuationEntry;
  const lateLimit = lateEntry ? ltp + 20 : null;
  const { triggerPrice, limitPrice: limit } = buyTriggerLimitPrices(lateEntry ? lateLimit - 0.5 : plan.entryTrigger, plan.public.tickSize);
  if (Number(plan.public.targets?.[4]) > 0 && limit >= Number(plan.public.targets[4])) {
    plan.noMoreEntries = true;
    plan.awaitingContinuation = false;
    setState('T5_ENTRY_BLOCKED', `Proposed GOLDM entry ₹${limit.toFixed(2)} is at/above T5 ₹${Number(plan.public.targets[4]).toFixed(2)}. No entry order was sent; T6/T7 do not override this rule.`);
    return;
  }
  const nextTarget = plan.public.targets[plan.nextTargetIndex];
  if (nextTarget == null || limit >= nextTarget) {
    if (plan.signal?.type === 'CONTINUATION' || plan.nextTargetIndex > 0) {
      plan.awaitingContinuation = true;
      plan.continuationMinTargetIndex = Math.max(plan.continuationMinTargetIndex, plan.nextTargetIndex);
      plan.processedCandle = latestClosedCandleCursor();
      setState('WAITING_FOR_CONTINUATION', 'GOLDM continuation entry would be at/above the next target after the +₹20 allowance. Waiting for a fresh close above a higher target.');
      return;
    }
    plan.awaitingContinuation = true;
    plan.continuationMinTargetIndex = 0;
    plan.processedCandle = latestClosedCandleCursor();
    plan.processedCandle = Number.isFinite(Number(plan.signal?.time)) ? Number(plan.signal.time) - 1 : latestClosedCandleCursor();
    setState('WAITING_FOR_CONTINUATION', 'GOLDM is already at/above T1. Checking the just-completed signal candle for a T1/T2 continuation; if the next target still has room, the entry uses the live quote +₹20.');
    return;
  }
  if (plan.currentStop >= triggerPrice) {
    plan.awaitingContinuation = true;
    plan.continuationMinTargetIndex = Math.max(plan.continuationMinTargetIndex, plan.nextTargetIndex);
    plan.processedCandle = Math.floor(Date.now() / (5 * 60_000)) * (5 * 60_000);
    setState('WAITING_FOR_CONTINUATION', 'Live price is at/below the protective stop reference; no entry sent. Waiting for a fresh completed candle and rechecking risk.');
    return;
  }
  const dailyLossLimit = Number(process.env.MAX_DAILY_LOSS_INR || 2000);
  const positions = await sahi.positions();
  const openPositions = positions.filter(position => Number(position.net_qty || 0) !== 0);
  const master = await scripMaster.forPositions(openPositions);
  const accountRisk = tradeRisk.accountRiskBudget(positions, orders, master.multipliers, dailyLossLimit, tradeRisk.marketRiskLimits());
  if (accountRisk.unprotected.length) {
    // Keep retrying this safety check so manual SAHI protection can be
    // recognized on a later broker snapshot without restarting/re-arming.
    plan.noMoreEntries = false;
    setState('RISK_RESERVATION_BLOCKED', `New entry paused: open NIFTY/GOLDM position(s) lack a confirmed stop (${accountRisk.unprotected.join(', ')}), so remaining daily risk cannot be calculated safely. Protect/reconcile them in SAHI first.`);
    return;
  }
  const riskBudget = accountRisk.remainingDailyRisk;
  if (!(riskBudget > 0)) {
    plan.noMoreEntries = true;
    setState('DAILY_RISK_LOCK', `New entry paused: realized account P&L is ₹${accountRisk.realizedPnl.toFixed(2)}, confirmed open-position stop risk is ₹${accountRisk.reservedOpenRisk.toFixed(2)}, and pending NIFTY/GOLDM entry risk is ₹${accountRisk.pendingEntryRisk.toFixed(2)} against the ₹${dailyLossLimit.toFixed(2)} shared daily threshold.`);
    return;
  }
  const riskLimit = tradeRisk.marketRiskLimits().GOLDM;
  const riskPlan = tradeRisk.estimateStopRisk({ entryPrice: limit, referenceStop: plan.currentStop, quantity: plan.qty, multiplier: Number(plan.pair.priceMultiplier || 1), tickSize: plan.public.tickSize, exitBufferPrice: 0.5 });
  if (!riskPlan) {
    skipEntryForTradeRisk(limit);
    return;
  }
  const response = await sahi.placeOrder({ exchange_segment: 'MCX', symbol: plan.entrySymbol, txn_type: 'B', qty: plan.qty, order_type: 'SL-LMT', product: plan.public.product, validity: 'DAY', price: rupeesToPaise(limit), trigger_price: rupeesToPaise(triggerPrice) });
  const ids = Array.isArray(response.order_ids) ? response.order_ids.map(String) : [];
  if (!ids.length) throw new Error('SAHI did not return an order ID; check the SAHI order book before retrying.');
  plan.entryOrderIds = ids;
  if (plan.signal?.type === 'CONTINUATION') plan.continuationEntries += 1;
  if (plan.signal?.type === 'TARGET_REENTRY') plan.reentriesByTarget[plan.reentryTargetIndex] = Number(plan.reentriesByTarget[plan.reentryTargetIndex] || 0) + 1;
  if (!['CONTINUATION', 'TARGET_REENTRY'].includes(plan.signal?.type)) plan.freshSignalResetSeen = false;
  plan.awaitingContinuation = false;
  plan.continuationMinTargetIndex = 0;
  plan.pendingEntryTrigger = triggerPrice;
  plan.pendingEntryLimit = limit;
  setState('ENTRY_TRIGGER_SUBMITTED', `SAHI trigger order is pending: buy GOLDM ${plan.entrySide} when ₹${triggerPrice.toFixed(2)} triggers, with a ₹${limit.toFixed(2)} limit. Estimated loss to strategy stop ₹${riskPlan.stop.toFixed(2)} is ₹${riskPlan.estimatedRisk.toFixed(2)} at the limit price. The trade is not blocked by this estimate; after fill, the protective stop is calculated from the actual average fill against MAX_TRADE_RISK_GOLDM_INR ₹${riskLimit.toFixed(2)}.`, { lastEvent: { type: 'ENTRY_TRIGGER_SUBMITTED', at: Date.now(), orderIds: ids, trigger: triggerPrice, limit, riskBudget, stop: riskPlan.stop, estimatedRisk: riskPlan.estimatedRisk, riskLimit } });
}

async function syncEntry(orders, quote, reversalQuote, minuteOfDay) {
  const entry = await findEntryOrder(orders);
  if (!entry) { setState('ENTRY_RECONCILIATION', 'Entry order is not visible in the latest SAHI order book. No duplicate order will be sent; check SAHI directly.'); return false; }
  let filled = Math.max(0, Number(entry.filled_qty || 0));
  if (filled > 0 && activeOrder(entry)) {
    try {
      await sahi.cancelOrder(entry.order_id);
      const afterCancel = await sahi.orders();
      const cancelledEntry = afterCancel.find(order => String(order.order_id) === String(entry.order_id));
      if (!cancelledEntry || activeOrder(cancelledEntry)) throw new Error('SAHI did not confirm cancellation of the unfilled trigger-order remainder.');
      filled = Math.max(filled, Number(cancelledEntry.filled_qty || 0));
    } catch (error) {
      plan.paused = true;
      setState('ENTRY_RECONCILIATION', `GOLDM entry partially filled but its remaining trigger order could not be cancelled: ${error.message}. Check SAHI immediately.`);
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM entry remainder is still active', message: error.message, action: 'Check the GOLDM trigger order and filled quantity in SAHI immediately.' });
      return false;
    }
  }
  if (filled === 0 && activeOrder(entry)) {
    const ltp = paiseToRupees(Number(quote?.last_trade_price || 0));
    const reversalLtpPaise = Number(reversalQuote?.last_trade_price);
    const reversalDataMissing = !Number.isFinite(reversalLtpPaise) || reversalLtpPaise <= 0;
    const reversalLtp = reversalDataMissing ? null : paiseToRupees(reversalLtpPaise);
    const nextTarget = plan.public.targets[plan.nextTargetIndex];
    const atCloseCutoff = minuteOfDay >= GOLDM_ENTRY_CUTOFF_MINUTES;
    const reversalInvalidated = reversalLtp != null && reversalLtp >= goldmOppositeRecovery(plan.public.low);
    const cancelForReversalSafety = reversalDataMissing || reversalInvalidated;
    if (atCloseCutoff || cancelForReversalSafety || (ltp > 0 && nextTarget != null && ltp >= nextTarget)) {
      try {
        await sahi.cancelOrder(entry.order_id);
        const afterCancel = await sahi.orders();
        const cancelledEntry = afterCancel.find(order => String(order.order_id) === String(entry.order_id));
        if (!cancelledEntry || activeOrder(cancelledEntry)) throw new Error('SAHI did not confirm cancellation of the pending trigger order.');
        if (Number(cancelledEntry.filled_qty || 0) > 0) {
          plan.paused = true;
          setState('ENTRY_RECONCILIATION', 'The GOLDM trigger filled during cancellation. Reconcile the fill in SAHI before proceeding.');
          guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM trigger filled during cancellation', message: 'The broker reports a fill while the app was cancelling a pending trigger.', action: 'Check the GOLDM position and protective stop in SAHI immediately.' });
          return false;
        }
      } catch (error) {
        plan.paused = true;
        setState('ENTRY_RECONCILIATION', `Pending GOLDM trigger cancellation failed: ${error.message}. Check SAHI immediately.`);
        guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM trigger order needs review', message: error.message, action: 'Check the GOLDM trigger order in SAHI immediately.' });
        return false;
      }
      plan.entryOrderIds = [];
      if (cancelForReversalSafety) {
        plan.noMoreEntries = true;
        setState('SIGNAL_INVALIDATED', reversalInvalidated ? `Opposite signal leg recovered to ₹${goldmOppositeRecovery(plan.public.low).toFixed(2)} (Low + ₹${goldmStrategy.oppositeLegRecoveryPoints}) before the trigger filled. Pending entry cancelled; no retry will be sent.` : 'Could not verify the opposite signal leg. Pending entry cancelled for risk control; no retry will be sent.');
      } else if (atCloseCutoff) {
        plan.noMoreEntries = true;
        setState('ENTRY_CUTOFF', 'Pending GOLDM trigger order cancelled at the 11:15 pm IST entry cutoff; no new entry will be sent.');
      } else {
        plan.awaitingContinuation = true;
        plan.continuationMinTargetIndex = Math.max(plan.continuationMinTargetIndex, plan.nextTargetIndex);
        plan.processedCandle = Math.floor(Date.now() / (5 * 60_000)) * (5 * 60_000);
        setState('WAITING_FOR_CONTINUATION', 'GOLDM premium reached the next target before the entry trigger filled. Pending order cancelled; waiting for a fresh completed candle.');
      }
      return false;
    }
    setState('ENTRY_TRIGGER_PENDING', `SAHI broker-held GOLDM ${plan.entrySide} SL-LMT is waiting for trigger ₹${plan.pendingEntryTrigger.toFixed(2)} with limit ₹${plan.pendingEntryLimit.toFixed(2)}; current premium ₹${ltp.toFixed(2)}.`);
    return true;
  }
  if (filled > 0 && !plan.stopSubmitStarted) {
    plan.fillQty = filled;
    plan.entryPrice = paiseToRupees(Number(entry.avg_price || entry.price || 0));
    plan.stopSubmitStarted = true;
    if (plan.signal?.type === 'TARGET_REENTRY') plan.pendingReentry = null;
    plan.breakevenArmed = false; plan.t2ConfirmedAt = null; plan.trailingStop = null; plan.structureTrailTriggered = false;
    plan.rejectedTargetExits = []; plan.trailingExitAttempted = false; plan.finalExitAttempted = false;
    const riskThreshold = tradeRisk.marketRiskLimits().GOLDM;
    const requestedStop = plan.currentStop;
    const strategyRiskPlan = tradeRisk.estimateStopRisk({ entryPrice: plan.entryPrice, referenceStop: requestedStop, quantity: filled, multiplier: Number(plan.pair.priceMultiplier || 1), tickSize: plan.public.tickSize, exitBufferPrice: 0.5 });
    const riskPlan = tradeRisk.limitStopAtRisk({ entryPrice: plan.entryPrice, referenceStop: requestedStop, quantity: filled, multiplier: Number(plan.pair.priceMultiplier || 1), maxLoss: riskThreshold, tickSize: plan.public.tickSize, exitBufferPrice: 0.5 });
    if (!strategyRiskPlan || !riskPlan) {
      setState('PROTECTION_FAILED', 'Entry filled, but the strategy stop is not valid below the actual fill. Protect or exit the position directly in SAHI immediately.');
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM live position needs protection', message: 'Entry filled but no valid strategy stop could be calculated below its average price.', action: 'Check the GOLDM position and place or confirm protection directly in SAHI.' });
      return false;
    }
    plan.strategyStop = strategyRiskPlan.stop;
    plan.currentStop = riskPlan.stop;
    const trigger = roundToTick(plan.currentStop, plan.public.tickSize, 'up');
    const estimatedTradeRisk = riskPlan.estimatedRisk;
    if (trigger >= plan.entryPrice) {
      setState('PROTECTION_FAILED', 'Entry filled, but configured stop is not below the confirmed average entry. Verify and exit/protect this position in SAHI immediately.');
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM live position needs protection', message: 'Entry filled but the stop level is not valid relative to fill price.', action: 'Check the GOLDM position and place or confirm protection directly in SAHI.' });
      return false;
    }
    try {
      // Only evaluate candles which began after the fill; never trail against pre-entry history.
      plan.managedCandle = Math.floor(Date.now() / (5 * 60_000)) * (5 * 60_000);
      const stopLimit = sellStopLimitPrice({ price: trigger }, plan.public.tickSize);
      const result = await sahi.placeOrder({ exchange_segment: 'MCX', symbol: plan.entrySymbol, txn_type: 'S', qty: filled, order_type: 'SL-LMT', product: plan.public.product, validity: 'DAY', price: rupeesToPaise(stopLimit), trigger_price: rupeesToPaise(trigger) });
      plan.stopOrderId = String(result.order_ids?.[0] || '');
      if (!plan.stopOrderId) throw new Error('SAHI returned no stop order ID.');
      const riskNote = riskPlan.adjusted ? ` The strategy stop ₹${strategyRiskPlan.stop.toFixed(2)} implied ₹${strategyRiskPlan.estimatedRisk.toFixed(2)} risk; after fill, the per-trade cap set the active stop closer at ₹${trigger.toFixed(2)}.` : ` The strategy stop ₹${strategyRiskPlan.stop.toFixed(2)} fits the configured per-trade cap.`;
      const capNote = riskPlan.thresholdMet ? ` Estimated loss to the active stop, including the ₹0.50 stop-limit gap, is ₹${estimatedTradeRisk.toFixed(2)}.` : ` Even the nearest valid tick leaves estimated loss ₹${estimatedTradeRisk.toFixed(2)}, above the cap; gaps/slippage can increase it further.`;
      setState('POSITION_PROTECTED', `Entry fill confirmed (${filled} units). Protective SAHI stop is active at ₹${trigger.toFixed(2)}.${riskNote}${capNote} Verify the stop is active in the broker order book.`, { lastEvent: { type: riskPlan.adjusted ? 'RISK_STOP_TIGHTENED' : 'STOP_SUBMITTED', at: Date.now(), stopOrderId: plan.stopOrderId, trigger, requestedStop, strategyRisk: strategyRiskPlan.estimatedRisk, estimatedRisk: estimatedTradeRisk, riskThreshold, thresholdMet: riskPlan.thresholdMet } });
      if (!riskPlan.thresholdMet) guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM minimum stop risk exceeds cap', message: `At the actual fill and lot size, the nearest valid SAHI stop still estimates ₹${estimatedTradeRisk.toFixed(2)} loss, above the ₹${riskThreshold.toFixed(2)} per-trade cap.`, action: 'Verify the protective stop immediately in SAHI.' });
    } catch (error) {
      setState('PROTECTION_FAILED', `Entry filled but the protective stop was not confirmed: ${error.message}. Check SAHI and protect/exit the position immediately.`);
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM protective stop failed', message: `GOLDM entry filled but stop placement failed: ${error.message}`, action: 'Check SAHI immediately; this app cannot guarantee a stop has been accepted.' });
      return false;
    }
  }
  if (['REJECTED', 'CANCELLED'].includes(normalizeStatus(entry)) && filled === 0) {
    setState('ENTRY_NOT_FILLED', `SAHI entry ${normalizeStatus(entry).toLowerCase()}: ${entry.rejection_reason || 'no units were filled'}. Plan stopped; no automatic retry.`);
    plan.noMoreEntries = true;
    return false;
  }
  if (plan.stopOrderId) {
    const stop = orders.find(order => String(order.order_id) === plan.stopOrderId);
    if (stop && ['REJECTED', 'CANCELLED'].includes(normalizeStatus(stop))) {
      setState('PROTECTION_FAILED', `SAHI protective stop is ${normalizeStatus(stop).toLowerCase()}. Check/exit the open position directly in SAHI.`);
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM protective stop inactive', message: `SAHI reports stop ${plan.stopOrderId} as ${normalizeStatus(stop)}.`, action: 'Check the live position and protection in SAHI immediately.' });
      return false;
    }
    if (stop && normalizeStatus(stop) === 'COMPLETED') {
      const stopFillAverage = paiseToRupees(Number(stop.avg_price || 0));
      const currentPosition = (await sahi.positions()).find(position => String(position.symbol || '').toUpperCase() === plan.entrySymbol.toUpperCase() && Number(position.net_qty || 0) !== 0);
      if (currentPosition) {
        plan.paused = true;
        setState('STOP_FILL_RECONCILIATION', `SAHI reports the stop filled near ₹${stopFillAverage.toFixed(2)}, but ${Number(currentPosition.net_qty)} units still appear open. Plan paused; reconcile the position and active orders in SAHI before any new entry.`);
        guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM stop fill needs reconciliation', message: 'SAHI reports the stop completed but the contract still appears as an open position.', action: 'Reconcile the live GOLDM position and orders in SAHI before resuming.' });
        return false;
      }
      finishOrContinueAfterExit(`SAHI protective stop filled at ₹${stopFillAverage.toFixed(2)}`, stopFillAverage);
      return false;
    }
  }
  return true;
}

async function closePosition(reason, orders) {
  const latestOrders = await sahi.orders();
  const stop = latestOrders.find(order => String(order.order_id) === plan.stopOrderId);
  if (plan.stopOrderId && !stop) throw new Error('The tracked protective stop is missing from the latest SAHI order book; no exit was sent. Reconcile the position and stop in SAHI.');
  if (stop && activeOrder(stop)) {
    await sahi.cancelOrder(plan.stopOrderId);
    const afterCancel = await sahi.orders();
    const cancelledStop = afterCancel.find(order => String(order.order_id) === plan.stopOrderId);
    if (!cancelledStop || activeOrder(cancelledStop)) throw new Error('SAHI has not confirmed cancellation of the protective stop; no competing exit was sent. Check SAHI.');
  }
  let currentPosition;
  try { currentPosition = (await sahi.positions()).find(position => String(position.symbol || '').toUpperCase() === plan.entrySymbol.toUpperCase() && Number(position.net_qty || 0) > 0); }
  catch (error) {
    plan.paused = true;
    setState('EXIT_RECONCILIATION', `The protective stop was cancelled, but SAHI could not confirm the position before the LMT exit (${error.message}). No exit was sent; protect the position in SAHI immediately.`);
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM position needs immediate review', message: 'The app cancelled the stop but could not verify position quantity; it withheld the exit order.', action: 'Check position quantity, active orders, and protection directly in SAHI now.' });
    return;
  }
  if (!currentPosition) {
    setState('POSITION_CLOSED', 'SAHI shows no open long position after stop cancellation. Confirm the stop fill and final P&L in SAHI.');
    plan.noMoreEntries = true;
    return;
  }
  const exitQty = Number(currentPosition.net_qty);
  let result = null;
  let exitAverage = 0;
  let submitError = null;
  let orderAttempted = false;
  try {
    const quotes = await sahi.quotes([plan.entryInstrumentId]);
    const quote = quotes[String(plan.entryInstrumentId)];
    const limit = sellExitLimitPrice(quote, plan.public.tickSize);
    orderAttempted = true;
    result = await sahi.placeOrder({ exchange_segment: 'MCX', symbol: plan.entrySymbol, txn_type: 'S', qty: exitQty, order_type: 'LMT', product: plan.public.product, validity: 'IOC', price: rupeesToPaise(limit) });
  } catch (error) { submitError = error; }
  if (orderAttempted && submitError && (!submitError.upstreamStatus || submitError.upstreamStatus >= 500)) {
    plan.paused = true;
    setState('EXIT_RECONCILIATION', `SAHI's response to the LMT exit is ambiguous (${submitError.message}). No retry or replacement stop was sent; check the order and position in SAHI immediately.`);
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM limit exit response is ambiguous', message: 'The LMT exit request may have reached SAHI, but the app could not confirm its result.', action: 'Reconcile the GOLDM order book and position in SAHI immediately; do not submit a duplicate exit.' });
    return;
  }
  plan.exitPending = true;
  plan.exitOrderIds = Array.isArray(result?.order_ids) ? result.order_ids.map(String) : [];
  if (!submitError && !plan.exitOrderIds.length) {
    plan.paused = true;
    setState('EXIT_RECONCILIATION', 'SAHI accepted no identifiable LMT exit order ID. Check the order book and position in SAHI immediately; no retry was sent.');
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM limit exit needs reconciliation', message: 'The exit response did not include an order ID.', action: 'Check the GOLDM order book and position in SAHI immediately; do not submit a duplicate exit.' });
    return;
  }
  if (plan.exitOrderIds.length) {
    let exitOrders = await sahi.orders();
    const exitOrder = exitOrders.find(order => plan.exitOrderIds.includes(String(order.order_id)));
    if (!exitOrder) {
      plan.paused = true;
      setState('EXIT_RECONCILIATION', 'The LMT exit ID is missing from the current SAHI order book. Check SAHI before any further action.');
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM limit exit is not reconciled', message: 'The submitted exit order is missing from the latest broker order snapshot.', action: 'Check the GOLDM order book and position in SAHI immediately.' });
      return;
    }
    exitAverage = paiseToRupees(Number(exitOrder.avg_price || 0));
    if (activeOrder(exitOrder)) {
      await sahi.cancelOrder(exitOrder.order_id);
      exitOrders = await sahi.orders();
      if (exitOrders.some(order => String(order.order_id) === String(exitOrder.order_id) && activeOrder(order))) {
        plan.paused = true;
        setState('EXIT_RECONCILIATION', 'The IOC LMT exit is still active in SAHI; no protective stop was re-added to avoid competing sell orders. Check SAHI immediately.');
        guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM exit order is still active', message: 'SAHI did not confirm cancellation of the active LMT exit.', action: 'Reconcile the position and active orders in SAHI immediately.' });
        return;
      }
    }
  }
  let remaining;
  try {
    remaining = (await sahi.positions()).find(position => String(position.symbol || '').toUpperCase() === plan.entrySymbol.toUpperCase() && Number(position.net_qty || 0) > 0);
  } catch (error) {
    plan.paused = true;
    setState('EXIT_RECONCILIATION', `The LMT exit ${submitError ? `could not be confirmed (${submitError.message})` : 'was submitted'}, and SAHI position reconciliation failed (${error.message}). Check the position and stop in SAHI immediately.`);
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM limit exit needs reconciliation', message: 'Exit order status and remaining position could not be reconciled after cancelling the stop.', action: 'Check the GOLDM position and order book directly in SAHI immediately.' });
    return;
  }
  if (!remaining) {
    finishOrContinueAfterExit(reason, exitAverage);
    return;
  }
  try {
    const remainingQty = Number(remaining.net_qty);
    const stopLimit = sellStopLimitPrice({ price: plan.currentStop }, plan.public.tickSize);
    const protectedOrder = await sahi.placeOrder({ exchange_segment: 'MCX', symbol: plan.entrySymbol, txn_type: 'S', qty: remainingQty, order_type: 'SL-LMT', product: plan.public.product, validity: 'DAY', price: rupeesToPaise(stopLimit), trigger_price: rupeesToPaise(plan.currentStop) });
    const stopId = String(protectedOrder.order_ids?.[0] || '');
    if (!stopId) throw new Error('SAHI returned no replacement stop order ID.');
    const confirmation = await sahi.orders();
    const stop = confirmation.find(order => String(order.order_id) === stopId);
    if (!stop || !activeOrder(stop)) throw new Error('SAHI did not confirm the replacement stop as active.');
    plan.stopOrderId = stopId;
    plan.fillQty = remainingQty;
    plan.exitPending = false;
    setState('POSITION_PROTECTED', `${reason}; the LMT exit ${submitError ? `was not confirmed (${submitError.message})` : 'may have partially filled or remained unfilled'}. Remaining ${remainingQty} units are protected by a confirmed SL-LMT at ₹${plan.currentStop.toFixed(2)}.`, { lastEvent: { type: 'EXIT_LIMIT_RECONCILED', at: Date.now(), orderIds: plan.exitOrderIds, stopOrderId: stopId } });
  } catch (error) {
    plan.paused = true;
    setState('PROTECTION_FAILED', `The LMT exit left ${Number(remaining.net_qty)} units open, but replacement SL-LMT protection failed: ${error.message}. Protect or exit the position in SAHI immediately.`);
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM position needs protection', message: `Limit exit left ${Number(remaining.net_qty)} units open and replacement stop failed: ${error.message}`, action: 'Check the open GOLDM position and place protection directly in SAHI immediately.' });
  }
}

async function manageCompletedBars(candles, orders) {
  const candles5m = bars(candles).sort((a, b) => a.time - b.time);
  const ordered = candles5m.filter(bar => bar.volume > 0 && bar.time + 5 * 60_000 > plan.managedCandle && bar.time + 5 * 60_000 <= Date.now());
  for (const bar of ordered) {
    const index = candles5m.findIndex(candle => candle.time === bar.time);
    if (plan.trailingStop != null && bar.close <= plan.trailingStop && !plan.trailingExitAttempted) {
      plan.managedCandle = bar.time;
      plan.structureTrailTriggered = true;
      plan.trailingExitAttempted = true;
      await closePosition(`Completed 5-minute close ₹${bar.close.toFixed(2)} fell below confirmed swing trail ₹${plan.trailingStop.toFixed(2)}`, orders);
      return;
    }
    let touchedTarget = false;
    let rejectedTargetIndex = -1;
    for (let targetIndex = plan.nextTargetIndex; targetIndex < plan.public.targets.length; targetIndex += 1) {
      if (bar.high < plan.public.targets[targetIndex]) continue;
      if (bar.close < plan.public.targets[targetIndex]) {
        if (!plan.rejectedTargetExits.includes(targetIndex)) {
          rejectedTargetIndex = targetIndex;
        }
        continue;
      }
      touchedTarget = true;
    }
    if (rejectedTargetIndex >= 0) {
      plan.rejectedTargetExits.push(rejectedTargetIndex);
      plan.pendingReentry = { targetIndex: rejectedTargetIndex, stop: Number((bar.low - paperTrading.volatilityBuffer(candles5m, index, plan.public.tickSize)).toFixed(2)), rejectionCandle: bar.time };
      plan.managedCandle = bar.time;
      setState('TARGET_REJECTION_EXIT', `Price touched T${rejectedTargetIndex + 1} but the completed candle closed below it at ₹${bar.close.toFixed(2)}. Sending a limit exit for the remaining position; a profitable fill may qualify for one risk-checked reclaim entry at this target.`, { lastEvent: { type: 'TARGET_REJECTION_EXIT', at: Date.now(), target: rejectedTargetIndex + 1, close: bar.close } });
      await closePosition(`T${rejectedTargetIndex + 1} rejection: completed candle closed below the target`, orders);
      return;
    }
    if (touchedTarget && !plan.breakevenArmed) {
      const newStop = roundToTick(Math.max(plan.currentStop, Number(plan.entryPrice)), plan.public.tickSize, 'up');
      if (!plan.stopOrderId || newStop < Number(plan.entryPrice)) throw new Error('Cannot confirm a valid breakeven protective stop; check the open position in SAHI immediately.');
      const stopLimit = sellStopLimitPrice({ price: newStop }, plan.public.tickSize);
      if (!await modifyProtectiveStop({ sahi, market: 'GOLDM', plan, orderId: plan.stopOrderId, trigger: newStop, limit: stopLimit, setState, guardian })) return;
      plan.currentStop = newStop;
      plan.breakevenArmed = true;
      setState('BREAKEVEN_PROTECTED', `A target was touched. SAHI's hard protective stop moved to breakeven ₹${newStop.toFixed(2)} for subsequent candles; target-touch candles do not trigger a stop move mid-candle.`, { lastEvent: { type: 'BREAKEVEN_PROTECTED', at: Date.now(), stop: newStop } });
    }
    let confirmedTargetCount = plan.nextTargetIndex;
    while (confirmedTargetCount < plan.public.targets.length && bar.close >= plan.public.targets[confirmedTargetCount]) confirmedTargetCount += 1;
    if (confirmedTargetCount > plan.nextTargetIndex) {
      const previousCount = plan.nextTargetIndex;
      plan.nextTargetIndex = confirmedTargetCount;
      if (previousCount < 2 && confirmedTargetCount >= 2) plan.t2ConfirmedAt = bar.time;
      setState('TARGET_CONFIRMED', `Completed 5-minute candle closed above T${confirmedTargetCount} at ₹${bar.close.toFixed(2)}. Broker hard stop remains at breakeven; any swing trail is close-confirmed.`, { lastEvent: { type: 'TARGET_CONFIRMED', at: Date.now(), target: confirmedTargetCount, close: bar.close } });
    }
    const highestConfirmedTarget = confirmedTargetCount - 1;
    if (highestConfirmedTarget >= 5 && plan.currentStop < plan.public.targets[highestConfirmedTarget]) {
      const targetNumber = highestConfirmedTarget + 1;
      const targetPrice = plan.public.targets[highestConfirmedTarget];
      const newStop = roundToTick(targetPrice, plan.public.tickSize, 'up');
      if (!plan.stopOrderId) throw new Error(`Cannot raise the SAHI protective stop to T${targetNumber} because the active stop order is missing. Check the open position in SAHI immediately.`);
      const stopLimit = sellStopLimitPrice({ price: newStop }, plan.public.tickSize);
      if (!await modifyProtectiveStop({ sahi, market: 'GOLDM', plan, orderId: plan.stopOrderId, trigger: newStop, limit: stopLimit, setState, guardian })) return;
      plan.currentStop = newStop;
      plan.trailingStop = Math.max(Number(plan.trailingStop || 0), newStop);
      setState('TARGET_TRAIL_ARMED', `Completed 5-minute candle closed above T${targetNumber} ₹${targetPrice.toFixed(2)}. The position remains open; SAHI's protective stop is now at T${targetNumber} and can continue trailing higher.`, { lastEvent: { type: 'TARGET_TRAIL_ARMED', at: Date.now(), target: targetNumber, stop: newStop, close: bar.close } });
    }
    if (plan.t2ConfirmedAt != null && index >= 2) {
      const candidate = paperTrading.structureTrailCandidate(candles5m, index, { afterCandleTime: plan.t2ConfirmedAt, entryPrice: plan.entryPrice, existingStop: plan.trailingStop ?? plan.currentStop, tickSize: plan.public.tickSize });
      if (candidate) {
        plan.trailingStop = candidate.stop;
        setState('STRUCTURE_TRAIL_UPDATED', `T2 is accepted. Confirmed swing low ₹${candidate.pivotLow.toFixed(2)} produced a close-only trail at ₹${candidate.stop.toFixed(2)}. The broker breakeven stop remains as hard protection.`, { lastEvent: { type: 'STRUCTURE_TRAIL_UPDATED', at: Date.now(), stop: candidate.stop, pivotLow: candidate.pivotLow } });
      }
    }
    plan.managedCandle = bar.time;
  }
}

async function checkOppositeLegReversal(quote, orders) {
  if (plan.reversalExitTriggered || !plan.reversalInstrumentId) return false;
  const ltpPaise = Number(quote?.last_trade_price || 0);
  const recoveryLevel = goldmOppositeRecovery(plan.public.low);
  if (!(ltpPaise > 0) || paiseToRupees(ltpPaise) < recoveryLevel) return false;
  plan.reversalExitTriggered = true;
  setState('REVERSAL_EXIT_TRIGGERED', `The opposite signal leg reached ₹${recoveryLevel.toFixed(2)} (Low ₹${plan.public.low.toFixed(2)} + ₹${goldmStrategy.oppositeLegRecoveryPoints}). Exiting the open GOLDM ${plan.entrySide} position with a limit order now.`);
  await closePosition(`Opposite-leg reversal reached Low + ₹${goldmStrategy.oppositeLegRecoveryPoints}`, orders);
  return true;
}

async function tick() {
  if (process.env.SAHI_POLLING_ENABLED !== 'true' || !plan || busy) return;
  busy = true;
  try {
    const today = isoToday();
    if (plan.public.date !== today) { setState('PLAN_EXPIRED', 'Trading date changed. Plan is disarmed; check SAHI for any open position and stop.'); plan = null; return; }
    const now = new Date();
    const timeParts = new Intl.DateTimeFormat('en-GB', { timeZone: IST, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now).split(':').map(Number);
    const minuteOfDay = timeParts[0] * 60 + timeParts[1];
    if (minuteOfDay >= GOLDM_CLOSE_MINUTES) {
      if (plan.fillQty > 0 && !plan.exitPending) guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM plan stopped at market close', message: 'The live monitor reached 11:00 pm IST with a filled position recorded. Monitoring has stopped; verify the position and protective orders in SAHI.', action: 'Check the GOLDM position and orders in SAHI before the next session.' });
      setState('SESSION_CLOSED', 'GOLDM market close (11:00 pm IST). Plan disarmed and SAHI monitoring calls stopped.');
      plan = null;
      return;
    }
    if (GOLDM_MANUAL_ONLY || plan.paused || process.env.LIVE_ORDERS_ENABLED !== 'true' || process.env.LIVE_GOLDM_ORDERS_ENABLED !== 'true' || process.env.SAHI_GOLDM_LIVE_CONFIRMED !== 'true') return;
    if (minuteOfDay < 9 * 60) return;
    if (!plan.entryOrderIds.length && minuteOfDay >= GOLDM_ENTRY_CUTOFF_MINUTES) {
      plan.noMoreEntries = true;
      setState('ENTRY_CUTOFF', 'GOLDM new entries and re-entries stop at 11:15 pm IST. Existing positions remain subject to normal exit and protection rules.');
      return;
    }
    const retryRiskReservation = latest.state === 'RISK_RESERVATION_BLOCKED';
    if (plan.noMoreEntries && !retryRiskReservation) return;
    if (plan.exitPending) {
      const positions = await sahi.positions();
      const open = positions.find(p => String(p.symbol || '').toUpperCase() === plan.entrySymbol.toUpperCase() && Number(p.net_qty || 0) !== 0);
      if (!open) { setState('POSITION_CLOSED', 'SAHI no longer reports an open position. Confirm the exit fill and realized P&L in SAHI.'); plan.noMoreEntries = true; }
      else setState('EXIT_PENDING', 'Exit request was sent. The position is still open; check SAHI and do not submit a duplicate exit.');
      return;
    }
    const from = paperTrading.istTimestamp(today, '09:00:00');
    const [ce, pe, quoteData, orders] = await Promise.all([
      sahi.candles(plan.pair.ce.id, '5m', from, Date.now(), true),
      sahi.candles(plan.pair.pe.id, '5m', from, Date.now(), true),
      sahi.quotes([plan.pair.ce.id, plan.pair.pe.id]),
      sahi.orders()
    ]);
    if (plan.awaitingContinuation) {
      const ceBars = new Map(bars(ce).map(bar => [bar.time, bar]));
      const peBars = new Map(bars(pe).map(bar => [bar.time, bar]));
      const cutoff = paperTrading.istTimestamp(today, '23:15:00');
      const times = [...ceBars.keys()].filter(time => peBars.has(time) && time + 5 * 60_000 <= Date.now() && time + 5 * 60_000 < cutoff && time > plan.processedCandle).sort((a, b) => a - b);
      const alignedCompletedTimes = [...ceBars.keys()].filter(time => peBars.has(time) && time + 5 * 60_000 <= Date.now()).sort((a, b) => a - b);
      const entryBars = alignedCompletedTimes.map(time => (plan.entrySide === 'CE' ? ceBars : peBars).get(time));
      const oppositeBars = alignedCompletedTimes.map(time => (plan.reversalInstrumentId === plan.pair.ce.id ? ceBars : peBars).get(time));
      let lastFilterReason = 'Waiting for a completed reclaim candle.';
      for (const time of times) {
        const bar = plan.entrySide === 'CE' ? ceBars.get(time) : peBars.get(time);
        const oppositeBar = plan.reversalInstrumentId === plan.pair.ce.id ? ceBars.get(time) : peBars.get(time);
        plan.processedCandle = time;
        if (!bar.volume) continue;
        let crossed = -1;
        for (let index = plan.continuationMinTargetIndex; index < plan.public.targets.length; index += 1) if (bar.close >= plan.public.targets[index]) crossed = index;
        plan.lastContinuationCloseTargetIndex = crossed;
        if (crossed < plan.continuationMinTargetIndex) continue;
        const candleConfirmedTarget = crossed;
        const offset = 20;
        const entryBarIndex = entryBars.findIndex(item => item.time === time);
        const fixedStop = plan.signal?.type === 'TARGET_REENTRY' ? plan.pendingReentry?.stop : null;
        const isTargetReentry = plan.signal?.type === 'TARGET_REENTRY';
        const confirmation = continuationRules.assessContinuation({ candles: entryBars, oppositeCandles: oppositeBars, entrySide: plan.entrySide, index: entryBarIndex, oppositeBar, low: plan.public.low, reference: plan.public.targets[plan.continuationMinTargetIndex], targets: plan.public.targets, entryOffset: 20, tickSize: plan.public.tickSize, fixedStop, targetReclaim: isTargetReentry, maxRiskInr: tradeRisk.marketRiskLimits().GOLDM, quantity: plan.qty, multiplier: Number(plan.pair.priceMultiplier || 1) });
        if (!confirmation.ok) { lastFilterReason = confirmation.reason; continue; }
        const liveEntryQuote = paiseToRupees(Number(quoteData[String(plan.entryInstrumentId)]?.last_trade_price || 0));
        if (!(liveEntryQuote > 0)) { setState('SIGNAL_DATA_UNAVAILABLE', 'A continuation candle qualified, but the live GOLDM option quote is unavailable. No order sent.'); return; }
        const projectedLimit = liveEntryQuote + offset;
        while (crossed < plan.public.targets.length - 1 && projectedLimit >= plan.public.targets[crossed + 1]) crossed += 1;
        if (crossed >= plan.public.targets.length - 1) {
          setState('CONTINUATION_EXHAUSTED', `A completed GOLDM candle reached the last configured target T${plan.public.targets.length}. No higher target is configured, so no continuation order will be sent. Plan remains armed until manual disarm or market close.`);
          plan.noMoreEntries = true;
          return;
        }
        plan.currentStop = confirmation.stop;
        plan.entryTrigger = plan.public.targets[crossed];
        plan.nextTargetIndex = crossed + 1;
        plan.signal = { type: isTargetReentry ? 'TARGET_REENTRY' : 'CONTINUATION', time, entrySide: plan.entrySide };
        setState(isTargetReentry ? 'TARGET_REENTRY_CONFIRMED' : 'CONTINUATION_CONFIRMED', isTargetReentry
          ? `Strong completed candle reclaimed T${plan.continuationMinTargetIndex + 1}; body and close location passed, premium is above session VWAP, volume ${confirmation.volumeRatio}× average, RSI(14) ${confirmation.rsi} (rising or at least 60), paired OI ${confirmation.oi}${confirmation.oiSkew == null ? '' : ` (${confirmation.oiSkew}pp skew)`}, and opposite leg remains below Low. Reviewing the manual GOLDM trigger-limit entry with ₹0.50 trigger/limit gap. T${crossed + 1} is next; T${confirmation.runnerTargetIndex + 1} has at least 1:1 room against the cap-based stop near ₹${confirmation.riskStop.toFixed(2)}; continue the normal candle-close trail through T3 and beyond. Recalculate the post-fill stop from actual quantity and risk cap.`
          : `Completed GOLDM ${plan.entrySide} candle passed continuation checks: premium above session VWAP, RSI(14) ${confirmation.rsi} rising, volume ${confirmation.volumeRatio}× recent average, and paired OI ${confirmation.oi}${confirmation.oiSkew == null ? '' : ` (${confirmation.oiSkew}pp skew)`}; opposite leg remains below Low. The live quote +₹20 reaches T${crossed + 1}; next objective T${crossed + 2}, stop reference ₹${plan.currentStop.toFixed(2)}. Per-trade and shared daily-risk checks still apply.`);
        await placeEntry(quoteData[String(plan.entryInstrumentId)], quoteData[String(plan.reversalInstrumentId)], orders);
        return;
      }
      const observed = plan.lastContinuationCloseTargetIndex;
      setState('WAITING_FOR_CONTINUATION', observed >= plan.continuationMinTargetIndex
        ? `Latest completed GOLDM candle is near T${observed + 1}, but no entry passed every confirmation: ${lastFilterReason} No order sent; scanning the next completed candle.`
        : `Waiting for a completed GOLDM 5-minute close above T${plan.continuationMinTargetIndex + 1}; latest filter: ${lastFilterReason}`);
      return;
    }
    if (plan.entryOrderIds.length) {
      const keepGoing = await syncEntry(orders, quoteData[String(plan.entryInstrumentId)], quoteData[String(plan.reversalInstrumentId)], minuteOfDay);
      if (!keepGoing || !plan) return;
      if (plan.stopOrderId && plan.fillQty > 0) {
        const position = (await sahi.positions()).find(p => String(p.symbol || '').toUpperCase() === plan.entrySymbol.toUpperCase() && Number(p.net_qty || 0) > 0);
        if (!position) { setState('POSITION_RECONCILIATION', 'Entry/stop orders were submitted but the open position is not visible. Check SAHI order and position screens.'); return; }
        const stop = orders.find(order => String(order.order_id) === plan.stopOrderId);
        if (!stop || !activeOrder(stop)) { setState('PROTECTION_UNCONFIRMED', 'The position is open but SAHI has not confirmed an active protective stop. Check SAHI immediately.'); guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM stop is not confirmed', message: 'A live GOLDM position does not have a confirmed active stop in the latest order snapshot.', action: 'Check the broker position and place/confirm its stop directly in SAHI.' }); return; }
        if (await checkOppositeLegReversal(quoteData[String(plan.reversalInstrumentId)], orders)) return;
        if (minuteOfDay >= GOLDM_CLOSE_MINUTES - 5) await closePosition('Intraday session closing; exiting before the stop order expires', orders);
        else await manageCompletedBars(plan.entrySide === 'CE' ? ce : pe, orders);
      }
      return;
    }
    const ceBars = new Map(bars(ce).map(bar => [bar.time, bar]));
    const peBars = new Map(bars(pe).map(bar => [bar.time, bar]));
    const cutoff = paperTrading.istTimestamp(today, '23:15:00');
    const times = [...ceBars.keys()].filter(time => peBars.has(time) && time + 5 * 60_000 <= Date.now() && time + 5 * 60_000 < cutoff && time > plan.processedCandle).sort((a, b) => a - b);
    for (const time of times) {
      const ceBar = ceBars.get(time); const peBar = peBars.get(time);
      const deepBreak = strategyProfile('GOLDM').deepBreak;
      const ceDeepBreak = ceBar.volume > 0 && ceBar.close <= plan.public.low - deepBreak;
      const peDeepBreak = peBar.volume > 0 && peBar.close <= plan.public.low - deepBreak;
      const ceBreak = ceBar.volume > 0 && ceBar.high < plan.public.low;
      const peBreak = peBar.volume > 0 && peBar.high < plan.public.low;
      const ceSignal = ceDeepBreak || ceBreak;
      const peSignal = peDeepBreak || peBreak;
      plan.processedCandle = time;
      const hadReset = plan.freshSignalResetSeen;
      if (!ceSignal && !peSignal) plan.freshSignalResetSeen = true;
      if (ceSignal && peSignal) {
        plan.freshSignalResetSeen = false;
        setState('AMBIGUOUS_SIGNAL', ceDeepBreak && peDeepBreak ? `Both GOLDM option candles closed at least ₹${deepBreak} below Low on this completed bar. Skipping the ambiguous break and waiting for a reset.` : 'Both CE and PE produced a qualifying break on the same completed candle. Skipping the ambiguous break and waiting for a reset.');
        continue;
      }
      if ((ceSignal || peSignal) && hadReset) {
        const breakSide = ceSignal ? 'CE' : 'PE';
        const earlyDeepBreak = ceDeepBreak || peDeepBreak;
        plan.freshSignalResetSeen = false;
        plan.signal = { time, breakSide, type: earlyDeepBreak ? 'EARLY_DEEP_BREAK' : 'SIGNAL' };
        plan.entrySide = breakSide === 'CE' ? 'PE' : 'CE';
        plan.entrySymbol = plan.entrySide === 'CE' ? plan.pair.ce.symbol : plan.pair.pe.symbol;
        plan.entryInstrumentId = plan.entrySide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
        plan.reversalInstrumentId = breakSide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
        plan.currentStop = plan.public.low; plan.entryTrigger = plan.public.high; plan.nextTargetIndex = 0;
        plan.reentriesByTarget = {}; plan.continuationEntries = 0;
        setState(earlyDeepBreak ? 'EARLY_DEEP_BREAK_SIGNAL' : 'SIGNAL_CONFIRMED', earlyDeepBreak ? `${breakSide} completed 5-minute candle closed at ₹${(ceDeepBreak ? ceBar.close : peBar.close).toFixed(2)}, at least ₹${deepBreak} below Low ₹${plan.public.low.toFixed(2)}. Watching opposite ${plan.entrySide}; the quote must still pass High, risk, target-room and broker checks before any order is sent.` : `${breakSide} completed 5-minute candle had its entire range below Low. Watching opposite ${plan.entrySide} for the entry trigger.`, { lastEvent: { type: earlyDeepBreak ? 'EARLY_DEEP_BREAK_SIGNAL' : 'SIGNAL', at: time + 5 * 60_000, breakSide, entrySide: plan.entrySide } });
        break;
      }
      if (ceSignal || peSignal) plan.freshSignalResetSeen = false;
    }
    if (plan?.signal) await placeEntry(quoteData[String(plan.entryInstrumentId)], quoteData[String(plan.reversalInstrumentId)], orders);
  } catch (error) {
    if (plan) plan.paused = true;
    setState('EXECUTION_ERROR', `${error.message} No automatic retry is being made; reconcile current positions and orders in SAHI.`);
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'GOLDM live execution needs review', message: error.message, action: 'Check SAHI positions and order book before taking any further action.' });
  } finally { busy = false; }
}

if (process.env.SAHI_POLLING_ENABLED === 'true') {
  const livePollInterval = Math.max(30000, Number(process.env.LIVE_MONITOR_INTERVAL_MS || 30000));
  setTimeout(tick, 7000);
  setTimeout(() => setInterval(tick, livePollInterval), Math.ceil(livePollInterval / 2));
}

module.exports = { status, arm, disarm, keyMatches };
