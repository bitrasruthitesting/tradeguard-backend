'use strict';

const marketData = require('./sahiMarketData');
const sahiOrders = require('./sahiOrders');
const liveArm = require('./liveArm');
const mongoStore = require('./mongoStore');
const {
  normalizeConfig,
  normalizeBars,
  checkScalpLocks,
  evaluateScalpEntry,
  computeScalpStopPaise,
  evaluateScalpExit,
  runScalperBacktest,
} = require('./scalperEngine');
const { sellStopLimitPrice, sellExitLimitPrice } = require('./liveOrderPricing');

const POLL_MS = Math.max(3000, Number(process.env.SCALPER_POLL_MS || 4000));
const CANDLE_REFRESH_MS = 20_000;

let active = null; // current live scalper state object
let timer = null;
let polling = false;

const paise = (rs) => Math.round(Number(rs) * 100);
const toRs = (p) => Number(p || 0) / 100;
const normStatus = (o) => String(o?.status || o?.order_status || '').toUpperCase().replaceAll('_', '').replaceAll(' ', '');
const isActiveOrder = (o) => ['OPEN', 'OPENPARTIAL', 'PARTIAL', 'PARTIALFILLED', 'TRIGGERPENDING', 'TRIGGERWAIT', 'PENDING', 'CANCELPENDING', 'MODIFYPENDING'].includes(normStatus(o));
const isFilledOrder = (o) => ['COMPLETE', 'COMPLETED', 'FILLED', 'TRADED'].includes(normStatus(o)) || Number(o?.filled_qty ?? 0) >= Number(o?.qty ?? Infinity);
const extractOrders = (r) => Array.isArray(r) ? r : Array.isArray(r?.orders) ? r.orders : Array.isArray(r?.data?.orders) ? r.data.orders : [];
const extractPositions = (r) => Array.isArray(r) ? r : Array.isArray(r?.positions) ? r.positions : Array.isArray(r?.data?.positions) ? r.data.positions : [];
const quoteFor = (quotes, id) => {
  const key = String(id);
  for (const src of [quotes?.data, quotes?.quotes, quotes]) {
    if (Array.isArray(src)) {
      const m = src.find((x) => String(x?.instrument_id ?? x?.instrumentId ?? x?.id) === key);
      if (m) return m;
    } else if (src && typeof src === 'object' && src[key]) return src[key];
  }
  return null;
};
const ltpOf = (q) => Number(q?.last_trade_price ?? q?.last_price ?? q?.ltp ?? 0);
const spreadOf = (q) => {
  const bid = Number(q?.best_buys?.[0]?.price || 0);
  const ask = Number(q?.best_sells?.[0]?.price || 0);
  return bid > 0 && ask > bid ? ask - bid : null;
};

function logEvent(state, kind, message) {
  state.logs.unshift({ at: Date.now(), kind, message });
  if (state.logs.length > 60) state.logs.length = 60;
}

function orderProduct(fallback = process.env.SAHI_ORDER_PRODUCT || 'I') {
  const c = String(fallback || 'I').toUpperCase();
  return ['C', 'I', 'M', 'F'].includes(c) ? c : 'I';
}

async function confirmOrderState(orderId, checkFn) {
  const delays = process.env.NODE_TEST_CONTEXT ? [0, 10, 20] : [0, 250, 500, 900];
  let last = null;
  for (let i = 0; i < delays.length; i += 1) {
    if (delays[i] > 0) await new Promise((r) => setTimeout(r, delays[i]));
    try {
      const list = extractOrders(await sahiOrders.orders());
      const row = list.find((x) => String(x.order_id) === String(orderId)) || null;
      last = row;
      if (row && checkFn(row)) return { ok: true, order: row };
    } catch (err) {
      if (!(err?.status === 429 || /rate limit/i.test(String(err?.message || ''))) && i === delays.length - 1) {
        return { ok: false, order: last, error: err.message };
      }
    }
  }
  return { ok: false, order: last };
}

