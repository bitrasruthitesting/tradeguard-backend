const sahi = require('./sahi');
const scripMaster = require('./scripMaster');
const paperTrading = require('./paperTrading');
const continuationRules = require('./continuationRules');
const { strategyProfile, breakCandleType, oppositeLegRecoveryThreshold } = require('./strategyProfile');
const niftyStrategy = strategyProfile('NIFTY');
const niftyOppositeRecovery = low => oppositeLegRecoveryThreshold(low, 'NIFTY');
const tradeRisk = require('./tradeRisk');
const guardian = require('./guardian');
const livePlanHistory = require('./livePlanHistory');
const { buyTriggerLimitPrices, sellStopLimitPrice, sellExitLimitPrice } = require('./liveOrderPricing');
const { modifyProtectiveStop } = require('./liveStopModification');
const niftyEarlyExit = require('./niftyEarlyExit');
const giftNiftyLive = require('./giftNiftyLive');

const IST = 'Asia/Kolkata';
let plan = null;
let manualTracker = null;
let busy = false;
let actionBusy = false;
let reversalWatchBusy = false;
let lastBrokerCheckAt = null;
let latest = { state: 'DISARMED', message: 'No live NIFTY plan is armed.', updatedAt: Date.now() };
const protectionPreviews = new Map();
const recoveryPreviews = new Map();
const isoToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const niftyMinuteOfDay = (date = new Date()) => {
  const [hour, minute] = new Intl.DateTimeFormat('en-GB', { timeZone: IST, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date).split(':').map(Number);
  return hour * 60 + minute;
};
const niftyOrderSessionOpen = (date = new Date()) => {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: IST, weekday: 'short' }).format(date);
  const minute = niftyMinuteOfDay(date);
  return !['Sat', 'Sun'].includes(weekday) && minute >= 9 * 60 + 15 && minute < 15 * 60 + 30;
};
const rupeesToPaise = value => Math.round(Number(value) * 100);
const paiseToRupees = value => Number(value) / 100;
const latestClosedCandleCursor = () => Math.floor(Date.now() / (5 * 60_000)) * (5 * 60_000) - 5 * 60_000 - 1;
const retryWaitLabel = milliseconds => {
  const seconds = Math.max(1, Math.ceil(Number(milliseconds) / 1000));
  if (seconds >= 3600) return `${Math.ceil(seconds / 3600)} hour${Math.ceil(seconds / 3600) === 1 ? '' : 's'}`;
  if (seconds >= 60) return `${Math.ceil(seconds / 60)} minute${Math.ceil(seconds / 60) === 1 ? '' : 's'}`;
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
};
const roundToTick = (value, tick, direction = 'nearest') => {
  const units = Number(value) / Number(tick);
  const rounded = direction === 'up' ? Math.ceil(units - 1e-8) : direction === 'down' ? Math.floor(units + 1e-8) : Math.round(units);
  return Number((rounded * Number(tick)).toFixed(2));
};
const normalizeStatus = order => String(order?.status || order?.order_status || '').toUpperCase().replaceAll('_', '').replaceAll(' ', '');
const activeOrder = order => ['OPEN', 'OPENPARTIAL'].includes(normalizeStatus(order));
const brokerOrderActive = order => ['OPEN', 'OPENPARTIAL', 'OPENPENDING', 'TRIGGERPENDING', 'TRIGGERWAIT', 'TRIGGERWAITING', 'AWAITINGTRIGGER', 'PENDING', 'CANCELPENDING', 'CANCELLATIONPENDING', 'MODIFYPENDING'].includes(normalizeStatus(order));
const stopOrder = order => Number(order?.trigger_price ?? order?.triggerPrice ?? 0) > 0 && /^(SL|TSL)/.test(String(order?.order_type || order?.orderType || order?.type || '').toUpperCase().replace(/[^A-Z]/g, ''));
const activeOrderSummary = order => {
  const type = String(order?.order_type || order?.orderType || order?.type || 'unknown');
  const side = String(order?.txn_type || order?.transaction_type || 'unknown');
  const status = normalizeStatus(order) || 'unknown';
  const qty = Number(order?.qty ?? order?.quantity ?? 0);
  const filled = Number(order?.filled_qty ?? order?.filledQty ?? order?.filled_quantity ?? 0);
  const trigger = Number(order?.trigger_price ?? order?.triggerPrice ?? 0);
  return `${type}/${side}/${status}, ${Math.max(0, qty - filled)} of ${qty} units${trigger > 0 ? `, trigger ${paiseToRupees(trigger).toFixed(2)}` : ''}`;
};
const bars = candles => candles.map(c => ({ time: Number(c[0]), open: Number(c[1]) / 100, high: Number(c[2]) / 100, low: Number(c[3]) / 100, close: Number(c[4]) / 100, volume: Number(c[5] || 0), openInterest: Number(c[6]) > 0 ? Number(c[6]) : null }));
const closedBars = candles => bars(candles).filter(bar => bar.volume > 0 && bar.time + 5 * 60_000 <= Date.now()).sort((a, b) => a.time - b.time);
const breakBarSnapshot = bar => bar ? { time: Number(bar.time), high: Number(bar.high), close: Number(bar.close), volume: Number(bar.volume) } : null;

function status() {
  return {
    enabled: process.env.SAHI_POLLING_ENABLED === 'true' && process.env.LIVE_ORDERS_ENABLED === 'true' && Boolean(process.env.LIVE_ORDER_ARM_KEY) && sahi.configured(),
    armed: Boolean(plan),
    plan: plan ? { ...plan.public, brokerStop: plan.currentStop, trailingStop: plan.trailingStop, nextTargetIndex: plan.nextTargetIndex, recoveredPosition: Boolean(plan.recoveredPosition), manualPosition: plan.manualPosition || null, earlyLossGuard: { enabled: true, ...niftyEarlyExit.RULES, entryReference: plan.entryReference || plan.public.high, lastCheckedCandle: plan.earlyLossLastReportedCandle || null, exitTriggered: Boolean(plan.earlyLossExitTriggered) }, state: latest.state, message: latest.message, entryOrderIds: plan.entryOrderIds, entryTriggerPrice: plan.pendingEntryTrigger ?? null, entryLimitPrice: plan.pendingEntryLimit ?? null, entryOrder: plan.entryOrderSnapshot || null, stopOrderId: plan.stopOrderId, armedAt: plan.armedAt, updatedAt: latest.updatedAt || null } : null,
    manualTracking: manualTracker ? { ...manualTracker.snapshot, startedAt: manualTracker.startedAt, lastCheckedAt: manualTracker.lastCheckedAt, contract: manualTracker.contract, autoManage: Boolean(manualTracker.autoManage), state: latest.state, message: latest.message } : null,
    state: latest.state,
    message: latest.message,
    updatedAt: latest.updatedAt || null,
    lastBrokerCheckAt,
    retryAfterSeconds: Math.max(plan?.retryAt > Date.now() ? Math.ceil((plan.retryAt - Date.now()) / 1000) : 0, manualTracker?.retryAt > Date.now() ? Math.ceil((manualTracker.retryAt - Date.now()) / 1000) : 0),
    lastEvent: latest.lastEvent || null,
    history: livePlanHistory.get('NIFTY')
  };
}

async function pollManualOrderTracker() {
  if (!manualTracker || Number(manualTracker.retryAt) > Date.now()) return;
  const [orders, positions] = await Promise.all([sahi.orders(), sahi.positions()]);
  const order = orders.find(item => String(item.order_id || '') === manualTracker.orderId);
  const position = positions.find(item => String(item.symbol || '').toUpperCase() === manualTracker.symbol && Number(item.net_qty || 0) !== 0);
  const now = Date.now();
  lastBrokerCheckAt = now;
  manualTracker.lastCheckedAt = now;
  if (!order) {
    manualTracker.snapshot = { ...(manualTracker.snapshot || {}), found: false, active: false, status: 'NOT_RETURNED', position: position ? { symbol: manualTracker.symbol, qty: Number(position.net_qty), avgPrice: Number(position.net_avg_price || 0) / 100 } : null };
    if (latest.state !== 'MANUAL_ORDER_NOT_RETURNED') setState('MANUAL_ORDER_NOT_RETURNED', `SAHI did not return tracked order ${manualTracker.orderId} in the latest order book. No broker changes were made; check the order directly in SAHI.`);
    return;
  }
  const active = brokerOrderActive(order);
  const filledQty = Number(order.filled_qty ?? order.filled_quantity ?? 0);
  const snapshot = {
    found: true, active, status: String(order.status || order.order_status || normalizeStatus(order)),
    orderId: String(order.order_id), symbol: String(order.symbol || '').toUpperCase(),
    side: String(order.txn_type || order.transaction_type || '').toUpperCase(),
    type: String(order.order_type || order.orderType || '').toUpperCase(),
    qty: Number(order.qty ?? order.quantity ?? 0), filledQty,
    price: paiseToRupees(Number(order.price ?? order.limit_price ?? 0)),
    triggerPrice: paiseToRupees(Number(order.trigger_price ?? order.triggerPrice ?? 0)),
    position: position ? { symbol: String(position.symbol || '').toUpperCase(), qty: Number(position.net_qty), avgPrice: Number(position.net_avg_price || 0) / 100 } : null
  };
  const changed = !manualTracker.snapshot || snapshot.status !== manualTracker.snapshot.status || snapshot.filledQty !== manualTracker.snapshot.filledQty || snapshot.position?.qty !== manualTracker.snapshot.position?.qty;
  manualTracker.snapshot = snapshot;
  if (active) {
    const message = `Read-only sync: SAHI order ${snapshot.orderId} is ${snapshot.status}, ${snapshot.filledQty}/${snapshot.qty} filled${snapshot.position ? `; open ${snapshot.position.symbol} position ${snapshot.position.qty} units` : ''}. No order or protection is being changed. Wait for this order to finish before managed handover.`;
    if (changed || latest.state !== 'MANUAL_ORDER_TRACKING') setState('MANUAL_ORDER_TRACKING', message, { lastEvent: { type: 'MANUAL_ORDER_SYNC', at: now, orderId: snapshot.orderId, status: snapshot.status, filledQty, qty: snapshot.qty } });
  } else if (position) {
    if (manualTracker.autoManage && !plan) {
      if (!niftyOrderSessionOpen()) {
        const message = `Order ${snapshot.orderId} has completed and ${snapshot.position.qty} units remain open. Strategy takeover is queued for the next NIFTY order session; the app will not submit or modify orders outside 9:15 am–3:30 pm IST.`;
        if (latest.state !== 'MANUAL_HANDOVER_WAITING_SESSION') setState('MANUAL_HANDOVER_WAITING_SESSION', message, { lastEvent: { type: 'MANUAL_HANDOVER_WAITING_SESSION', at: now, orderId: snapshot.orderId, qty: snapshot.position.qty } });
        return;
      }
      try {
        const key = String(process.env.LIVE_ORDER_ARM_KEY || '');
        const context = await existingPositionContext(manualTracker.levels, key, { monitorOwnsLock: true });
        const previewId = require('node:crypto').randomBytes(24).toString('hex');
        recoveryPreviews.set(previewId, { ...context, expiresAt: Date.now() + 60_000 });
        setState('MANUAL_POSITION_HANDOVER', `Synced SAHI order ${snapshot.orderId} is no longer active and ${snapshot.position.qty} units remain open. Strategy protection takeover is being preflighted.`, { lastEvent: { type: 'MANUAL_POSITION_HANDOVER', at: now, orderId: snapshot.orderId, symbol: snapshot.symbol, qty: snapshot.position.qty } });
        await recoverExistingPosition(key, previewId, { monitorOwnsLock: true });
        return;
      } catch (error) {
        manualTracker.retryAt = Date.now() + Math.max(30_000, Number(error.retryAfterMs) || 0);
        const message = `Synced order ${snapshot.orderId} is complete, but automatic strategy takeover is waiting: ${error.message}. No change was made to conflicting broker orders; check SAHI and tracking will retry.`;
        if (latest.state !== 'MANUAL_HANDOVER_WAITING' || latest.message !== message) setState('MANUAL_HANDOVER_WAITING', message, { lastEvent: { type: 'MANUAL_HANDOVER_WAITING', at: now, orderId: snapshot.orderId, retryAfterMs: manualTracker.retryAt - now } });
        return;
      }
    }
    const message = `SAHI order ${snapshot.orderId} is ${snapshot.status}. The ${snapshot.position.qty}-unit ${snapshot.position.symbol} position remains open; managed handover is available after active conflicting orders are cleared and protection is reviewed.`;
    if (changed || latest.state !== 'MANUAL_POSITION_READY') setState('MANUAL_POSITION_READY', message, { lastEvent: { type: 'MANUAL_POSITION_READY', at: now, orderId: snapshot.orderId, symbol: snapshot.symbol, qty: snapshot.position.qty } });
  } else {
    const message = `SAHI order ${snapshot.orderId} is ${snapshot.status} and no matching position is open. The app made no broker changes.`;
    if (changed || latest.state !== 'MANUAL_ORDER_FINISHED') setState('MANUAL_ORDER_FINISHED', message, { lastEvent: { type: 'MANUAL_ORDER_FINISHED', at: now, orderId: snapshot.orderId, status: snapshot.status, filledQty } });
  }
}

function setState(state, message, details = {}) {
  const sameStatus = latest.state === state && latest.message === message;
  const eventAt = Number(details.lastEvent?.at);
  const isNewCandleEvent = Number.isFinite(eventAt) && eventAt > Number(latest.lastEvent?.at || 0);
  const updatedAt = sameStatus && !isNewCandleEvent ? latest.updatedAt : Date.now();
  latest = { state, message, updatedAt, ...details };
  livePlanHistory.append('NIFTY', state, message, details);
}

function markReadRecovery() {
  lastBrokerCheckAt = Date.now();
  if (!plan) return;
  plan.retryAt = 0;
  if (latest.state === 'RATE_LIMIT_RETRY') setState('MONITORING', 'SAHI reads recovered. NIFTY live monitoring has resumed with the existing plan.');
}

async function detectManualPosition() {
  const now = Date.now();
  if (now - Number(plan.manualPositionLastReadAt || 0) < Math.max(30_000, Number(process.env.LIVE_MONITOR_INTERVAL_MS || 30_000))) return;
  const positions = await sahi.positions();
  plan.manualPositionLastReadAt = now;
  markReadRecovery();
  const symbols = new Set([plan.pair.ce.symbol, plan.pair.pe.symbol].map(value => String(value).toUpperCase()));
  const matches = positions.filter(position => symbols.has(String(position.symbol || '').toUpperCase()) && Number(position.net_qty || 0) !== 0);
  if (matches.length) {
    const candidates = matches.map(position => ({ symbol: String(position.symbol || '').toUpperCase(), qty: Number(position.net_qty || 0), avgPrice: Number(position.net_avg_price || 0) / 100 }));
    const ambiguous = candidates.length !== 1 || candidates.some(position => position.qty <= 0);
    const candidate = { ...candidates[0], ambiguous, candidates, detectedAt: now };
    const previous = plan.manualPosition;
    const changed = !previous || previous.ambiguous !== candidate.ambiguous || previous.symbol !== candidate.symbol || previous.qty !== candidate.qty || previous.avgPrice !== candidate.avgPrice;
    plan.manualPosition = candidate;
    if (changed || !['MANUAL_POSITION_DETECTED', 'MANUAL_POSITION_REVIEW'].includes(latest.state)) {
      const message = ambiguous
        ? `SAHI shows ${candidates.length} matching NIFTY position(s), or a short position, in the selected option pair. Automatic management is not attached; reconcile the broker position and orders before handover.`
        : `SAHI shows an open ${candidate.symbol.endsWith('CE') ? 'CE' : 'PE'} position (${candidate.qty} units, average ₹${candidate.avgPrice.toFixed(2)}) that was not opened by this app. It is being detected only; use “Hand over manual position” to run a protection preflight and explicitly attach automated management.`;
      setState(ambiguous ? 'MANUAL_POSITION_REVIEW' : 'MANUAL_POSITION_DETECTED', message, { lastEvent: { type: ambiguous ? 'MANUAL_POSITION_REVIEW' : 'MANUAL_POSITION_DETECTED', at: now, candidates } });
    }
    return;
  }
  if (plan.manualPosition) {
    plan.manualPosition = null;
    setState('SIGNAL_INVALIDATED', 'The previously detected manual NIFTY position is no longer open in SAHI. The invalidated strategy signal remains closed for today; confirm the broker exit directly.');
  }
}

function keyMatches(candidate) {
  const expected = String(process.env.LIVE_ORDER_ARM_KEY || '').trim();
  const supplied = String(candidate || '').trim();
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  if (!expectedBytes.length || suppliedBytes.length !== expectedBytes.length) return false;
  return require('node:crypto').timingSafeEqual(suppliedBytes, expectedBytes);
}

function authorizeProtectionAction(key) {
  if (!String(key || '').trim()) throw new Error('Enter the backend live-order arm key to restore protection.');
  if (!keyMatches(key)) throw new Error('The live-order arm key is incorrect.');
  if (process.env.LIVE_ORDERS_ENABLED !== 'true' || !sahi.configured()) throw new Error('Live SAHI order placement is not enabled or configured on the backend.');
  if (!plan?.entrySymbol || !plan?.entryInstrumentId || !plan?.entrySide) throw new Error('There is no active NIFTY entry in this live plan to protect.');
  if (plan.entryOrderIds?.some(Boolean) && Number(plan.fillQty || 0) <= 0) throw new Error('The NIFTY entry is not confirmed filled. Reconcile its entry order in SAHI before restoring a stop.');
}

