'use strict';

const marketData = require('./sahiMarketData');
const sahiOrders = require('./sahiOrders');
const mongoStore = require('./mongoStore');
const liveArm = require('./liveArm');
const { runBacktest } = require('./backtestEngine');
const { buyTriggerLimitPrices, sellStopLimitPrice, sellExitLimitPrice } = require('./liveOrderPricing');

const TICK_MS = Math.max(15000, Number(process.env.LIVE_EXECUTION_POLL_MS || 15000));
const activeLoops = new Map();
const keyFor = event => `${event.type}:${event.timestamp}:${event.breakSide}:${event.entrySide}`;
const rupeesToPaise = value => Math.round(Number(value) * 100);
const paiseToRupees = value => Number(value) / 100;
const normStatus = order => String(order?.status || order?.order_status || '').toUpperCase().replaceAll('_', '').replaceAll(' ', '');
const isActive = order => ['OPEN', 'OPENPARTIAL', 'TRIGGERPENDING', 'TRIGGERWAIT', 'TRIGGERWAITING', 'PENDING', 'CANCELPENDING', 'MODIFYPENDING'].includes(normStatus(order));
const isFilled = order => ['COMPLETE', 'COMPLETED', 'FILLED', 'TRADED'].includes(normStatus(order)) || Number(order?.filled_qty ?? order?.filled_quantity ?? order?.filledQty ?? 0) >= Number(order?.qty ?? order?.quantity ?? Infinity);
const extractOrders = result => Array.isArray(result) ? result : Array.isArray(result?.orders) ? result.orders : Array.isArray(result?.data?.orders) ? result.data.orders : null;
const extractPositions = result => Array.isArray(result) ? result : Array.isArray(result?.positions) ? result.positions : Array.isArray(result?.data?.positions) ? result.data.positions : null;
function quoteFor(quotes, instrumentId) {
  const id = String(instrumentId);
  for (const source of [quotes?.data, quotes?.quotes, quotes]) {
    if (Array.isArray(source)) {
      const match = source.find(row => String(row?.instrument_id ?? row?.instrumentId ?? row?.id) === id);
      if (match) return match;
    } else if (source && typeof source === 'object' && source[id]) return source[id];
  }
  return null;
}
function quoteLtpPaise(quote) {
  return Number(quote?.last_trade_price ?? quote?.last_price ?? quote?.ltp ?? 0);
}

function stopPrices(stopPaise, tickPaise) {
  const trigger = Number((Math.ceil(Number(stopPaise) / Number(tickPaise)) * Number(tickPaise)).toFixed(2));
  return { trigger, limit: rupeesToPaise(sellStopLimitPrice({ price: paiseToRupees(trigger) }, Number(tickPaise) / 100)) };
}

async function persist(plan, changes = {}) {
  Object.assign(plan, changes, { updatedAt: Date.now() });
  await mongoStore.saveLivePlan(plan);
}

async function getBrokerSnapshot() {
  const [ordersResult, positionsResult] = await Promise.all([sahiOrders.orders(), sahiOrders.positions()]);
  const orders = extractOrders(ordersResult);
  const positions = extractPositions(positionsResult);
  if (!orders || !positions) throw new Error('SAHI order/position response shape was not recognized; automatic execution paused for reconciliation.');
  return { orders, positions };
}

async function cancelAndVerify(orderId) {
  await sahiOrders.cancelOrder(String(orderId));
  const orders = extractOrders(await sahiOrders.orders());
  if (!orders) throw new Error('SAHI order-book response could not confirm cancellation.');
  const remaining = orders.find(row => String(row.order_id) === String(orderId));
  if (remaining && isActive(remaining)) throw new Error(`SAHI order ${orderId} is still ${normStatus(remaining)} after cancellation request.`);
}

function positionFor(positions, symbol) {
  const match = positions.find(row => String(row.symbol || row.trading_symbol || '').toUpperCase() === String(symbol).toUpperCase());
  return match ? { ...match, qty: Number(match.net_qty ?? match.quantity ?? match.qty ?? 0), avgPricePaise: Number(match.net_avg_price ?? match.average_price ?? match.avg_price ?? 0) } : null;
}