async function cancelSafe(orderId) {
  if (!orderId) return true;
  try { await sahiOrders.cancelOrder(orderId); } catch { /* verify below */ }
  const res = await confirmOrderState(orderId, (o) => !isActiveOrder(o));
  return res.ok;
}

async function modifyStopOrReplace(state, newStopPaise) {
  const pos = state.position;
  if (!pos || !pos.stopOrderId) return false;
  const tickRs = toRs(state.config.tickSizePaise || 5);
  const triggerRs = toRs(newStopPaise);
  const limitRs = sellStopLimitPrice({ price: triggerRs }, tickRs);
  const body = { price: paise(limitRs), trigger_price: paise(triggerRs) };
  try {
    await sahiOrders.modifyOrder(pos.stopOrderId, { order_type: 'SL-LMT', ...body });
  } catch (err) {
    if (!/not in a modifiable state/i.test(String(err?.message || ''))) throw err;
    try {
      await sahiOrders.modifyOrder(pos.stopOrderId, body);
    } catch (retryErr) {
      if (!/not in a modifiable state/i.test(String(retryErr?.message || ''))) throw retryErr;
      await cancelSafe(pos.stopOrderId);
      const placed = await sahiOrders.placeOrder({
        exchange_segment: 'NFO',
        symbol: pos.symbol,
        txn_type: 'S',
        qty: pos.qty,
        order_type: 'SL-LMT',
        product: pos.product || orderProduct(),
        validity: 'DAY',
        price: paise(limitRs),
        trigger_price: paise(triggerRs),
      });
      const id = Array.isArray(placed?.order_ids) ? String(placed.order_ids[0]) : placed?.order_id ? String(placed.order_id) : null;
      if (!id) throw new Error('Replacement scalper SL-LMT did not return an order ID.');
      pos.stopOrderId = id;
    }
  }
  const confirmed = await confirmOrderState(pos.stopOrderId, (o) => isActiveOrder(o) && Number(o.trigger_price ?? 0) >= paise(triggerRs));
  if (!confirmed.ok) throw new Error(`SAHI did not confirm trailed stop ${pos.stopOrderId}.`);
  pos.stopPaise = Number(confirmed.order.trigger_price ?? paise(triggerRs));
  pos.lastStopModifyAt = Date.now();
  return true;
}

async function closeLivePosition(state, exitReason, entryQuote) {
  const pos = state.position;
  if (!pos) return null;
  if (pos.stopOrderId) {
    await cancelSafe(pos.stopOrderId);
    pos.stopOrderId = null;
  }
  const tickRs = toRs(state.config.tickSizePaise || 5);
  const limitRs = sellExitLimitPrice(entryQuote, tickRs);
  const res = await sahiOrders.placeOrder({
    exchange_segment: 'NFO',
    symbol: pos.symbol,
    txn_type: 'S',
    qty: pos.qty,
    order_type: 'LMT',
    product: pos.product || orderProduct(),
    validity: 'DAY',
    price: paise(limitRs),
  });
  const exitId = Array.isArray(res?.order_ids) ? String(res.order_ids[0]) : res?.order_id ? String(res.order_id) : null;
  if (!exitId) throw new Error(`Failed to place IOC exit for ${pos.symbol}. Check SAHI immediately.`);
  const verified = await confirmOrderState(exitId, (o) => !isActiveOrder(o));
  const exitPx = Number(verified.order?.avg_price || verified.order?.average_price || paise(limitRs));
  recordClosedTrade(state, pos, exitPx, exitReason);
  return state.trades[0];
}