async function protectionRestoreContext(key) {
  authorizeProtectionAction(key);
  if (busy) { const error = new Error('The NIFTY monitor is processing a broker update. Try protection preflight again in a few seconds.'); error.status = 409; throw error; }
  busy = true;
  try {
    const [positions, orders] = await Promise.all([sahi.positions(), sahi.orders()]);
    const symbol = plan.entrySymbol.toUpperCase();
    const position = positions.find(item => String(item.symbol || '').toUpperCase() === symbol && Number(item.net_qty || 0) !== 0);
    if (!position || Number(position.net_qty) <= 0) throw new Error('SAHI does not show an open long NIFTY position for this contract. No stop was sent; reconcile the position and any pending orders first.');
    const qty = Number(position.net_qty);
    const sameSymbolOrders = orders.filter(item => String(item.symbol || '').toUpperCase() === symbol && brokerOrderActive(item));
    const activeStops = sameSymbolOrders.filter(item => stopOrder(item) && ['S','SELL'].includes(String(item.txn_type || item.transaction_type || '').toUpperCase()));
    if (activeStops.length) {
      if (activeStops.length !== 1) throw new Error(`SAHI shows ${activeStops.length} active protective sell orders for ${symbol}. No additional order was sent; reconcile their combined coverage in SAHI.`);
      const existing = activeStops[0];
      if (!existing.order_id) throw new Error(`SAHI reports an active protective order for ${symbol} without a readable order ID. No additional stop was submitted; reconcile it in SAHI.`);
      const coveredQty = Math.max(0, Number(existing.qty || existing.quantity || 0) - Number(existing.filled_qty || existing.filled_quantity || 0));
      if (coveredQty < qty) throw new Error(`SAHI shows an active stop for ${coveredQty} units but the position is ${qty} units. No duplicate/overlapping stop was sent; reconcile the remaining coverage in SAHI.`);
      plan.stopOrderId = String(existing.order_id);
      plan.fillQty = qty;
      plan.currentStop = paiseToRupees(Number(existing.trigger_price || 0));
      plan.paused = false;
      setState('POSITION_PROTECTED', `SAHI already shows active protective stop ${plan.stopOrderId} for ${plan.fillQty} units. No duplicate stop was submitted.`, { lastEvent: { type: 'STOP_RECONCILED', at: Date.now(), stopOrderId: plan.stopOrderId, qty: plan.fillQty } });
      return { alreadyProtected: true, orderId: plan.stopOrderId, qty: plan.fillQty, symbol };
    }
    if (sameSymbolOrders.length) throw new Error(`SAHI has another active ${sameSymbolOrders[0].txn_type || sameSymbolOrders[0].order_type || 'order'} for ${symbol}. No competing stop was submitted; reconcile that order first.`);
    if (Date.now() - Number(plan.protectionRestoreAttemptAt || 0) < 60_000) throw new Error('A protection submission was attempted within the last 60 seconds but SAHI has not confirmed its status. Check the broker order book before retrying.');
    const avgPrice = Number(position.net_avg_price || 0) / 100 || Number(plan.entryPrice || 0);
    if (!(qty > 0 && avgPrice > 0)) throw new Error('SAHI position quantity or average fill price is unavailable. No stop was submitted.');
    const quotes = await sahi.quotes([plan.entryInstrumentId]);
    const quotePaise = Number(quotes[String(plan.entryInstrumentId)]?.last_trade_price || 0);
    const ltp = paiseToRupees(quotePaise);
    if (!(ltp > 0)) throw new Error('SAHI returned no current quote for the open NIFTY position. No stop was submitted.');
    const limit = tradeRisk.marketRiskLimits().NIFTY;
    const multiplier = Number(plan.pair.priceMultiplier || 1);
    const referenceStop = Number(plan.currentStop || plan.public.low);
    let trigger; let estimatedRisk;
    if (referenceStop < avgPrice) {
      const risk = tradeRisk.estimateStopRisk({ entryPrice: avgPrice, referenceStop, quantity: qty, multiplier, tickSize: plan.public.tickSize, exitBufferPrice: 0.5 });
      if (!risk) throw new Error('A valid stop below the actual fill cannot be calculated from the configured strategy stop. Review or exit the position in SAHI.');
      trigger = roundToTick(risk.stop, plan.public.tickSize, 'up');
      estimatedRisk = risk.estimatedRisk;
    } else {
      trigger = roundToTick(referenceStop, plan.public.tickSize, 'up');
      estimatedRisk = 0;
    }
    if (!(trigger > 0)) throw new Error('The calculated protection trigger is invalid. No stop was submitted.');
    if (!(ltp > trigger)) throw new Error(`Current NIFTY premium ₹${ltp.toFixed(2)} is at or below the proposed stop ₹${trigger.toFixed(2)}. The stop may already be breached; no new stop was sent. Reconcile/exit in SAHI.`);
    const stopLimit = sellStopLimitPrice({ price: trigger }, plan.public.tickSize);
    if (!(stopLimit > 0 && stopLimit < trigger)) throw new Error('Could not calculate a valid SL-LMT limit price. No stop was submitted.');
    return { alreadyProtected: false, symbol, qty, avgPrice, ltp, trigger, stopLimit, risk: estimatedRisk, riskLimit: limit, tickSize: plan.public.tickSize };
  } finally { busy = false; }
}

async function previewProtectionRestore(key) {
  const preview = await protectionRestoreContext(key);
  if (preview.alreadyProtected) return { ...status(), protectionRestore: preview };
  for (const [id, value] of protectionPreviews) if (value.expiresAt < Date.now()) protectionPreviews.delete(id);
  const id = require('node:crypto').randomBytes(24).toString('hex');
  protectionPreviews.set(id, { ...preview, expiresAt: Date.now() + 60_000 });
  return { ...status(), protectionRestore: { ...preview, previewId: id, expiresInSeconds: 60 } };
}

async function restoreProtection(key, previewId) {
  if (!String(previewId || '').trim()) throw new Error('Protection preview expired. Run the preflight again before submitting.');
  const approved = protectionPreviews.get(String(previewId));
  protectionPreviews.delete(String(previewId));
  if (!approved || approved.expiresAt < Date.now()) throw new Error('Protection preview expired. Run the preflight again before submitting.');
  const current = await protectionRestoreContext(key);
  if (current.alreadyProtected) return { ...status(), protectionRestore: current };
  if (current.symbol !== approved.symbol || current.qty !== approved.qty || current.trigger !== approved.trigger || current.stopLimit !== approved.stopLimit) {
    const error = new Error('The position, orders, or proposed stop changed after confirmation. No order was sent; run the protection preflight again.'); error.status = 409; throw error;
  }
  busy = true;
  try {
    plan.protectionRestoreAttemptAt = Date.now();
    let response;
    try { response = await sahi.placeOrder({ exchange_segment: 'NFO', symbol: current.symbol, txn_type: 'S', qty: current.qty, order_type: 'SL-LMT', product: plan.public.product, validity: 'DAY', price: rupeesToPaise(current.stopLimit), trigger_price: rupeesToPaise(current.trigger) }); }
    catch (error) {
      setState('PROTECTION_FAILED', `SAHI did not confirm the replacement SL-LMT response (${error.message}). The result may be uncertain; check SAHI before retrying.`, { lastEvent: { type: 'STOP_RESTORE_UNCONFIRMED', at: Date.now(), trigger: current.trigger, qty: current.qty } });
      throw error;
    }
    const ids = Array.isArray(response.order_ids) ? response.order_ids.map(String) : [];
    if (!ids.length) {
      setState('PROTECTION_FAILED', 'SAHI returned no order ID for the protection request. The result is uncertain; check SAHI before attempting another stop.', { lastEvent: { type: 'STOP_RESTORE_UNCONFIRMED', at: Date.now(), trigger: current.trigger, qty: current.qty } });
      throw new Error('SAHI returned no order ID. The stop result is uncertain; check the broker order book before retrying.');
    }
    plan.stopOrderId = ids[0];
    plan.fillQty = current.qty;
    plan.entryPrice = current.avgPrice;
    plan.currentStop = current.trigger;
    plan.stopSubmitStarted = true;
    const after = await sahi.orders();
    const stop = after.find(item => String(item.order_id) === plan.stopOrderId);
    if (!stop || !brokerOrderActive(stop)) {
      setState('PROTECTION_UNCONFIRMED', `SAHI returned stop order ${plan.stopOrderId}, but an active status is not confirmed yet. Do not retry; check this order in SAHI.`, { lastEvent: { type: 'STOP_RESTORE_UNCONFIRMED', at: Date.now(), stopOrderId: plan.stopOrderId, trigger: current.trigger, qty: current.qty } });
      return { ...status(), protectionRestore: { submitted: true, confirmed: false, orderId: plan.stopOrderId } };
    }
    plan.paused = false;
    setState('POSITION_PROTECTED', `Protection restored and confirmed in SAHI: SL-LMT ${plan.stopOrderId}, ${current.qty} units, trigger ₹${current.trigger.toFixed(2)} and limit ₹${current.stopLimit.toFixed(2)}. Estimated risk to this stop is ₹${current.risk.toFixed(2)} against the ₹${current.riskLimit.toFixed(2)} per-trade limit; verify the order in SAHI.`, { lastEvent: { type: 'STOP_RESTORED', at: Date.now(), stopOrderId: plan.stopOrderId, trigger: current.trigger, limit: current.stopLimit, qty: current.qty, estimatedRisk: current.risk } });
    return { ...status(), protectionRestore: { submitted: true, confirmed: true, orderId: plan.stopOrderId } };
  } finally { busy = false; }
}

function assertPlanCanHandOver(levels, pair) {
  if (!plan) return false;
  const sameContract = String(plan.public.expiry) === String(levels.expiry)
    && Number(plan.public.strike) === Number(levels.strike)
    && String(plan.pair.ce.symbol).toUpperCase() === String(pair.ce.symbol).toUpperCase()
    && String(plan.pair.pe.symbol).toUpperCase() === String(pair.pe.symbol).toUpperCase();
  const sameLevels = Math.abs(Number(plan.public.high) - Number(levels.high)) < 0.005
    && Math.abs(Number(plan.public.low) - Number(levels.low)) < 0.005
    && plan.public.targets.length === levels.targets.length
    && plan.public.targets.every((target, index) => Math.abs(Number(target) - Number(levels.targets[index])) < 0.005);
  const idleInvalidatedPlan = plan.noMoreEntries
    && ['SIGNAL_INVALIDATED', 'MANUAL_POSITION_DETECTED', 'MANUAL_POSITION_REVIEW'].includes(latest.state)
    && Number(plan.fillQty || 0) === 0 && !plan.recoveredPosition && !plan.stopOrderId
    && !plan.stopSubmitStarted && !(plan.entryOrderIds || []).length;
  if (!sameContract || !sameLevels || !idleInvalidatedPlan) throw new Error('A NIFTY live plan is active and cannot be handed over with these settings or in its current state. Match the active contract and strategy inputs, then reconcile any tracked orders.');
  return true;
}

async function existingPositionContext(input, key, { monitorOwnsLock = false } = {}) {
  if (!String(key || '').trim() || !keyMatches(key)) throw new Error('Enter the correct backend live-order arm key to recover this position.');
  if (process.env.LIVE_ORDERS_ENABLED !== 'true' || !sahi.configured()) throw new Error('Live SAHI order placement is not enabled or configured on the backend.');
  if (busy && !monitorOwnsLock) { const error = new Error('The NIFTY monitor is processing a broker update. Try recovery preflight again in a few seconds.'); error.status = 409; throw error; }
  const acquiredBusy = !monitorOwnsLock;
  if (acquiredBusy) busy = true;
  try {
    const date = isoToday();
    const levels = paperTrading.validate({ ...input, date });
    if (levels.lots > Number(process.env.MAX_LOTS_NIFTY || 1)) throw new Error(`Lots exceed MAX_LOTS_NIFTY (${process.env.MAX_LOTS_NIFTY || 1}).`);
    const pair = await scripMaster.niftyOptionPair(levels.strike, levels.expiry, date);
    if (!Number.isFinite(pair.tickSize) || pair.tickSize <= 0) throw new Error('SAHI scrip master did not provide a valid option tick size.');
    if (levels.lotSize !== pair.lotSize) throw new Error(`Lot size must match today’s SAHI contract master (${pair.lotSize}).`);
    const handoverFromActivePlan = assertPlanCanHandOver(levels, pair);
    const [positions, orders] = await Promise.all([sahi.positions(), sahi.orders()]);
    const symbols = [pair.ce.symbol.toUpperCase(), pair.pe.symbol.toUpperCase()];
    const matchingPositions = positions.filter(position => symbols.includes(String(position.symbol || '').toUpperCase()) && Number(position.net_qty || 0) !== 0);
    if (matchingPositions.length !== 1 || Number(matchingPositions[0]?.net_qty || 0) <= 0) throw new Error('Could not identify exactly one open long CE/PE position for the selected NIFTY expiry and strike. No order was submitted.');
    const position = matchingPositions[0];
    const symbol = String(position.symbol).toUpperCase();
    const side = symbol === pair.ce.symbol.toUpperCase() ? 'CE' : 'PE';
    const instrument = side === 'CE' ? pair.ce : pair.pe;
    const reversalInstrument = side === 'CE' ? pair.pe : pair.ce;
    const qty = Number(position.net_qty);
    if (!Number.isInteger(qty) || qty <= 0 || qty % pair.lotSize !== 0 || qty / pair.lotSize > Number(process.env.MAX_LOTS_NIFTY || 1)) throw new Error(`SAHI shows ${qty} units, which do not match an allowed whole-lot NIFTY position. No order was submitted.`);
    const avgPrice = Number(position.net_avg_price || 0) / 100;
    if (!(avgPrice > 0)) throw new Error('SAHI did not provide the average fill price for the open NIFTY position. No order was submitted.');
    const active = orders.filter(order => String(order.symbol || '').toUpperCase() === symbol && brokerOrderActive(order));
    const activePairOrders = orders.filter(order => symbols.includes(String(order.symbol || '').toUpperCase()) && brokerOrderActive(order));
    const stops = active.filter(order => stopOrder(order) && ['S','SELL'].includes(String(order.txn_type || order.transaction_type || '').toUpperCase()));
    if (stops.length > 1) throw new Error('Several active protective sell orders exist for this position. Reconcile them in SAHI before recovery; no order was submitted.');
    if (stops.length && active.length !== 1) throw new Error(`Another active order also exists for this position (${active.filter(order => !stops.includes(order)).map(activeOrderSummary).join('; ')}). Reconcile it in SAHI before recovery; no order was submitted.`);
    if (!stops.length && active.length) throw new Error(`SAHI reports an active order for this position, but it was not recognized as a protective stop (${active.map(activeOrderSummary).join('; ')}). No competing order was submitted.`);
    const oppositeOrders = activePairOrders.filter(order => String(order.symbol || '').toUpperCase() !== symbol);
    if (oppositeOrders.length) throw new Error(`Another active order exists on the opposite option leg (${oppositeOrders.map(activeOrderSummary).join('; ')}). Reconcile it in SAHI before recovery; no order was submitted.`);
    const existingStop = stops[0] || null;
    if (existingStop) {
      const coveredQty = Number(existingStop.qty ?? existingStop.quantity ?? 0) - Number(existingStop.filled_qty ?? existingStop.filled_quantity ?? 0);
      if (!existingStop.order_id || coveredQty !== qty) throw new Error(`The active stop does not confirm exact coverage for all ${qty} open units. Reconcile the position and stop in SAHI; no order was submitted.`);
    }
    const from = paperTrading.istTimestamp(date, '09:15:00');
    const [quotes, candles] = await Promise.all([sahi.quotes([instrument.id]), sahi.candles(instrument.id, '5m', from, Date.now(), true)]);
    const ltp = paiseToRupees(Number(quotes[String(instrument.id)]?.last_trade_price || 0));
    if (!(ltp > 0)) throw new Error('SAHI returned no current quote for the open NIFTY position. No recovery order was submitted.');
    const closedBars = bars(candles).filter(bar => bar.volume > 0 && bar.time + 5 * 60_000 <= Date.now()).sort((a, b) => a.time - b.time);
    const latestClosed = closedBars.at(-1);
    if (!latestClosed) throw new Error('No completed 5-minute candle is available to resume position tracking safely. No order was submitted.');
    let targetProgress = 0;
    while (targetProgress < levels.targets.length && latestClosed.close >= levels.targets[targetProgress]) targetProgress += 1;
    const maxLoss = tradeRisk.marketRiskLimits().NIFTY;
    const baseRisk = tradeRisk.estimateStopRisk({ entryPrice: avgPrice, referenceStop: levels.low, quantity: qty, multiplier: Number(pair.priceMultiplier || 1), tickSize: pair.tickSize, exitBufferPrice: 0.5 });
    let desiredStop = baseRisk?.stop ?? roundToTick(levels.low, pair.tickSize, 'up');
    if (targetProgress > 0) desiredStop = Math.max(desiredStop, roundToTick(avgPrice, pair.tickSize, 'up'));
    if (existingStop) desiredStop = Math.max(desiredStop, paiseToRupees(Number(existingStop.trigger_price || 0)));
    const trigger = roundToTick(desiredStop, pair.tickSize, 'up');
    if (!(trigger > 0 && ltp > trigger)) throw new Error(`Current NIFTY premium ₹${ltp.toFixed(2)} is at or below proposed protection ₹${trigger.toFixed(2)}. The stop may already be breached; reconcile/exit in SAHI instead of placing a late stop.`);
    const computedStopLimit = sellStopLimitPrice({ price: trigger }, pair.tickSize);
    const existingTrigger = existingStop ? paiseToRupees(Number(existingStop.trigger_price || 0)) : null;
    const action = existingStop ? (trigger > existingTrigger ? 'MODIFY' : 'KEEP') : 'PLACE';
    const stopLimit = action === 'KEEP' ? paiseToRupees(Number(existingStop.price || existingStop.limit_price || 0)) || computedStopLimit : computedStopLimit;
    const estimatedRisk = trigger >= avgPrice ? 0 : Number(Math.max(0, (avgPrice - Math.min(trigger, stopLimit)) * qty * Number(pair.priceMultiplier || 1)).toFixed(2));
    return { date, levels, pair, position, symbol, side, instrument, reversalInstrument, qty, avgPrice, ltp, latestClosed, targetProgress, trigger, stopLimit, estimatedRisk, maxLoss, action, existingStopId: existingStop ? String(existingStop.order_id) : null, handoverFromActivePlan };
  } finally { if (acquiredBusy) busy = false; }
}

async function previewExistingPosition(input, key) {
  const context = await existingPositionContext(input, key);
  for (const [id, value] of recoveryPreviews) if (value.expiresAt < Date.now()) recoveryPreviews.delete(id);
  const previewId = require('node:crypto').randomBytes(24).toString('hex');
  recoveryPreviews.set(previewId, { ...context, expiresAt: Date.now() + 60_000 });
  return { preview: { previewId, symbol: context.symbol, qty: context.qty, avgPrice: context.avgPrice, ltp: context.ltp, trigger: context.trigger, stopLimit: context.stopLimit, estimatedRisk: context.estimatedRisk, maxLoss: context.maxLoss, targetProgress: context.targetProgress, action: context.action, existingStopId: context.existingStopId, handoverFromActivePlan: context.handoverFromActivePlan, expiresInSeconds: 60 } };
}