async function sendEntry(plan, signal, quotes) {
  const side = signal.entrySide;
  const instrument = plan.contract[side];
  const quote = quoteFor(quotes, instrument.id);
  const ltp = quoteLtpPaise(quote);
  if (!Number.isSafeInteger(ltp) || ltp <= 0) throw new Error(`SAHI quote response did not contain a valid price for entry contract ${instrument.symbol} (instrument ${instrument.id}).`);
  const tickPaise = Number(plan.config.tickSizePaise);
  const entryHighPaise = Number(plan.config.legs?.[side]?.highPaise ?? plan.config.highPaise);
  let triggerPaise = Number(signal.triggerPaise);
  let adjustedForLiveMove = false;
  // A new signal may be confirmed by the completed candle while the live
  // quote has already crossed High. Rebase once to current + NIFTY's ₹5
  // continuation distance so the broker receives a valid future trigger.
  // Re-entries keep their configured-level confirmation rules and never chase.
  if (!signal.isReentry && ltp >= entryHighPaise) {
    const liveTriggerPaise = Math.ceil((ltp + 500) / tickPaise) * tickPaise;
    if (liveTriggerPaise > triggerPaise) {
      triggerPaise = liveTriggerPaise;
      adjustedForLiveMove = true;
    }
  }
  const pricesInRupees = buyTriggerLimitPrices(paiseToRupees(triggerPaise), tickPaise / 100);
  const prices = { trigger: rupeesToPaise(pricesInRupees.triggerPrice), limit: rupeesToPaise(pricesInRupees.limitPrice) };
  if (ltp >= prices.limit && signal.isReentry) {
    await persist(plan, { state: 'WAITING_FOR_ENTRY_RETEST', signalKey: keyFor(signal), lastSignalKey: keyFor(signal), entryOrderSymbol: instrument.symbol, entrySide: side, breakSide: signal.breakSide, signalTimestamp: signal.timestamp, triggerPaise: prices.trigger, limitPaise: prices.limit, plannedStopPaise: Number(signal.stopPaise), message: `Current premium ₹${paiseToRupees(ltp).toFixed(2)} has already passed the ₹${paiseToRupees(prices.limit).toFixed(2)} limit. Waiting for a valid retest; no chase order was sent.` });
    return;
  }
  const entryMessage = adjustedForLiveMove
    ? `Live NIFTY premium already crossed High; submitting the continuation trigger at current + ₹5.00 (₹${paiseToRupees(prices.trigger).toFixed(2)} trigger, ₹${paiseToRupees(prices.limit).toFixed(2)} limit).`
    : 'Submitting the SAHI entry. If the response is ambiguous, this signal will not be submitted a second time automatically.';
  await persist(plan, { state: 'ENTRY_SUBMISSION_PENDING', signalKey: keyFor(signal), lastSignalKey: keyFor(signal), entryOrderSymbol: instrument.symbol, entrySide: side, breakSide: signal.breakSide, signalTimestamp: signal.timestamp, triggerPaise: prices.trigger, limitPaise: prices.limit, plannedStopPaise: Number(signal.stopPaise), message: entryMessage });
  const response = await sahiOrders.placeOrder({ exchange_segment: plan.market === 'NIFTY' ? 'NFO' : 'MCX', symbol: instrument.symbol, txn_type: 'B', qty: Number(signal.quantity), order_type: 'SL-LMT', product: String(process.env.SAHI_ORDER_PRODUCT || 'I').toUpperCase(), validity: 'DAY', price: prices.limit, trigger_price: prices.trigger });
  const ids = Array.isArray(response?.order_ids) ? response.order_ids.map(String) : response?.order_id ? [String(response.order_id)] : [];
  if (ids.length !== 1) { await persist(plan, { state: 'RECONCILE_REQUIRED', message: 'SAHI did not return exactly one entry order ID. No automatic retry will be sent; reconcile SAHI order book.' }); throw new Error('SAHI did not return exactly one entry order ID. Result is uncertain; reconcile the broker order book before retrying.'); }
  await persist(plan, { state: 'ENTRY_ORDER_PENDING', entryOrderId: ids[0], entryOrderSymbol: instrument.symbol, signalKey: keyFor(signal), entrySide: side, breakSide: signal.breakSide, signalTimestamp: signal.timestamp, triggerPaise: prices.trigger, limitPaise: prices.limit, plannedStopPaise: Number(signal.stopPaise), lastEventTimestamp: signal.timestamp, message: `SAHI SL-LMT entry submitted for ${side}; trigger ₹${paiseToRupees(prices.trigger).toFixed(2)}, limit ₹${paiseToRupees(prices.limit).toFixed(2)}.` });
}