function recordClosedTrade(state, pos, exitPaise, exitReason) {
  const now = Date.now();
  const gross = ((exitPaise - pos.entryPaise) / 100) * pos.qty;
  const charges = state.config.roundTripChargesPerTradeInr;
  const net = gross - charges;
  state.dayGrossPnlInr = Number((state.dayGrossPnlInr + gross).toFixed(2));
  state.dayChargesInr = Number((state.dayChargesInr + charges).toFixed(2));
  state.dayNetPnlInr = Number((state.dayNetPnlInr + net).toFixed(2));
  state.dayPeakNetPnlInr = Math.max(state.dayPeakNetPnlInr, state.dayNetPnlInr);
  state.tradesCount += 1;
  if (net < 0) {
    state.consecutiveLosses += 1;
    const pauseMs = state.consecutiveLosses >= state.config.lossPauseAfter
      ? Math.max(state.config.lossCooldownSeconds * 1000, state.config.lossPauseMinutes * 60 * 1000)
      : state.config.lossCooldownSeconds * 1000;
    state.pausedUntil = now + pauseMs;
  } else {
    state.consecutiveLosses = 0;
    state.pausedUntil = now + state.config.winCooldownSeconds * 1000;
  }
  state.trades.unshift({
    index: state.tradesCount,
    side: pos.side,
    symbol: pos.symbol,
    triggerType: pos.triggerType,
    entryTime: pos.openedAt,
    exitTime: now,
    holdSeconds: Math.round((now - pos.openedAt) / 1000),
    qty: pos.qty,
    entryPrice: Number(toRs(pos.entryPaise).toFixed(2)),
    peakPrice: Number(toRs(pos.highWatermarkPaise).toFixed(2)),
    exitPrice: Number(toRs(exitPaise).toFixed(2)),
    points: Number(((exitPaise - pos.entryPaise) / 100).toFixed(2)),
    grossPnlInr: Number(gross.toFixed(2)),
    chargesInr: Number(charges.toFixed(2)),
    netPnlInr: Number(net.toFixed(2)),
    exitReason,
  });
  state.position = null;
  state.phase = 'WATCHING';
  logEvent(state, net >= 0 ? 'WIN' : 'LOSS', `${pos.side} closed (${exitReason}) @ ₹${toRs(exitPaise).toFixed(2)} · Net ${net >= 0 ? '+' : ''}₹${net.toFixed(0)}`);
}

async function openLivePosition(state, side, triggerType, quote) {
  const inst = state.contract[side];
  const ask = Number(quote?.best_sells?.[0]?.price || 0);
  const ltp = ltpOf(quote);
  const refPaise = ask > 0 ? ask : ltp;
  if (!(refPaise > 0)) throw new Error(`Invalid quote for ${inst.symbol}.`);
  const tickPaise = state.config.tickSizePaise || 5;
  const limitPaise = Math.ceil((refPaise + 50) / tickPaise) * tickPaise;
  const product = orderProduct();
  const buyRes = await sahiOrders.placeOrder({
    exchange_segment: 'NFO',
    symbol: inst.symbol,
    txn_type: 'B',
    qty: state.config.quantity,
    order_type: 'LMT',
    product,
    validity: 'DAY',
    price: limitPaise,
  });
  const buyId = Array.isArray(buyRes?.order_ids) ? String(buyRes.order_ids[0]) : buyRes?.order_id ? String(buyRes.order_id) : null;
  if (!buyId) throw new Error('Scalper BUY order did not return an order ID.');
  logEvent(state, 'ENTRY', `Sent LIVE BUY ${inst.symbol} x${state.config.quantity} @ ₹${toRs(limitPaise).toFixed(2)} (${triggerType})`);
  const filledCheck = await confirmOrderState(buyId, (o) => isFilledOrder(o) || !isActiveOrder(o));
  const filledQty = Number(filledCheck.order?.filled_qty ?? filledCheck.order?.filled_quantity ?? 0);
  if (filledQty <= 0) {
    if (isActiveOrder(filledCheck.order)) await cancelSafe(buyId);
    logEvent(state, 'SKIP', `BUY ${buyId} did not fill; cancelled cleanly.`);
    return;
  }
  const avgPaise = Number(filledCheck.order?.avg_price || filledCheck.order?.average_price || refPaise);
  const tickRs = toRs(tickPaise);
  const stopTriggerPaise = Math.floor((avgPaise - paise(state.config.stopLossPts)) / tickPaise) * tickPaise;
  const stopLimitPaise = paise(sellStopLimitPrice({ price: toRs(stopTriggerPaise) }, tickRs));
  const stopRes = await sahiOrders.placeOrder({
    exchange_segment: 'NFO',
    symbol: inst.symbol,
    txn_type: 'S',
    qty: filledQty,
    order_type: 'SL-LMT',
    product,
    validity: 'DAY',
    price: stopLimitPaise,
    trigger_price: stopTriggerPaise,
  });
  const stopId = Array.isArray(stopRes?.order_ids) ? String(stopRes.order_ids[0]) : stopRes?.order_id ? String(stopRes.order_id) : null;
  if (!stopId) {
    state.phase = 'ACTION_NEEDED';
    state.lastError = `CRITICAL: Scalper filled ${inst.symbol} x${filledQty} @ ₹${toRs(avgPaise).toFixed(2)} but stop ID was missing. Protect in SAHI immediately.`;
    logEvent(state, 'ERROR', state.lastError);
    return;
  }
  const stopConfirm = await confirmOrderState(stopId, (o) => isActiveOrder(o));
  if (!stopConfirm.ok) {
    state.phase = 'ACTION_NEEDED';
    state.lastError = `Stop ${stopId} unconfirmed for ${inst.symbol} x${filledQty}. Verify in SAHI immediately.`;
    logEvent(state, 'ERROR', state.lastError);
    return;
  }
  state.position = {
    side,
    symbol: inst.symbol,
    triggerType,
    qty: filledQty,
    product,
    entryOrderId: buyId,
    stopOrderId: stopId,
    entryPaise: avgPaise,
    stopPaise: stopTriggerPaise,
    highWatermarkPaise: avgPaise,
    openedAt: Date.now(),
    lastStopModifyAt: 0,
  };
  state.phase = 'IN_SCALP';
  logEvent(state, 'PROTECTED', `Filled ${side} x${filledQty} @ ₹${toRs(avgPaise).toFixed(2)} · Hard SL ₹${toRs(stopTriggerPaise).toFixed(2)} (${stopId})`);
}

