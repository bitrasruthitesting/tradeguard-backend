'use strict';

const managedExit = require('./managedExit');
const marketData = require('./sahiMarketData');
const sahiOrders = require('./sahiOrders');
const mongoStore = require('./mongoStore');
const liveArm = require('./liveArm');
const liveStreams = require('./sahiLiveStreams');
const { runBacktest } = require('./backtestEngine');
const strategyEngine = require('./strategyEngine');
const { buyTriggerLimitPrices, sellStopLimitPrice, sellExitLimitPrice } = require('./liveOrderPricing');

const TICK_MS = Math.max(15000, Number(process.env.LIVE_EXECUTION_POLL_MS || 15000));
const activeLoops = new Map();
const keyFor = event => `${event.type}:${event.timestamp}:${event.breakSide}:${event.entrySide}`;
const rupeesToPaise = value => Math.round(Number(value) * 100);
const paiseToRupees = value => Number(value) / 100;
const normStatus = order => String(order?.status || order?.order_status || '').toUpperCase().replaceAll('_', '').replaceAll(' ', '');
const isActive = order => ['OPEN', 'OPENPARTIAL', 'PARTIAL', 'PARTIALLYFILLED', 'TRIGGERPENDING', 'TRIGGERWAIT', 'TRIGGERWAITING', 'PENDING', 'CANCELPENDING', 'MODIFYPENDING'].includes(normStatus(order));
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

function targetLimitPaise(targetPaise, tickPaise) {
  return Math.ceil(Number(targetPaise) / Number(tickPaise)) * Number(tickPaise);
}

function candleTrailDistance(rows, tickPaise, fallbackTargets = []) {
  const ranges = (rows || []).slice(-14).map(row => Number(row?.[2]) - Number(row?.[3]))
    .filter(value => Number.isSafeInteger(value) && value > 0).sort((a, b) => a - b);
  if (ranges.length) return Math.max(Number(tickPaise) * 5, ranges[Math.floor(ranges.length / 2)]);
  const gaps = fallbackTargets.slice(1).map((value, index) => Number(value) - Number(fallbackTargets[index])).filter(value => value > 0);
  return Math.max(Number(tickPaise) * 5, gaps.length ? Math.round(gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)] / 2) : Number(tickPaise) * 10);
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
  // For a fresh setup, use the actual live premium when High has already been
  // crossed. Keep re-entry triggers at their configured rungs; the re-entry
  // engine decides which rung is valid and must not turn it into an in-between
  // price.
  const continuationOffsetPaise = plan.market === 'GOLDM' ? 2000 : 500;
  if (!signal.isReentry) {
    if (ltp < entryHighPaise) triggerPaise = entryHighPaise;
    else {
      triggerPaise = Math.ceil((ltp + continuationOffsetPaise) / tickPaise) * tickPaise;
      adjustedForLiveMove = true;
    }
  }
  const pricesInRupees = buyTriggerLimitPrices(paiseToRupees(triggerPaise), tickPaise / 100);
  const prices = { trigger: rupeesToPaise(pricesInRupees.triggerPrice), limit: rupeesToPaise(pricesInRupees.limitPrice) };
  if (plan.config.exitMode === 'managed') {
    const {risk} = strategyEngine.createSession(plan.config);
    const guard = managedExit.initial(risk,plan.latestStrategyHistory?.[side] || [],prices.limit,risk.quantity);
    if (guard.reason) {
      await persist(plan,{state:'WAITING_FOR_SETUP',message:guard.reason});
      return;
    }
    signal = {...signal,stopPaise:guard.stopPaise};
  }
  const entryMessage = adjustedForLiveMove
    ? `${signal.isReentry ? `Intrabar re-entry qualified (${signal.entryReason || 'shared re-entry filters'}). ` : ''}The live premium had already passed its configured trigger; submitting a continuation trigger at current + ₹${(continuationOffsetPaise / 100).toFixed(2)} (₹${paiseToRupees(prices.trigger).toFixed(2)} trigger, ₹${paiseToRupees(prices.limit).toFixed(2)} limit).`
    : `${signal.isReentry ? `Intrabar re-entry qualified (${signal.entryReason || 'shared re-entry filters'}). ` : ''}Submitting the SAHI entry. If the response is ambiguous, this signal will not be submitted a second time automatically.`;
  const entryHistory = plan.latestStrategyHistory ? { CE: plan.latestStrategyHistory.CE.slice(-15), PE: plan.latestStrategyHistory.PE.slice(-15) } : { CE: [], PE: [] };
  await persist(plan, { state: 'ENTRY_SUBMISSION_PENDING', signalKey: keyFor(signal), lastSignalKey: keyFor(signal), entryOrderSymbol: instrument.symbol, entrySide: side, breakSide: signal.breakSide, entryIsReentry: Boolean(signal.isReentry), signalTimestamp: signal.timestamp, triggerPaise: prices.trigger, limitPaise: prices.limit, plannedStopPaise: Number(signal.stopPaise), entryHistory, message: entryMessage });
  const response = await sahiOrders.placeOrder({ exchange_segment: plan.market === 'NIFTY' ? 'NFO' : 'MCX', symbol: instrument.symbol, txn_type: 'B', qty: Number(signal.quantity), order_type: 'SL-LMT', product: String(process.env.SAHI_ORDER_PRODUCT || 'I').toUpperCase(), validity: 'DAY', price: prices.limit, trigger_price: prices.trigger });
  const ids = Array.isArray(response?.order_ids) ? response.order_ids.map(String) : response?.order_id ? [String(response.order_id)] : [];
  if (ids.length !== 1) { await persist(plan, { state: 'RECONCILE_REQUIRED', message: 'SAHI did not return exactly one entry order ID. No automatic retry will be sent; reconcile SAHI order book.' }); throw new Error('SAHI did not return exactly one entry order ID. Result is uncertain; reconcile the broker order book before retrying.'); }
  await persist(plan, { state: 'ENTRY_ORDER_PENDING', entryOrderId: ids[0], entryOrderSymbol: instrument.symbol, signalKey: keyFor(signal), entrySide: side, breakSide: signal.breakSide, entryIsReentry: Boolean(signal.isReentry), signalTimestamp: signal.timestamp, triggerPaise: prices.trigger, limitPaise: prices.limit, plannedStopPaise: Number(signal.stopPaise), entryHistory, lastEventTimestamp: signal.timestamp, message: `SAHI SL-LMT entry submitted for ${side}; trigger ₹${paiseToRupees(prices.trigger).toFixed(2)}, limit ₹${paiseToRupees(prices.limit).toFixed(2)}.` });
}

function partialCandle(response, quote, timestamp) {
  const rows = response?.candles || [];
  const raw = rows.find(row => Number(Array.isArray(row) ? row[0] : row?.timestamp) === timestamp);
  if (!raw) return null;
  const candle = strategyEngine.normalizeCandle(raw);
  const ltp = quoteLtpPaise(quote);
  if (ltp > 0) {
    candle.high = Math.max(candle.high, ltp);
    candle.low = Math.min(candle.low, ltp);
    candle.close = ltp;
  }
  return candle;
}