async function recoverExistingPosition(key, previewId, { monitorOwnsLock = false } = {}) {
  const approved = recoveryPreviews.get(String(previewId || ''));
  recoveryPreviews.delete(String(previewId || ''));
  if (!approved || approved.expiresAt < Date.now()) throw new Error('Position recovery preview expired. Run the preflight again.');
  const current = await existingPositionContext(approved.levels, key, { monitorOwnsLock });
  if (current.symbol !== approved.symbol || current.qty !== approved.qty || current.avgPrice !== approved.avgPrice || current.trigger !== approved.trigger || current.stopLimit !== approved.stopLimit || current.action !== approved.action || current.existingStopId !== approved.existingStopId || current.handoverFromActivePlan !== approved.handoverFromActivePlan) {
    const error = new Error('The broker position, stop, or proposed protection changed after preview. No order was sent; run recovery preflight again.'); error.status = 409; throw error;
  }
  const { date, levels, pair, qty, avgPrice, side, instrument, reversalInstrument, symbol, trigger, stopLimit, estimatedRisk, maxLoss, latestClosed, targetProgress, action, existingStopId } = current;
  const product = String(process.env.SAHI_NIFTY_PRODUCT || 'I').toUpperCase();
  if (!['I', 'M'].includes(product)) throw new Error('SAHI_NIFTY_PRODUCT must be I or M.');
  const riskMarket = await scripMaster.niftyRiskIndicesForDate(date);
  const recoveredLevels = { ...levels, lots: qty / pair.lotSize };
  const planQty = qty;
  plan = {
    public: { date, expiry: levels.expiry, strike: levels.strike, lots: recoveredLevels.lots, lotSize: pair.lotSize, qty: planQty, high: levels.high, low: levels.low, targets: levels.targets, ce: pair.ce.symbol, pe: pair.pe.symbol, product, tickSize: pair.tickSize },
    pair, entryOrderIds: [], stopOrderId: existingStopId, stopSubmitStarted: true, signal: { type: 'RECOVERED_POSITION', time: Date.now(), breakSide: side === 'CE' ? 'PE' : 'CE', entrySide: side },
    entrySide: side, entrySymbol: symbol, entryInstrumentId: instrument.id, reversalInstrumentId: reversalInstrument.id, reversalExitTriggered: false, reversalTouchObservedAt: 0, reversalCancelAttemptPending: false, entryPrice: avgPrice,
    riskIndices: riskMarket.indices, entryFilledAt: Date.now(), entryReference: levels.high, giftNiftyEntryPrice: null, earlyLossExitTriggered: false, earlyLossExitAttemptPending: false, earlyLossLastReportedCandle: 0,
    entryTrigger: levels.high, currentStop: trigger, awaitingContinuation: false, continuationMinTargetIndex: 0, continuationEntries: 0, lastContinuationCloseTargetIndex: -1, noMoreEntries: false,
    qty: planQty, fillQty: qty, processedCandle: latestClosed.time, managedCandle: latestClosed.time - 1, nextTargetIndex: Math.min(targetProgress, levels.targets.length - 1),
    breakevenArmed: targetProgress > 0 || trigger >= avgPrice, t2ConfirmedAt: targetProgress > 1 ? latestClosed.time : null, trailingStop: null, structureTrailTriggered: false,
    rejectedTargetExits: [], reentriesByTarget: {}, pendingReentry: null, reentryTargetIndex: null, trailingExitAttempted: false, finalExitAttempted: false,
    freshSignalResetSeen: false, armedAt: Date.now(), lastQuotesAt: 0, exitPending: false, recoveredPosition: true, manualPosition: null, paused: true
  };
  if (manualTracker?.symbol === symbol) manualTracker = null;
  if (action === 'PLACE') {
    plan.protectionRestoreAttemptAt = Date.now();
    let response;
    try { response = await sahi.placeOrder({ exchange_segment: 'NFO', symbol, txn_type: 'S', qty, order_type: 'SL-LMT', product, validity: 'DAY', price: rupeesToPaise(stopLimit), trigger_price: rupeesToPaise(trigger) }); }
    catch (error) { setState('PROTECTION_FAILED', `Existing position adopted, but SAHI did not confirm the replacement stop response (${error.message}). Check SAHI before retrying.`); return status(); }
    plan.stopOrderId = String(response.order_ids?.[0] || '');
    if (!plan.stopOrderId) { setState('PROTECTION_FAILED', 'Existing position adopted, but SAHI returned no stop order ID. Check SAHI before retrying.'); return status(); }
  } else if (action === 'MODIFY') {
    try { await sahi.modifyOrder(existingStopId, { order_type: 'SL-LMT', price: rupeesToPaise(stopLimit), trigger_price: rupeesToPaise(trigger) }); }
    catch (error) { setState('PROTECTION_FAILED', `Existing position adopted, but SAHI did not confirm stop tightening (${error.message}). Check SAHI before retrying.`); return status(); }
  }
  try {
    const after = await sahi.orders();
    const stop = after.find(order => String(order.order_id) === String(plan.stopOrderId || existingStopId));
    if (!stop || !brokerOrderActive(stop) || Number(stop.qty ?? stop.quantity ?? 0) - Number(stop.filled_qty ?? stop.filled_quantity ?? 0) !== qty || Math.abs(paiseToRupees(Number(stop.trigger_price || 0)) - trigger) > pair.tickSize / 2) {
      setState('PROTECTION_FAILED', 'Existing position is attached to the live tracker, but SAHI has not confirmed an active stop covering its full quantity. Check SAHI immediately.');
      return status();
    }
    plan.stopOrderId = String(stop.order_id); plan.paused = false;
    setState('EXISTING_POSITION_RECOVERED', `Adopted the existing ${side} position (${qty} units at average ₹${avgPrice.toFixed(2)}); no entry order was sent. SAHI protective SL-LMT ${plan.stopOrderId} is active at ₹${trigger.toFixed(2)} / ₹${stopLimit.toFixed(2)}. Tracking resumes from the latest completed 5-minute candle; T${Math.min(targetProgress + 1, levels.targets.length)} is next.`, { lastEvent: { type: 'EXISTING_POSITION_RECOVERED', at: Date.now(), symbol, qty, avgPrice, stopOrderId: plan.stopOrderId, trigger, limit: stopLimit, targetProgress } });
  } catch (error) {
    setState('PROTECTION_FAILED', `Existing position was adopted but the replacement stop status could not be confirmed (${error.message}). Check SAHI immediately.`);
  }
  return status();
}

async function recoveryOrderContext(input, key) {
  if (!String(key || '').trim() || !keyMatches(key)) throw new Error('Enter the correct backend live-order arm key to review SAHI orders.');
  if (process.env.LIVE_ORDERS_ENABLED !== 'true' || !sahi.configured()) throw new Error('Live SAHI order tracking is not enabled or configured on the backend.');
  if (busy) { const error = new Error('The NIFTY monitor is processing a broker update. Try again in a few seconds.'); error.status = 409; throw error; }
  busy = true;
  try {
    const date = isoToday();
    const levels = paperTrading.validate({ ...input, date });
    const pair = await scripMaster.niftyOptionPair(levels.strike, levels.expiry, date);
    assertPlanCanHandOver(levels, pair);
    const [positions, orders] = await Promise.all([sahi.positions(), sahi.orders()]);
    const symbols = [pair.ce.symbol.toUpperCase(), pair.pe.symbol.toUpperCase()];
    const matching = positions.filter(item => symbols.includes(String(item.symbol || '').toUpperCase()) && Number(item.net_qty || 0) !== 0);
    if (matching.length !== 1 || Number(matching[0]?.net_qty || 0) <= 0) throw new Error('Could not identify exactly one open long position in the selected NIFTY CE/PE pair. No order was changed.');
    const position = matching[0];
    const symbol = String(position.symbol).toUpperCase();
    const qty = Number(position.net_qty);
    const pairOrders = orders.filter(order => symbols.includes(String(order.symbol || '').toUpperCase()));
    const activeOrders = pairOrders.filter(brokerOrderActive);
    return { date, levels, pair, position, symbol, qty, orders, pairOrders, activeOrders };
  } finally { busy = false; }
}

async function listRecoveryOrders(input, key) {
  const context = await recoveryOrderContext(input, key);
  return {
    position: { symbol: context.symbol, qty: context.qty, avgPrice: Number(context.position.net_avg_price || 0) / 100 },
    orders: context.pairOrders.map(order => ({
      orderId: String(order.order_id || ''), symbol: String(order.symbol || ''), side: String(order.txn_type || order.transaction_type || ''),
      type: String(order.order_type || order.orderType || ''), status: normalizeStatus(order), qty: Number(order.qty ?? order.quantity ?? 0),
      filledQty: Number(order.filled_qty ?? order.filled_quantity ?? 0), price: paiseToRupees(Number(order.price ?? order.limit_price ?? 0)),
      triggerPrice: paiseToRupees(Number(order.trigger_price ?? order.triggerPrice ?? 0)), validity: String(order.validity || 'DAY'),
      active: brokerOrderActive(order), editableAtBroker: activeOrder(order), updatedAt: order.order_date_time || order.exchange_time || null
    }))
  };
}

async function startManualOrderTracking(input, key, orderId) {
  if (!String(key || '').trim() || !keyMatches(key)) throw new Error('Enter the correct backend live-order arm key to sync a SAHI order.');
  if (process.env.SAHI_POLLING_ENABLED !== 'true' || !sahi.configured()) throw new Error('SAHI read-only tracking is not enabled or configured on the backend.');
  const autoManage = input?.autoManage === true;
  if (autoManage && process.env.LIVE_ORDERS_ENABLED !== 'true') throw new Error('Automatic manual-position takeover is locked because LIVE_ORDERS_ENABLED is not enabled on the backend.');
  if (plan) throw new Error('Disarm or reconcile the existing NIFTY live plan before syncing a separate manual order.');
  if (manualTracker) throw new Error('A manual SAHI order is already being tracked. Stop that tracker before syncing another order.');
  if (busy) { const error = new Error('The NIFTY monitor is processing a broker update. Try syncing again in a few seconds.'); error.status = 409; throw error; }
  busy = true;
  let context;
  try {
    const date = isoToday();
    const levels = paperTrading.validate({ ...input, date });
    const pair = await scripMaster.niftyOptionPair(levels.strike, levels.expiry, date);
    const symbols = [pair.ce.symbol.toUpperCase(), pair.pe.symbol.toUpperCase()];
    const [orders, positions] = await Promise.all([sahi.orders(), sahi.positions()]);
    const id = String(orderId || '').trim();
    const order = orders.find(item => String(item.order_id || '') === id && symbols.includes(String(item.symbol || '').toUpperCase()));
    if (!order) throw new Error('That order ID was not returned by SAHI for the selected NIFTY option pair. Refresh the order list and try again.');
    if (!brokerOrderActive(order)) throw new Error('Only an active SAHI order can be synced for ongoing tracking.');
    context = { levels, order, position: positions.find(item => String(item.symbol || '').toUpperCase() === String(order.symbol || '').toUpperCase() && Number(item.net_qty || 0) !== 0) || null };
  } finally { busy = false; }
  const { levels, order, position } = context;
  const id = String(orderId || '').trim();
  const symbol = String(order.symbol || '').toUpperCase();
  manualTracker = {
    orderId: id, symbol, contract: `${levels.expiry} · ${symbol}`, startedAt: Date.now(), lastCheckedAt: Date.now(),
    levels, autoManage, retryAt: 0, snapshot: {
      found: true, active: brokerOrderActive(order), status: String(order.status || order.order_status || normalizeStatus(order)),
      orderId: id, symbol, side: String(order.txn_type || order.transaction_type || '').toUpperCase(),
      type: String(order.order_type || order.orderType || '').toUpperCase(), qty: Number(order.qty ?? order.quantity ?? 0),
      filledQty: Number(order.filled_qty ?? order.filled_quantity ?? 0),
      price: paiseToRupees(Number(order.price ?? order.limit_price ?? 0)),
      triggerPrice: paiseToRupees(Number(order.trigger_price ?? order.triggerPrice ?? 0)),
      position: position ? { symbol: String(position.symbol || '').toUpperCase(), qty: Number(position.net_qty), avgPrice: Number(position.net_avg_price || 0) / 100 } : null
    }
  };
  const message = autoManage
    ? `SAHI order ${id} (${symbol}) synced. The app will track it in the background; when it is no longer active, any remaining open position will be preflighted for strategy protection and management. The active order will not be edited while pending.`
    : `Read-only SAHI sync started for order ${id} (${symbol}). The open position and order status will be checked in the background. The app will not submit, cancel, or modify broker orders.`;
  setState(autoManage ? 'MANUAL_ORDER_AUTO_MANAGEMENT_AUTHORIZED' : 'MANUAL_ORDER_TRACKING', message, { lastEvent: { type: 'MANUAL_ORDER_SYNC_STARTED', at: Date.now(), orderId: id, symbol, autoManage } });
  return status();
}

function stopManualOrderTracking(key) {
  if (!String(key || '').trim() || !keyMatches(key)) throw new Error('Enter the correct backend live-order arm key to stop the read-only tracker.');
  if (!manualTracker) return status();
  const { orderId } = manualTracker;
  manualTracker = null;
  setState('MANUAL_TRACKING_STOPPED', `Read-only tracking for SAHI order ${orderId} stopped. The broker order and position were not changed.`, { lastEvent: { type: 'MANUAL_ORDER_SYNC_STOPPED', at: Date.now(), orderId } });
  return status();
}

async function arm(input, key) {
  if (process.env.LIVE_ORDERS_ENABLED !== 'true') throw new Error('Live order placement is disabled on the backend. Set LIVE_ORDERS_ENABLED=true after reviewing the live-order settings.');
  if (!String(process.env.LIVE_ORDER_ARM_KEY || '').trim()) throw new Error('Set a private LIVE_ORDER_ARM_KEY on the backend before arming a live plan.');
  if (!String(key || '').trim()) throw new Error('The backend did not receive the X-Live-Order-Key header. Check the frontend request and API proxy configuration.');
  if (!keyMatches(key)) throw new Error('The live-order arm key is incorrect.');
  if (plan) throw new Error('A NIFTY live plan is already armed. Disarm it before creating another.');
  if (manualTracker) throw new Error('A manual SAHI order is being tracked. Stop or reconcile it before arming another live plan.');
  if (!sahi.configured()) throw new Error('SAHI credentials are not configured.');
  const date = isoToday();
  const levels = paperTrading.validate({ ...input, date });
  if (levels.lots > Number(process.env.MAX_LOTS_NIFTY || 1)) throw new Error(`Lots exceed MAX_LOTS_NIFTY (${process.env.MAX_LOTS_NIFTY || 1}).`);
  const pair = await scripMaster.niftyOptionPair(levels.strike, levels.expiry, date);
  const riskMarket = await scripMaster.niftyRiskIndicesForDate(date);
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
  const product = String(process.env.SAHI_NIFTY_PRODUCT || 'I').toUpperCase();
  if (!['I', 'M'].includes(product)) throw new Error('SAHI_NIFTY_PRODUCT must be I (intraday) or M (carry-forward F&O).');
  plan = {
    public: { date, expiry: levels.expiry, strike: levels.strike, lots: levels.lots, lotSize: pair.lotSize, qty, high: levels.high, low: levels.low, targets: levels.targets, ce: pair.ce.symbol, pe: pair.pe.symbol, product, tickSize: pair.tickSize },
    pair, entryOrderIds: [], stopOrderId: null, stopSubmitStarted: false, signal: null, lastBreakSide: null, pendingBreakReentry: false, pendingLiveBreakReentry: false, pendingLiveBreakSide: null,
    entrySide: null, entrySymbol: null, entryInstrumentId: null, reversalInstrumentId: null, reversalExitTriggered: false, reversalTouchObservedAt: 0, reversalCancelAttemptPending: false, entryPrice: null,
    riskIndices: riskMarket.indices, entryFilledAt: null, entryReference: levels.high, giftNiftyEntryPrice: null, earlyLossExitTriggered: false, earlyLossExitAttemptPending: false, earlyLossLastReportedCandle: 0,
    entryTrigger: levels.high, currentStop: levels.low, awaitingContinuation: false, continuationMinTargetIndex: 0, continuationEntries: 0, lastContinuationCloseTargetIndex: -1, noMoreEntries: false,
    qty, fillQty: 0, processedCandle: 0, managedCandle: 0, nextTargetIndex: 0,
    breakevenArmed: false, t2ConfirmedAt: null, trailingStop: null, structureTrailTriggered: false,
    rejectedTargetExits: [], reentriesByTarget: {}, pendingReentry: null, reentryTargetIndex: null,
    trailingExitAttempted: false, finalExitAttempted: false, freshSignalResetSeen: true,
    armedAt: Date.now(), lastQuotesAt: 0, exitPending: false
  };
  setState('ARMED_WAITING_SIGNAL', `Armed. Watching completed 5-minute option candles; no order has been sent yet. After entry, a shared NIFTY early-loss guard checks two failed closes, NIFTY spot, at least two peer indices, fresh GIFT context and a 50% per-trade risk-cap loss threshold. The broker hard stop remains active as last-resort protection.`);
  return status();
}