async function protectFilled(plan, order) {
  const filledQty = Number(order.filled_qty ?? order.filled_quantity ?? order.qty ?? order.quantity ?? 0);
  const avgPaise = Number(order.average_price ?? order.avg_price ?? order.price ?? plan.triggerPaise);
  const stop = stopPrices(plan.plannedStopPaise, plan.config.tickSizePaise);
  if (!(filledQty > 0 && avgPaise > stop.trigger && stop.limit > 0)) throw new Error('Entry fill is confirmed but a valid protective stop cannot be calculated. Reconcile and protect the position in SAHI now.');
  await persist(plan, { state: 'PROTECTION_SUBMISSION_PENDING', filledQty, fillPricePaise: avgPaise, activeStopPaise: stop.trigger, message: 'Entry fill confirmed; submitting the protective SAHI stop.' });
  const response = await sahiOrders.placeOrder({ exchange_segment: plan.market === 'NIFTY' ? 'NFO' : 'MCX', symbol: plan.entryOrderSymbol, txn_type: 'S', qty: filledQty, order_type: 'SL-LMT', product: String(process.env.SAHI_ORDER_PRODUCT || 'I').toUpperCase(), validity: 'DAY', price: stop.limit, trigger_price: stop.trigger });
  const ids = Array.isArray(response?.order_ids) ? response.order_ids.map(String) : response?.order_id ? [String(response.order_id)] : [];
  if (ids.length !== 1) { await persist(plan, { state: 'PROTECTION_FAILED', message: 'Entry filled, but SAHI did not return exactly one protective stop ID. Check the position in SAHI immediately.' }); throw new Error('Entry filled but SAHI did not return a protective stop order ID. Check SAHI immediately.'); }
  const confirmedOrders = extractOrders(await sahiOrders.orders());
  const confirmedStop = confirmedOrders?.find(item => String(item.order_id) === ids[0]);
  if (!confirmedStop || !isActive(confirmedStop)) { await persist(plan, { state: 'PROTECTION_FAILED', message: `Entry filled, but SAHI did not confirm protective stop ${ids[0]} active. Check SAHI immediately.` }); throw new Error('SAHI did not confirm the protective stop as active after submission.'); }
  await persist(plan, { state: 'POSITION_PROTECTED', stopOrderId: ids[0], filledQty, fillPricePaise: avgPaise, activeStopPaise: stop.trigger, entryOrderId: null, message: `Entry fill confirmed (${filledQty} units); protective SL-LMT submitted at ₹${paiseToRupees(stop.trigger).toFixed(2)}.` });
}

async function closePosition(plan, position, quote, reason, snapshot) {
  const qty = Math.abs(Number(position.qty));
  if (!qty) return;
  const bid = Number(quote?.best_buys?.[0]?.price || 0);
  const ltp = quoteLtpPaise(quote);
  const tick = Number(plan.config.tickSizePaise);
  const base = bid > 0 ? bid : ltp > 0 ? ltp - tick * 2 : 0;
  if (!(base > 0)) throw new Error('Exit condition is true, but SAHI returned no usable bid/last price. Protective stop remains active.');
  const limit = rupeesToPaise(sellExitLimitPrice(quote, tick / 100));
  await persist(plan, { state: 'EXIT_SUBMISSION_PENDING', exitReason: reason, message: `${reason}; preparing an immediate SAHI exit. No duplicate exit will be sent if the response is uncertain.` });
  const response = await sahiOrders.placeOrder({ exchange_segment: plan.market === 'NIFTY' ? 'NFO' : 'MCX', symbol: plan.entryOrderSymbol, txn_type: 'S', qty, order_type: 'LMT', product: String(process.env.SAHI_ORDER_PRODUCT || 'I').toUpperCase(), validity: 'IOC', price: limit });
  const ids = Array.isArray(response?.order_ids) ? response.order_ids.map(String) : response?.order_id ? [String(response.order_id)] : [];
  if (!ids.length) throw new Error('Exit order was not confirmed by SAHI. Reconcile the broker book and open position immediately.');
  await persist(plan, { state: 'EXIT_PENDING', exitOrderId: ids[0], exitReason: reason, message: `${reason}; SAHI IOC limit exit submitted at ₹${paiseToRupees(limit).toFixed(2)}. Existing stop remains active during reconciliation.` });
}