function intrabarReentryReady(runtime, bars) {
  const base = runtime?.session;
  if (!base || (!base.reentryEligible && !base.pending?.isReentry)) return null;
  const candidateSession = structuredClone(base);
  const before = candidateSession.events.length;
  const context = { history: runtime.history || { CE: [], PE: [] } };
  strategyEngine.advance(candidateSession, bars, context);
  // A re-entry break and its opposite-leg confirmation may both already be
  // present in the forming candle. Re-evaluate that candle once after creating
  // the pending setup so the tick path need not wait for close.
  if (!candidateSession.events.slice(before).some(event => event.type === 'ENTRY_ORDER_READY')
    && candidateSession.pending?.isReentry
    && Number(candidateSession.pending.timestamp) === Number(bars.CE.timestamp)) {
    candidateSession.lastProcessedTimestamp = Number(bars.CE.timestamp) - 1;
    candidateSession.pending.timestamp = Number(bars.CE.timestamp) - 1;
    strategyEngine.advance(candidateSession, bars, context);
  }
  return candidateSession.events.slice(before).find(event => event.type === 'ENTRY_ORDER_READY' && event.isReentry) || null;
}

function quotesWithTick(plan, quotes, instrumentId, tick) {
  const data = {};
  for (const id of [plan.contract.CE.id, plan.contract.PE.id]) data[String(id)] = quoteFor(quotes, id) || {};
  const current = data[String(instrumentId)] || {};
  data[String(instrumentId)] = { ...current, instrument_id: Number(instrumentId), last_trade_price: Number(tick.last_trade_price), last_trade_time: tick.last_trade_time || Date.now() };
  return { data, fetchedAt: Number(tick.receivedAt || Date.now()) };
}

async function tryFastReentry(plan, tick = null) {
  if (strategyEngine.isReentryCutoffReached(plan.market, Date.now())) return false;
  const context = plan.fastReentryContext;
  if (!context || Date.now() - context.refreshedAt > 20000 || context.slot !== Math.floor(Date.now() / 300000) * 300000) return false;
  if (tick && Math.floor(Number(tick.receivedAt || 0) / 300000) * 300000 !== context.slot) return false;
  if (plan.entryOrderId || ['ENTRY_SUBMISSION_PENDING', 'ENTRY_ORDER_PENDING', 'PROTECTION_SUBMISSION_PENDING', 'PROTECTION_FAILED', 'POSITION_PROTECTED', 'EXIT_PENDING', 'RECONCILE_REQUIRED', 'TARGET_RECONCILE_REQUIRED'].includes(plan.state)) return false;
  const bars = structuredClone(context.bars);
  let quotes = context.quotes;
  if (tick) {
    const side = String(tick.instrument_id) === String(plan.contract.CE.id) ? 'CE' : String(tick.instrument_id) === String(plan.contract.PE.id) ? 'PE' : null;
    if (!side || !bars[side]) return false;
    const price = quoteLtpPaise(tick);
    if (!(price > 0)) return false;
    bars[side].high = Math.max(bars[side].high, price);
    bars[side].low = Math.min(bars[side].low, price);
    bars[side].close = price;
    quotes = quotesWithTick(plan, quotes, tick.instrument_id, tick);
  }
  const signal = intrabarReentryReady(context.runtime, bars);
  if (!signal) return false;
  const breakQuote = quoteFor(quotes, plan.contract[signal.breakSide].id);
  const breakLtp = quoteLtpPaise(breakQuote);
  const breakLowPaise = Number(plan.config.legs?.[signal.breakSide]?.lowPaise ?? plan.config.lowPaise);
  if (breakLtp > 0 && breakLtp >= breakLowPaise + 200) return false;
  const entrySide = signal.entrySide;
  const entryQuote = quoteFor(quotes, plan.contract[entrySide].id);
  if (!Number.isSafeInteger(quoteLtpPaise(entryQuote)) || quoteLtpPaise(entryQuote) <= 0) return false;
  const candidate = { ...signal, type: 'ENTRY_ORDER_READY', isReentry: true };
  const key = keyFor(candidate);
  if (key === plan.lastSignalKey) return false;
  await sendEntry(plan, candidate, quotes);
  return true;
}