async function pollTick() {
  if (!active || polling) return;
  polling = true;
  const state = active;
  try {
    const now = Date.now();
    if (!liveArm.status(state.date).armed || !sahiOrders.status().writeEnabled) {
      state.phase = 'DISARMED';
      return;
    }
    const ids = [state.contract.CE.id, state.contract.PE.id];
    const quotes = await marketData.quotes(ids);
    const ceQ = quoteFor(quotes, ids[0]);
    const peQ = quoteFor(quotes, ids[1]);
    state.liveQuotes = {
      CE: { ltpPaise: ltpOf(ceQ), spreadPaise: spreadOf(ceQ), at: now },
      PE: { ltpPaise: ltpOf(peQ), spreadPaise: spreadOf(peQ), at: now },
    };

    if (now - state.lastCandleFetchAt >= CANDLE_REFRESH_MS || !state.bars.CE.length) {
      const from = Date.parse(`${state.date}T00:00:00+05:30`);
      const ceRaw = await marketData.candles({ instrumentId: ids[0], size: state.config.candleSize, from, to: now, oi: true });
      const peRaw = await marketData.candles({ instrumentId: ids[1], size: state.config.candleSize, from, to: now, oi: true });
      const dur = state.config.candleSize === '5m' ? 300000 : 60000;
      state.bars = {
        CE: normalizeBars(ceRaw.candles).filter((b) => b.timestamp + dur <= now),
        PE: normalizeBars(peRaw.candles).filter((b) => b.timestamp + dur <= now),
      };
      state.lastCandleFetchAt = now;
    }

    if (state.position) {
      const pos = state.position;
      const sideQ = pos.side === 'CE' ? ceQ : peQ;
      const ltp = ltpOf(sideQ);
      if (ltp > 0) {
        pos.highWatermarkPaise = Math.max(pos.highWatermarkPaise, ltp);
        pos.currentLtpPaise = ltp;
      }
      // Verify broker position still open (in case stop filled)
      const posBook = extractPositions(await sahiOrders.positions());
      const openRow = posBook.find((p) => String(p.symbol || p.trading_symbol || '').toUpperCase() === pos.symbol.toUpperCase());
      const netQty = Number(openRow?.net_qty ?? openRow?.quantity ?? openRow?.qty ?? 0);
      if (netQty === 0) {
        const ordBook = extractOrders(await sahiOrders.orders());
        const stopRow = ordBook.find((o) => String(o.order_id) === String(pos.stopOrderId));
        const exitPx = Number(stopRow?.avg_price || stopRow?.average_price || pos.stopPaise || ltp);
        recordClosedTrade(state, pos, exitPx, exitPx > pos.entryPaise ? 'TRAIL_PROFIT_STOP' : 'STOP_LOSS');
        state.lastPollAt = now;
        return;
      }
      const exitCheck = evaluateScalpExit(pos, { price: ltp, high: pos.highWatermarkPaise }, state.config, now, false);
      if (exitCheck.exit) {
        await closeLivePosition(state, exitCheck.reason, sideQ);
        state.lastPollAt = now;
        return;
      }
      const canMod = now - Number(pos.lastStopModifyAt || 0) >= 1500;
      if (exitCheck.nextStopPaise > pos.stopPaise && exitCheck.nextStopPaise < ltp && canMod) {
        await modifyStopOrReplace(state, exitCheck.nextStopPaise);
        logEvent(state, 'TRAIL', `SL raised to ₹${toRs(pos.stopPaise).toFixed(2)} (peak ₹${toRs(pos.highWatermarkPaise).toFixed(2)})`);
      }
      state.lastPollAt = now;
      state.lastError = '';
      return;
    }

    const locks = checkScalpLocks(state, state.config, now);
    state.locks = locks;
    const evaluation = evaluateScalpEntry(state.bars.CE, state.bars.PE, state.config, {
      now,
      ceSpreadPaise: state.liveQuotes.CE.spreadPaise,
      peSpreadPaise: state.liveQuotes.PE.spreadPaise,
    });
    state.lastEvaluation = evaluation;
    if (!locks.allowed) {
      state.phase = locks.code;
      state.lastPollAt = now;
      return;
    }
    state.phase = 'WATCHING';
    if (evaluation.side) {
      await openLivePosition(state, evaluation.side, evaluation.triggerType, evaluation.side === 'CE' ? ceQ : peQ);
    }
    state.lastPollAt = now;
    state.lastError = '';
  } catch (err) {
    state.lastError = err.message;
    logEvent(state, 'ERROR', err.message);
  } finally {
    polling = false;
  }
}