function latestUnresolvedSignal(events, now) {
  const ready = events.filter(event => event.type === 'ENTRY_ORDER_READY');
  if (ready.length) {
    const event = ready.at(-1);
    const next = events.slice(events.lastIndexOf(event) + 1).find(item => ['ENTRY', 'SIGNAL_INVALIDATED', 'ENTRY_SKIPPED', 'ENTRY_BLOCKED', 'REENTRY_LEVEL_WAIT'].includes(item.type));
    if (!next || (next.type === 'ENTRY' && Number(event.timestamp) + 300000 >= now - 45000)) return event;
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!['SIGNAL', 'REENTRY_SIGNAL'].includes(event.type)) continue;
    const next = events.slice(index + 1).find(item => ['ENTRY', 'SIGNAL_INVALIDATED', 'ENTRY_SKIPPED', 'ENTRY_BLOCKED'].includes(item.type));
    const reentryWait = events.slice(index + 1).some(item => ['REENTRY_LEVEL_WAIT', 'REENTRY_RETEST_CONFIRMED'].includes(item.type));
    if (!next && event.orderReady !== false && !reentryWait) return event;
    // runBacktest can simulate an entry on the newest completed candle before
    // the live worker's next poll. That ENTRY is only a candle replay result,
    // not a confirmed SAHI order. Give the originating signal one fresh-bar
    // window so the broker executor can submit its SL-LMT trigger instead.
    if (next?.type === 'ENTRY' && event.orderReady !== false && !reentryWait) {
      const exitedAfterReplayEntry = events.slice(events.indexOf(next) + 1).some(item => item.type === 'EXIT');
      const stillFresh = Number(next.timestamp) + 5 * 60 * 1000 >= Number(now) - 45_000;
      if (!exitedAfterReplayEntry && stillFresh) return event;
    }
  }
  return null;
}