async function protectFilled(plan, order, existingBracket = {}, confirmedPosition = null) {
  if (!confirmedPosition) {
    const positionRows = extractPositions(await sahiOrders.positions());
    if (!positionRows) throw new Error('SAHI position response could not be read; no protective sell order was sent.');
    confirmedPosition = positionFor(positionRows, plan.entryOrderSymbol);
  }
  const brokerQty = Math.abs(Number(confirmedPosition?.qty ?? confirmedPosition?.net_qty ?? confirmedPosition?.quantity ?? 0));
  if (!Number.isSafeInteger(brokerQty) || brokerQty < 1) {
    await persist(plan, { state: 'WAITING_FOR_POSITION_CONFIRMATION', message: `SAHI fill was reported for ${plan.entryOrderSymbol}, but SAHI positions do not yet show a positive open quantity. No sell stop or target was sent; the app will check again before protecting the confirmed position.` });
    return false;
  }
  const filledQty = brokerQty;
  const avgPaise = Number(confirmedPosition.net_avg_price ?? confirmedPosition.average_price ?? confirmedPosition.avg_price ?? confirmedPosition.avgPricePaise ?? order.average_price ?? order.avg_price ?? order.price ?? plan.triggerPaise);
  const effectiveTargetsPaise = effectiveTargetsFor(plan, avgPaise);
  const finalTargetPaise = effectiveTargetsPaise.at(-1) || null;
  const entryHistory = plan.entryHistory || plan.latestStrategyHistory || { CE: [], PE: [] };
  const strategySession = strategyEngine.createSession(plan.config);
  const managed = plan.config.exitMode === 'managed';
  const structuralStopPaise = managed
    ? managedExit.initial(strategySession.risk,entryHistory[plan.entrySide],avgPaise,filledQty).stopPaise
      ?? avgPaise - strategySession.risk.tickSizePaise
    : strategyEngine.structureStop(strategySession, entryHistory, plan.entrySide, avgPaise);
  const brokerStopTrigger = Number(existingBracket.stop?.trigger_price ?? existingBracket.stop?.triggerPrice ?? 0);
  const stop = stopPrices(Math.max(structuralStopPaise, brokerStopTrigger), plan.config.tickSizePaise);
  if (!(filledQty > 0 && avgPaise > stop.trigger && stop.limit > 0)) throw new Error('Entry fill is confirmed but a valid protective stop cannot be calculated. Reconcile and protect the position in SAHI now.');
  const existingStopId = existingBracket.stop?.order_id == null ? null : String(existingBracket.stop.order_id);
  await persist(plan, { state: 'PROTECTION_SUBMISSION_PENDING', filledQty, fillPricePaise: avgPaise, activeStopPaise: stop.trigger, message: existingStopId ? 'Broker position found; reconciling its existing protective stop against the live fill and strategy structure.' : 'Entry fill confirmed; submitting the protective SAHI stop.' });
  let stopOrderId = existingStopId;
  if (existingStopId) {
    const stopFilledQty = Number(existingBracket.stop.filled_qty ?? existingBracket.stop.filled_quantity ?? 0);
    const requiredStopQty = stopFilledQty + filledQty;
    const brokerQty = Number(existingBracket.stop.qty ?? existingBracket.stop.quantity ?? 0);
    if (brokerStopTrigger < stop.trigger || brokerQty !== requiredStopQty) {
      await sahiOrders.modifyOrder(existingStopId, { order_type: 'SL-LMT', qty: requiredStopQty, price: stop.limit, trigger_price: stop.trigger });
    }
  } else {
    const response = await sahiOrders.placeOrder({ exchange_segment: plan.market === 'NIFTY' ? 'NFO' : 'MCX', symbol: plan.entryOrderSymbol, txn_type: 'S', qty: filledQty, order_type: 'SL-LMT', product: String(process.env.SAHI_ORDER_PRODUCT || 'I').toUpperCase(), validity: 'DAY', price: stop.limit, trigger_price: stop.trigger });
    const ids = Array.isArray(response?.order_ids) ? response.order_ids.map(String) : response?.order_id ? [String(response.order_id)] : [];
    if (ids.length !== 1) { await persist(plan, { state: 'PROTECTION_FAILED', message: 'Entry filled, but SAHI did not return exactly one protective stop ID. Check the position in SAHI immediately.' }); throw new Error('Entry filled but SAHI did not return a protective stop order ID. Check SAHI immediately.'); }
    stopOrderId = ids[0];
  }
  const confirmedOrders = extractOrders(await sahiOrders.orders());
  const confirmedStop = confirmedOrders?.find(item => String(item.order_id) === stopOrderId);
  const confirmedStopFilledQty = Number(confirmedStop?.filled_qty ?? confirmedStop?.filled_quantity ?? 0);
  if (!confirmedStop || !isActive(confirmedStop) || Number(confirmedStop.trigger_price ?? confirmedStop.triggerPrice) < stop.trigger || Number(confirmedStop.qty ?? confirmedStop.quantity ?? 0) !== confirmedStopFilledQty + filledQty) { await persist(plan, { state: 'PROTECTION_FAILED', message: `Entry filled, but SAHI did not confirm protective stop ${stopOrderId} active for the remaining ${filledQty} units at or above the required trigger. Check SAHI immediately.` }); throw new Error('SAHI did not confirm the protective stop and quantity after synchronization.'); }
  let targetOrderId = existingBracket.target?.order_id == null ? null : String(existingBracket.target.order_id);
  if (targetOrderId && finalTargetPaise) {
    const targetFilledQty = Number(existingBracket.target.filled_qty ?? existingBracket.target.filled_quantity ?? 0);
    const requiredTargetQty = targetFilledQty + filledQty;
    const targetQty = Number(existingBracket.target.qty ?? existingBracket.target.quantity ?? 0);
    const requiredTargetPrice = targetLimitPaise(finalTargetPaise, plan.config.tickSizePaise);
    const targetPrice = Number(existingBracket.target.price || 0);
    if (targetQty !== requiredTargetQty || targetPrice !== requiredTargetPrice) {
      await sahiOrders.modifyOrder(targetOrderId, { qty: requiredTargetQty, price: requiredTargetPrice });
    }
    const targetSnapshot = extractOrders(await sahiOrders.orders());
    const confirmedTarget = targetSnapshot?.find(item => String(item.order_id) === targetOrderId);
    const confirmedTargetFilledQty = Number(confirmedTarget?.filled_qty ?? confirmedTarget?.filled_quantity ?? 0);
    if (!confirmedTarget || !isActive(confirmedTarget) || Number(confirmedTarget.qty ?? confirmedTarget.quantity ?? 0) !== confirmedTargetFilledQty + filledQty || Number(confirmedTarget.price || 0) !== requiredTargetPrice) {
      await persist(plan, { state: 'TARGET_RECONCILE_REQUIRED', stopOrderId, filledQty, fillPricePaise: avgPaise, activeStopPaise: stop.trigger, effectiveTargetsPaise, targetHits: 0, message: `Protective stop ${stopOrderId} is active, but SAHI did not confirm existing target ${targetOrderId} for ${filledQty} units.` });
      throw new Error('Protective stop is active, but the existing target order could not be synchronized. Reconcile SAHI.');
    }
  } else if (targetOrderId) {
    await cancelAndVerify(targetOrderId);
    targetOrderId = null;
  } else if (finalTargetPaise) {
    try {
      const target = await sahiOrders.placeOrder({ exchange_segment: plan.market === 'NIFTY' ? 'NFO' : 'MCX', symbol: plan.entryOrderSymbol, txn_type: 'S', qty: filledQty, order_type: 'LMT', product: String(process.env.SAHI_ORDER_PRODUCT || 'I').toUpperCase(), validity: 'DAY', price: targetLimitPaise(finalTargetPaise, plan.config.tickSizePaise) });
      const targetIds = Array.isArray(target?.order_ids) ? target.order_ids.map(String) : target?.order_id ? [String(target.order_id)] : [];
      if (targetIds.length !== 1) throw new Error('SAHI did not return exactly one target order ID; reconcile the order book before retrying.');
      const confirmedOrders = extractOrders(await sahiOrders.orders());
      const confirmedTarget = confirmedOrders?.find(item => String(item.order_id) === targetIds[0]);
      if (!confirmedTarget || !isActive(confirmedTarget)) throw new Error(`SAHI did not confirm target order ${targetIds[0]} active.`);
      targetOrderId = targetIds[0];
    } catch (error) {
      await persist(plan, { state: 'TARGET_RECONCILE_REQUIRED', stopOrderId, filledQty, fillPricePaise: avgPaise, activeStopPaise: stop.trigger, effectiveTargetsPaise, targetHits: 0, nextTargetPaise: effectiveTargetsPaise[0] || null, entryOrderId: null, message: `Protective stop ${stopOrderId} is active, but the T7 take-profit order needs SAHI reconciliation: ${error.message}` });
      throw new Error(`Position is protected by SAHI stop ${stopOrderId}, but target placement is uncertain. Check SAHI before any retry. ${error.message}`);
    }
  }
  await persist(plan, { state: 'POSITION_PROTECTED', protectedAt: Date.now(), stopOrderId, targetOrderId, filledQty, fillPricePaise: avgPaise, activeStopPaise: stop.trigger, effectiveTargetsPaise, targetHits: 0, highWatermarkPaise: avgPaise, nextTargetPaise: effectiveTargetsPaise[0] || null, entryOrderId: null, entryIsReentry: false, syncedFromBroker: Boolean(existingBracket.imported), message: `${existingBracket.imported ? `Synced existing SAHI position (${filledQty} units at ₹${paiseToRupees(avgPaise).toFixed(2)})` : `Entry fill confirmed (${filledQty} units at ₹${paiseToRupees(avgPaise).toFixed(2)})`}; protective SL-LMT ${stopOrderId} confirmed at ₹${paiseToRupees(stop.trigger).toFixed(2)}.${targetOrderId ? ` SAHI target ${targetOrderId} is active; remaining strategy targets trail the stop.` : ' No configured target remains above the fill; protective stop remains active.'}` });
}