async function disarm(key) {
  if (!String(key || '').trim()) throw new Error('The backend did not receive the X-Live-Order-Key header. Check the frontend request and API proxy configuration.');
  if (!keyMatches(key)) throw new Error('The live-order arm key is incorrect.');
  if (!plan) return status();
  if (plan.recoveredPosition && plan.paused) {
    plan = null;
    setState('DISARMED', 'NIFTY automation disarmed without changing SAHI orders or the open position. Verify position and protective orders directly in SAHI.');
    return status();
  }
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

function updateTrackedEntryOrder(order, { recordChanges = true } = {}) {
  if (!plan || !order) return { snapshot: null, changed: false };
  const triggerRaw = Number(order.trigger_price ?? order.triggerPrice ?? 0);
  const limitRaw = Number(order.price ?? order.limit_price ?? order.limitPrice ?? 0);
  const snapshot = {
    orderId: String(order.order_id ?? order.orderId ?? ''),
    symbol: String(order.symbol || plan.entrySymbol || ''),
    status: normalizeStatus(order) || 'UNKNOWN',
    orderType: String(order.order_type || order.orderType || 'SL-LMT'),
    qty: Number(order.qty ?? order.quantity ?? 0),
    filledQty: Number(order.filled_qty ?? order.filledQty ?? order.filled_quantity ?? 0),
    triggerPrice: triggerRaw > 0 ? paiseToRupees(triggerRaw) : null,
    limitPrice: limitRaw > 0 ? paiseToRupees(limitRaw) : null,
    lastCheckedAt: Date.now()
  };
  snapshot.remainingQty = Math.max(0, snapshot.qty - snapshot.filledQty);
  const previous = plan.entryOrderSnapshot;
  const tick = Math.max(Number(plan.public.tickSize) || 0.05, 0.05);
  const triggerChanged = snapshot.triggerPrice != null && Math.abs(snapshot.triggerPrice - Number(plan.pendingEntryTrigger || 0)) >= tick / 2;
  const limitChanged = snapshot.limitPrice != null && Math.abs(snapshot.limitPrice - Number(plan.pendingEntryLimit || 0)) >= tick / 2;
  const statusChanged = Boolean(previous && previous.status !== snapshot.status);
  const fillChanged = Boolean(previous && previous.filledQty !== snapshot.filledQty);
  const changed = triggerChanged || limitChanged || statusChanged || fillChanged;
  if (snapshot.triggerPrice != null) plan.pendingEntryTrigger = snapshot.triggerPrice;
  if (snapshot.limitPrice != null) plan.pendingEntryLimit = snapshot.limitPrice;
  plan.entryOrderSnapshot = snapshot;
  if (changed && recordChanges) {
    const edits = [
      triggerChanged ? `trigger ₹${snapshot.triggerPrice.toFixed(2)}` : null,
      limitChanged ? `limit ₹${snapshot.limitPrice.toFixed(2)}` : null,
      statusChanged ? `status ${snapshot.status}` : null,
      fillChanged ? `filled ${snapshot.filledQty}/${snapshot.qty}` : null
    ].filter(Boolean).join(', ');
    setState('ENTRY_ORDER_UPDATED_IN_SAHI', `SAHI order book update detected for NIFTY ${snapshot.symbol}: ${edits}. Tracking the broker’s current order values; Trade Guardian did not modify this order.`, {
      lastEvent: { type: 'ENTRY_ORDER_UPDATED_IN_SAHI', at: snapshot.lastCheckedAt, orderId: snapshot.orderId, status: snapshot.status, triggerPrice: snapshot.triggerPrice, limitPrice: snapshot.limitPrice, filledQty: snapshot.filledQty, qty: snapshot.qty }
    });
  }
  return { snapshot, changed };
}

async function refreshTrackedEntryOrder(key) {
  if (!String(key || '').trim()) throw new Error('Enter the live-order arm key to refresh the tracked SAHI order.');
  if (!keyMatches(key)) throw new Error('The live-order arm key is incorrect.');
  if (!plan) throw new Error('No armed NIFTY plan is available to track.');
  if (!plan.entryOrderIds?.length) throw new Error('This NIFTY plan has no tracked entry order ID yet.');
  const orders = await sahi.orders();
  markReadRecovery();
  const entry = await findEntryOrder(orders);
  if (!entry) {
    plan.entryOrderSnapshot = { ...(plan.entryOrderSnapshot || {}), status: 'NOT_VISIBLE', lastCheckedAt: Date.now() };
    setState('ENTRY_RECONCILIATION', 'The tracked NIFTY entry order ID was not returned by SAHI. No order was changed; check the SAHI order book and refresh again.', { lastEvent: { type: 'ENTRY_RECONCILIATION', at: Date.now(), orderIds: plan.entryOrderIds } });
    return status();
  }
  updateTrackedEntryOrder(entry);
  return status();
}

function finishOrContinueAfterExit(reason, exitAverage) {
  plan.exitPending = false;
  plan.exitOrderIds = [];
  if (niftyMinuteOfDay() >= niftyStrategy.cutoffMinute) {
    plan.noMoreEntries = true;
    plan.awaitingContinuation = false;
    plan.pendingBreakReentry = false;
    plan.pendingReentry = null;
    plan.entryOrderIds = [];
    plan.stopOrderId = null;
    plan.stopSubmitStarted = false;
    plan.fillQty = 0;
    plan.entryPrice = null;
    plan.entryTrigger = null;
    plan.signal = null;
    setState('ENTRY_CUTOFF', `${reason}; NIFTY's 3:25 pm IST order cutoff has passed. No re-entry will be sent; monitoring remains available for any confirmed position protection and session close.`);
    return;
  }
  if (plan.reversalExitTriggered) {
    const reentryBreakSide = plan.lastBreakSide || plan.signal?.breakSide || null;
    plan.noMoreEntries = false;
    plan.awaitingContinuation = false;
    plan.entryOrderIds = [];
    plan.stopOrderId = null;
    plan.stopSubmitStarted = false; plan.fillQty = 0; plan.entryPrice = null;
    plan.entrySide = null; plan.entrySymbol = null; plan.entryInstrumentId = null; plan.reversalInstrumentId = null;
    plan.signal = null; plan.lastBreakSide = reentryBreakSide; plan.pendingBreakReentry = false;
    plan.pendingLiveBreakReentry = Boolean(reentryBreakSide);
    plan.pendingLiveBreakSide = reentryBreakSide;
    if (reentryBreakSide) {
      plan.entrySide = reentryBreakSide === 'CE' ? 'PE' : 'CE';
      plan.entrySymbol = plan.entrySide === 'CE' ? plan.pair.ce.symbol : plan.pair.pe.symbol;
      plan.entryInstrumentId = plan.entrySide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
      plan.reversalInstrumentId = reentryBreakSide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
    }
    plan.currentStop = plan.public.low; plan.entryTrigger = plan.public.high; plan.nextTargetIndex = 0;
    plan.breakevenArmed = false; plan.t2ConfirmedAt = null; plan.trailingStop = null; plan.structureTrailTriggered = false;
    plan.pendingReentry = null; plan.reentryTargetIndex = null; plan.reversalExitTriggered = false;
    plan.reversalTouchObservedAt = 0; plan.reversalCancelAttemptPending = false;
    plan.freshSignalResetSeen = false; plan.postStopResetPending = !reentryBreakSide;
    plan.processedCandle = Date.now(); plan.managedCandle = plan.processedCandle;
    setState(reentryBreakSide ? 'WAITING_FOR_LIVE_REENTRY' : 'WAITING_FOR_FRESH_SIGNAL', reentryBreakSide
      ? `${reason}; watching the original ${reentryBreakSide} leg live. If its quote is below Low ₹${plan.public.low.toFixed(2)}, a fresh CE/PE trigger can be submitted without waiting for another candle close; recovery to ₹${niftyOppositeRecovery(plan.public.low).toFixed(2)} cancels it. Risk and broker checks still apply.`
      : `${reason}; the opposite leg invalidated the previous breakout. Waiting for a completed reset candle and a new signal; fresh entries remain subject to all existing risk and broker checks.`);
    return;
  }
  if (plan.recoveredPosition) {
    plan.noMoreEntries = true;
    plan.awaitingContinuation = false;
    plan.stopOrderId = null;
    setState('POSITION_CLOSED', `${reason}; the recovered position is closed. No new entry will be opened automatically.`);
    return;
  }
  if (plan.earlyLossExitTriggered) {
    plan.noMoreEntries = true;
    plan.awaitingContinuation = false;
    plan.pendingBreakReentry = false;
    plan.entryOrderIds = [];
    plan.stopOrderId = null;
    plan.stopSubmitStarted = false;
    plan.fillQty = 0;
    plan.entryPrice = null;
    plan.entrySide = null;
    plan.entrySymbol = null;
    plan.entryInstrumentId = null;
    plan.reversalInstrumentId = null;
    setState('EARLY_LOSS_EXIT', `${reason}; no automatic re-entry will follow this risk exit. Review the position and fills in SAHI.`);
    return;
  }
  const targetExitPending = plan.pendingReentry?.targetIndex != null;
  const profitableTrailExitPending = plan.structureTrailTriggered;
  if (!targetExitPending && !profitableTrailExitPending && !/market close|session closing/i.test(reason) && queueSameSignalReentry(reason)) return;
  const rejectedTargetIndex = plan.pendingReentry?.targetIndex;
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
  // Confirmed target exits keep the arm available for another risk-checked setup.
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
  plan.noMoreEntries = true;
  setState('POSITION_CLOSED', `${reason}; no new entry will be sent because the confirmed exit did not leave a profitable, risk-eligible continuation setup. Plan remains armed until manual disarm or market close.`);
}

function queueSameSignalReentry(reason) {
  if (!plan.lastBreakSide) return false;
  const breakSide = plan.lastBreakSide;
  const entrySide = breakSide === 'CE' ? 'PE' : 'CE';
  plan.pendingBreakReentry = false;
  plan.pendingLiveBreakReentry = true;
  plan.pendingLiveBreakSide = breakSide;
  plan.entrySide = entrySide;
  plan.entrySymbol = entrySide === 'CE' ? plan.pair.ce.symbol : plan.pair.pe.symbol;
  plan.entryInstrumentId = entrySide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
  plan.reversalInstrumentId = breakSide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
  plan.entryOrderIds = []; plan.stopOrderId = null; plan.stopSubmitStarted = false; plan.fillQty = 0;
  plan.entryPrice = null; plan.entryTrigger = plan.public.high; plan.currentStop = plan.public.low;
  plan.nextTargetIndex = 0; plan.pendingEntryTrigger = null; plan.pendingEntryLimit = null;
  plan.awaitingContinuation = false; plan.noMoreEntries = false; plan.signal = null;
  plan.pendingReentry = null; plan.reentryTargetIndex = null; plan.exitPending = false;
  plan.breakevenArmed = false; plan.t2ConfirmedAt = null; plan.trailingStop = null;
  plan.structureTrailTriggered = false; plan.trailingExitAttempted = false; plan.finalExitAttempted = false;
  plan.reversalExitTriggered = false; plan.reversalTouchObservedAt = 0; plan.reversalCancelAttemptPending = false; plan.freshSignalResetSeen = false;
  setState('WAITING_FOR_LIVE_REENTRY', `${reason}; the original ${breakSide} signal remains eligible while its live quote is below Low ₹${plan.public.low.toFixed(2)}. No new 5-minute close is required for this re-entry check; the app can submit a ${entrySide} trigger at High ₹${plan.public.high.toFixed(2)} (or current quote +₹5 if already above). Every attempt repeats target, stop, per-trade risk, shared daily-risk, and broker checks.`);
  return true;
}

function resetAfterLossStop(reason) {
  if (queueSameSignalReentry(reason)) return;
  plan.noMoreEntries = false;
  plan.awaitingContinuation = false;
  plan.entryOrderIds = []; plan.stopOrderId = null; plan.stopSubmitStarted = false; plan.fillQty = 0;
  plan.entryPrice = null; plan.entryTrigger = plan.public.high; plan.entrySide = null;
  plan.entrySymbol = null; plan.entryInstrumentId = null; plan.reversalInstrumentId = null; plan.signal = null;
  plan.currentStop = plan.public.low; plan.nextTargetIndex = 0;
  plan.breakevenArmed = false; plan.t2ConfirmedAt = null; plan.trailingStop = null; plan.structureTrailTriggered = false;
  plan.rejectedTargetExits = []; plan.reentriesByTarget = {}; plan.pendingReentry = null; plan.reentryTargetIndex = null;
  plan.trailingExitAttempted = false; plan.finalExitAttempted = false; plan.reversalExitTriggered = false;
  plan.freshSignalResetSeen = false;
  // Ignore every bar already underway when SAHI confirmed the stop fill. The
  // first eligible bar must start after the exit and complete before scanning.
  plan.postStopResetPending = true;
  plan.processedCandle = Date.now();
  setState('WAITING_FOR_FRESH_SIGNAL', `${reason}; waiting for a completed reset candle and then a new full-range break. A valid setup is not blocked by estimated risk to strategy Low; after fill, the per-trade cap sets the active protective stop. Shared daily-risk and broker checks still apply.`);
}

function skipEntryForTradeRisk(entryPrice) {
  plan.noMoreEntries = false;
  plan.awaitingContinuation = false;
  plan.entryOrderIds = []; plan.stopOrderId = null; plan.stopSubmitStarted = false; plan.fillQty = 0;
  plan.entryPrice = null; plan.entryTrigger = plan.public.high; plan.entrySide = null;
  plan.entrySymbol = null; plan.entryInstrumentId = null; plan.reversalInstrumentId = null;
  plan.pendingEntryTrigger = null; plan.pendingEntryLimit = null; plan.signal = null;
  plan.currentStop = plan.public.low; plan.nextTargetIndex = 0;
  plan.breakevenArmed = false; plan.t2ConfirmedAt = null; plan.trailingStop = null; plan.structureTrailTriggered = false;
  plan.rejectedTargetExits = []; plan.reentriesByTarget = {}; plan.pendingReentry = null; plan.reentryTargetIndex = null;
  plan.trailingExitAttempted = false; plan.finalExitAttempted = false; plan.reversalExitTriggered = false;
  plan.continuationEntries = 0; plan.freshSignalResetSeen = false;
  plan.processedCandle = Math.max(Number(plan.processedCandle) || 0, latestClosedCandleCursor());
  const message = `NIFTY entry skipped: no valid protective stop can be calculated below proposed entry ₹${Number(entryPrice).toFixed(2)}. No order was sent; waiting for a reset and fresh signal.`;
  const event = { type: 'ENTRY_PROTECTION_INVALID', at: Date.now(), entry: Number(entryPrice), stop: Number(plan.public.low) };
  setState(event.type, message, { lastEvent: event });
}

function resumeAfterInvalidatedSignal(reason, event = {}) {
  if (!plan) return;
  const priorBreakSide = plan.lastBreakSide || plan.signal?.breakSide || null;
  const canWatchLiveReentry = Boolean(priorBreakSide) && /opposite|reversal|touch|recover/i.test(reason);
  plan.noMoreEntries = false;
  plan.entryOrderIds = [];
  plan.entryOrderSnapshot = null;
  plan.pendingEntryTrigger = null;
  plan.pendingEntryLimit = null;
  plan.entrySide = null;
  plan.entrySymbol = null;
  plan.entryInstrumentId = null;
  plan.reversalInstrumentId = null;
  plan.stopOrderId = null;
  plan.stopSubmitStarted = false;
  plan.fillQty = 0;
  plan.entryPrice = null;
  plan.entryFilledAt = null;
  plan.entryReference = plan.public.high;
  plan.currentStop = plan.public.low;
  plan.entryTrigger = plan.public.high;
  plan.nextTargetIndex = 0;
  plan.continuationMinTargetIndex = 0;
  plan.continuationEntries = 0;
  plan.breakevenArmed = false;
  plan.t2ConfirmedAt = null;
  plan.trailingStop = null;
  plan.structureTrailTriggered = false;
  plan.rejectedTargetExits = [];
  plan.reentriesByTarget = {};
  plan.trailingExitAttempted = false;
  plan.finalExitAttempted = false;
  plan.pendingReentry = null;
  plan.reentryTargetIndex = null;
  plan.earlyLossExitTriggered = false;
  plan.earlyLossExitAttemptPending = false;
  plan.earlyLossLastReportedCandle = 0;
  plan.reversalExitTriggered = false;
  plan.reversalTouchObservedAt = 0;
  plan.reversalCancelAttemptPending = false;
  plan.signal = null;
  plan.lastBreakSide = canWatchLiveReentry ? priorBreakSide : null;
  plan.pendingBreakReentry = false;
  plan.pendingLiveBreakReentry = canWatchLiveReentry;
  plan.pendingLiveBreakSide = canWatchLiveReentry ? priorBreakSide : null;
  if (canWatchLiveReentry) {
    plan.entrySide = priorBreakSide === 'CE' ? 'PE' : 'CE';
    plan.entrySymbol = plan.entrySide === 'CE' ? plan.pair.ce.symbol : plan.pair.pe.symbol;
    plan.entryInstrumentId = plan.entrySide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
    plan.reversalInstrumentId = priorBreakSide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
  }
  plan.awaitingContinuation = false;
  // The invalidation itself closes the old setup. A later completed breakout
  // candle is a fresh signal; requiring an extra neutral candle can discard
  // consecutive valid 5-minute confirmations. Keep the currently forming bar
  // eligible so it is evaluated after it actually closes.
  plan.freshSignalResetSeen = true;
  plan.postStopResetPending = false;
  plan.processedCandle = Math.max(Number(plan.processedCandle) || 0, latestClosedCandleCursor());
  setState(canWatchLiveReentry ? 'WAITING_FOR_LIVE_REENTRY' : 'WAITING_FOR_FRESH_SIGNAL', canWatchLiveReentry
    ? `${reason} Watching the established ${priorBreakSide} breakout live. If that leg is below Low ₹${plan.public.low.toFixed(2)}, re-entry may proceed without waiting for a reset candle; it must still pass the High trigger, target-room, risk and broker checks. Recovery to ₹${niftyOppositeRecovery(plan.public.low).toFixed(2)} (Low + ₹${niftyStrategy.oppositeLegRecoveryPoints}) invalidates the old setup.`
    : `${reason} The old setup is closed. Monitoring continues for a new completed-candle breakout; that valid new candle is sufficient, with no extra neutral reset candle required.`, {
    lastEvent: { type: canWatchLiveReentry ? 'SIGNAL_INVALIDATED_WATCHING_LIVE_REENTRY' : 'SIGNAL_INVALIDATED_WAITING_RESET', at: Date.now(), ...event }
  });
  // Reconcile and refresh the strategy state promptly after releasing the
  // current tick; normal polling remains in place for subsequent updates.
  setTimeout(() => tick().catch(error => console.error(`NIFTY fresh-signal refresh failed: ${error.message}`)), 1000);
}

async function placeEntry(quote, reversalQuote, orders = []) {
  if (niftyMinuteOfDay() >= niftyStrategy.cutoffMinute) {
    plan.noMoreEntries = true;
    plan.awaitingContinuation = false;
    plan.pendingBreakReentry = false;
    plan.signal = null;
    setState('ENTRY_CUTOFF', 'NIFTY order cutoff is 3:25 pm IST. No new entry order was submitted; existing position protection and exits remain active.');
    return;
  }
  const ltpPaise = Number(quote?.last_trade_price);
  if (!Number.isFinite(ltpPaise) || ltpPaise <= 0) {
    setState('SIGNAL_DATA_UNAVAILABLE', 'The setup was confirmed, but SAHI returned no usable entry-option quote. No order was sent; the plan will retry its normal data check.');
    return;
  }
  const setupType = plan.signal?.type;
  if (['SIGNAL', 'EARLY_DEEP_BREAK', 'BREAK_REENTRY'].includes(setupType)) {
    const breakBar = plan.signal?.breakBar;
    const sessionStart = paperTrading.istTimestamp(plan.public.date, '09:15:00');
    const observedType = breakCandleType(breakBar, plan.public.low, 'NIFTY');
    const expectedType = setupType === 'SIGNAL' ? 'FULL_RANGE_BREAK'
      : setupType === 'EARLY_DEEP_BREAK' ? 'EARLY_DEEP_BREAK' : observedType;
    const isCurrentSessionBar = Number.isFinite(Number(breakBar?.time))
      && Number(breakBar.time) >= sessionStart
      && Number(breakBar.time) + 5 * 60_000 <= Date.now();
    if (!isCurrentSessionBar || !observedType || observedType !== expectedType) {
      resumeAfterInvalidatedSignal(`Entry blocked: the saved ${setupType === 'BREAK_REENTRY' ? 're-entry' : 'signal'} candle does not satisfy the strategy’s completed-candle breakout rule (normal: full range below Low ₹${plan.public.low.toFixed(2)}; early: close at least ₹${niftyStrategy.deepBreak.toFixed(2)} below Low). No broker order was submitted.`, {
        signalType: setupType, signalCandle: breakBar || null, observedType, expectedType
      });
      return;
    }
    const latestBreakSideBar = plan.latestReversalBar;
    if (plan.signal?.postBreakTouch || !latestBreakSideBar || Number(latestBreakSideBar.time) < Number(breakBar.time)
        || Number(latestBreakSideBar.close) >= niftyOppositeRecovery(plan.public.low)
        || (Number(latestBreakSideBar.time) > Number(breakBar.time) && Number(latestBreakSideBar.high) >= niftyOppositeRecovery(plan.public.low))) {
      resumeAfterInvalidatedSignal(`Entry blocked: the opposite ${plan.signal.breakSide} leg recovered to the ₹${niftyOppositeRecovery(plan.public.low).toFixed(2)} cancellation threshold in the latest completed candle. No broker order was submitted.`, {
        signalType: setupType, signalCandle: breakBar, latestOppositeCandle: breakBarSnapshot(latestBreakSideBar), low: plan.public.low
      });
      return;
    }
  }
  const reversalClose = Number(plan.latestReversalBar?.close);
  const reversalLtp = paiseToRupees(Number(reversalQuote?.last_trade_price || 0));
  if (plan.reversalInstrumentId && !Number.isFinite(reversalClose) && !(reversalLtp > 0)) {
    setState('SIGNAL_DATA_UNAVAILABLE', 'Cannot verify the latest completed opposite-leg candle before entry. No trigger order was submitted.');
    return;
  }
  const liveBreakReentry = setupType === 'LIVE_BREAK_REENTRY';
  if (plan.reversalInstrumentId && (liveBreakReentry
    ? !(reversalLtp > 0 && reversalLtp < plan.public.low)
    : (reversalClose >= niftyOppositeRecovery(plan.public.low) || (reversalLtp > 0 && reversalLtp >= niftyOppositeRecovery(plan.public.low))))) {
    resumeAfterInvalidatedSignal(reversalLtp >= niftyOppositeRecovery(plan.public.low)
      ? `The live opposite-leg quote reached the ₹${niftyOppositeRecovery(plan.public.low).toFixed(2)} recovery threshold (current ₹${reversalLtp.toFixed(2)}) before submission; no order was placed.`
      : `The latest completed opposite-leg candle closed at ₹${reversalClose.toFixed(2)}, at or above the ₹${niftyOppositeRecovery(plan.public.low).toFixed(2)} recovery threshold; no order was placed.`,
    { low: plan.public.low, quote: reversalLtp || null, close: Number.isFinite(reversalClose) ? reversalClose : null });
    return;
  }
  const ltp = paiseToRupees(ltpPaise);
  const breakReentry = plan.signal?.type === 'BREAK_REENTRY';
  const continuationEntry = ['CONTINUATION', 'TARGET_REENTRY'].includes(plan.signal?.type);
  const lateEntry = ltp > plan.entryTrigger || continuationEntry;
  const lateLimit = lateEntry ? ltp + niftyStrategy.entryOffset : null;
  const { triggerPrice, limitPrice: limit } = buyTriggerLimitPrices(lateEntry ? lateLimit - 0.5 : plan.entryTrigger, plan.public.tickSize);
  if (breakReentry) {
    const targetIndex = plan.public.targets.findIndex(target => target > limit);
    if (targetIndex < 0) {
      plan.signal = null;
      plan.pendingBreakReentry = true;
      setState('BREAK_REENTRY_WAIT', `The breakout is still valid, but the NIFTY trigger-limit price ₹${limit.toFixed(2)} has no configured target remaining above it. No order sent; continuing to monitor while the opposite leg remains below Low.`);
      return;
    }
    plan.nextTargetIndex = targetIndex;
  }
  const nextTarget = plan.public.targets[plan.nextTargetIndex];
  if (nextTarget == null || limit >= nextTarget) {
    if (plan.signal?.type === 'CONTINUATION' || plan.nextTargetIndex > 0) {
      plan.awaitingContinuation = true;
      plan.continuationMinTargetIndex = Math.max(plan.continuationMinTargetIndex, plan.nextTargetIndex);
      plan.processedCandle = latestClosedCandleCursor();
      setState('WAITING_FOR_CONTINUATION', `NIFTY trigger-limit entry at ₹${limit.toFixed(2)} would reach the next target. No order sent; waiting for a fresh close above a higher target.`);
      return;
    }
    plan.awaitingContinuation = true;
    plan.continuationMinTargetIndex = 0;
    // Recheck the just-confirmed signal candle once: it may already have
    // closed above T1/T2, in which case the next poll can submit the +₹5
    // continuation without waiting for an extra 5-minute candle.
    plan.processedCandle = Number.isFinite(Number(plan.signal?.time)) ? Number(plan.signal.time) - 1 : latestClosedCandleCursor();
    setState('WAITING_FOR_CONTINUATION', 'NIFTY is already at/above T1. Checking the just-completed signal candle for a T1/T2 continuation; if the next target still has room, the entry uses the live quote +₹5.');
    return;
  }
  if (plan.currentStop >= triggerPrice) {
    plan.awaitingContinuation = true;
    plan.continuationMinTargetIndex = Math.max(plan.continuationMinTargetIndex, plan.nextTargetIndex);
    plan.processedCandle = Math.floor(Date.now() / (5 * 60_000)) * (5 * 60_000);
    setState('WAITING_FOR_CONTINUATION', 'The planned entry trigger is at or below the stop reference. No order sent; waiting for a valid completed-candle setup.');
    return;
  }
  const dailyLossLimit = Number(process.env.MAX_DAILY_LOSS_INR || 2000);
  const positions = await sahi.positions();
  const openPositions = positions.filter(position => Number(position.net_qty || 0) !== 0);
  const master = await scripMaster.forPositions(openPositions);
  const accountRisk = tradeRisk.accountRiskBudget(positions, orders, master.multipliers, dailyLossLimit, tradeRisk.marketRiskLimits());
  if (accountRisk.unprotected.length) {
    // This is a recoverable hold: keep checking the broker snapshots so a
    // manually added stop can restore confirmed coverage without re-arming.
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
  const riskLimit = tradeRisk.marketRiskLimits().NIFTY;
  const entryRiskLimit = Math.min(riskLimit, riskBudget);
  const riskPlan = tradeRisk.limitStopAtRisk({ entryPrice: limit, referenceStop: plan.currentStop, quantity: plan.qty, multiplier: Number(plan.pair.priceMultiplier || 1), maxLoss: entryRiskLimit, tickSize: plan.public.tickSize, exitBufferPrice: 0.5 });
  if (!riskPlan) {
    skipEntryForTradeRisk(limit);
    return;
  }
  if (!riskPlan.thresholdMet) {
    plan.noMoreEntries = true;
    setState('DAILY_RISK_LOCK', `NIFTY entry blocked: remaining shared daily risk ₹${riskBudget.toFixed(2)} is below the minimum protected risk ₹${riskPlan.estimatedRisk.toFixed(2)} for ${plan.qty} units. No broker order was sent.`);
    return;
  }
  const response = await sahi.placeOrder({ exchange_segment: 'NFO', symbol: plan.entrySymbol, txn_type: 'B', qty: plan.qty, order_type: 'SL-LMT', product: plan.public.product, validity: 'DAY', price: rupeesToPaise(limit), trigger_price: rupeesToPaise(triggerPrice) });
  const ids = Array.isArray(response.order_ids) ? response.order_ids.map(String) : [];
  if (!ids.length) throw new Error('SAHI did not return an order ID; check the SAHI order book before retrying.');
  plan.entryOrderIds = ids;
  plan.entryOrderSubmittedAt = Date.now();
  if (breakReentry) plan.pendingBreakReentry = false;
  if (liveBreakReentry) {
    plan.pendingLiveBreakReentry = false;
    plan.pendingLiveBreakSide = null;
    plan.pendingBreakReentry = false;
  }
  if (plan.signal?.type === 'CONTINUATION') plan.continuationEntries += 1;
  if (plan.signal?.type === 'TARGET_REENTRY') plan.reentriesByTarget[plan.reentryTargetIndex] = Number(plan.reentriesByTarget[plan.reentryTargetIndex] || 0) + 1;
  plan.awaitingContinuation = false;
  plan.continuationMinTargetIndex = 0;
  plan.pendingEntryTrigger = triggerPrice;
  plan.pendingEntryLimit = limit;
  plan.dailyRiskBudgetAtEntry = riskBudget;
  const breakBar = plan.signal?.breakBar || null;
  const breakAudit = breakBar ? {
    type: plan.signal.type, time: breakBar.time, high: breakBar.high, close: breakBar.close,
    low: plan.public.low, laterOppositeTouch: plan.signal.postBreakTouch || null
  } : null;
  const breakAuditMessage = breakBar
    ? ` Break validation: ${plan.signal.type === 'EARLY_DEEP_BREAK' ? 'completed close' : 'completed full range'} at ${new Date(breakBar.time + 5 * 60_000).toLocaleTimeString('en-IN', { timeZone: IST })}; bar high ₹${Number(breakBar.high).toFixed(2)}, close ₹${Number(breakBar.close).toFixed(2)}, Low ₹${plan.public.low.toFixed(2)}.`
    : '';
  setState('ENTRY_TRIGGER_SUBMITTED', `SAHI trigger order is pending: buy ${plan.entrySide} when ₹${triggerPrice.toFixed(2)} triggers, with a ₹${limit.toFixed(2)} limit. The planned protective stop is ₹${riskPlan.stop.toFixed(2)} with estimated risk ₹${riskPlan.estimatedRisk.toFixed(2)}, within the remaining shared daily budget ₹${riskBudget.toFixed(2)} and per-trade cap ₹${riskLimit.toFixed(2)}.${breakAuditMessage}`, { lastEvent: { type: 'ENTRY_TRIGGER_SUBMITTED', at: Date.now(), orderIds: ids, trigger: triggerPrice, limit, riskBudget, stop: riskPlan.stop, estimatedRisk: riskPlan.estimatedRisk, riskLimit, breakAudit } });
}

async function syncEntry(orders, quote, reversalQuote, minuteOfDay) {
  let entry = await findEntryOrder(orders);
  if (!entry) { setState('ENTRY_RECONCILIATION', 'Entry order is not visible in the latest SAHI order book. No duplicate order will be sent; check SAHI directly.'); return false; }
  updateTrackedEntryOrder(entry);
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
      setState('ENTRY_RECONCILIATION', `Entry partially filled but its remaining trigger order could not be cancelled: ${error.message}. Check SAHI immediately.`);
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY entry remainder is still active', message: error.message, action: 'Check the NIFTY trigger order and filled quantity in SAHI immediately.' });
      return false;
    }
  }
  if (filled === 0 && activeOrder(entry)) {
    const ltp = paiseToRupees(Number(quote?.last_trade_price || 0));
    const reversalLtp = paiseToRupees(Number(reversalQuote?.last_trade_price || 0));
    const reversalClose = Number(plan.latestReversalBar?.close);
    const reversalDataMissing = !Number.isFinite(reversalClose);
    const nextTarget = plan.public.targets[plan.nextTargetIndex];
    const atCloseCutoff = minuteOfDay >= niftyStrategy.cutoffMinute;
    const reversalLevel = niftyOppositeRecovery(plan.public.low);
    const signalType = plan.signal?.type;
    const liveQuoteOnlyReversal = signalType === 'LIVE_BREAK_REENTRY';
    const reversalInvalidated = !liveQuoteOnlyReversal && reversalClose >= reversalLevel;
    const signalNeedsBreakProof = ['SIGNAL', 'EARLY_DEEP_BREAK', 'BREAK_REENTRY'].includes(signalType);
    const signalBreakBar = plan.signal?.breakBar;
    const observedSignalBreak = breakCandleType(signalBreakBar, plan.public.low, 'NIFTY');
    const expectedSignalBreak = signalType === 'SIGNAL' ? 'FULL_RANGE_BREAK'
      : signalType === 'EARLY_DEEP_BREAK' ? 'EARLY_DEEP_BREAK' : observedSignalBreak;
    const signalBarInvalid = signalNeedsBreakProof && (!signalBreakBar || !observedSignalBreak || observedSignalBreak !== expectedSignalBreak
      || Number(signalBreakBar.time) < paperTrading.istTimestamp(plan.public.date, '09:15:00'));
    const reversalReferenceTime = Number(signalBreakBar?.time || plan.signal?.time || plan.entryOrderSubmittedAt || plan.armedAt || 0);
    const laterOppositeTouch = !liveQuoteOnlyReversal && (Boolean(plan.signal?.postBreakTouch) || (plan.latestReversalBar
      && Number(plan.latestReversalBar.time) + 5 * 60_000 > reversalReferenceTime
      && Number(plan.latestReversalBar.high) >= reversalLevel));
    const reversalTouched = (reversalLtp > 0 && reversalLtp >= reversalLevel) || Boolean(plan.reversalTouchObservedAt) || Boolean(laterOppositeTouch);
    const cancelForReversalSafety = reversalDataMissing || reversalInvalidated || reversalTouched || signalBarInvalid;
    if (plan.reversalCancelAttemptPending && !filled) {
      setState('ENTRY_REVERSAL_CANCEL_REQUESTED', `Opposite leg reached the cancellation threshold ₹${reversalLevel.toFixed(2)} (Low ₹${plan.public.low.toFixed(2)} + ₹${niftyStrategy.oppositeLegRecoveryPoints}). SAHI cancellation was requested; waiting for broker confirmation.`);
      return true;
    }
    if (atCloseCutoff || cancelForReversalSafety || (ltp > 0 && nextTarget != null && ltp >= nextTarget)) {
      try {
        await sahi.cancelOrder(entry.order_id);
        const afterCancel = await sahi.orders();
        const cancelledEntry = afterCancel.find(order => String(order.order_id) === String(entry.order_id));
        if (!cancelledEntry || activeOrder(cancelledEntry)) throw new Error('SAHI did not confirm cancellation of the pending trigger order.');
        if (Number(cancelledEntry.filled_qty || 0) > 0 && !reversalTouched) {
          setState('ENTRY_RECONCILIATION', 'The trigger order filled during cancellation. Reconcile the fill in SAHI before proceeding.');
          guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY trigger filled during cancellation', message: 'The broker reports a fill while the app was cancelling a pending trigger.', action: 'Check the NIFTY position and protective stop in SAHI immediately.' });
          plan.paused = true;
          return false;
        }
        if (Number(cancelledEntry.filled_qty || 0) > 0) {
          entry = cancelledEntry;
          filled = Number(cancelledEntry.filled_qty || 0);
          plan.reversalTouchObservedAt ||= Date.now();
          plan.reversalCancelAttemptPending = false;
          updateTrackedEntryOrder(cancelledEntry);
        }
      } catch (error) {
        plan.paused = true;
        setState('ENTRY_RECONCILIATION', `Pending NIFTY trigger cancellation failed: ${error.message}. Check SAHI immediately.`);
        guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY trigger order needs review', message: error.message, action: 'Check the NIFTY trigger order in SAHI immediately.' });
        return false;
      }
      if (filled > 0) {
        // The trigger filled while its remainder was being cancelled. Install
        // protection first, then the reversal watcher exits this position.
      } else if (cancelForReversalSafety) {
        resumeAfterInvalidatedSignal(reversalTouched
          ? `The opposite leg reached the cancellation threshold ₹${reversalLevel.toFixed(2)}; SAHI confirmed the pending entry was cancelled.`
          : signalBarInvalid
            ? 'The pending entry did not have a verifiable completed breakout candle matching the strategy rules. SAHI confirmed cancellation.'
          : reversalInvalidated
            ? `The latest completed opposite-leg candle closed at ₹${reversalClose.toFixed(2)}, at or above Low ₹${plan.public.low.toFixed(2)}. SAHI confirmed the pending entry was cancelled.`
            : 'The latest completed opposite-leg candle could not be verified, so SAHI confirmed the pending entry was cancelled for risk control.',
        { low: plan.public.low, close: Number.isFinite(reversalClose) ? reversalClose : null });
      } else if (atCloseCutoff) {
        plan.entryOrderIds = [];
        plan.noMoreEntries = true;
        plan.awaitingContinuation = false;
        plan.pendingBreakReentry = false;
        setState('ENTRY_CUTOFF', 'NIFTY pending entry was cancelled at the 3:25 pm IST order cutoff. No new entry will be sent; existing position protection and exits remain active.');
      } else {
        plan.entryOrderIds = [];
        plan.awaitingContinuation = true;
        plan.continuationMinTargetIndex = Math.max(plan.continuationMinTargetIndex, plan.nextTargetIndex);
        plan.processedCandle = Math.floor(Date.now() / (5 * 60_000)) * (5 * 60_000);
        setState('WAITING_FOR_CONTINUATION', `NIFTY premium reached the next target before the entry trigger filled. Pending order cancelled; waiting for a fresh completed candle.`);
      }
      if (filled === 0) return false;
    }
    if (filled === 0) {
      const brokerOrder = plan.entryOrderSnapshot;
      setState('ENTRY_TRIGGER_PENDING', `SAHI broker-held NIFTY ${plan.entrySide} ${brokerOrder?.orderType || 'SL-LMT'} is ${brokerOrder?.status || 'pending'}${brokerOrder?.triggerPrice != null ? ` at trigger ₹${brokerOrder.triggerPrice.toFixed(2)}` : ''}${brokerOrder?.limitPrice != null ? ` with limit ₹${brokerOrder.limitPrice.toFixed(2)}` : ''}; ${brokerOrder?.filledQty || 0}/${brokerOrder?.qty || plan.qty} filled; entry premium ₹${ltp.toFixed(2)}, opposite ${plan.signal?.breakSide || 'leg'} ₹${reversalLtp.toFixed(2)} vs Low ₹${plan.public.low.toFixed(2)}. The app is tracking SAHI's current order values.`);
      return true;
    }
  }
  if (filled > 0 && !plan.stopSubmitStarted) {
    plan.reversalCancelAttemptPending = false;
    plan.fillQty = filled;
    plan.entryPrice = paiseToRupees(Number(entry.avg_price || entry.price || 0));
    plan.entryFilledAt = Date.now();
    plan.entryReference = Number(plan.entryTrigger || plan.public.high);
    plan.earlyLossLastReportedCandle = 0;
    plan.earlyLossExitTriggered = false;
    plan.earlyLossExitAttemptPending = false;
    const giftAtFill = giftNiftyLive.status();
    plan.giftNiftyEntryPrice = giftAtFill.feedStatus === 'LIVE' ? Number(giftAtFill.quote?.lastPrice || 0) || null : null;
    plan.stopSubmitStarted = true;
    if (plan.signal?.type === 'TARGET_REENTRY') plan.pendingReentry = null;
    plan.breakevenArmed = false; plan.t2ConfirmedAt = null; plan.trailingStop = null; plan.structureTrailTriggered = false;
    plan.rejectedTargetExits = []; plan.trailingExitAttempted = false; plan.finalExitAttempted = false;
    const riskThreshold = tradeRisk.marketRiskLimits().NIFTY;
    const requestedStop = plan.currentStop;
    const strategyRiskPlan = tradeRisk.estimateStopRisk({ entryPrice: plan.entryPrice, referenceStop: requestedStop, quantity: filled, multiplier: Number(plan.pair.priceMultiplier || 1), tickSize: plan.public.tickSize, exitBufferPrice: 0.5 });
    const fillRiskLimit = Math.min(riskThreshold, Number(plan.dailyRiskBudgetAtEntry) > 0 ? Number(plan.dailyRiskBudgetAtEntry) : riskThreshold);
    const riskPlan = tradeRisk.limitStopAtRisk({ entryPrice: plan.entryPrice, referenceStop: requestedStop, quantity: filled, multiplier: Number(plan.pair.priceMultiplier || 1), maxLoss: fillRiskLimit, tickSize: plan.public.tickSize, exitBufferPrice: 0.5 });
    if (!strategyRiskPlan || !riskPlan) {
      setState('PROTECTION_FAILED', 'Entry filled, but the strategy stop is not valid below the actual fill. Protect or exit the position directly in SAHI immediately.');
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY live position needs protection', message: 'Entry filled but no valid strategy stop could be calculated below its average price.', action: 'Check the NIFTY position and place or confirm protection directly in SAHI.' });
      return false;
    }
    plan.strategyStop = strategyRiskPlan.stop;
    plan.currentStop = riskPlan.stop;
    const trigger = roundToTick(plan.currentStop, plan.public.tickSize, 'up');
    const estimatedTradeRisk = riskPlan.estimatedRisk;
    if (trigger >= plan.entryPrice) {
      setState('PROTECTION_FAILED', 'Entry filled, but configured stop is not below the confirmed average entry. Verify and exit/protect this position in SAHI immediately.');
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY live position needs protection', message: 'Entry filled but the stop level is not valid relative to fill price.', action: 'Check the NIFTY position and place or confirm protection directly in SAHI.' });
      return false;
    }
    try {
      // Only evaluate candles which began after the fill; never trail against pre-entry history.
      plan.managedCandle = Math.floor(Date.now() / (5 * 60_000)) * (5 * 60_000);
      const stopLimit = sellStopLimitPrice({ price: trigger }, plan.public.tickSize);
      const result = await sahi.placeOrder({ exchange_segment: 'NFO', symbol: plan.entrySymbol, txn_type: 'S', qty: filled, order_type: 'SL-LMT', product: plan.public.product, validity: 'DAY', price: rupeesToPaise(stopLimit), trigger_price: rupeesToPaise(trigger) });
      plan.stopOrderId = String(result.order_ids?.[0] || '');
      if (!plan.stopOrderId) throw new Error('SAHI returned no stop order ID.');
      const riskNote = riskPlan.adjusted ? ` The strategy stop ₹${strategyRiskPlan.stop.toFixed(2)} implied ₹${strategyRiskPlan.estimatedRisk.toFixed(2)} risk; after fill, the per-trade cap set the active stop closer at ₹${trigger.toFixed(2)}.` : ` The strategy stop ₹${strategyRiskPlan.stop.toFixed(2)} fits the configured per-trade cap.`;
      const capNote = riskPlan.thresholdMet ? ` Estimated loss to the active stop, including the ₹0.50 stop-limit gap, is ₹${estimatedTradeRisk.toFixed(2)}.` : ` Even the nearest valid tick leaves estimated loss ₹${estimatedTradeRisk.toFixed(2)}, above the cap; gaps/slippage can increase it further.`;
      setState('POSITION_PROTECTED', `Entry fill confirmed (${filled} units). Protective SAHI stop is active at ₹${trigger.toFixed(2)}.${riskNote}${capNote} Verify the stop is active in the broker order book.`, { lastEvent: { type: riskPlan.adjusted ? 'RISK_STOP_TIGHTENED' : 'STOP_SUBMITTED', at: Date.now(), stopOrderId: plan.stopOrderId, trigger, requestedStop, strategyRisk: strategyRiskPlan.estimatedRisk, estimatedRisk: estimatedTradeRisk, riskThreshold, thresholdMet: riskPlan.thresholdMet } });
      if (!riskPlan.thresholdMet) guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY minimum stop risk exceeds cap', message: `At the actual fill and lot size, the nearest valid SAHI stop still estimates ₹${estimatedTradeRisk.toFixed(2)} loss, above the ₹${riskThreshold.toFixed(2)} per-trade cap.`, action: 'Verify the protective stop immediately in SAHI.' });
    } catch (error) {
      setState('PROTECTION_FAILED', `Entry filled but the protective stop was not confirmed: ${error.message}. Check SAHI and protect/exit the position immediately.`);
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY protective stop failed', message: `NIFTY entry filled but stop placement failed: ${error.message}`, action: 'Check SAHI immediately; this app cannot guarantee a stop has been accepted.' });
      return false;
    }
  }
  if (['REJECTED', 'CANCELLED', 'CANCELED'].includes(normalizeStatus(entry)) && filled === 0) {
    if (plan.reversalCancelAttemptPending || plan.reversalTouchObservedAt) {
      resumeAfterInvalidatedSignal(`The opposite leg reached the Low + ₹${niftyStrategy.oppositeLegRecoveryPoints} cancellation threshold ₹${niftyOppositeRecovery(plan.public.low).toFixed(2)}. SAHI confirmed the pending entry was cancelled.`, { low: plan.public.low, threshold: niftyOppositeRecovery(plan.public.low) });
      return false;
    }
    if (['CANCELLED', 'CANCELED'].includes(normalizeStatus(entry))) {
      plan.entryOrderIds = [];
      plan.entryOrderSnapshot = null;
      plan.pendingEntryTrigger = null;
      plan.pendingEntryLimit = null;
      plan.signal = null;
      plan.lastBreakSide = null;
      plan.pendingLiveBreakReentry = false;
      plan.pendingLiveBreakSide = null;
      plan.entryOrderSubmittedAt = null;
      plan.noMoreEntries = false;
      plan.awaitingContinuation = false;
      plan.freshSignalResetSeen = true;
      plan.postStopResetPending = false;
      plan.processedCandle = Math.max(Number(plan.processedCandle) || 0, latestClosedCandleCursor());
      setState('ENTRY_CANCELLED_MONITORING', 'SAHI confirmed the pending NIFTY entry was cancelled with no fill. The app will keep monitoring completed 5-minute candles for a fresh qualifying break; it will not resubmit the cancelled order.');
      return false;
    }
    setState('ENTRY_NOT_FILLED', `SAHI trigger order ${normalizeStatus(entry).toLowerCase()}: ${entry.rejection_reason || 'no units were filled'}. No automatic retry.`);
    plan.noMoreEntries = true;
    return false;
  }
  if (plan.stopOrderId) {
    const stop = orders.find(order => String(order.order_id) === plan.stopOrderId);
    if (stop && ['REJECTED', 'CANCELLED'].includes(normalizeStatus(stop))) {
      setState('PROTECTION_FAILED', `SAHI protective stop is ${normalizeStatus(stop).toLowerCase()}. Check/exit the open position directly in SAHI.`);
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY protective stop inactive', message: `SAHI reports stop ${plan.stopOrderId} as ${normalizeStatus(stop)}.`, action: 'Check the live position and protection in SAHI immediately.' });
      return false;
    }
    if (stop && normalizeStatus(stop) === 'COMPLETED') {
      const stopFillAverage = paiseToRupees(Number(stop.avg_price || 0));
      const lossStop = stopFillAverage > 0 && Number(plan.entryPrice) > stopFillAverage;
      if (lossStop) resetAfterLossStop(`SAHI confirmed the per-trade protective stop fill at ₹${stopFillAverage.toFixed(2)}`);
      else {
        setState('STOP_FILLED', `SAHI reports the protective stop filled at ₹${stopFillAverage.toFixed(2)}. No loss-based re-entry is needed; check the position in SAHI.`);
        plan.noMoreEntries = true;
      }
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
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY position needs immediate review', message: 'The app cancelled the stop but could not verify position quantity; it withheld the exit order.', action: 'Check position quantity, active orders, and protection directly in SAHI now.' });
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
    result = await sahi.placeOrder({ exchange_segment: 'NFO', symbol: plan.entrySymbol, txn_type: 'S', qty: exitQty, order_type: 'LMT', product: plan.public.product, validity: 'IOC', price: rupeesToPaise(limit) });
  } catch (error) { submitError = error; }
  if (orderAttempted && submitError && (!submitError.upstreamStatus || submitError.upstreamStatus >= 500)) {
    plan.paused = true;
    setState('EXIT_RECONCILIATION', `SAHI's response to the LMT exit is ambiguous (${submitError.message}). No retry or replacement stop was sent; check the order and position in SAHI immediately.`);
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY limit exit response is ambiguous', message: 'The LMT exit request may have reached SAHI, but the app could not confirm its result.', action: 'Reconcile the NIFTY order book and position in SAHI immediately; do not submit a duplicate exit.' });
    return;
  }
  plan.exitPending = true;
  plan.exitOrderIds = Array.isArray(result?.order_ids) ? result.order_ids.map(String) : [];
  if (!submitError && !plan.exitOrderIds.length) {
    plan.paused = true;
    setState('EXIT_RECONCILIATION', 'SAHI accepted no identifiable LMT exit order ID. Check the order book and position in SAHI immediately; no retry was sent.');
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY limit exit needs reconciliation', message: 'The exit response did not include an order ID.', action: 'Check the NIFTY order book and position in SAHI immediately; do not submit a duplicate exit.' });
    return;
  }
  if (plan.exitOrderIds.length) {
    let exitOrders = await sahi.orders();
    const exitOrder = exitOrders.find(order => plan.exitOrderIds.includes(String(order.order_id)));
    if (!exitOrder) {
      plan.paused = true;
      setState('EXIT_RECONCILIATION', 'The LMT exit ID is missing from the current SAHI order book. Check SAHI before any further action.');
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY limit exit is not reconciled', message: 'The submitted exit order is missing from the latest broker order snapshot.', action: 'Check the NIFTY order book and position in SAHI immediately.' });
      return;
    }
    exitAverage = paiseToRupees(Number(exitOrder.avg_price || 0));
    if (activeOrder(exitOrder)) {
      await sahi.cancelOrder(exitOrder.order_id);
      exitOrders = await sahi.orders();
      if (exitOrders.some(order => String(order.order_id) === String(exitOrder.order_id) && activeOrder(order))) {
        plan.paused = true;
        setState('EXIT_RECONCILIATION', 'The IOC LMT exit is still active in SAHI; no protective stop was re-added to avoid competing sell orders. Check SAHI immediately.');
        guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY exit order is still active', message: 'SAHI did not confirm cancellation of the active LMT exit.', action: 'Reconcile the position and active orders in SAHI immediately.' });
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
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY limit exit needs reconciliation', message: 'Exit order status and remaining position could not be reconciled after cancelling the stop.', action: 'Check the NIFTY position and order book directly in SAHI immediately.' });
    return;
  }
  if (!remaining) {
    finishOrContinueAfterExit(reason, exitAverage);
    return;
  }
  try {
    const remainingQty = Number(remaining.net_qty);
    const stopLimit = sellStopLimitPrice({ price: plan.currentStop }, plan.public.tickSize);
    const protectedOrder = await sahi.placeOrder({ exchange_segment: 'NFO', symbol: plan.entrySymbol, txn_type: 'S', qty: remainingQty, order_type: 'SL-LMT', product: plan.public.product, validity: 'DAY', price: rupeesToPaise(stopLimit), trigger_price: rupeesToPaise(plan.currentStop) });
    const stopId = String(protectedOrder.order_ids?.[0] || '');
    if (!stopId) throw new Error('SAHI returned no replacement stop order ID.');
    const confirmation = await sahi.orders();
    const stop = confirmation.find(order => String(order.order_id) === stopId);
    if (!stop || !activeOrder(stop)) throw new Error('SAHI did not confirm the replacement stop as active.');
    plan.stopOrderId = stopId;
    plan.fillQty = remainingQty;
    plan.exitPending = false;
    plan.earlyLossExitAttemptPending = false;
    setState('POSITION_PROTECTED', `${reason}; the LMT exit ${submitError ? `was not confirmed (${submitError.message})` : 'may have partially filled or remained unfilled'}. Remaining ${remainingQty} units are protected by a confirmed SL-LMT at ₹${plan.currentStop.toFixed(2)}.`, { lastEvent: { type: 'EXIT_LIMIT_RECONCILED', at: Date.now(), orderIds: plan.exitOrderIds, stopOrderId: stopId } });
  } catch (error) {
    plan.paused = true;
    setState('PROTECTION_FAILED', `The LMT exit left ${Number(remaining.net_qty)} units open, but replacement SL-LMT protection failed: ${error.message}. Protect or exit the position in SAHI immediately.`);
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY position needs protection', message: `Limit exit left ${Number(remaining.net_qty)} units open and replacement stop failed: ${error.message}`, action: 'Check the open NIFTY position and place protection directly in SAHI immediately.' });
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
      if (!await modifyProtectiveStop({ sahi, market: 'NIFTY', plan, orderId: plan.stopOrderId, trigger: newStop, limit: stopLimit, setState, guardian })) return;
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
      const nextObjective = confirmedTargetCount >= plan.public.targets.length ? `Trail above T${confirmedTargetCount}` : `T${confirmedTargetCount + 1}`;
      setState('TARGET_CONFIRMED', `Completed 5-minute candle closed above T${confirmedTargetCount} at ₹${bar.close.toFixed(2)}. Next objective is ${nextObjective}. Broker hard stop remains at breakeven; any swing trail is close-confirmed.`, { lastEvent: { type: 'TARGET_CONFIRMED', at: Date.now(), target: confirmedTargetCount, nextObjective, close: bar.close } });
    }
    const highestConfirmedTarget = confirmedTargetCount - 1;
    if (highestConfirmedTarget >= 5 && plan.currentStop < plan.public.targets[highestConfirmedTarget]) {
      const targetNumber = highestConfirmedTarget + 1;
      const targetPrice = plan.public.targets[highestConfirmedTarget];
      const newStop = roundToTick(targetPrice, plan.public.tickSize, 'up');
      if (!plan.stopOrderId) throw new Error(`Cannot raise the SAHI protective stop to T${targetNumber} because the active stop order is missing. Check the open position in SAHI immediately.`);
      const stopLimit = sellStopLimitPrice({ price: newStop }, plan.public.tickSize);
      if (!await modifyProtectiveStop({ sahi, market: 'NIFTY', plan, orderId: plan.stopOrderId, trigger: newStop, limit: stopLimit, setState, guardian })) return;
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
  const livePrice = paiseToRupees(ltpPaise);
  const recoveryLevel = niftyOppositeRecovery(plan.public.low);
  const liveQuoteOnlyReversal = plan.signal?.type === 'LIVE_BREAK_REENTRY';
  const latestBarRecovered = !liveQuoteOnlyReversal && plan.latestReversalBar
    && Number(plan.latestReversalBar.time) + 5 * 60_000 > Number(plan.entryFilledAt || 0)
    && Number(plan.latestReversalBar.high) >= recoveryLevel;
  if (!plan.reversalTouchObservedAt && !(ltpPaise > 0 && livePrice >= recoveryLevel) && !latestBarRecovered) return false;
  plan.reversalExitTriggered = true;
  setState('REVERSAL_EXIT_TRIGGERED', `The opposite leg reached ₹${recoveryLevel.toFixed(2)} (Low ₹${plan.public.low.toFixed(2)} + ₹${niftyStrategy.oppositeLegRecoveryPoints})${livePrice > 0 ? `; quote ₹${livePrice.toFixed(2)}` : ''}. Requesting an exit for the open ${plan.entrySide} position; the protective stop stays in place until SAHI confirms cancellation.`);
  try {
    await closePosition(`Opposite-leg reversal reached Low + ₹${niftyStrategy.oppositeLegRecoveryPoints}`, orders);
  } catch (error) {
    plan.paused = true;
    setState('REVERSAL_EXIT_RECONCILIATION', `The opposite leg reached ₹${recoveryLevel.toFixed(2)}, but the safe exit could not be completed: ${error.message}. The app paused; check the open position and protective stop in SAHI immediately.`);
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY reversal exit needs attention', message: `Opposite leg reached the ₹${recoveryLevel.toFixed(2)} reversal threshold, but the app could not complete its protected exit: ${error.message}`, action: 'Check the live NIFTY position and active protective stop in SAHI immediately.' });
  }
  return true;
}

// Poll only the opposite option quote at SAHI's quote pacing interval while an
// entry order or managed position is active. The normal strategy/account poll
// remains slower; a touch can therefore cancel a pending entry promptly without
// multiplying orders/positions/candle reads.
async function watchOppositeLegTouch() {
  const current = plan;
  if (reversalWatchBusy || !current || current.paused || current.exitPending
      || !current.reversalInstrumentId || current.reversalExitTriggered) return;
  const hasPendingEntry = Array.isArray(current.entryOrderIds) && current.entryOrderIds.length > 0 && !(Number(current.fillQty) > 0);
  const hasLiveReentry = Boolean(current.pendingLiveBreakReentry || current.pendingBreakReentry)
    && !hasPendingEntry && !(Number(current.fillQty) > 0);
  // Do not race stop submission on the first fill. Once a confirmed stop ID
  // exists, an opposite-leg touch may use the protected exit path immediately.
  const hasOpenPosition = Number(current.fillQty) > 0 && Boolean(current.stopOrderId) && current.stopSubmitStarted === true;
  if (!hasPendingEntry && !hasOpenPosition && !hasLiveReentry) return;
  if (current.reversalCancelAttemptPending) return;
  reversalWatchBusy = true;
  try {
    const quotes = await sahi.quotes([current.reversalInstrumentId]);
    if (plan !== current) return;
    const quote = quotes[String(current.reversalInstrumentId)];
    const livePrice = paiseToRupees(Number(quote?.last_trade_price || 0));
    if (hasLiveReentry) {
      const lastCheck = Number(current.liveReentryLastCheckAt || 0);
      if (livePrice > 0 && livePrice < current.public.low && !busy && !actionBusy && Date.now() - lastCheck >= 15000) {
        current.liveReentryLastCheckAt = Date.now();
        await tick();
      }
      return;
    }
    const recoveryLevel = niftyOppositeRecovery(current.public.low);
    if (!(livePrice > 0) || livePrice < recoveryLevel) return;
    current.reversalTouchObservedAt ||= Date.now();
    if (hasOpenPosition) {
      await checkOppositeLegReversal(quote, current.lastOrderSnapshot || []);
      return;
    }

    current.reversalCancelAttemptPending = true;
    setState('ENTRY_REVERSAL_CANCEL_REQUESTED', `Live opposite-leg quote ₹${livePrice.toFixed(2)} reached the cancellation threshold ₹${recoveryLevel.toFixed(2)} (Low + ₹${niftyStrategy.oppositeLegRecoveryPoints}). Sending SAHI cancellation for the pending ${current.entrySide} entry.`, { lastEvent: { type: 'OPPOSITE_LEG_TOUCH_CANCEL_REQUESTED', at: Date.now(), price: livePrice, low: current.public.low, threshold: recoveryLevel, orderIds: current.entryOrderIds } });
    try {
      await Promise.all(current.entryOrderIds.map(orderId => sahi.cancelOrder(orderId)));
      setState('ENTRY_REVERSAL_CANCEL_REQUESTED', `SAHI cancellation request was sent after the opposite leg reached ₹${recoveryLevel.toFixed(2)}. Waiting for order-book confirmation; any fill during cancellation will be protected and exited.`, { lastEvent: { type: 'OPPOSITE_LEG_TOUCH_CANCEL_SENT', at: Date.now(), price: livePrice, low: current.public.low, threshold: recoveryLevel, orderIds: current.entryOrderIds } });
      if (!busy && !actionBusy) await tick();
    } catch (error) {
      current.paused = true;
      setState('ENTRY_RECONCILIATION', `The opposite leg reached ₹${recoveryLevel.toFixed(2)}, but SAHI did not confirm pending-entry cancellation: ${error.message}. Check the order in SAHI immediately.`);
      guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY entry cancellation needs attention', message: `Opposite leg reached the ₹${recoveryLevel.toFixed(2)} cancellation threshold, but cancellation failed or was ambiguous: ${error.message}`, action: 'Check the pending NIFTY entry and any fill directly in SAHI immediately.' });
    }
  } catch (error) {
    // The regular monitor reports SAHI read errors. Avoid repeatedly replacing
    // that status with a quote-watcher error while honoring SAHI backoff.
    if (Number(error.status) !== 429) console.error(`NIFTY opposite-leg quote watcher failed: ${error.message}`);
  } finally {
    reversalWatchBusy = false;
  }
}

async function checkEarlyLossGuard(heldCandles, orders) {
  if (!(plan?.fillQty > 0) || !plan.entrySide || !(plan.entryPrice > 0) || !(plan.entryFilledAt > 0) || plan.earlyLossExitAttemptPending) return false;
  const held = closedBars(heldCandles);
  const latestHeld = held.at(-1);
  if (!latestHeld || latestHeld.time <= Number(plan.earlyLossLastReportedCandle || 0)) return false;
  const indices = plan.riskIndices || {};
  const requests = Object.entries(indices).filter(([, item]) => Number(item?.instrumentId) > 0);
  const from = paperTrading.istTimestamp(plan.public.date, '09:15:00');
  const marketCandles = {};
  const errors = [];
  await Promise.all(requests.map(async ([name, item]) => {
    try {
      const candles = await sahi.candles(item.instrumentId, '5m', from, Date.now(), false);
      if (!Array.isArray(candles) || candles.length > 500 || candles.some(candle => !Array.isArray(candle) || candle.length < 6 || !candle.slice(0, 6).every(value => Number.isFinite(Number(value))))) throw new Error('SAHI returned invalid or oversized index candles.');
      marketCandles[name] = niftyEarlyExit.fromSahi(candles);
    }
    catch (error) { errors.push(`${name}: ${error.message}`); marketCandles[name] = []; }
  }));
  const giftStatus = giftNiftyLive.status();
  const lastGift = giftStatus.feedStatus === 'LIVE' ? Number(giftStatus.quote?.lastPrice || 0) : null;
  const missingFeeds = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'SENSEX'].filter(name => !marketCandles[name]?.length);
  if (!indices.NIFTY?.instrumentId || errors.some(error => error.startsWith('NIFTY:'))) {
    plan.earlyLossLastReportedCandle = latestHeld.time;
    const detail = errors.length ? ` SAHI index-data issue: ${errors.join('; ')}.` : ' SAHI has no NIFTY spot index instrument for this session.';
    setState('EARLY_LOSS_GUARD_DATA', `Early-loss guard checked ${new Date(latestHeld.time + 5 * 60_000).toLocaleTimeString('en-IN', { timeZone: IST })}: NIFTY spot confirmation is unavailable, so no early exit was sent. The broker protective stop remains active.${detail}`, { lastEvent: { type: 'EARLY_LOSS_GUARD_DATA', at: latestHeld.time + 5 * 60_000, unavailable: true } });
    return false;
  }
  const risk = tradeRisk.marketRiskLimits().NIFTY;
  const result = niftyEarlyExit.evaluate({
    entrySide: plan.entrySide, entryTime: plan.entryFilledAt,
    entryPrice: plan.entryPrice, entryReference: Number(plan.entryReference || plan.public.high),
    optionCandles: held, marketCandles,
    giftEntryPrice: plan.giftNiftyEntryPrice, giftCurrentPrice: lastGift,
    giftQuoteAgeMs: giftStatus.quoteAgeMs, quantity: plan.fillQty,
    multiplier: Number(plan.pair.priceMultiplier || 1), riskCap: risk
  });
  plan.earlyLossLastReportedCandle = latestHeld.time;
  const giftMessage = result.gift?.applied
    ? `Fresh GIFT Nifty context is ${result.gift.status.toLowerCase()} (${result.gift.moveBps > 0 ? '+' : ''}${result.gift.moveBps} bps).`
    : 'GIFT Nifty context was not applied because a fresh comparable quote was unavailable.';
  const feedNote = missingFeeds.length ? ` Missing SAHI index candles: ${missingFeeds.join(', ')}${errors.length ? ` (${errors.join('; ')})` : ''}.` : '';
  if (!result.triggered) {
    const peers = result.peerConfirmations?.length ? result.peerConfirmations.join(', ') : 'fewer than two of Bank Nifty, Fin Nifty, and Sensex';
    const summary = result.reason === 'WAITING_FOR_ALIGNED_COMPLETED_BARS'
      ? `waiting for ${result.requiredBars} aligned completed candles`
      : result.reason === 'OPTION_SETUP_NOT_FAILED'
        ? `the held option has not closed below ₹${Number(plan.entryReference || plan.public.high).toFixed(2)} for two completed candles`
        : result.reason === 'NIFTY_SPOT_HAS_NOT_CONFIRMED_ADVERSE_MOVE'
          ? `NIFTY spot has not moved adversely by ${niftyEarlyExit.RULES.adverseMoveBps} bps from entry`
          : result.reason === 'PEER_MARKETS_NOT_CONFIRMED'
            ? `peer confirmation is insufficient (${peers})`
        : result.reason === 'FRESH_GIFT_NOT_CONFIRMING'
          ? 'fresh GIFT Nifty is not moving against this trade, so the extra GIFT confirmation failed'
            : `the estimated loss has not reached ₹${Number(result.lossThreshold || risk * niftyEarlyExit.RULES.lossCapFraction).toFixed(2)}`;
    setState('EARLY_LOSS_GUARD_CHECK', `Early-loss check at ${new Date(latestHeld.time + 5 * 60_000).toLocaleTimeString('en-IN', { timeZone: IST })}: ${summary}. No early exit; the hard protective stop remains active. ${giftMessage}${feedNote}`, { lastEvent: { type: 'EARLY_LOSS_GUARD_CHECK', at: latestHeld.time + 5 * 60_000, reason: result.reason, peerConfirmations: result.peerConfirmations || [], niftyMoveBps: result.niftyMoveBps ?? null, missingFeeds, gift: result.gift } });
    return false;
  }
  // If this candle also reached the hard stop, leave execution to that broker
  // order and do not submit a competing manual exit.
  if (latestHeld.low <= Number(plan.currentStop)) {
    setState('EARLY_LOSS_GUARD_CHECK', `Cross-market early-exit conditions passed, but this candle also touched the active hard stop ₹${Number(plan.currentStop).toFixed(2)}. The app sent no competing exit; check the broker stop status and position in SAHI.`, { lastEvent: { type: 'EARLY_LOSS_GUARD_STOP_PRIORITY', at: latestHeld.time + 5 * 60_000, stop: plan.currentStop } });
    return false;
  }
  plan.earlyLossExitTriggered = true;
  plan.earlyLossExitAttemptPending = true;
  plan.managedCandle = latestHeld.time;
  const peers = result.peerConfirmations.join(', ');
  const reason = `Early-loss guard: two completed held-option candles failed to hold the ₹${Number(plan.entryReference || plan.public.high).toFixed(2)} entry reference; NIFTY moved ${result.niftyMoveBps} bps against the ${plan.entrySide} trade; ${peers} also confirmed; estimated loss ₹${result.markLoss.toFixed(2)} reached the ₹${result.lossThreshold.toFixed(2)} guard threshold. ${giftMessage}${feedNote} Requesting a SAHI limit exit through the existing reconciliation flow; if quantity remains, the app restores and verifies its protective stop.`;
  setState('EARLY_LOSS_EXIT_TRIGGERED', reason, { lastEvent: { type: 'NIFTY_CROSS_MARKET_EARLY_EXIT', at: result.timestamp + 5 * 60_000, estimatedLoss: result.markLoss, lossThreshold: result.lossThreshold, niftyMoveBps: result.niftyMoveBps, peerConfirmations: result.peerConfirmations, gift: result.gift } });
  await closePosition(reason, orders);
  return true;
}

async function tick() {
  if (process.env.SAHI_POLLING_ENABLED !== 'true' || (!plan && !manualTracker) || busy || actionBusy) return;
  busy = true;
  const writeAttemptCountAtStart = sahi.orderWriteCount();
  try {
    if (!plan && manualTracker) {
      try { await pollManualOrderTracker(); }
      catch (error) {
        const retryAfter = Math.max(1000, Number(error.retryAfterMs || 0));
        manualTracker.retryAt = Date.now() + retryAfter;
        if (latest.state !== 'MANUAL_TRACKING_READ_ERROR' || latest.message !== error.message) setState('MANUAL_TRACKING_READ_ERROR', `SAHI read-only order sync failed: ${error.message}. No broker changes were made; automatic checks will resume after the broker retry delay.`, { lastEvent: { type: 'MANUAL_TRACKING_READ_ERROR', at: Date.now(), orderId: manualTracker.orderId, retryAfterMs: retryAfter } });
      }
      return;
    }
    const today = isoToday();
    if (plan.public.date !== today) { setState('PLAN_EXPIRED', 'Trading date changed. Plan is disarmed; check SAHI for any open position and stop.'); plan = null; return; }
    const now = new Date();
    const minuteOfDay = niftyMinuteOfDay(now);
    if (minuteOfDay >= 15 * 60 + 30) {
      if (plan.fillQty > 0 && !plan.exitPending) guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY plan stopped at market close', message: 'The live monitor reached 3:30 pm with a filled position recorded. Monitoring has stopped; verify the position and protective orders in SAHI.', action: 'Check the NIFTY position and orders in SAHI before the next session.' });
      setState('SESSION_CLOSED', 'NIFTY market close (3:30 pm IST). Plan disarmed and SAHI monitoring calls stopped.');
      plan = null;
      return;
    }
    if (plan.paused || process.env.LIVE_ORDERS_ENABLED !== 'true') return;
    if (Number(plan.retryAt) > Date.now()) return;
    if (plan.retryAt) plan.retryAt = 0;
    const retryRiskReservation = latest.state === 'RISK_RESERVATION_BLOCKED';
    if (minuteOfDay < 9 * 60 + 15) return;
    if (plan.noMoreEntries && !retryRiskReservation) { await detectManualPosition(); return; }
    if (plan.exitPending) {
      const positions = await sahi.positions();
      markReadRecovery();
      const open = positions.find(p => String(p.symbol || '').toUpperCase() === plan.entrySymbol.toUpperCase() && Number(p.net_qty || 0) !== 0);
      if (!open) { setState('POSITION_CLOSED', 'SAHI no longer reports an open position. Confirm the exit fill and realized P&L in SAHI.'); plan.noMoreEntries = true; }
      else setState('EXIT_PENDING', 'Exit request was sent. The position is still open; check SAHI and do not submit a duplicate exit.');
      return;
    }
    if (minuteOfDay >= niftyStrategy.cutoffMinute && plan.fillQty <= 0 && !plan.recoveredPosition && !plan.entryOrderIds.length) {
      plan.noMoreEntries = true;
      plan.awaitingContinuation = false;
      plan.pendingBreakReentry = false;
      plan.signal = null;
      setState('ENTRY_CUTOFF', 'NIFTY order cutoff is 3:25 pm IST. New entries and re-entries are disabled for today; existing positions continue to be monitored and protected.');
      return;
    }
    const from = paperTrading.istTimestamp(today, '09:15:00');
    const [ce, pe, quoteData, orders] = await Promise.all([
      sahi.candles(plan.pair.ce.id, '5m', from, Date.now(), true),
      sahi.candles(plan.pair.pe.id, '5m', from, Date.now(), true),
      sahi.quotes([plan.pair.ce.id, plan.pair.pe.id]),
      sahi.orders()
    ]);
    markReadRecovery();
    plan.lastOrderSnapshot = orders;
    const sessionBars = candles => bars(candles).filter(bar => bar.time >= from);
    if (plan.reversalInstrumentId) {
      const reversalCandles = plan.reversalInstrumentId === plan.pair.ce.id ? ce : pe;
      const sessionReversalClosedBars = closedBars(reversalCandles).filter(bar => bar.time >= from);
      const latestReversalBar = sessionReversalClosedBars.at(-1);
      if (latestReversalBar) plan.latestReversalBar = latestReversalBar;
      if (plan.signal?.breakBar && !plan.signal.postBreakTouch) {
        const postBreakTouch = sessionReversalClosedBars.find(bar => Number(bar.time) > Number(plan.signal.breakBar.time) && Number(bar.high) >= niftyOppositeRecovery(plan.public.low));
        if (postBreakTouch) plan.signal.postBreakTouch = breakBarSnapshot(postBreakTouch);
      }
    }
    if (plan.recoveredPosition) {
      const position = (await sahi.positions()).find(item => String(item.symbol || '').toUpperCase() === plan.entrySymbol.toUpperCase() && Number(item.net_qty || 0) > 0);
      if (!position) { plan.noMoreEntries = true; setState('POSITION_CLOSED', 'SAHI no longer shows the recovered NIFTY position. No new entry will be sent; confirm the exit and P&L in SAHI.'); return; }
      const stop = orders.find(item => String(item.order_id) === String(plan.stopOrderId));
      const qty = Number(position.net_qty);
      if (!stop || !brokerOrderActive(stop) || Number(stop.qty ?? stop.quantity ?? 0) - Number(stop.filled_qty ?? stop.filled_quantity ?? 0) !== qty) {
        plan.paused = true;
        setState('PROTECTION_FAILED', `Recovered NIFTY position has ${qty} units but an active matching protective stop is not confirmed. Restore protection or reconcile in SAHI immediately.`);
        guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'Recovered NIFTY protection needs review', message: 'A recovered position no longer has a confirmed stop covering its broker quantity.', action: 'Use Restore protective stop or reconcile the live position and orders in SAHI immediately.' });
        return;
      }
      plan.fillQty = qty;
      if (await checkOppositeLegReversal(quoteData[String(plan.reversalInstrumentId)], orders)) return;
      if (await checkEarlyLossGuard(plan.entrySide === 'CE' ? ce : pe, orders)) return;
      if (minuteOfDay >= niftyStrategy.cutoffMinute) await closePosition('Intraday session closing; exiting before the stop order expires', orders);
      else await manageCompletedBars(plan.entrySide === 'CE' ? ce : pe, orders);
      return;
    }
    if (plan.pendingLiveBreakReentry && !plan.entryOrderIds.length) {
      const breakSide = plan.pendingLiveBreakSide || plan.lastBreakSide;
      if (!breakSide) {
        plan.pendingLiveBreakReentry = false;
        plan.pendingLiveBreakSide = null;
        setState('WAITING_FOR_FRESH_SIGNAL', 'The previous breakout side is unavailable. Waiting for the normal completed-candle reset and a fresh signal.');
        return;
      }
      plan.entrySide = breakSide === 'CE' ? 'PE' : 'CE';
      plan.entrySymbol = plan.entrySide === 'CE' ? plan.pair.ce.symbol : plan.pair.pe.symbol;
      plan.entryInstrumentId = plan.entrySide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
      plan.reversalInstrumentId = breakSide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
      const breakQuote = quoteData[String(plan.reversalInstrumentId)];
      const breakLtp = paiseToRupees(Number(breakQuote?.last_trade_price || 0));
      if (!(breakLtp > 0)) {
        setState('LIVE_REENTRY_DATA_UNAVAILABLE', `SAHI did not return a usable live quote for the established ${breakSide} breakout. No entry sent; waiting for the next quote.`);
        return;
      }
      if (breakLtp >= niftyOppositeRecovery(plan.public.low)) {
        plan.pendingLiveBreakReentry = false;
        plan.pendingLiveBreakSide = null;
        plan.lastBreakSide = null;
        plan.freshSignalResetSeen = true;
        plan.postStopResetPending = false;
        plan.processedCandle = Math.max(Number(plan.processedCandle) || 0, latestClosedCandleCursor());
        setState('WAITING_FOR_FRESH_SIGNAL', `The previous ${breakSide} setup invalidated when its quote reached ₹${niftyOppositeRecovery(plan.public.low).toFixed(2)} (Low + ₹${niftyStrategy.oppositeLegRecoveryPoints}). The old signal is cleared; monitoring continues for a new completed-candle breakout.`);
        return;
      }
      if (breakLtp >= plan.public.low) {
        setState('WAITING_FOR_LIVE_REENTRY', `The established ${breakSide} breakout has not re-qualified: live quote ₹${breakLtp.toFixed(2)} is at or above Low ₹${plan.public.low.toFixed(2)}. Waiting for the opposite leg to trade below Low; no candle-close reset is required for this re-entry.`);
        return;
      }
      const entryQuote = quoteData[String(plan.entryInstrumentId)];
      const entryLtp = paiseToRupees(Number(entryQuote?.last_trade_price || 0));
      if (!(entryLtp > 0)) {
        setState('LIVE_REENTRY_DATA_UNAVAILABLE', `The established ${breakSide} leg is below Low at ₹${breakLtp.toFixed(2)}, but SAHI returned no usable ${plan.entrySide} quote. No entry sent.`);
        return;
      }
      plan.signal = { type: 'LIVE_BREAK_REENTRY', time: Date.now(), breakSide, entrySide: plan.entrySide };
      plan.latestReversalBar = plan.latestReversalBar || null;
      plan.currentStop = plan.public.low;
      plan.entryTrigger = plan.public.high;
      plan.nextTargetIndex = 0;
      setState('LIVE_BREAK_REENTRY_CONFIRMED', `${breakSide} live quote ₹${breakLtp.toFixed(2)} is below Low ₹${plan.public.low.toFixed(2)}. Re-entry check skipped waiting for a candle close; ${plan.entrySide} is ₹${entryLtp.toFixed(2)}. The app is applying the normal High trigger (or current quote +₹5 when already through High), target, loss-cap, shared daily-risk and broker checks.`, { lastEvent: { type: 'LIVE_BREAK_REENTRY_CONFIRMED', at: Date.now(), breakSide, entrySide: plan.entrySide, breakLtp, entryLtp, low: plan.public.low, high: plan.public.high } });
      await placeEntry(entryQuote, breakQuote, orders);
      return;
    }
    if (plan.pendingBreakReentry && !plan.entryOrderIds.length) {
      const breakSide = plan.lastBreakSide;
      if (!breakSide) {
        plan.pendingBreakReentry = false;
        setState('WAITING_FOR_FRESH_SIGNAL', 'No valid prior breakout is recorded. Waiting for a fresh reset and signal.');
        return;
      }
      plan.entrySide = breakSide === 'CE' ? 'PE' : 'CE';
      plan.entrySymbol = plan.entrySide === 'CE' ? plan.pair.ce.symbol : plan.pair.pe.symbol;
      plan.entryInstrumentId = plan.entrySide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
      plan.reversalInstrumentId = breakSide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
      plan.reversalTouchObservedAt = 0;
      plan.reversalCancelAttemptPending = false;
      const breakInstrumentId = breakSide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
      const breakLtp = paiseToRupees(Number(quoteData[String(breakInstrumentId)]?.last_trade_price || 0));
      if (!(breakLtp > 0)) {
        setState('BREAK_REENTRY_WAIT', 'The previous breakout is awaiting a usable live quote. No order sent; retrying on the next market-data poll.');
        return;
      }
      if (breakLtp >= niftyOppositeRecovery(plan.public.low)) {
        plan.pendingBreakReentry = false;
        plan.lastBreakSide = null;
        plan.freshSignalResetSeen = false;
        plan.processedCandle = latestClosedCandleCursor();
        setState('WAITING_FOR_FRESH_SIGNAL', `The live ${breakSide} quote ₹${breakLtp.toFixed(2)} reached the recovery threshold ₹${niftyOppositeRecovery(plan.public.low).toFixed(2)}. The prior break re-entry is invalid; waiting for a completed reset and fresh break.`);
        return;
      }
      if (breakLtp >= plan.public.low) {
        setState('WAITING_FOR_BREAK_REENTRY', `The ${breakSide} quote ₹${breakLtp.toFixed(2)} is above Low ₹${plan.public.low.toFixed(2)} but has not reached the ₹${niftyOppositeRecovery(plan.public.low).toFixed(2)} invalidation threshold. No re-entry while it is above Low; waiting for it to move below Low again.`);
        return;
      }
      const entryQuote = quoteData[String(plan.entryInstrumentId)];
      const entryLtp = paiseToRupees(Number(entryQuote?.last_trade_price || 0));
      if (!(entryLtp >= plan.public.high)) {
        setState('WAITING_FOR_BREAK_REENTRY', `The original ${breakSide} signal remains valid below Low ₹${plan.public.low.toFixed(2)}. Waiting for ${plan.entrySide} to reach High ₹${plan.public.high.toFixed(2)}; current quote ₹${entryLtp.toFixed(2)}.`);
        return;
      }
      const entryCandlesByTime = new Map(sessionBars(plan.entrySide === 'CE' ? ce : pe).map(bar => [bar.time, bar]));
      const oppositeCandlesByTime = new Map(sessionBars(plan.reversalInstrumentId === plan.pair.ce.id ? ce : pe).map(bar => [bar.time, bar]));
      const commonCompletedTimes = [...entryCandlesByTime.keys()].filter(time => oppositeCandlesByTime.has(time) && time + 5 * 60_000 <= Date.now()).sort((a, b) => a - b);
      const entryCandleSeries = commonCompletedTimes.map(time => entryCandlesByTime.get(time));
      const oppositeCandleSeries = commonCompletedTimes.map(time => oppositeCandlesByTime.get(time));
      const completedEntry = entryCandleSeries.at(-1);
      const completedOpposite = oppositeCandleSeries.at(-1);
      const entryConfirmation = continuationRules.assessContinuation({ candles: entryCandleSeries, oppositeCandles: oppositeCandleSeries, entrySide: plan.entrySide, index: entryCandleSeries.length - 1, oppositeBar: completedOpposite, low: plan.public.low, reference: plan.public.high, targets: plan.public.targets, entryOffset: niftyStrategy.entryOffset, tickSize: plan.public.tickSize, fixedStop: plan.public.low });
      if (!entryConfirmation.ok) {
        setState('WAITING_FOR_BREAK_REENTRY', `The breakout remains active and the live quote reached High, but the latest completed candle has not passed the shared continuation filters. ${entryConfirmation.reason} Waiting for the next qualifying candle; no order sent.`);
        return;
      }
      plan.signal = { type: 'LIVE_BREAK_REENTRY', time: Date.now(), breakSide, entrySide: plan.entrySide };
      plan.currentStop = entryConfirmation.stop;
      plan.entryTrigger = plan.public.high;
      plan.nextTargetIndex = plan.public.targets.findIndex(target => target > entryLtp + niftyStrategy.entryOffset);
      if (plan.nextTargetIndex < 0) { setState('CONTINUATION_EXHAUSTED', `The live quote plus the ₹5 entry allowance has reached the last configured target T${plan.public.targets.length}; no higher target remains, so no entry order was sent.`); plan.noMoreEntries = true; return; }
      setState('BREAK_REENTRY_SIGNAL', `${breakSide} live quote remains below Low and completed-candle continuation filters passed: RSI(14) ${entryConfirmation.rsi} rising, premium above session VWAP ₹${entryConfirmation.vwap.toFixed(2)}, volume ${entryConfirmation.volumeRatio}× recent average, and paired OI ${entryConfirmation.oi}${entryConfirmation.oiSkew == null ? '' : ` (${entryConfirmation.oiSkew}pp skew)`}. Submitting the normal risk-checked NIFTY trigger-limit entry with structural stop ₹${entryConfirmation.stop.toFixed(2)}.`, { lastEvent: { type: 'BREAK_REENTRY_SIGNAL', at: Date.now(), breakSide, entrySide: plan.entrySide, breakLtp, entryLtp, rsi: entryConfirmation.rsi, vwap: entryConfirmation.vwap, volumeRatio: entryConfirmation.volumeRatio, oi: entryConfirmation.oi, oiSkew: entryConfirmation.oiSkew, stop: entryConfirmation.stop } });
      await placeEntry(entryQuote, quoteData[String(plan.reversalInstrumentId)], orders);
      return;
    }
    if (plan.awaitingContinuation) {
      const ceBars = new Map(sessionBars(ce).map(bar => [bar.time, bar]));
      const peBars = new Map(sessionBars(pe).map(bar => [bar.time, bar]));
      const times = [...ceBars.keys()].filter(time => peBars.has(time) && time + 5 * 60_000 <= Date.now() && time > plan.processedCandle).sort((a, b) => a - b);
      const alignedCompletedTimes = [...ceBars.keys()].filter(time => peBars.has(time) && time + 5 * 60_000 <= Date.now()).sort((a, b) => a - b);
      const entryBars = alignedCompletedTimes.map(time => (plan.entrySide === 'CE' ? ceBars : peBars).get(time));
      const oppositeBars = alignedCompletedTimes.map(time => (plan.reversalInstrumentId === plan.pair.ce.id ? ceBars : peBars).get(time));
      let lastFilterReason = 'Waiting for a completed reclaim candle.';
      for (const time of times) {
        const bar = plan.entrySide === 'CE' ? ceBars.get(time) : peBars.get(time);
        const oppositeBar = plan.reversalInstrumentId === plan.pair.ce.id ? ceBars.get(time) : peBars.get(time);
        plan.processedCandle = time;
        if (!bar.volume) continue;
        const referenceIndex = Math.min(Number(plan.continuationMinTargetIndex || 0), plan.public.targets.length - 1);
        const entryBarIndex = entryBars.findIndex(item => item.time === time);
        const fixedStop = plan.signal?.type === 'TARGET_REENTRY' ? plan.pendingReentry?.stop : null;
        const isTargetReentry = plan.signal?.type === 'TARGET_REENTRY';
        const confirmation = continuationRules.assessContinuation({ candles: entryBars, oppositeCandles: oppositeBars, entrySide: plan.entrySide, index: entryBarIndex, oppositeBar, low: plan.public.low, reference: plan.public.targets[referenceIndex], targets: plan.public.targets, entryOffset: niftyStrategy.entryOffset, tickSize: plan.public.tickSize, fixedStop, targetReclaim: isTargetReentry, maxRiskInr: tradeRisk.marketRiskLimits().NIFTY, quantity: plan.qty, multiplier: Number(plan.pair.priceMultiplier || 1) });
        if (!confirmation.ok) { lastFilterReason = confirmation.reason; continue; }
        const liveEntryQuote = paiseToRupees(Number(quoteData[String(plan.entryInstrumentId)]?.last_trade_price || 0));
        if (!(liveEntryQuote > 0)) { setState('SIGNAL_DATA_UNAVAILABLE', 'A continuation candle qualified, but the live option quote is unavailable. No order sent.'); return; }
        const projectedLimit = liveEntryQuote + niftyStrategy.entryOffset;
        const nextTargetIndex = plan.public.targets.findIndex(target => target > projectedLimit);
        if (nextTargetIndex < 0) {
          setState('CONTINUATION_EXHAUSTED', `The current live quote plus the ₹5 entry allowance has reached the last configured target T${plan.public.targets.length}. There is no higher configured objective, so no continuation order will be sent.`);
          plan.noMoreEntries = true;
          return;
        }
        plan.currentStop = confirmation.stop;
        plan.entryTrigger = plan.public.targets[nextTargetIndex - 1] ?? plan.public.high;
        plan.nextTargetIndex = nextTargetIndex;
        plan.signal = { type: isTargetReentry ? 'TARGET_REENTRY' : 'CONTINUATION', time, entrySide: plan.entrySide };
        setState(isTargetReentry ? 'TARGET_REENTRY_CONFIRMED' : 'CONTINUATION_CONFIRMED', isTargetReentry
          ? `Strong completed candle reclaimed T${referenceIndex + 1}; body and close location passed, premium is above session VWAP, volume ${confirmation.volumeRatio}× average, RSI(14) ${confirmation.rsi} (rising or at least 60), paired OI ${confirmation.oi}${confirmation.oiSkew == null ? '' : ` (${confirmation.oiSkew}pp skew)`}, and opposite leg remains below Low. Submitting the ₹5-above-live-quote trigger-limit entry. T${nextTargetIndex + 1} is next; T${confirmation.runnerTargetIndex + 1} has at least 1:1 room against the cap-based stop near ₹${confirmation.riskStop.toFixed(2)}; continue normal candle-close trailing through T3 and beyond. Shared daily-risk and broker checks still apply.`
          : `Completed ${plan.entrySide} candle passed continuation checks: premium above T${referenceIndex + 1} and session VWAP, RSI(14) ${confirmation.rsi} rising, volume ${confirmation.volumeRatio}× recent average, and paired OI ${confirmation.oi}${confirmation.oiSkew == null ? '' : ` (${confirmation.oiSkew}pp skew)`}. The opposite leg remains below Low. Reviewing a ₹5-above-live-quote trigger-limit entry toward T${nextTargetIndex + 1}; structural stop ₹${confirmation.stop.toFixed(2)}. Per-trade, shared daily-risk, position and broker checks still apply.`, { lastEvent: { type: isTargetReentry ? 'TARGET_REENTRY_SIGNAL' : 'MOMENTUM_REENTRY_CONFIRMED', at: Date.now(), target: nextTargetIndex + 1, runnerTarget: confirmation.runnerTargetIndex + 1, rsi: confirmation.rsi, vwap: confirmation.vwap, volumeRatio: confirmation.volumeRatio, oi: confirmation.oi, oiSkew: confirmation.oiSkew, stop: confirmation.stop, riskStop: confirmation.riskStop } });
        await placeEntry(quoteData[String(plan.entryInstrumentId)], quoteData[String(plan.reversalInstrumentId)], orders);
        return;
      }
      setState('WAITING_FOR_CONTINUATION', `No new entry yet. ${lastFilterReason} NIFTY will keep checking each aligned completed candle without a fixed re-entry time or count. OI confirmation is applied when SAHI returns usable OI history; otherwise the price, RSI, VWAP, volume, opposite-leg, target-room and risk checks still apply.`);
      return;
    }
    if (plan.entryOrderIds.length) {
      const keepGoing = await syncEntry(orders, quoteData[String(plan.entryInstrumentId)], quoteData[String(plan.reversalInstrumentId)], minuteOfDay);
      if (!keepGoing || !plan) return;
      if (plan.stopOrderId && plan.fillQty > 0) {
        const position = (await sahi.positions()).find(p => String(p.symbol || '').toUpperCase() === plan.entrySymbol.toUpperCase() && Number(p.net_qty || 0) > 0);
        if (!position) { setState('POSITION_RECONCILIATION', 'Entry/stop orders were submitted but the open position is not visible. Check SAHI order and position screens.'); return; }
        const stop = orders.find(order => String(order.order_id) === plan.stopOrderId);
        if (!stop || !activeOrder(stop)) { setState('PROTECTION_UNCONFIRMED', 'The position is open but SAHI has not confirmed an active protective stop. Check SAHI immediately.'); guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY stop is not confirmed', message: 'A live NIFTY position does not have a confirmed active stop in the latest order snapshot.', action: 'Check the broker position and place/confirm its stop directly in SAHI.' }); return; }
        if (await checkOppositeLegReversal(quoteData[String(plan.reversalInstrumentId)], orders)) return;
        if (await checkEarlyLossGuard(plan.entrySide === 'CE' ? ce : pe, orders)) return;
        if (minuteOfDay >= niftyStrategy.cutoffMinute) await closePosition('Intraday session closing; exiting before the stop order expires', orders);
        else await manageCompletedBars(plan.entrySide === 'CE' ? ce : pe, orders);
      }
      return;
    }
    const ceBars = new Map(sessionBars(ce).map(bar => [bar.time, bar]));
    const peBars = new Map(sessionBars(pe).map(bar => [bar.time, bar]));
    const times = [...ceBars.keys()].filter(time => peBars.has(time) && time + 5 * 60_000 <= Date.now() && time > plan.processedCandle).sort((a, b) => a - b);
    for (const time of times) {
      const ceBar = ceBars.get(time); const peBar = peBars.get(time);
      const ceBreakType = breakCandleType(ceBar, plan.public.low, 'NIFTY');
      const peBreakType = breakCandleType(peBar, plan.public.low, 'NIFTY');
      const ceDeepBreak = ceBreakType === 'EARLY_DEEP_BREAK';
      const peDeepBreak = peBreakType === 'EARLY_DEEP_BREAK';
      const ceBreak = ceBreakType === 'FULL_RANGE_BREAK';
      const peBreak = peBreakType === 'FULL_RANGE_BREAK';
      const ceSignal = ceDeepBreak || ceBreak;
      const peSignal = peDeepBreak || peBreak;
      plan.processedCandle = time;
      const hadReset = plan.freshSignalResetSeen;
      if (!ceSignal && !peSignal) {
        const earlyLevel = plan.public.low - niftyStrategy.deepBreak;
        const candleCheck = (label, bar) => `${label} close ₹${Number(bar.close).toFixed(2)} / high ₹${Number(bar.high).toFixed(2)}`;
        const ceLtp = paiseToRupees(Number(quoteData[String(plan.pair.ce.id)]?.last_trade_price || 0));
        const peLtp = paiseToRupees(Number(quoteData[String(plan.pair.pe.id)]?.last_trade_price || 0));
        const checkDetails = `Checked completed 5-minute candles: ${candleCheck('CE', ceBar)}; ${candleCheck('PE', peBar)}. Full-range break requires candle high below Low ₹${plan.public.low.toFixed(2)}; early break requires candle close at or below ₹${earlyLevel.toFixed(2)} (Low − ₹${niftyStrategy.deepBreak}). Current quotes CE ₹${ceLtp.toFixed(2)}, PE ₹${peLtp.toFixed(2)} do not qualify by themselves; the completed candle must pass.`;
        plan.freshSignalResetSeen = true;
        if (plan.postStopResetPending) {
          plan.postStopResetPending = false;
          setState('WAITING_FOR_FRESH_SIGNAL', `A completed reset candle after the stop exit was confirmed at ${new Date(time + 5 * 60_000).toLocaleTimeString('en-IN', { timeZone: IST })}. ${checkDetails} Watching subsequent candles for a fresh one-sided setup; normal entry and risk checks still apply.`, { lastEvent: { type: 'FRESH_SIGNAL_RESET_CONFIRMED', at: time + 5 * 60_000 } });
        } else if (hadReset) {
          setState('WAITING_FOR_FRESH_SIGNAL', `No qualifying break on the candle closed ${new Date(time + 5 * 60_000).toLocaleTimeString('en-IN', { timeZone: IST })}. ${checkDetails} Reset condition remains valid; watching the next completed candle.`, { lastEvent: { type: 'FRESH_SIGNAL_SCAN', at: time + 5 * 60_000 } });
        }
      }
      if (ceSignal && peSignal) { plan.freshSignalResetSeen = false; setState('AMBIGUOUS_SIGNAL', ceDeepBreak && peDeepBreak ? `Both CE and PE completed candles closed at least ₹${niftyStrategy.deepBreak} below Low. No order sent; waiting for a reset and a one-sided break.` : 'Both CE and PE produced a qualifying break on the same completed candle. No order was sent; waiting for a reset and an unambiguous break.'); continue; }
      if ((ceSignal || peSignal) && hadReset) {
        plan.freshSignalResetSeen = false;
        const breakSide = ceSignal ? 'CE' : 'PE';
        plan.reversalTouchObservedAt = 0;
        plan.reversalCancelAttemptPending = false;
        const earlyDeepBreak = ceDeepBreak || peDeepBreak;
        plan.lastBreakSide = breakSide;
        const signalBar = breakSide === 'CE' ? ceBar : peBar;
        plan.signal = { time, breakSide, type: earlyDeepBreak ? 'EARLY_DEEP_BREAK' : 'SIGNAL', breakBar: breakBarSnapshot(signalBar) };
        plan.entrySide = breakSide === 'CE' ? 'PE' : 'CE';
        plan.entrySymbol = plan.entrySide === 'CE' ? plan.pair.ce.symbol : plan.pair.pe.symbol;
        plan.entryInstrumentId = plan.entrySide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
        plan.reversalInstrumentId = breakSide === 'CE' ? plan.pair.ce.id : plan.pair.pe.id;
        const reversalSessionBars = sessionBars(breakSide === 'CE' ? ce : pe);
        const postBreakTouch = reversalSessionBars.find(bar => bar.time > time && bar.time + 5 * 60_000 <= Date.now() && bar.high >= niftyOppositeRecovery(plan.public.low));
        if (postBreakTouch) plan.signal.postBreakTouch = breakBarSnapshot(postBreakTouch);
        plan.latestReversalBar = closedBars(breakSide === 'CE' ? ce : pe).filter(bar => bar.time >= from).at(-1) || signalBar;
        setState(earlyDeepBreak ? 'EARLY_DEEP_BREAK_SIGNAL' : 'SIGNAL_CONFIRMED', earlyDeepBreak
          ? `${breakSide} completed 5-minute candle closed at ₹${signalBar.close.toFixed(2)}, at least ₹${niftyStrategy.deepBreak} below Low ₹${plan.public.low.toFixed(2)} (bar high ₹${signalBar.high.toFixed(2)}). Watching opposite ${plan.entrySide}; the quote must still pass High, risk, target-room and broker checks before any order is sent.`
          : `${breakSide} completed 5-minute candle full range qualified below Low ₹${plan.public.low.toFixed(2)} (high ₹${signalBar.high.toFixed(2)}, close ₹${signalBar.close.toFixed(2)}). Watching opposite ${plan.entrySide} for the entry trigger.`,
        { lastEvent: { type: earlyDeepBreak ? 'EARLY_DEEP_BREAK_SIGNAL' : 'SIGNAL', at: time + 5 * 60_000, breakSide, entrySide: plan.entrySide, low: plan.public.low, signalBar: breakBarSnapshot(signalBar) } });
        break;
      }
      if (ceSignal || peSignal) {
        plan.freshSignalResetSeen = false;
        setState('WAITING_FOR_FRESH_SIGNAL', `${ceDeepBreak || peDeepBreak ? `A completed candle closed at least ₹${niftyStrategy.deepBreak} below Low` : 'A full-range break occurred'} before the required clean reset candle. It was ignored; waiting for a completed reset candle and then a new break.`, { lastEvent: { type: 'FRESH_SIGNAL_BEFORE_RESET', at: time + 5 * 60_000 } });
      }
    }
    if (plan?.signal) await placeEntry(quoteData[String(plan.entryInstrumentId)], quoteData[String(plan.reversalInstrumentId)], orders);
  } catch (error) {
    const retrySeconds = Number(error.message?.match(/(?:paused|pausing) for (\d+)\s*seconds?/i)?.[1] || 0);
    const retryMs = Math.max(Number(error.retryAfterMs) || retrySeconds * 1000 || 60_000, 1000);
    const safeReadRateLimit = Number(error.status) === 429 && Boolean(error.readEndpoint) && sahi.orderWriteCount() === writeAttemptCountAtStart;
    if (plan && safeReadRateLimit) {
      plan.paused = false;
      plan.retryAt = Date.now() + retryMs;
      setState('RATE_LIMIT_RETRY', `SAHI rate-limited the ${error.readBucket || 'market-data'} read. The NIFTY plan remains armed and will automatically retry after the ${retryWaitLabel(retryMs)} cooldown. No broker order write was attempted during this read.`, { retryAt: plan.retryAt, readEndpoint: error.readEndpoint });
      return;
    }
    if (plan) plan.paused = true;
    setState('EXECUTION_ERROR', `${error.message} No automatic retry is being made; reconcile current positions and orders in SAHI.`);
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'NIFTY live execution needs review', message: error.message, action: 'Check SAHI positions and order book before taking any further action.' });
  } finally { busy = false; }
}