async function pollPlan(plan) {
  if (!liveArm.status(mongoStore.todayIST()).armed || plan.date !== mongoStore.todayIST() || !plan.enabled) return;
  if (!sahiOrders.status().writeEnabled) { await persist(plan, { state: 'WRITE_DISABLED', message: 'SAHI_LIVE_ORDERS_ENABLED is false; monitoring remains read-only.' }); return; }
  const now = Date.now();
  const from = Date.parse(`${plan.date}T00:00:00+05:30`);
  const to = now;
  const ids = [plan.contract.CE.id, plan.contract.PE.id];
  const [ce, pe, quotes, snapshot] = await Promise.all([
    marketData.candles({ instrumentId: ids[0], size: '5m', from, to }),
    marketData.candles({ instrumentId: ids[1], size: '5m', from, to }),
    marketData.quotes(ids),
    getBrokerSnapshot()
  ]);
  const complete = rows => (rows.candles || []).filter(row => Array.isArray(row) && Number(row[0]) + 300000 <= now);
  const ceRows = complete(ce); const peRows = complete(pe);
  if (!ceRows.length || !peRows.length) { await persist(plan, { state: 'WAITING_FOR_CANDLES', message: 'Waiting for completed paired SAHI 5-minute candles.' }); return; }
  const result = runBacktest({ date: plan.date, config: plan.config, ceCandles: ceRows, peCandles: peRows, source: 'SAHI_LIVE' });
  const events = result.events || [];
  const recentSignal = latestUnresolvedSignal(events, now);
  const currentPosition = positionFor(snapshot.positions, plan.entryOrderSymbol || (plan.entrySide ? plan.contract[plan.entrySide].symbol : ''));

  if (plan.entryOrderId) {
    if (['PROTECTION_SUBMISSION_PENDING', 'PROTECTION_FAILED'].includes(plan.state)) return;
    const order = snapshot.orders.find(row => String(row.order_id) === String(plan.entryOrderId));
    const signalIndex = events.findIndex(event => keyFor(event) === plan.signalKey);
    const cancellation = signalIndex >= 0 && events.slice(signalIndex + 1).find(event => ['SIGNAL_INVALIDATED', 'ENTRY_SKIPPED', 'ENTRY_BLOCKED', 'REENTRY_LEVEL_WAIT'].includes(event.type));
    const breakQuote = quoteFor(quotes, plan.contract[plan.breakSide].id);
    const breakLtp = quoteLtpPaise(breakQuote);
    const breakLow = Number(plan.config.legs?.[plan.breakSide]?.lowPaise ?? plan.config.lowPaise);
    const quoteInvalidated = breakLtp > 0 && breakLtp >= breakLow;
    const entryQuote = quoteFor(quotes, plan.contract[plan.entrySide].id);
    const entryLtp = quoteLtpPaise(entryQuote);
    const entryLow = Number(plan.config.legs?.[plan.entrySide]?.lowPaise ?? plan.config.lowPaise);
    const entryLegAtOrBelowLow = entryLtp > 0 && entryLtp <= entryLow;
    const partialFill = Number(order?.filled_qty ?? order?.filled_quantity ?? order?.filledQty ?? 0);
    if (order && partialFill > 0) {
      if (isActive(order)) await cancelAndVerify(plan.entryOrderId);
      await protectFilled(plan, order);
      return;
    }
    if ((cancellation || quoteInvalidated || entryLegAtOrBelowLow) && order && isActive(order)) {
      await cancelAndVerify(plan.entryOrderId);
      const reason = entryLegAtOrBelowLow
        ? 'Entry contract touched or fell below its configured Low; pending SAHI entry cancellation submitted immediately.'
        : quoteInvalidated
          ? 'Break leg reclaimed its configured Low; pending SAHI entry cancellation submitted immediately.'
          : `${cancellation.type}: pending SAHI entry cancellation submitted.`;
      await persist(plan, { state: 'SIGNAL_CANCELLED', entryOrderId: null, message: reason });
      return;
    }
    if (order && (isFilled(order) || partialFill > 0)) {
      if (partialFill > 0 && isActive(order)) await cancelAndVerify(plan.entryOrderId);
      await protectFilled(plan, order); return;
    }
    if (order && !isActive(order)) { await persist(plan, { state: 'ENTRY_ORDER_CLOSED', entryOrderId: null, message: `SAHI entry order is ${normStatus(order)}; scanning for a fresh shared-engine signal.` }); return; }
    if (!order) throw new Error('Submitted entry order is missing from SAHI order book; automatic retries are disabled until reconciliation.');
    await persist(plan, { state: 'ENTRY_ORDER_PENDING', message: `SAHI entry order ${plan.entryOrderId} is ${normStatus(order) || 'pending'}.` });
    return;
  }

  if (['ENTRY_SUBMISSION_PENDING', 'PROTECTION_SUBMISSION_PENDING', 'PROTECTION_FAILED', 'EXIT_SUBMISSION_PENDING', 'RECONCILE_REQUIRED', 'STOP_MODIFICATION_PENDING'].includes(plan.state)) return;

  if (plan.state === 'POSITION_PROTECTED' || plan.state === 'EXIT_PENDING') {
    if (!currentPosition || currentPosition.qty === 0) {
      if (plan.exitOrderId) {
        const pendingExit = snapshot.orders.find(row => String(row.order_id) === String(plan.exitOrderId));
        if (pendingExit && isActive(pendingExit)) await cancelAndVerify(plan.exitOrderId);
      }
      if (plan.stopOrderId) {
        const protective = snapshot.orders.find(row => String(row.order_id) === String(plan.stopOrderId));
        if (protective && isActive(protective)) await cancelAndVerify(plan.stopOrderId);
      }
      await persist(plan, { state: 'POSITION_CLOSED', stopOrderId: null, exitOrderId: null, entryOrderSymbol: null, message: 'SAHI reports no open position; shared-engine re-entry scan continues.' });
      return;
    }
    if (plan.state === 'EXIT_PENDING') {
      const exitOrder = snapshot.orders.find(row => String(row.order_id) === String(plan.exitOrderId));
      if (exitOrder && isActive(exitOrder)) {
        const filled = Number(exitOrder.filled_qty ?? exitOrder.filled_quantity ?? 0);
        if (filled > 0 && plan.stopOrderId) {
          const protectedOrder = snapshot.orders.find(row => String(row.order_id) === String(plan.stopOrderId));
          const covered = Number(protectedOrder?.qty ?? protectedOrder?.quantity ?? 0);
          if (protectedOrder && isActive(protectedOrder) && covered !== Math.abs(currentPosition.qty)) {
            await persist(plan, { state: 'STOP_MODIFICATION_PENDING', message: 'Partial exit confirmed; adjusting the active stop to the remaining open quantity.' });
            await sahiOrders.modifyOrder(plan.stopOrderId, { qty: Math.abs(currentPosition.qty) });
            const confirmedOrders = extractOrders(await sahiOrders.orders());
            const confirmedStop = confirmedOrders?.find(row => String(row.order_id) === String(plan.stopOrderId));
            if (!confirmedStop || !isActive(confirmedStop) || Number(confirmedStop.qty ?? confirmedStop.quantity ?? 0) !== Math.abs(currentPosition.qty)) throw new Error('SAHI did not confirm the protective-stop quantity update.');
            await persist(plan, { state: 'EXIT_PENDING', message: `Partial exit confirmed; SAHI stop quantity now covers ${Math.abs(currentPosition.qty)} remaining units.` });
          }
        }
        return;
      }
      if (plan.stopOrderId) {
        const existingStop = snapshot.orders.find(row => String(row.order_id) === String(plan.stopOrderId));
        if (existingStop && isActive(existingStop)) {
          const covered = Number(existingStop.qty ?? existingStop.quantity ?? 0);
          if (covered !== Math.abs(currentPosition.qty)) {
            await persist(plan, { state: 'STOP_MODIFICATION_PENDING', message: 'Exit order completed/expired with units remaining; reconciling protective stop quantity.' });
            await sahiOrders.modifyOrder(plan.stopOrderId, { qty: Math.abs(currentPosition.qty) });
            const confirmedOrders = extractOrders(await sahiOrders.orders());
            const confirmedStop = confirmedOrders?.find(row => String(row.order_id) === String(plan.stopOrderId));
            if (!confirmedStop || !isActive(confirmedStop) || Number(confirmedStop.qty ?? confirmedStop.quantity ?? 0) !== Math.abs(currentPosition.qty)) throw new Error('SAHI did not confirm the protective-stop quantity update.');
          }
          await persist(plan, { state: 'POSITION_PROTECTED', exitOrderId: null, message: `Exit order completed/expired; remaining ${Math.abs(currentPosition.qty)} units are still covered by SAHI stop ${plan.stopOrderId}.` });
          return;
        }
      }
      const stop = stopPrices(plan.activeStopPaise, plan.config.tickSizePaise);
      const replacement = await sahiOrders.placeOrder({ exchange_segment: plan.market === 'NIFTY' ? 'NFO' : 'MCX', symbol: plan.entryOrderSymbol, txn_type: 'S', qty: Math.abs(currentPosition.qty), order_type: 'SL-LMT', product: String(process.env.SAHI_ORDER_PRODUCT || 'I').toUpperCase(), validity: 'DAY', price: stop.limit, trigger_price: stop.trigger });
      const ids = Array.isArray(replacement?.order_ids) ? replacement.order_ids.map(String) : replacement?.order_id ? [String(replacement.order_id)] : [];
      if (ids.length !== 1) throw new Error('The IOC exit did not close the position and a replacement protective stop was not confirmed. Check SAHI immediately.');
      await persist(plan, { state: 'POSITION_PROTECTED', stopOrderId: ids[0], exitOrderId: null, message: `Exit IOC completed/cancelled with units remaining; replacement stop ${ids[0]} was submitted for the open quantity.` });
      return;
    }
    const side = plan.entrySide;
    const entryQuote = quoteFor(quotes, plan.contract[side].id);
    const entryLtp = quoteLtpPaise(entryQuote);
    const entryLow = Number(plan.config.legs?.[side]?.lowPaise ?? plan.config.lowPaise);
    if (entryLtp > 0 && entryLtp <= entryLow) { await closePosition(plan, currentPosition, entryQuote, 'ENTRY_LEG_LOW_BREACH', snapshot); return; }
    const oppositeQuote = quoteFor(quotes, plan.contract[plan.breakSide].id);
    const breakLegLtp = quoteLtpPaise(oppositeQuote);
    const lowPaise = Number(plan.config.legs?.[plan.breakSide]?.lowPaise ?? plan.config.lowPaise);
    if (breakLegLtp >= lowPaise) { await closePosition(plan, currentPosition, quoteFor(quotes, plan.contract[side].id), 'OPPOSITE_LEG_RECOVERY', snapshot); return; }
    const entryEventIndex = events.findIndex(event => event.type === 'ENTRY' && event.side === side && event.timestamp >= Number(plan.signalTimestamp || 0));
    const engineExit = entryEventIndex >= 0 ? events.slice(entryEventIndex + 1).find(event => event.type === 'EXIT' && event.exitReason !== 'REPLAY_END' && event.timestamp >= events[entryEventIndex].timestamp) : null;
    if (engineExit && plan.state !== 'EXIT_PENDING') { await closePosition(plan, currentPosition, quoteFor(quotes, plan.contract[side].id), engineExit.exitReason || 'SHARED_STRATEGY_EXIT', snapshot); return; }
    const trailEvents = entryEventIndex >= 0 ? events.slice(entryEventIndex + 1).filter(event => event.type === 'TRAIL' && event.stopPaise > Number(plan.activeStopPaise || 0)) : [];
    const trail = trailEvents.at(-1);
    if (trail && plan.stopOrderId) {
      const prices = stopPrices(trail.stopPaise, plan.config.tickSizePaise);
      await persist(plan, { state: 'STOP_MODIFICATION_PENDING', pendingStopPaise: prices.trigger, message: `Modifying the SAHI protective stop to ₹${paiseToRupees(prices.trigger).toFixed(2)}.` });
      await sahiOrders.modifyOrder(plan.stopOrderId, { order_type: 'SL-LMT', price: prices.limit, trigger_price: prices.trigger });
      const confirmedOrders = extractOrders(await sahiOrders.orders());
      const confirmedStop = confirmedOrders?.find(row => String(row.order_id) === String(plan.stopOrderId));
      if (!confirmedStop || !isActive(confirmedStop) || Number(confirmedStop.trigger_price ?? confirmedStop.triggerPrice) !== prices.trigger) throw new Error('SAHI did not confirm the trailed protective stop.');
      await persist(plan, { state: 'POSITION_PROTECTED', activeStopPaise: prices.trigger, message: `Shared strategy trailing stop advanced to ₹${paiseToRupees(prices.trigger).toFixed(2)}.` });
      return;
    }
    await persist(plan, { state: 'POSITION_PROTECTED', message: `Open ${side} position is covered by SAHI stop ${plan.stopOrderId}; shared-engine and opposite-leg exit checks active.` });
    return;
  }

  if (plan.state === 'WAITING_FOR_ENTRY_RETEST' && !recentSignal) {
    await persist(plan, { state: 'SIGNAL_CANCELLED', signalKey: null, message: 'The shared strategy no longer has a valid pending setup. No entry order was submitted.' });
    return;
  }
  if (recentSignal && (keyFor(recentSignal) !== plan.lastSignalKey || plan.state === 'WAITING_FOR_ENTRY_RETEST')) {
    const breakQuote = quoteFor(quotes, plan.contract[recentSignal.breakSide].id);
    const breakLtp = quoteLtpPaise(breakQuote);
    const breakLow = Number(plan.config.legs?.[recentSignal.breakSide]?.lowPaise ?? plan.config.lowPaise);
    if (plan.state === 'WAITING_FOR_ENTRY_RETEST' && breakLtp >= breakLow) {
      await persist(plan, { state: 'SIGNAL_CANCELLED', signalKey: null, message: 'Break leg reclaimed its configured Low while awaiting entry retest; setup cancelled.' });
      return;
    }
    const symbols = new Set([plan.contract.CE.symbol.toUpperCase(), plan.contract.PE.symbol.toUpperCase()]);
    const unrelatedOpen = snapshot.positions.filter(item => Math.abs(Number(item.net_qty ?? item.quantity ?? item.qty ?? 0)) > 0 && symbols.has(String(item.symbol || item.trading_symbol || '').toUpperCase()));
    const unrelatedPending = snapshot.orders.filter(item => symbols.has(String(item.symbol || '').toUpperCase()) && isActive(item));
    if (unrelatedOpen.length || unrelatedPending.length) {
      await persist(plan, { state: 'BROKER_RECONCILIATION_REQUIRED', message: 'SAHI already shows an open position or active order for this option pair. No duplicate entry was submitted; reconcile the broker state first.' });
      return;
    }
    const quotesNow = quotes;
    await sendEntry(plan, recentSignal, quotesNow);
    return;
  }
  await persist(plan, { state: recentSignal ? 'SIGNAL_ALREADY_HANDLED' : 'MONITORING', message: recentSignal ? 'Signal already handled; waiting for broker reconciliation or a new shared-engine setup.' : 'Armed and monitoring the current shared strategy for a fresh NIFTY/GOLDM setup.' });
}