async function syncSelectedBrokerPosition(plan, snapshot, quotes, timestamp, force = false, candleRows = null) {
  if (plan.entryOrderId) {
    if (force) {
      await persist(plan, { state: 'BROKER_RECONCILIATION_REQUIRED', message: 'A SAHI entry order is still pending. Sync will not adopt or modify a position until that entry is reconciled.' });
      return 'blocked';
    }
    return 'none';
  }
  if (plan.entrySide && !force) return 'none';
  const contracts = new Map([[String(plan.contract.CE.symbol).toUpperCase(), 'CE'], [String(plan.contract.PE.symbol).toUpperCase(), 'PE']]);
  const openPositions = snapshot.positions.filter(row => {
    const symbol = String(row.symbol || row.trading_symbol || '').toUpperCase();
    return contracts.has(symbol) && Math.abs(Number(row.net_qty ?? row.quantity ?? row.qty ?? 0)) > 0;
  });
  if (!openPositions.length) return 'none';
  if (openPositions.length !== 1) {
    await persist(plan, { state: 'BROKER_RECONCILIATION_REQUIRED', message: 'SAHI shows open positions in both legs of the selected contract. No bracket orders were changed; reconcile the two positions before syncing.' });
    return 'blocked';
  }
  const position = openPositions[0];
  const symbol = String(position.symbol || position.trading_symbol || '').toUpperCase();
  const side = contracts.get(symbol);
  const quantity = Number(position.net_qty ?? position.quantity ?? position.qty ?? 0);
  if (plan.entrySide && plan.entrySide !== side) {
    await persist(plan, { state: 'BROKER_RECONCILIATION_REQUIRED', message: `SAHI position is ${side}, while the tracked live plan is ${plan.entrySide}. No orders were changed; reconcile the contract position first.` });
    return 'blocked';
  }
  const matchingBuys = snapshot.orders.filter(row => String(row.symbol || row.trading_symbol || '').toUpperCase() === symbol
    && String(row.txn_type || row.transaction_type || '').toUpperCase() === 'B'
    && Number(row.filled_qty ?? row.filled_quantity ?? row.filledQty ?? 0) > 0)
    .sort((a, b) => Number(b.last_modified_at || b.updated_at || b.created_at || 0) - Number(a.last_modified_at || a.updated_at || a.created_at || 0));
  const matchingBuy = matchingBuys[0];
  const fillPricePaise = Number(position.net_avg_price ?? position.average_price ?? position.avg_price ?? matchingBuy?.average_price ?? matchingBuy?.avg_price ?? matchingBuy?.price ?? 0);
  if (!side || quantity < 1 || !Number.isSafeInteger(fillPricePaise) || fillPricePaise <= 0) {
    await persist(plan, { state: 'BROKER_RECONCILIATION_REQUIRED', message: 'SAHI shows an open selected-contract position, but its side, positive quantity or average fill price could not be confirmed. No broker orders were changed.' });
    return 'blocked';
  }
  const activeSells = snapshot.orders.filter(row => String(row.symbol || row.trading_symbol || '').toUpperCase() === symbol
    && String(row.txn_type || row.transaction_type || '').toUpperCase() === 'S' && isActive(row));
  const orderType = row => String(row.order_type || row.type || '').toUpperCase().replaceAll('-', '').replaceAll('_', '').replaceAll(' ', '');
  const stops = activeSells.filter(row => orderType(row).startsWith('SL'));
  const limitSells = activeSells.filter(row => ['LMT', 'LIMIT'].includes(orderType(row)));
  const unclassifiedSells = activeSells.filter(row => !stops.includes(row) && !limitSells.includes(row));
  const trackedStop = stops.find(row => String(row.order_id) === String(plan.stopOrderId));
  const trackedTarget = limitSells.find(row => String(row.order_id) === String(plan.targetOrderId));
  const candidateStops = trackedStop ? [trackedStop] : stops;
  const candidateTargets = trackedTarget ? [trackedTarget] : limitSells;
  if (stops.length > 1 || limitSells.length > 1 || candidateStops.length > 1 || candidateTargets.length > 1 || unclassifiedSells.length) {
    const describe = row => {
      const type = row.order_type || row.type || 'UNKNOWN';
      const status = row.status || row.order_status || 'UNKNOWN';
      const id = row.order_id ?? row.id ?? 'no id';
      const qty = Number(row.qty ?? row.quantity ?? 0);
      const filled = Number(row.filled_qty ?? row.filled_quantity ?? row.filledQty ?? 0);
      const price = Number(row.price || 0);
      const trigger = Number(row.trigger_price || row.triggerPrice || 0);
      return `#${id} ${type}/${status} ${filled}/${qty} filled${price ? ` price ₹${paiseToRupees(price).toFixed(2)}` : ''}${trigger ? ` trigger ₹${paiseToRupees(trigger).toFixed(2)}` : ''}`;
    };
    const conflictOrders = activeSells.map(row => ({
      orderId: String(row.order_id ?? row.id ?? ''),
      symbol,
      orderType: String(row.order_type || row.type || 'UNKNOWN'),
      status: String(row.status || row.order_status || 'UNKNOWN'),
      quantity: Number(row.qty ?? row.quantity ?? 0),
      filledQuantity: Number(row.filled_qty ?? row.filled_quantity ?? row.filledQty ?? 0),
      pricePaise: Number(row.price || 0),
      triggerPricePaise: Number(row.trigger_price || row.triggerPrice || 0)
    }));
    const reason = 'There are multiple active stops, targets or unclassified sell orders.';
    await persist(plan, {
      state: 'BROKER_RECONCILIATION_REQUIRED',
      message: `SAHI sync paused: ${reason} No broker orders were changed. Active sells: ${activeSells.map(describe).join('; ') || 'none'}. Cancel or resolve the unintended broker order(s), then click Sync SAHI orders again.`,
      syncConflictOrders: conflictOrders
    });
    return 'blocked';
  }
  plan.syncConflictOrders = [];
  plan.entrySide = side;
  plan.breakSide = side === 'CE' ? 'PE' : 'CE';
  plan.entryOrderSymbol = symbol;
  plan.entryOrderId = null;
  plan.entryHistory = plan.latestStrategyHistory ? { CE: plan.latestStrategyHistory.CE.slice(-15), PE: plan.latestStrategyHistory.PE.slice(-15) } : { CE: [], PE: [] };
  plan.signalTimestamp = timestamp;
  plan.signalKey = `SAHI_SYNC:${symbol}:${timestamp}`;
  plan.lastSignalKey = plan.signalKey;
  plan.brokerEntryOrderIds = matchingBuys.map(row => row.order_id).filter(id => id != null).map(String);
  const quote = quoteFor(quotes, plan.contract[side].id);
  const currentLtpPaise = quoteLtpPaise(quote);
  const trailRows = candleRows?.[side] || [];
  plan.trailDistancePaise = candleTrailDistance(trailRows, plan.config.tickSizePaise, effectiveTargetsFor(plan, fillPricePaise));
  await persist(plan, { state: 'BROKER_POSITION_SYNC', message: `SAHI reports an existing ${side} position (${quantity} units). Reading its active stop/target and syncing protection to the strategy.` });
  try {
    await protectFilled(plan, { filled_qty: quantity, quantity, average_price: fillPricePaise }, { stop: candidateStops[0] || null, target: candidateTargets[0] || null, imported: true }, position);
  } catch (error) {
    if (!['PROTECTION_FAILED', 'TARGET_RECONCILE_REQUIRED'].includes(plan.state)) {
      await persist(plan, { state: 'PROTECTION_FAILED', message: `SAHI position sync could not confirm protective coverage: ${error.message}. Check the open position and active stop in SAHI immediately.` });
    }
    throw error;
  }
  const targets = plan.effectiveTargetsPaise || effectiveTargetsFor(plan, fillPricePaise);
  if (Number.isSafeInteger(currentLtpPaise) && currentLtpPaise > 0) {
    await trailStopOnLiveTick(plan, { instrument_id: plan.contract[side].id, last_trade_price: currentLtpPaise, receivedAt: timestamp });
  }
  await persist(plan, { nextTargetPaise: targets[Number(plan.targetHits || 0)] || targets.at(-1) || null, message: `Synced existing SAHI ${side} position (${quantity} units at ₹${paiseToRupees(fillPricePaise).toFixed(2)}). Protective stop ${plan.stopOrderId} and strategy T7 target ${plan.targetOrderId || 'not available above fill'} are reconciled; live tick trailing is active.` });
  return 'adopted';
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
  for (const siblingId of [plan.targetOrderId, plan.stopOrderId].filter(Boolean)) {
    const sibling = snapshot.orders.find(row => String(row.order_id) === String(siblingId));
    if (sibling && isActive(sibling)) await cancelAndVerify(siblingId);
  }
  const refreshed = await getBrokerSnapshot();
  const remaining = positionFor(refreshed.positions,plan.entryOrderSymbol);
  const siblings = [plan.stopOrderId,plan.targetOrderId].filter(Boolean);
  if (remaining?.qty !== qty || siblings.some(id=> {
    const row = refreshed.orders.find(o=>String(o.order_id)===String(id));
    return !row || isActive(row) || isFilled(row);
  })) {
    await persist(plan,{state:'RECONCILE_REQUIRED',message:'Position or exit orders changed during cancellation. Verify protection in SAHI immediately.'});
    return;
  }
  await persist(plan, { state: 'EXIT_SUBMISSION_PENDING', exitReason: reason, message: `${reason}; preparing an immediate SAHI exit. No duplicate exit will be sent if the response is uncertain.` });
  const response = await sahiOrders.placeOrder({ exchange_segment: plan.market === 'NIFTY' ? 'NFO' : 'MCX', symbol: plan.entryOrderSymbol, txn_type: 'S', qty, order_type: 'LMT', product: String(process.env.SAHI_ORDER_PRODUCT || 'I').toUpperCase(), validity: 'IOC', price: limit });
  const ids = Array.isArray(response?.order_ids) ? response.order_ids.map(String) : response?.order_id ? [String(response.order_id)] : [];
  if (!ids.length) throw new Error('Exit order was not confirmed by SAHI. Reconcile the broker book and open position immediately.');
  await persist(plan, { state: 'EXIT_PENDING', exitOrderId: ids[0], exitReason: reason, message: `${reason}; SAHI IOC limit exit submitted at ₹${paiseToRupees(limit).toFixed(2)} after cancelling the stop and target siblings.` });
}