if (process.env.SAHI_POLLING_ENABLED === 'true') {
  setTimeout(tick, 7000);
  setInterval(tick, Math.max(30000, Number(process.env.LIVE_MONITOR_INTERVAL_MS || 30000)));
  // SAHI quote pacing enforces a minimum 4-second gap; keep this independent
  // watcher limited to the opposite leg while an entry/position is exposed.
  setInterval(() => {
    watchOppositeLegTouch().catch(error => console.error(`NIFTY opposite-leg watcher failed: ${error.message}`));
  }, Math.max(4000, Number(process.env.SAHI_REVERSAL_WATCH_INTERVAL_MS || 4000)));
}

// A plan may be read across several broker awaits. Serialize API actions with
// the monitor so disarming or replacing it cannot null it during a tick.
function exclusiveAction(action) {
  return async (...args) => {
    if (busy || actionBusy) {
      const error = new Error('The NIFTY monitor is processing a broker update. Retry this action in a few seconds.');
      error.status = 409;
      throw error;
    }
    actionBusy = true;
    try { return await action(...args); }
    finally { actionBusy = false; }
  };
}

module.exports = { status, keyMatches,
  arm: exclusiveAction(arm), disarm: exclusiveAction(disarm),
  refreshTrackedEntryOrder: exclusiveAction(refreshTrackedEntryOrder),
  previewProtectionRestore: exclusiveAction(previewProtectionRestore), restoreProtection: exclusiveAction(restoreProtection),
  previewExistingPosition: exclusiveAction(previewExistingPosition), recoverExistingPosition: exclusiveAction(recoverExistingPosition),
  listRecoveryOrders: exclusiveAction(listRecoveryOrders),
  startManualOrderTracking: exclusiveAction(startManualOrderTracking), stopManualOrderTracking: exclusiveAction(stopManualOrderTracking)
};