function launch(plan) {
  if (activeLoops.has(plan.market)) return;
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try { await pollPlan(plan); }
    catch (error) {
      const uncertain = ['ENTRY_SUBMISSION_PENDING', 'PROTECTION_SUBMISSION_PENDING', 'PROTECTION_FAILED', 'EXIT_SUBMISSION_PENDING', 'RECONCILE_REQUIRED', 'STOP_MODIFICATION_PENDING'].includes(plan.state);
      if (!uncertain) await persist(plan, { state: 'EXECUTION_ERROR', message: `${error.message} No broker write is pending; monitoring will retry the data check.` }).catch(() => {});
      console.error(`${plan.market} live executor ${uncertain ? 'requires broker reconciliation' : 'poll error'}: ${error.message}`);
    }
    finally { busy = false; }
  };
  const timer = setInterval(run, TICK_MS);
  timer.unref?.();
  activeLoops.set(plan.market, { timer, run, plan });
  run();
}

async function armMarket(input) {
  const market = String(input?.market || '').toUpperCase();
  if (!['NIFTY', 'GOLDM'].includes(market)) throw new Error('Market must be NIFTY or GOLDM.');
  if (market === 'GOLDM') throw new Error('GOLDM is signal-only. Review live signals and place orders manually in SAHI.');
  const date = mongoStore.todayIST();
  const config = input?.config;
  const contract = input?.contract;
  if (!config || String(config.market).toUpperCase() !== market || !contract?.CE?.id || !contract?.PE?.id || !contract?.CE?.symbol || !contract?.PE?.symbol) throw new Error('Select a current paired SAHI option contract and valid strategy inputs before arming.');
  if (String(config.candleSize || '5m') !== '5m') throw new Error('Automatic live execution currently uses the shared 5-minute strategy interval.');
  if (Number(config.tickSizePaise) <= 0 || Number(config.lots) < 1) throw new Error('Valid contract tick size and positive lots are required.');
  const plan = { market, date, enabled: true, config: { ...config }, contract: { CE: { id: Number(contract.CE.id), symbol: String(contract.CE.symbol) }, PE: { id: Number(contract.PE.id), symbol: String(contract.PE.symbol) } }, state: 'ARMED', signalKey: null, lastSignalKey: null, entryOrderId: null, stopOrderId: null, entryOrderSymbol: null, createdAt: Date.now(), message: 'Live plan armed; monitoring the shared strategy.' };
  await mongoStore.saveLivePlan(plan);
  launch(plan);
  return { market, date, armed: true, state: plan.state, message: plan.message };
}