function effectiveTargetsFor(plan, entryPricePaise = Number(plan.fillPricePaise || plan.triggerPaise)) {
  const configured = plan.config.legs?.[plan.entrySide]?.targetsPaise || plan.config.targetsPaise || [];
  return configured.map(Number).filter(value => Number.isSafeInteger(value) && value > entryPricePaise);
}

async function trailStopOnLiveTick(plan, tick) {
  if (plan.state !== 'POSITION_PROTECTED' || String(tick.instrument_id) !== String(plan.contract[plan.entrySide]?.id)) return;
  const ltp = quoteLtpPaise(tick);
  if (!Number.isSafeInteger(ltp) || ltp <= 0) return;
  const targets = Array.isArray(plan.effectiveTargetsPaise) ? plan.effectiveTargetsPaise : effectiveTargetsFor(plan);
  const milestones = targets.slice(0, -1);
  const previousHighWatermarkPaise = Number(plan.highWatermarkPaise || plan.fillPricePaise);
  const highWatermarkPaise = Math.max(previousHighWatermarkPaise, ltp);
  const targetHits = Math.max(Number(plan.targetHits || 0), milestones.filter(value => highWatermarkPaise >= value).length);
  let nextStop = Number(plan.activeStopPaise || plan.plannedStopPaise);
  if (targetHits === 1) nextStop = Math.max(nextStop, Math.round(Number(plan.fillPricePaise) + (milestones[0] - Number(plan.fillPricePaise)) * Number(plan.config.firstTargetProtectPct ?? 25) / 100));
  else if (targetHits > 1) nextStop = Math.max(nextStop, milestones[targetHits - 2]);
  const trailDistance = Number(plan.trailDistancePaise || candleTrailDistance([], plan.config.tickSizePaise, targets));
  nextStop = Math.max(nextStop, highWatermarkPaise - trailDistance);
  if (plan.config.exitMode === 'managed') {
    const decision = managedExit.brokerDecision(plan,ltp,highWatermarkPaise,plan.filledQty,Date.now());
    nextStop = decision.action==='AMEND' ? decision.stop : plan.activeStopPaise;
  }
  const finalTargetPaise = Number(targets.at(-1) || 0);
  if (finalTargetPaise > Number(plan.fillPricePaise || 0)) nextStop = Math.min(nextStop, finalTargetPaise - Number(plan.config.tickSizePaise));
  const snapped = Math.ceil(nextStop / Number(plan.config.tickSizePaise)) * Number(plan.config.tickSizePaise);
  const higherStop = snapped > Number(plan.activeStopPaise || 0);
  const canModify = Date.now() - Number(plan.lastStopModifyAt || 0) >= 1000;
  if (higherStop && canModify && plan.stopOrderId) {
    const prices = stopPrices(snapped, plan.config.tickSizePaise);
    await persist(plan, { state: 'STOP_MODIFICATION_PENDING', pendingStopPaise: prices.trigger, targetHits, highWatermarkPaise, message: `Live tick trail is advancing the SAHI stop to ₹${paiseToRupees(prices.trigger).toFixed(2)}.` });
    await sahiOrders.modifyOrder(plan.stopOrderId, { order_type: 'SL-LMT', price: prices.limit, trigger_price: prices.trigger });
    const confirmedOrders = extractOrders(await sahiOrders.orders());
    const confirmedStop = confirmedOrders?.find(item => String(item.order_id) === String(plan.stopOrderId));
    if (!confirmedStop || !isActive(confirmedStop) || Number(confirmedStop.trigger_price ?? confirmedStop.triggerPrice) !== prices.trigger) throw new Error('SAHI did not confirm the tick-trailed protective stop.');
    await persist(plan, { state: 'POSITION_PROTECTED', pendingStopPaise: null, targetHits, highWatermarkPaise, activeStopPaise: prices.trigger, lastStopModifyAt: Date.now(), nextTargetPaise: targets[targetHits] || targets.at(-1) || null, message: `Live tick trail: high ₹${paiseToRupees(highWatermarkPaise).toFixed(2)}, stop ₹${paiseToRupees(prices.trigger).toFixed(2)}; final target remains ₹${paiseToRupees(targets.at(-1) || 0).toFixed(2)}.` });
    return;
  }
  plan.highWatermarkPaise = highWatermarkPaise;
  const targetChanged = targetHits !== Number(plan.targetHits || 0);
  const statePersistDue = Date.now() - Number(plan.lastTrailStatePersistAt || 0) >= 1000;
  if (targetChanged || (highWatermarkPaise > previousHighWatermarkPaise && statePersistDue)) {
    const now = Date.now();
    await persist(plan, { state: 'POSITION_PROTECTED', targetHits, highWatermarkPaise, lastTrailStatePersistAt: now, nextTargetPaise: targets[targetHits] || targets.at(-1) || null, message: targetChanged
      ? `Live tick reached milestone ${targetHits}; protective stop ₹${paiseToRupees(Number(plan.activeStopPaise || 0)).toFixed(2)}, final target remains ₹${paiseToRupees(targets.at(-1) || 0).toFixed(2)}.`
      : `Live tick high watermark ₹${paiseToRupees(highWatermarkPaise).toFixed(2)}; stop ₹${paiseToRupees(Number(plan.activeStopPaise || 0)).toFixed(2)} is trailing by ₹${paiseToRupees(trailDistance).toFixed(2)}.` });
  }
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
  if (plan.config.exitMode === 'managed') {
    const risk = strategyEngine.createSession(plan.config).risk;
    plan.config.dailyLossSoFarInr = Math.max(risk.dailyLossSoFarInr,managedExit.dayLoss(snapshot.orders,risk));
  }
  const complete = rows => (rows.candles || []).filter(row => Array.isArray(row) && Number(row[0]) + 300000 <= now);
  const ceRows = complete(ce); const peRows = complete(pe);
  if (!ceRows.length || !peRows.length) { await persist(plan, { state: 'WAITING_FOR_CANDLES', message: 'Waiting for completed paired SAHI 5-minute candles.' }); return; }
  if (plan.entrySide) {
    const entryRows = plan.entrySide === 'CE' ? ceRows : peRows;
    const targets = plan.effectiveTargetsPaise || effectiveTargetsFor(plan);
    const distance = candleTrailDistance(entryRows, plan.config.tickSizePaise, targets);
    if (distance !== Number(plan.trailDistancePaise || 0)) await persist(plan, { trailDistancePaise: distance });
  }
  const result = runBacktest({ date: plan.date, config: plan.config.exitMode === 'managed' ? { ...plan.config, dailyLossSoFarInr: 0 } : plan.config, ceCandles: ceRows, peCandles: peRows, source: 'SAHI_LIVE', includeRuntime: true });
  plan.latestStrategyHistory = result.runtime?.history || plan.latestStrategyHistory;
  const events = result.events || [];
  const recentSignal = latestUnresolvedSignal(events, now);
  const syncResult = await syncSelectedBrokerPosition(plan, snapshot, quotes, now);
  if (syncResult === 'blocked') return;
  const currentPosition = positionFor(snapshot.positions, plan.entryOrderSymbol || (plan.entrySide ? plan.contract[plan.entrySide].symbol : ''));
  const currentSlot = Math.floor(now / 300000) * 300000;
  const partialCe = partialCandle(ce, quoteFor(quotes, ids[0]), currentSlot);
  const partialPe = partialCandle(pe, quoteFor(quotes, ids[1]), currentSlot);
  plan.fastReentryContext = result.runtime && partialCe && partialPe ? { runtime: result.runtime, bars: { CE: partialCe, PE: partialPe }, quotes, slot: currentSlot, refreshedAt: Date.now() } : null;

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
    const reentryCutoff = Boolean(plan.entryIsReentry) && strategyEngine.isReentryCutoffReached(plan.market, now);
    const partialFill = Number(order?.filled_qty ?? order?.filled_quantity ?? order?.filledQty ?? 0);
    if (order && partialFill > 0) {
      if (isActive(order)) await cancelAndVerify(plan.entryOrderId);
      await protectFilled(plan, order, {}, positionFor(snapshot.positions, plan.entryOrderSymbol));
      return;
    }
    if ((cancellation || quoteInvalidated || entryLegAtOrBelowLow || reentryCutoff) && order && isActive(order)) {
      await cancelAndVerify(plan.entryOrderId);
      const reason = entryLegAtOrBelowLow
        ? 'Entry contract touched or fell below its configured Low; pending SAHI entry cancellation submitted immediately.'
        : reentryCutoff
          ? 'Unfilled NIFTY re-entry was cancelled at the 3:15 pm IST cutoff.'
        : quoteInvalidated
          ? 'Break leg reclaimed its configured Low; pending SAHI entry cancellation submitted immediately.'
          : `${cancellation.type}: pending SAHI entry cancellation submitted.`;
      await persist(plan, { state: reentryCutoff ? 'REENTRY_CUTOFF' : 'SIGNAL_CANCELLED', entryOrderId: null, entryIsReentry: false, message: reason });
      return;
    }
    if (order && (isFilled(order) || partialFill > 0)) {
      if (partialFill > 0 && isActive(order)) await cancelAndVerify(plan.entryOrderId);
      await protectFilled(plan, order, {}, positionFor(snapshot.positions, plan.entryOrderSymbol)); return;
    }
    if (order && !isActive(order)) { await persist(plan, { state: 'ENTRY_ORDER_CLOSED', entryOrderId: null, message: `SAHI entry order is ${normStatus(order)}; scanning for a fresh shared-engine signal.` }); return; }
    if (!order) throw new Error('Submitted entry order is missing from SAHI order book; automatic retries are disabled until reconciliation.');
    await persist(plan, { state: 'ENTRY_ORDER_PENDING', message: `SAHI entry order ${plan.entryOrderId} is ${normStatus(order) || 'pending'}.` });
    return;
  }

  if (plan.state === 'STOP_MODIFICATION_PENDING') {
    const stopOrder = snapshot.orders.find(row => String(row.order_id) === String(plan.stopOrderId));
    const brokerTriggerPaise = Number(stopOrder?.trigger_price ?? stopOrder?.triggerPrice ?? 0);
    if (!stopOrder || !isActive(stopOrder)) {
      await persist(plan, { state: 'RECONCILE_REQUIRED', message: `SAHI did not show protective stop ${plan.stopOrderId} active while a trailing update was pending. Check the open position and broker orders immediately.` });
      return;
    }
    const requestedTriggerPaise = Number(plan.pendingStopPaise || 0);
    if (brokerTriggerPaise >= requestedTriggerPaise && requestedTriggerPaise > 0) {
      await persist(plan, { state: 'POSITION_PROTECTED', pendingStopPaise: null, activeStopPaise: brokerTriggerPaise, lastStopModifyAt: Date.now(), message: `SAHI order book confirmed the trailed protective stop at ₹${paiseToRupees(brokerTriggerPaise).toFixed(2)}.` });
      return;
    }
    if (!(requestedTriggerPaise > 0)) {
      await persist(plan, { state: 'RECONCILE_REQUIRED', message: 'A stop update was pending without a valid requested trigger. Check SAHI and reconcile the protective stop before continuing.' });
      return;
    }
    const prices = stopPrices(requestedTriggerPaise, plan.config.tickSizePaise);
    await sahiOrders.modifyOrder(plan.stopOrderId, { order_type: 'SL-LMT', price: prices.limit, trigger_price: prices.trigger });
    const confirmedOrders = extractOrders(await sahiOrders.orders());
    const confirmedStop = confirmedOrders?.find(item => String(item.order_id) === String(plan.stopOrderId));
    const confirmedTriggerPaise = Number(confirmedStop?.trigger_price ?? confirmedStop?.triggerPrice ?? 0);
    if (!confirmedStop || !isActive(confirmedStop) || confirmedTriggerPaise < prices.trigger) throw new Error('SAHI did not confirm the pending trailing-stop update.');
    await persist(plan, { state: 'POSITION_PROTECTED', pendingStopPaise: null, activeStopPaise: confirmedTriggerPaise, lastStopModifyAt: Date.now(), message: `Recovered pending trail; SAHI confirmed the protective stop at ₹${paiseToRupees(confirmedTriggerPaise).toFixed(2)}.` });
    return;
  }

  if (['ENTRY_SUBMISSION_PENDING', 'PROTECTION_SUBMISSION_PENDING', 'PROTECTION_FAILED', 'TARGET_RECONCILE_REQUIRED', 'EXIT_SUBMISSION_PENDING', 'RECONCILE_REQUIRED'].includes(plan.state)) return;

  if (plan.state === 'POSITION_PROTECTED' || plan.state === 'EXIT_PENDING' || plan.state === 'BRACKET_FILL_RECONCILING') {
    if (!currentPosition || currentPosition.qty === 0) {
      if (plan.exitOrderId) {
        const pendingExit = snapshot.orders.find(row => String(row.order_id) === String(plan.exitOrderId));
        if (pendingExit && isActive(pendingExit)) await cancelAndVerify(plan.exitOrderId);
      }
      if (plan.stopOrderId) {
        const protective = snapshot.orders.find(row => String(row.order_id) === String(plan.stopOrderId));
        if (protective && isActive(protective)) await cancelAndVerify(plan.stopOrderId);
      }
      if (plan.targetOrderId) {
        const target = snapshot.orders.find(row => String(row.order_id) === String(plan.targetOrderId));
        if (target && isActive(target)) await cancelAndVerify(plan.targetOrderId);
      }
      await persist(plan, { state: 'POSITION_CLOSED', stopOrderId: null, targetOrderId: null, exitOrderId: null, entryOrderSymbol: null, syncedFromBroker: false, message: 'SAHI reports no open position; any remaining bracket order was cancelled and the shared-engine re-entry scan continues.' });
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
    const stopOrder = snapshot.orders.find(row => String(row.order_id) === String(plan.stopOrderId));
    const targetOrder = snapshot.orders.find(row => String(row.order_id) === String(plan.targetOrderId));
    const stopFilled = stopOrder && isFilled(stopOrder);
    const targetFilled = targetOrder && isFilled(targetOrder);
    if (stopFilled || targetFilled) {
      const siblingId = stopFilled ? plan.targetOrderId : plan.stopOrderId;
      const sibling = siblingId && snapshot.orders.find(row => String(row.order_id) === String(siblingId));
      if (sibling && isActive(sibling)) await cancelAndVerify(siblingId);
      await persist(plan, { state: 'RECONCILE_REQUIRED', message: `${stopFilled ? 'Protective stop' : 'T7 take-profit'} reports filled while SAHI still reports ${Math.abs(currentPosition.qty)} open unit(s). The OCO sibling was cancelled; reconcile the remaining position before the app resumes.` });
      return;
    }
    for (const [kind, order, id] of [['stop', stopOrder, plan.stopOrderId], ['target', targetOrder, plan.targetOrderId]]) {
      if (!order || !isActive(order)) continue;
      const filled = Number(order.filled_qty ?? order.filled_quantity ?? order.filledQty ?? 0);
      const expectedQty = filled + Math.abs(currentPosition.qty);
      const orderQty = Number(order.qty ?? order.quantity ?? 0);
      if (expectedQty > 0 && orderQty !== expectedQty) {
        await sahiOrders.modifyOrder(id, { qty: expectedQty });
        const confirmedOrders = extractOrders(await sahiOrders.orders());
        const confirmed = confirmedOrders?.find(row => String(row.order_id) === String(id));
        if (!confirmed || !isActive(confirmed) || Number(confirmed.qty ?? confirmed.quantity ?? 0) !== expectedQty) throw new Error(`SAHI did not confirm the ${kind} bracket quantity adjustment.`);
      }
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
    const managed = plan.config.exitMode === 'managed';
    let recommendation;
    if (managed) {
      const bid = Number(entryQuote?.best_buys?.[0]?.price || 0);
      if (!(bid>0 && entryLtp>0 && currentPosition.qty>0 && plan.state==='POSITION_PROTECTED')) return;
      const peak = Math.max(plan.highWatermarkPaise || plan.fillPricePaise,entryLtp);
      plan.highWatermarkPaise = peak;
      recommendation = managedExit.brokerDecision(plan,bid,peak,currentPosition.qty,now);
      if (recommendation.action==='EXIT') {
        if (bid<=plan.activeStopPaise) return; // broker stop owns this crossing
        await closePosition(plan,currentPosition,entryQuote,recommendation.reason,snapshot);
        return;
      }
    }
    const entryEventIndex = managed ? -1 : events.findIndex(event => event.type === 'ENTRY' && event.side === side && event.timestamp >= Number(plan.signalTimestamp || 0));
    const engineExit = entryEventIndex >= 0 ? events.slice(entryEventIndex + 1).find(event => event.type === 'EXIT' && event.exitReason !== 'REPLAY_END' && event.timestamp >= events[entryEventIndex].timestamp) : null;
    if (engineExit && plan.state !== 'EXIT_PENDING') { await closePosition(plan, currentPosition, quoteFor(quotes, plan.contract[side].id), engineExit.exitReason || 'SHARED_STRATEGY_EXIT', snapshot); return; }
    const trailEvents = entryEventIndex >= 0 ? events.slice(entryEventIndex + 1).filter(event => event.type === 'TRAIL' && event.stopPaise > Number(plan.activeStopPaise || 0)) : [];
    const trail = managed ? (recommendation.action==='AMEND' ? {stopPaise:recommendation.stop} : null) : trailEvents.at(-1);
    if (trail && plan.stopOrderId) {
      const prices = stopPrices(trail.stopPaise, plan.config.tickSizePaise);
      await persist(plan, { state: 'STOP_MODIFICATION_PENDING', pendingStopPaise: prices.trigger, message: `Modifying the SAHI protective stop to ₹${paiseToRupees(prices.trigger).toFixed(2)}.` });
      await sahiOrders.modifyOrder(plan.stopOrderId, { order_type: 'SL-LMT', price: prices.limit, trigger_price: prices.trigger });
      const confirmedOrders = extractOrders(await sahiOrders.orders());
      const confirmedStop = confirmedOrders?.find(row => String(row.order_id) === String(plan.stopOrderId));
      if (!confirmedStop || !isActive(confirmedStop) || Number(confirmedStop.trigger_price ?? confirmedStop.triggerPrice) !== prices.trigger) throw new Error('SAHI did not confirm the trailed protective stop.');
      await persist(plan, { state: 'POSITION_PROTECTED', lastStopModifyAt: Date.now(), activeStopPaise: prices.trigger, message: `Shared strategy trailing stop advanced to ₹${paiseToRupees(prices.trigger).toFixed(2)}.` });
      return;
    }
    await persist(plan, { state: 'POSITION_PROTECTED', message: plan.syncedFromBroker ? `Synced SAHI position is covered by stop ${plan.stopOrderId}; shared-engine exit checks and live trailing are active.` : `Open ${side} position is covered by SAHI stop ${plan.stopOrderId}; shared-engine and opposite-leg exit checks active.` });
    return;
  }

  if (plan.state === 'WAITING_FOR_ENTRY_RETEST' && !recentSignal) {
    if (await tryFastReentry(plan)) return;
    await persist(plan, { state: 'SIGNAL_CANCELLED', signalKey: null, message: 'The shared strategy no longer has a valid pending setup. No entry order was submitted.' });
    return;
  }
  if (recentSignal?.isReentry && strategyEngine.isReentryCutoffReached(plan.market, now)) {
    await persist(plan, { state: 'REENTRY_CUTOFF', signalKey: keyFor(recentSignal), lastSignalKey: keyFor(recentSignal), message: 'NIFTY re-entry watch stopped at 3:15 pm IST. No re-entry order was submitted; open-position protection remains active.' });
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
  if ((!currentPosition || currentPosition.qty === 0) && !recentSignal && await tryFastReentry(plan)) return;
  await persist(plan, { state: recentSignal ? 'SIGNAL_ALREADY_HANDLED' : 'MONITORING', message: recentSignal ? 'Signal already handled; waiting for broker reconciliation or a new shared-engine setup.' : 'Armed and monitoring the current shared strategy for a fresh NIFTY/GOLDM setup.' });
}

function launch(plan) {
  if (activeLoops.has(plan.market)) return;
  let busy = false;
  let pollRequested = false;
  const queuedTicks = new Map();
  let run;
  const drain = () => {
    if (busy) return;
    const next = queuedTicks.entries().next();
    if (!next.done) {
      const [instrumentId, tick] = next.value;
      queuedTicks.delete(instrumentId);
      busy = true;
      trailStopOnLiveTick(plan, tick).then(() => tryFastReentry(plan, tick)).catch(error => {
        console.error(`${plan.market} live tick handler failed: ${error.message}`);
        const safeState = ['POSITION_PROTECTED', 'STOP_MODIFICATION_PENDING'].includes(plan.state) ? plan.state : 'EXECUTION_ERROR';
        persist(plan, { state: safeState, message: `${error.message} Tick-based stop update needs broker reconciliation.` }).catch(() => {});
      }).finally(() => { busy = false; drain(); });
      return;
    }
    if (pollRequested) { pollRequested = false; run(); }
  };
  run = async () => {
    if (busy) { pollRequested = true; return; }
    busy = true;
    try { await pollPlan(plan); }
    catch (error) {
      const uncertain = ['ENTRY_SUBMISSION_PENDING', 'PROTECTION_SUBMISSION_PENDING', 'PROTECTION_FAILED', 'TARGET_RECONCILE_REQUIRED', 'EXIT_SUBMISSION_PENDING', 'RECONCILE_REQUIRED', 'STOP_MODIFICATION_PENDING'].includes(plan.state);
      if (!uncertain) await persist(plan, { state: 'EXECUTION_ERROR', message: `${error.message} No broker write is pending; monitoring will retry the data check.` }).catch(() => {});
      console.error(`${plan.market} live executor ${uncertain ? 'requires broker reconciliation' : 'poll error'}: ${error.message}`);
    }
    finally { busy = false; drain(); }
  };
  const timer = setInterval(run, TICK_MS);
  timer.unref?.();
  const ids = [plan.contract.CE.id, plan.contract.PE.id];
  const unsubscribeTicks = liveStreams.subscribeTicks(ids, tick => {
    queuedTicks.set(String(tick.instrument_id), tick);
    drain();
  });
  const unsubscribeOrders = liveStreams.subscribeOrderUpdates(order => {
    const tracked = [plan.entryOrderId, plan.stopOrderId, plan.targetOrderId, plan.exitOrderId].filter(Boolean).map(String);
    if (!tracked.includes(String(order.order_id))) return;
    if (plan.state === 'POSITION_PROTECTED' && isFilled(order)) {
      const orderId = String(order.order_id);
      const siblingId = orderId === String(plan.stopOrderId) ? plan.targetOrderId : orderId === String(plan.targetOrderId) ? plan.stopOrderId : null;
      if (siblingId) {
        getBrokerSnapshot().then(({ orders }) => {
          const sibling = orders.find(item => String(item.order_id) === String(siblingId));
          return sibling && isActive(sibling) ? cancelAndVerify(siblingId) : undefined;
        }).catch(error => console.error(`${plan.market} OCO sibling cancellation requires reconciliation: ${error.message}`)).finally(run);
      } else run();
      return;
    }
    run();
  });
  activeLoops.set(plan.market, { timer, run, plan, unsubscribeTicks, unsubscribeOrders });
  run();
}

async function syncBrokerOrders(marketInput = 'NIFTY') {
  const market = String(marketInput || '').toUpperCase();
  if (market !== 'NIFTY') throw new Error('Broker position sync is available for the armed NIFTY execution plan. GoldM remains signal-only.');
  if (!liveArm.status(mongoStore.todayIST()).armed) throw Object.assign(new Error('Arm today’s NIFTY live plan before syncing or modifying SAHI orders.'), { status: 403 });
  if (!sahiOrders.status().writeEnabled) throw Object.assign(new Error('SAHI order-write access and the daily arm key must be active before the app can protect or trail an existing position.'), { status: 503 });
  const active = activeLoops.get(market);
  if (!active?.plan?.enabled) throw Object.assign(new Error('Start or arm the NIFTY live monitor for the selected contract before syncing SAHI orders.'), { status: 409 });
  const plan = active.plan;
  const now = Date.now();
  const from = Date.parse(`${plan.date}T00:00:00+05:30`);
  const ids = [plan.contract.CE.id, plan.contract.PE.id];
  const [ce, pe, quotes, snapshot] = await Promise.all([
    marketData.candles({ instrumentId: ids[0], size: '5m', from, to: now }),
    marketData.candles({ instrumentId: ids[1], size: '5m', from, to: now }),
    marketData.quotes(ids),
    getBrokerSnapshot()
  ]);
  if (plan.config.exitMode === 'managed') {
    const risk = strategyEngine.createSession(plan.config).risk;
    plan.config.dailyLossSoFarInr = Math.max(risk.dailyLossSoFarInr,managedExit.dayLoss(snapshot.orders,risk));
  }
  const complete = rows => (rows.candles || []).filter(row => Array.isArray(row) && Number(row[0]) + 300000 <= now);
  const ceRows = complete(ce);
  const peRows = complete(pe);
  if (ceRows.length && peRows.length) {
    const result = runBacktest({ date: plan.date, config: plan.config.exitMode === 'managed' ? { ...plan.config, dailyLossSoFarInr: 0 } : plan.config, ceCandles: ceRows, peCandles: peRows, source: 'SAHI_LIVE', includeRuntime: true });
    plan.latestStrategyHistory = result.runtime?.history || plan.latestStrategyHistory;
  }
  const result = await syncSelectedBrokerPosition(plan, snapshot, quotes, now, true, { CE: ceRows, PE: peRows });
  if (result === 'none') throw Object.assign(new Error('SAHI returned no open position for the selected NIFTY CE/PE contracts. Nothing was changed.'), { status: 404 });
  if (result === 'blocked') throw Object.assign(new Error(plan.message || 'SAHI orders need reconciliation before sync.'), { status: 409, details: { conflictOrders: plan.syncConflictOrders || [] } });
  return { market, state: plan.state, message: plan.message, entryOrderIds: plan.brokerEntryOrderIds || [], stopOrderId: plan.stopOrderId || null, targetOrderId: plan.targetOrderId || null, activeStopPaise: plan.activeStopPaise || null, filledQty: plan.filledQty || null };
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
  const plan = { market, date, enabled: true, config: { ...config, exitMode: 'managed' }, contract: { CE: { id: Number(contract.CE.id), symbol: String(contract.CE.symbol) }, PE: { id: Number(contract.PE.id), symbol: String(contract.PE.symbol) } }, state: 'ARMED', signalKey: null, lastSignalKey: null, entryOrderId: null, stopOrderId: null, entryOrderSymbol: null, createdAt: Date.now(), message: 'Live plan armed; monitoring the shared strategy.' };
  await mongoStore.saveLivePlan(plan);
  launch(plan);
  return { market, date, armed: true, state: plan.state, message: plan.message };
}

function resumeArmedPlans() {
  // Arms are deliberately process-local and must be entered again after restart.
  if (!liveArm.status(mongoStore.todayIST()).armed) return;
  mongoStore.activeLivePlans(mongoStore.todayIST()).then(plans => plans.filter(plan => plan.market === 'NIFTY').forEach(launch)).catch(error => console.error(`Could not restore armed live plans: ${error.message}`));
}
function status() { return [...activeLoops.values()].map(({ plan }) => ({ market: plan.market, date: plan.date, enabled: plan.enabled, state: plan.state, message: plan.message, updatedAt: plan.updatedAt || null, entryOrderId: plan.entryOrderId || null, stopOrderId: plan.stopOrderId || null, targetOrderId: plan.targetOrderId || null, nextTargetPaise: plan.nextTargetPaise || null, activeStopPaise: plan.activeStopPaise || null })); }
async function disarm() {
  const activePlans = [...activeLoops.values()].map(({ plan }) => plan);
  for (const { timer, unsubscribeTicks, unsubscribeOrders } of activeLoops.values()) {
    clearInterval(timer);
    unsubscribeTicks?.();
    unsubscribeOrders?.();
  }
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
        const protectedPosition = await protectFilled(plan, order, {}, positionFor(snapshot.positions, plan.entryOrderSymbol || order.symbol));
        if (protectedPosition === false) {
          await persist(plan, { enabled: false, state: 'DISARMED_RECONCILE', message: 'Entry fill was reported, but SAHI has not confirmed the open position quantity. No protective sell was sent; inspect the position and add/confirm protection in SAHI.' });
        } else {
          await persist(plan, { enabled: false, state: 'DISARMED_POSITION_PROTECTED', message: 'Disarmed as the entry filled; a protective SAHI stop and target were reconciled and left active.' });
        }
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

module.exports = { armMarket, resumeArmedPlans, status, disarm, syncBrokerOrders };