function hasV1Conflict(contract, v1Plans = []) {
  const syms = [contract?.CE?.symbol, contract?.PE?.symbol].filter(Boolean).map((s) => String(s).toUpperCase());
  return v1Plans.some((p) => {
    const pSyms = [p?.monitoredPair?.CE?.symbol, p?.monitoredPair?.PE?.symbol].filter(Boolean).map((s) => String(s).toUpperCase());
    return pSyms.some((s) => syms.includes(s));
  });
}

async function arm({ contract, config = {}, v1Plans = [] }) {
  if (!contract?.CE?.symbol || !contract?.PE?.symbol) {
    throw Object.assign(new Error('Select a valid NIFTY expiry and strike before arming Scalper.'), { status: 400 });
  }
  if (hasV1Conflict(contract, v1Plans)) {
    throw Object.assign(new Error('V1 Live Monitor is already armed on this same strike. Use a different strike or disarm V1 first to avoid conflicting SAHI orders.'), { status: 409 });
  }
  if (active) {
    throw Object.assign(new Error('Live Scalper is already armed. Disarm it first before changing settings.'), { status: 409 });
  }
  const normalized = normalizeConfig(config);
  const date = mongoStore.todayIST();
  active = {
    armed: true,
    mode: 'LIVE',
    date,
    contract,
    config: normalized,
    phase: 'WATCHING',
    position: null,
    dayGrossPnlInr: 0,
    dayChargesInr: 0,
    dayNetPnlInr: 0,
    dayPeakNetPnlInr: 0,
    tradesCount: 0,
    consecutiveLosses: 0,
    pausedUntil: 0,
    bars: { CE: [], PE: [] },
    liveQuotes: { CE: null, PE: null },
    lastCandleFetchAt: 0,
    lastEvaluation: null,
    locks: checkScalpLocks({}, normalized, Date.now()),
    trades: [],
    logs: [],
    lastPollAt: 0,
    lastError: '',
  };
  logEvent(active, 'ARMED', `LIVE Scalper armed on ${contract.CE.symbol} / ${contract.PE.symbol} (${normalized.lots}L · SL ${normalized.stopLossPts}pt · ${normalized.candleSize})`);
  if (timer) clearInterval(timer);
  timer = setInterval(() => { void pollTick(); }, POLL_MS);
  void pollTick();
  return status();
}