function resumeArmedPlans() {
  // Arms are deliberately process-local and must be entered again after restart.
  if (!liveArm.status(mongoStore.todayIST()).armed) return;
  mongoStore.activeLivePlans(mongoStore.todayIST()).then(plans => plans.filter(plan => plan.market === 'NIFTY').forEach(launch)).catch(error => console.error(`Could not restore armed live plans: ${error.message}`));
}
function status() { return [...activeLoops.values()].map(({ plan }) => ({ market: plan.market, date: plan.date, enabled: plan.enabled, state: plan.state, message: plan.message, updatedAt: plan.updatedAt || null, entryOrderId: plan.entryOrderId || null, stopOrderId: plan.stopOrderId || null })); }
async function disarm() {
  const activePlans = [...activeLoops.values()].map(({ plan }) => plan);
  for (const { timer } of activeLoops.values()) clearInterval(timer);
  activeLoops.clear();
  const storedPlans = await mongoStore.activeLivePlans(mongoStore.todayIST());
  const byMarket = new Map([...storedPlans, ...activePlans].map(plan => [plan.market, plan]));
  const plans = [...byMarket.values()];
  for (const plan of plans) {
    if (!plan.entryOrderId && !['ENTRY_SUBMISSION_PENDING', 'RECONCILE_REQUIRED'].includes(plan.state)) continue;
    try {
      const snapshot = await getBrokerSnapshot();
      const order = plan.entryOrderId
        ? snapshot.orders.find(row => String(row.order_id) === String(plan.entryOrderId))
        : snapshot.orders.find(row => String(row.symbol || '').toUpperCase() === String(plan.entryOrderSymbol || '').toUpperCase() && String(row.txn_type || row.transaction_type || '').toUpperCase() === 'B' && isActive(row));
      const filled = Number(order?.filled_qty ?? order?.filled_quantity ?? order?.filledQty ?? 0);
      if (order && (isFilled(order) || filled > 0)) {
        if (isActive(order)) await cancelAndVerify(String(order.order_id));
        await protectFilled(plan, order);
        await persist(plan, { enabled: false, state: 'DISARMED_POSITION_PROTECTED', message: 'Disarmed as the entry filled; a protective SAHI stop was submitted and left active.' });
      } else {
        if (order) await cancelAndVerify(String(order.order_id));
        await persist(plan, { enabled: false, state: order ? 'DISARMED' : 'DISARMED_RECONCILE', entryOrderId: null, message: order ? 'Disarmed; pending entry cancellation submitted. Existing protective stops are left active.' : 'Disarmed, but the entry submission outcome could not be matched in SAHI. Reconcile the order book now.' });
      }
    }
    catch (error) { await persist(plan, { enabled: false, state: 'DISARMED_RECONCILE', message: `Disarmed but pending-entry cancellation failed: ${error.message}. Check SAHI.` }); }
  }
  await mongoStore.disableLivePlans(mongoStore.todayIST());
  return { stopped: true };
}

module.exports = { armMarket, resumeArmedPlans, status, disarm };