async function disarm() {
  if (timer) { clearInterval(timer); timer = null; }
  const hadPosition = Boolean(active?.position);
  if (active) {
    active.armed = false;
    active.phase = 'DISARMED';
    logEvent(active, 'DISARMED', hadPosition ? 'Disarmed. Existing SAHI stop remains active on the open position.' : 'Live Scalper disarmed.');
  }
  const snap = status();
  if (!hadPosition) active = null;
  return snap;
}

async function exitNow() {
  if (!active || !active.position) {
    throw Object.assign(new Error('No open scalper position to exit.'), { status: 400 });
  }
  const sideId = active.contract[active.position.side].id;
  const quotes = await marketData.quotes([sideId]);
  const trade = await closeLivePosition(active, 'MANUAL_EXIT', quoteFor(quotes, sideId));
  return { trade, status: status() };
}

function status() {
  if (!active) return { armed: false, mode: 'LIVE', phase: 'STOPPED', position: null, trades: [], logs: [] };
  const pos = active.position;
  let runningPnl = null;
  if (pos) {
    const ltp = pos.currentLtpPaise || active.liveQuotes?.[pos.side]?.ltpPaise || pos.entryPaise;
    const gross = ((ltp - pos.entryPaise) / 100) * pos.qty;
    runningPnl = {
      ltpPaise: ltp,
      points: Number(((ltp - pos.entryPaise) / 100).toFixed(2)),
      grossPnlInr: Number(gross.toFixed(2)),
      netPnlInr: Number((gross - active.config.roundTripChargesPerTradeInr).toFixed(2)),
    };
  }
  return {
    armed: active.armed,
    mode: 'LIVE',
    date: active.date,
    phase: active.phase,
    contract: active.contract,
    config: active.config,
    position: pos ? { ...pos, runningPnl } : null,
    dayGrossPnlInr: active.dayGrossPnlInr,
    dayChargesInr: active.dayChargesInr,
    dayNetPnlInr: active.dayNetPnlInr,
    dayPeakNetPnlInr: active.dayPeakNetPnlInr,
    tradesCount: active.tradesCount,
    consecutiveLosses: active.consecutiveLosses,
    locks: active.locks,
    liveQuotes: active.liveQuotes,
    lastEvaluation: active.lastEvaluation,
    trades: active.trades,
    logs: active.logs,
    lastPollAt: active.lastPollAt,
    lastError: active.lastError,
  };
}

async function backtest({ contract, date, config = {} }) {
  if (!contract?.CE?.id || !contract?.PE?.id || !date) {
    throw Object.assign(new Error('Select date, expiry and strike to run a scalper backtest.'), { status: 400 });
  }
  const normalized = normalizeConfig(config);
  const from = Date.parse(`${date}T00:00:00+05:30`);
  const to = Math.min(Date.now(), Date.parse(`${date}T16:00:00+05:30`));
  const ce = await marketData.candles({ instrumentId: contract.CE.id, size: normalized.candleSize, from, to, oi: true });
  const pe = await marketData.candles({ instrumentId: contract.PE.id, size: normalized.candleSize, from, to, oi: true });
  return runScalperBacktest({ ceCandles: ce.candles || [], peCandles: pe.candles || [], config: normalized, date });
}

module.exports = { arm, disarm, exitNow, status, backtest, hasV1Conflict };
