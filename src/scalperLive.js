'use strict';

const marketData = require('./sahiMarketData');
const sahiOrders = require('./sahiOrders');
const liveArm = require('./liveArm');
const mongoStore = require('./mongoStore');
const {
  normalizeConfig,
  computeAdaptiveScalpParams,
  normalizeBars,
  checkScalpLocks,
  capTradeConfigToBudget,
  evaluateParentIndex,
  checkParentFlipExit,
  evaluateScalpEntry,
  evaluateRolloverSignal,
  scoreSide,
  computeScalpStopPaise,
  evaluateScalpExit,
  runScalperBacktest,
} = require('./scalperEngine');
const { sellStopLimitPrice, sellExitLimitPrice } = require('./liveOrderPricing');
const { normalizeS1Config, runStrategy1Day } = require('./scalperStrategy1');
const { normalizeLabConfig, normalizeDonchian10Config, evaluateDonchian10, runDonchian10Backtest, runStrategyLab } = require('./scalperLab');
const { resampleCandles } = require('./scalperPatterns');

const POLL_MS = Math.max(3000, Number(process.env.SCALPER_POLL_MS || 4000));
const CANDLE_REFRESH_MS = 10_000;

let active = null; // current live scalper state object
let timer = null;
let polling = false;

const paise = (rs) => Math.round(Number(rs) * 100);
const toRs = (p) => Number(p || 0) / 100;
const normStatus = (o) => String(o?.status || o?.order_status || '').toUpperCase().replaceAll('_', '').replaceAll(' ', '');
const isActiveOrder = (o) => ['OPEN', 'OPENPARTIAL', 'PARTIAL', 'PARTIALFILLED', 'TRIGGERPENDING', 'TRIGGERWAIT', 'PENDING', 'CANCELPENDING', 'MODIFYPENDING'].includes(normStatus(o));
const isFilledOrder = (o) => ['COMPLETE', 'COMPLETED', 'FILLED', 'TRADED'].includes(normStatus(o)) || Number(o?.filled_qty ?? 0) >= Number(o?.qty ?? Infinity);
const resolvedFilledQty = (o) => {
  const explicit = Number(o?.filled_qty ?? o?.filled_quantity ?? 0);
  if (explicit > 0) return explicit;
  if (o && isFilledOrder(o)) return Number(o.qty ?? o.quantity ?? 0);
  return 0;
};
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
  const bid = Number(q?.best_buys?.[0]?.price ?? q?.top_bid_price ?? 0);
  const ask = Number(q?.best_sells?.[0]?.price ?? q?.top_ask_price ?? 0);
  return bid > 0 && ask > bid ? ask - bid : null;
};

// Scores a paired CE/PE strike specifically for fast NIFTY option scalping:
//   - Sweet-spot Delta near 0.50 (45 pts)
//   - Higher Gamma for fast acceleration (20 pts)
//   - Lower Theta bleed relative to premium (15 pts)
//   - Tight bid-ask spread (20 pts)
// Falls back cleanly to ATM proximity + spread if SAHI omits Greeks on a quote.
function scoreStrikeForScalp(pair, ceQ, peQ, atmReference = null) {
  const ceLtp = ltpOf(ceQ);
  const peLtp = ltpOf(peQ);
  if (!(ceLtp > 0 && peLtp > 0)) return null;
  const ceSpread = spreadOf(ceQ);
  const peSpread = spreadOf(peQ);
  const avgSpreadPaise =
    ceSpread != null && peSpread != null
      ? (ceSpread + peSpread) / 2
      : ceSpread ?? peSpread ?? 50;
  const spreadScore = Math.max(0, 20 - Math.max(0, avgSpreadPaise - 10) * 0.2);

  const ceG = ceQ?.greeks;
  const peG = peQ?.greeks;
  const ceDelta = ceG?.delta != null ? Number(ceG.delta) : null;
  const peDelta = peG?.delta != null ? Number(peG.delta) : null;
  const hasGreeks =
    Number.isFinite(ceDelta) && Number.isFinite(peDelta);

  if (hasGreeks) {
    const avgAbsDelta = (Math.abs(ceDelta) + Math.abs(peDelta)) / 2;
    const deltaScore = Math.max(0, 45 - Math.abs(avgAbsDelta - 0.5) * 180);
    const avgGamma = (Number(ceG?.gamma || 0) + Number(peG?.gamma || 0)) / 2;
    const gammaScore = Math.min(20, Math.max(0, avgGamma * 20000));
    const ceThetaRatio = ceLtp > 0 ? Math.abs(Number(ceG?.theta || 0)) / (ceLtp / 100) : 0.1;
    const peThetaRatio = peLtp > 0 ? Math.abs(Number(peG?.theta || 0)) / (peLtp / 100) : 0.1;
    const avgThetaRatio = (ceThetaRatio + peThetaRatio) / 2;
    const thetaScore = Math.max(0, 15 - avgThetaRatio * 100);
    const score = Math.round(deltaScore + gammaScore + thetaScore + spreadScore);
    return {
      strike: pair.strike,
      pair,
      score,
      hasGreeks: true,
      ceDelta: Number(ceDelta.toFixed(2)),
      peDelta: Number(peDelta.toFixed(2)),
      ceGamma: ceG?.gamma != null ? Number(Number(ceG.gamma).toFixed(4)) : null,
      ceTheta: ceG?.theta != null ? Number(Number(ceG.theta).toFixed(2)) : null,
      avgSpreadRs: Number((avgSpreadPaise / 100).toFixed(2)),
      ceLtpRs: Number((ceLtp / 100).toFixed(2)),
      peLtpRs: Number((peLtp / 100).toFixed(2)),
      reason: `Δ ${ceDelta.toFixed(2)}/${peDelta.toFixed(2)} · Spread ₹${(avgSpreadPaise / 100).toFixed(2)}`,
    };
  }

  // Fallback when Greeks are omitted: ATM proximity + tight spread + balanced premium
  const atmDist = atmReference > 0 ? Math.abs(Number(pair.strike) - Number(atmReference)) : 0;
  const atmScore = Math.max(0, 50 - atmDist * 0.25);
  const premDiffRatio = Math.abs(ceLtp - peLtp) / Math.max(ceLtp, peLtp);
  const balanceScore = Math.max(0, 30 - premDiffRatio * 40);
  const score = Math.round(atmScore + balanceScore + spreadScore);
  return {
    strike: pair.strike,
    pair,
    score,
    hasGreeks: false,
    ceDelta: null,
    peDelta: null,
    ceGamma: null,
    ceTheta: null,
    avgSpreadRs: Number((avgSpreadPaise / 100).toFixed(2)),
    ceLtpRs: Number((ceLtp / 100).toFixed(2)),
    peLtpRs: Number((peLtp / 100).toFixed(2)),
    reason: `ATM+balance+spread (Greeks n/a) · Spread ₹${(avgSpreadPaise / 100).toFixed(2)}`,
  };
}

function rankStrikesForScalp(candidates, quotes, atmReference = null, v1Plans = []) {
  const skippedV1 = [];
  const ranked = [];
  for (const pair of candidates) {
    if (hasV1Conflict(pair, v1Plans)) {
      skippedV1.push(pair.strike);
      continue;
    }
    const ceQ = quoteFor(quotes, pair.CE.id);
    const peQ = quoteFor(quotes, pair.PE.id);
    const scored = scoreStrikeForScalp(pair, ceQ, peQ, atmReference);
    if (scored) ranked.push(scored);
  }
  ranked.sort((a, b) => b.score - a.score);
  return { selected: ranked[0] || null, ranked, skippedV1 };
}

async function recommendDynamicStrike({ expiry, v1Plans = [] } = {}) {
  const meta = await marketData.contracts('NIFTY', null, true);
  const targetExpiry = expiry && meta.expiries?.includes(expiry) ? expiry : meta.expiries?.[0];
  if (!targetExpiry) {
    throw Object.assign(new Error('No active NIFTY expiry available.'), { status: 400 });
  }
  const rows = (meta.contracts || [])
    .filter((x) => x.expiry === targetExpiry && x.CE && x.PE)
    .sort((a, b) => Number(a.strike) - Number(b.strike));
  if (!rows.length) {
    throw Object.assign(new Error(`No paired NIFTY strikes found for ${targetExpiry}.`), { status: 400 });
  }
  const ref = Number(meta.atmReference || 0);
  let centerIdx = Math.floor(rows.length / 2);
  if (ref > 0) {
    let bestDist = Infinity;
    rows.forEach((r, idx) => {
      const d = Math.abs(Number(r.strike) - ref);
      if (d < bestDist) { bestDist = d; centerIdx = idx; }
    });
  }
  const start = Math.max(0, centerIdx - 3);
  const candidates = rows.slice(start, Math.min(rows.length, centerIdx + 4));
  const ids = candidates.flatMap((p) => [p.CE.id, p.PE.id]);
  const quotes = await marketData.quotes(ids);
  const { selected, ranked, skippedV1 } = rankStrikesForScalp(candidates, quotes, ref, v1Plans);
  return {
    expiry: targetExpiry,
    indexId: meta.indexId || null,
    atmReference: ref || null,
    selected,
    ranked: ranked.map((r) => ({ ...r, pair: undefined, symbolCE: r.pair.CE.symbol, symbolPE: r.pair.PE.symbol })),
    skippedV1,
  };
}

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
    const oldStopId = pos.stopOrderId;
    await cancelSafe(oldStopId);
    pos.stopOrderId = null;
    // Guard against race where the SL-LMT filled while we were cancelling it (never send a duplicate short sell).
    try {
      const posBook = extractPositions(await sahiOrders.positions());
      const openRow = posBook.find((p) => String(p.symbol || p.trading_symbol || '').toUpperCase() === pos.symbol.toUpperCase());
      const netQty = Number(openRow?.net_qty ?? openRow?.quantity ?? openRow?.qty ?? 0);
      if (netQty === 0) {
        const ordBook = extractOrders(await sahiOrders.orders());
        const stopRow = ordBook.find((o) => String(o.order_id) === String(oldStopId));
        const stopPx = Number(stopRow?.avg_price || stopRow?.average_price || pos.stopPaise || pos.entryPaise);
        recordClosedTrade(state, pos, stopPx, stopPx > pos.entryPaise ? 'TRAIL_PROFIT_STOP' : 'STOP_LOSS');
        return state.trades[0];
      }
    } catch { /* proceed cautiously with limit exit below */ }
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
  if (!exitId) throw new Error(`Failed to place exit for ${pos.symbol}. Check SAHI immediately.`);
  const verified = await confirmOrderState(exitId, (o) => isFilledOrder(o) || !isActiveOrder(o));
  let isConfirmedFlat = Boolean(verified.ok && isFilledOrder(verified.order));
  if (!isConfirmedFlat) {
    try {
      const posBook = extractPositions(await sahiOrders.positions());
      const openRow = posBook.find((p) => String(p.symbol || p.trading_symbol || '').toUpperCase() === pos.symbol.toUpperCase());
      const netQty = Number(openRow?.net_qty ?? openRow?.quantity ?? openRow?.qty ?? 0);
      if (netQty === 0) isConfirmedFlat = true;
    } catch { /* stay in ACTION_NEEDED if broker state is unconfirmed */ }
  }
  if (!isConfirmedFlat) {
    pos.pendingExitOrderId = exitId;
    pos.pendingExitReason = exitReason;
    state.phase = 'ACTION_NEEDED';
    state.lastError = `CRITICAL: Exit LMT ${exitId} for ${pos.symbol} x${pos.qty} @ ₹${limitRs.toFixed(2)} is still unfilled/unconfirmed in SAHI. Verify immediately.`;
    logEvent(state, 'ERROR', state.lastError);
    return null;
  }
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
    patternTag: pos.patternTag || 'NONE',
    isRollover: Boolean(pos.isRollover),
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

async function openLivePosition(state, side, triggerType, quote, tradeCfgOverride = null, meta = {}) {
  const tradeCfg = tradeCfgOverride || state.config;
  const inst = state.contract[side];
  const ask = Number(quote?.best_sells?.[0]?.price || 0);
  const ltp = ltpOf(quote);
  const refPaise = ask > 0 ? ask : ltp;
  if (!(refPaise > 0)) throw new Error(`Invalid quote for ${inst.symbol}.`);
  const tickPaise = tradeCfg.tickSizePaise || 5;
  const limitPaise = Math.ceil((refPaise + 50) / tickPaise) * tickPaise;
  const product = orderProduct();
  const buyRes = await sahiOrders.placeOrder({
    exchange_segment: 'NFO',
    symbol: inst.symbol,
    txn_type: 'B',
    qty: tradeCfg.quantity,
    order_type: 'LMT',
    product,
    validity: 'DAY',
    price: limitPaise,
  });
  const buyId = Array.isArray(buyRes?.order_ids) ? String(buyRes.order_ids[0]) : buyRes?.order_id ? String(buyRes.order_id) : null;
  if (!buyId) throw new Error('Scalper BUY order did not return an order ID.');
  logEvent(state, 'ENTRY', `Sent LIVE BUY ${inst.symbol} x${tradeCfg.quantity} @ ₹${toRs(limitPaise).toFixed(2)} (${triggerType})`);
  const filledCheck = await confirmOrderState(buyId, (o) => isFilledOrder(o) || !isActiveOrder(o));
  const filledQty = resolvedFilledQty(filledCheck.order);
  if (filledQty <= 0) {
    if (isActiveOrder(filledCheck.order)) await cancelSafe(buyId);
    logEvent(state, 'SKIP', `BUY ${buyId} did not fill; cancelled cleanly.`);
    return;
  }
  const avgPaise = Number(filledCheck.order?.avg_price || filledCheck.order?.average_price || refPaise);
  const tickRs = toRs(tickPaise);
  let effSlPts = tradeCfg.stopLossPts;
  if (tradeCfg.useBreakoutCandleSl && meta.candleLowPaise > 0 && meta.candleLowPaise < avgPaise) {
    const candleSl = (avgPaise - (meta.candleLowPaise - 50)) / 100;
    effSlPts = Math.max(3, Math.min(tradeCfg.stopLossPts, Math.round(candleSl * 2) / 2));
  }
  const stopTriggerPaise = Math.floor((avgPaise - paise(effSlPts)) / tickPaise) * tickPaise;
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
    patternTag: meta.patternTag || 'NONE',
    isRollover: Boolean(meta.isRollover),
    qty: filledQty,
    product,
    entryOrderId: buyId,
    stopOrderId: stopId,
    entryPaise: avgPaise,
    entryIndexPaise: state.parentInfo?.ltpPaise || null,
    stopPaise: stopTriggerPaise,
    highWatermarkPaise: avgPaise,
    openedAt: Date.now(),
    lastStopModifyAt: 0,
    tradeConfig: tradeCfg,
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
    const quoteIds = state.indexId ? [...ids, state.indexId] : ids;
    const quotes = await marketData.quotes(quoteIds);
    const ceQ = quoteFor(quotes, ids[0]);
    const peQ = quoteFor(quotes, ids[1]);
    const idxQ = state.indexId ? quoteFor(quotes, state.indexId) : null;
    state.liveQuotes = {
      CE: { ltpPaise: ltpOf(ceQ), spreadPaise: spreadOf(ceQ), at: now },
      PE: { ltpPaise: ltpOf(peQ), spreadPaise: spreadOf(peQ), at: now },
    };

    if (now - state.lastCandleFetchAt >= CANDLE_REFRESH_MS || !state.bars.CE.length) {
      const from = Date.parse(`${state.date}T00:00:00+05:30`);
      const ceRaw = await marketData.candles({ instrumentId: ids[0], size: state.config.candleSize, from, to: now, oi: true });
      const peRaw = await marketData.candles({ instrumentId: ids[1], size: state.config.candleSize, from, to: now, oi: true });
      const idxRaw = state.indexId
        ? await marketData.candles({ instrumentId: state.indexId, size: state.config.candleSize, from, to: now }).catch(() => null)
        : null;
      const dur = state.config.candleSize === '5m' ? 300000 : 60000;
      state.bars = {
        CE: normalizeBars(ceRaw.candles).filter((b) => b.timestamp + dur <= now),
        PE: normalizeBars(peRaw.candles).filter((b) => b.timestamp + dur <= now),
        INDEX: idxRaw ? normalizeBars(idxRaw.candles).filter((b) => b.timestamp + dur <= now) : (state.bars.INDEX || []),
      };
      state.lastCandleFetchAt = now;
    }
    const parentInfo = state.indexId
      ? evaluateParentIndex(state.bars.INDEX || [], ltpOf(idxQ))
      : null;
    state.parentInfo = parentInfo;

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
        const exitOrdId = pos.pendingExitOrderId || pos.stopOrderId;
        const exitRow = ordBook.find((o) => String(o.order_id) === String(exitOrdId));
        const exitPx = Number(exitRow?.avg_price || exitRow?.average_price || pos.stopPaise || ltp);
        const reason = pos.pendingExitOrderId ? (pos.pendingExitReason || 'LIMIT_EXIT_FILLED') : (exitPx > pos.entryPaise ? 'TRAIL_PROFIT_STOP' : 'STOP_LOSS');
        recordClosedTrade(state, pos, exitPx, reason);
        state.lastPollAt = now;
        return;
      }
      if (pos.pendingExitOrderId) {
        state.phase = 'ACTION_NEEDED';
        state.lastPollAt = now;
        return;
      }
      const pCfg = pos.tradeConfig || state.config;
      // Pure Donchian-10 live exits: Hard SL, Breakeven lock, Tiered Giveback Trail (or fixed Target), and 15:10 EOD close.
      const istMins = Math.floor(((now + 5.5 * 60 * 60 * 1000) % 86400000) / 60000);
      if (istMins >= 15 * 60 + 10) {
        await closeLivePosition(state, 'EOD_CLOSE', sideQ);
        state.lastPollAt = now;
        return;
      }
      if (pCfg.targetPts > 0 && ltp >= pos.entryPaise + paise(pCfg.targetPts)) {
        await closeLivePosition(state, 'TARGET_HIT', sideQ);
        state.lastPollAt = now;
        return;
      }
      if (ltp <= pos.stopPaise) {
        await closeLivePosition(state, pos.stopPaise > pos.entryPaise ? 'TRAIL_PROFIT_STOP' : 'STOP_LOSS', sideQ);
        state.lastPollAt = now;
        return;
      }
      const nextStopPaise = computeScalpStopPaise(pos.stopPaise, pos.entryPaise, pos.highWatermarkPaise, pCfg);
      const canMod = now - Number(pos.lastStopModifyAt || 0) >= 1500;
      if (nextStopPaise > pos.stopPaise && nextStopPaise < ltp && canMod) {
        await modifyStopOrReplace(state, nextStopPaise);
        logEvent(state, 'TRAIL', `SL raised to ₹${toRs(pos.stopPaise).toFixed(2)} (peak ₹${toRs(pos.highWatermarkPaise).toFixed(2)})`);
      }
      state.lastPollAt = now;
      state.lastError = '';
      return;
    }

    const stepCfg = state.config;
    const locks = checkScalpLocks(state, stepCfg, now);
    state.locks = locks;

    // Pure Donchian 10-Bar Fast Break on NIFTY Spot 5m candles (exact parity with Scalper Backtest)
    const d10 = evaluateDonchian10(state.bars.INDEX || [], { minBodyRatio: 0.45 });
    state.donchian10 = d10;
    const spreadOkFor = (side) => {
      const sp = side === 'CE' ? state.liveQuotes.CE?.spreadPaise : state.liveQuotes.PE?.spreadPaise;
      return sp == null || sp <= Math.round((stepCfg.maxSpreadPts || 1) * 100);
    };
    const isFreshBar = d10.barTimestamp && d10.barTimestamp !== state.lastDonchianBarTs;
    const sideTriggered = d10.side && isFreshBar && spreadOkFor(d10.side) ? d10.side : null;
    state.lastEvaluation = {
      side: sideTriggered,
      reason: d10.side && !isFreshBar ? `Already traded bar ${new Date(d10.barTimestamp).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })}` : d10.side && !spreadOkFor(d10.side) ? `${d10.side} blocked: wide spread > ₹${(stepCfg.maxSpreadPts || 1).toFixed(2)}` : d10.reason,
      ce: { score: d10.side === 'CE' ? 100 : 0, qualified: sideTriggered === 'CE', reason: d10.side === 'CE' ? d10.reason : `Wait close > ₹${d10.channelHighPaise ? (d10.channelHighPaise / 100).toFixed(1) : '—'}` },
      pe: { score: d10.side === 'PE' ? 100 : 0, qualified: sideTriggered === 'PE', reason: d10.side === 'PE' ? d10.reason : `Wait close < ₹${d10.channelLowPaise ? (d10.channelLowPaise / 100).toFixed(1) : '—'}` },
      parent: parentInfo,
    };
    if (!locks.allowed) {
      state.phase = locks.code;
      state.lastPollAt = now;
      return;
    }
    state.phase = 'WATCHING';
    if (sideTriggered) {
      const sideCfg = capTradeConfigToBudget(stepCfg, state);
      if (!sideCfg) {
        state.phase = 'DAILY_LOSS_LOCK';
        logEvent(state, 'LOCK', 'Remaining daily risk budget too small for a safe stop; skipping entry.');
      } else {
        state.lastDonchianBarTs = d10.barTimestamp;
        await openLivePosition(state, sideTriggered, 'DONCHIAN_10', sideTriggered === 'CE' ? ceQ : peQ, sideCfg, {
          patternTag: 'DONCHIAN_10',
        });
      }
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

async function arm({ contract = null, expiry = null, dynamicStrike = false, config = {}, v1Plans = [] }) {
  if (active) {
    throw Object.assign(new Error('Live Scalper is already armed. Disarm it first before changing settings.'), { status: 409 });
  }
  let chosenContract = contract;
  let strikeSelection = null;
  let indexId = null;

  if (dynamicStrike || !chosenContract?.CE?.symbol) {
    const rec = await recommendDynamicStrike({ expiry: expiry || contract?.expiry || null, v1Plans });
    indexId = rec.indexId || null;
    if (!rec.selected?.pair) {
      throw Object.assign(new Error('No eligible non-V1 NIFTY strike found with valid quotes for dynamic selection.'), { status: 409 });
    }
    chosenContract = rec.selected.pair;
    strikeSelection = {
      dynamic: true,
      strike: rec.selected.strike,
      score: rec.selected.score,
      hasGreeks: rec.selected.hasGreeks,
      ceDelta: rec.selected.ceDelta,
      peDelta: rec.selected.peDelta,
      avgSpreadRs: rec.selected.avgSpreadRs,
      skippedV1: rec.skippedV1,
      reason: rec.selected.reason,
    };
  } else {
    if (hasV1Conflict(chosenContract, v1Plans)) {
      throw Object.assign(new Error('V1 Live Monitor is already armed on this same strike. Enable Dynamic Strike or pick a different strike.'), { status: 409 });
    }
    try {
      const meta = await marketData.contracts('NIFTY', null, true);
      indexId = meta?.indexId || null;
    } catch {
      indexId = null;
    }
  }
  const normalized = normalizeConfig({
    ...config,
    candleSize: '5m',
    autoTune: false,
    useParentIndex: false,
    enableRollover: false,
    usePatterns: false,
    useBreakoutCandleSl: false,
  });
  const date = mongoStore.todayIST();
  active = {
    armed: true,
    mode: 'LIVE',
    date,
    contract: chosenContract,
    strikeSelection,
    indexId,
    parentInfo: null,
    config: normalized,
    phase: 'WATCHING',
    position: null,
    dayGrossPnlInr: 0,
    dayChargesInr: 0,
    dayNetPnlInr: 0,
    dayPeakNetPnlInr: 0,
    tradesCount: 0,
    rolloversCount: 0,
    consecutiveLosses: 0,
    pausedUntil: 0,
    bars: { CE: [], PE: [], INDEX: [] },
    liveQuotes: { CE: null, PE: null },
    lastCandleFetchAt: 0,
    lastDonchianBarTs: 0,
    donchian10: null,
    lastEvaluation: null,
    locks: checkScalpLocks({}, normalized, Date.now()),
    trades: [],
    logs: [],
    lastPollAt: 0,
    lastError: '',
  };
  if (strikeSelection) {
    logEvent(
      active,
      'STRIKE',
      `Auto-selected ${chosenContract.strike} (score ${strikeSelection.score} · ${strikeSelection.reason})${strikeSelection.skippedV1.length ? ` · skipped V1 strike(s): ${strikeSelection.skippedV1.join(', ')}` : ''}`,
    );
  }
  logEvent(active, 'ARMED', `LIVE Scalper armed on ${chosenContract.CE.symbol} / ${chosenContract.PE.symbol} (${normalized.lots}L · SL ${normalized.stopLossPts}pt · ${normalized.candleSize})`);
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

async function sync({ contract = null } = {}) {
  const target = active?.contract || contract;
  if (!target?.CE?.symbol || !target?.PE?.symbol) {
    throw Object.assign(new Error('Arm Live Scalper or select a strike first to sync.'), { status: 400 });
  }
  const ceSym = String(target.CE.symbol).toUpperCase();
  const peSym = String(target.PE.symbol).toUpperCase();
  const posBook = extractPositions(await sahiOrders.positions());
  const ordBook = extractOrders(await sahiOrders.orders());
  const openPos = posBook.filter((p) => {
    const s = String(p.symbol || p.trading_symbol || '').toUpperCase();
    return (s === ceSym || s === peSym) && Math.abs(Number(p.net_qty ?? p.quantity ?? p.qty ?? 0)) > 0;
  });
  if (openPos.length > 1) {
    throw Object.assign(new Error('Both CE and PE have open positions in SAHI; reconcile manually first.'), { status: 409 });
  }
  if (!openPos.length) {
    if (active?.position) {
      const p = active.position;
      const stopRow = ordBook.find((o) => String(o.order_id) === String(p.stopOrderId));
      const exitPx = Number(stopRow?.avg_price || stopRow?.average_price || p.stopPaise || p.currentLtpPaise || p.entryPaise);
      recordClosedTrade(active, p, exitPx, 'SYNC_FLAT');
      return { synced: true, message: `SAHI is flat; closed tracked ${p.side} position in Scalper.`, status: status() };
    }
    return { synced: true, message: `No open position in SAHI for ${ceSym} / ${peSym}.`, status: status() };
  }
  const row = openPos[0];
  const sym = String(row.symbol || row.trading_symbol || '').toUpperCase();
  const side = sym === ceSym ? 'CE' : 'PE';
  const qty = Math.abs(Number(row.net_qty ?? row.quantity ?? row.qty ?? 0));
  const avgPaise = Math.round(Number(row.net_avg_price ?? row.avg_price ?? row.buy_price ?? 0));
  const product = orderProduct(row.product);
  const existingStop = ordBook.find((o) =>
    String(o.symbol || o.trading_symbol || '').toUpperCase() === sym &&
    String(o.txn_type || o.transaction_type || '').toUpperCase() === 'S' &&
    isActiveOrder(o) &&
    Number(o.trigger_price ?? o.triggerPrice ?? 0) > 0
  );
  if (!active) {
    throw Object.assign(new Error('Arm Live Scalper on this strike first, then click Sync SAHI to adopt the position.'), { status: 409 });
  }
  let stopId = existingStop ? String(existingStop.order_id) : null;
  let stopPaise = existingStop ? Number(existingStop.trigger_price ?? existingStop.triggerPrice ?? 0) : 0;
  if (!stopId) {
    const tickPaise = active.config.tickSizePaise || 5;
    const tickRs = toRs(tickPaise);
    stopPaise = Math.floor((avgPaise - paise(active.config.stopLossPts)) / tickPaise) * tickPaise;
    const limitPaise = paise(sellStopLimitPrice({ price: toRs(stopPaise) }, tickRs));
    const placed = await sahiOrders.placeOrder({
      exchange_segment: 'NFO',
      symbol: sym,
      txn_type: 'S',
      qty,
      order_type: 'SL-LMT',
      product,
      validity: 'DAY',
      price: limitPaise,
      trigger_price: stopPaise,
    });
    stopId = Array.isArray(placed?.order_ids) ? String(placed.order_ids[0]) : placed?.order_id ? String(placed.order_id) : null;
    if (!stopId) throw new Error('Sync placed a stop but SAHI returned no order ID. Check SAHI immediately.');
    const ok = await confirmOrderState(stopId, (o) => isActiveOrder(o));
    if (!ok.ok) throw new Error(`Sync could not confirm protective stop ${stopId}. Check SAHI immediately.`);
  }
  active.position = {
    side,
    symbol: sym,
    triggerType: 'SYNCED',
    qty,
    product,
    entryOrderId: null,
    stopOrderId: stopId,
    entryPaise: avgPaise,
    entryIndexPaise: active.parentInfo?.ltpPaise || null,
    stopPaise,
    highWatermarkPaise: avgPaise,
    openedAt: Date.now(),
    lastStopModifyAt: 0,
  };
  active.phase = 'IN_SCALP';
  active.lastError = '';
  const msg = `Synced ${side} ${sym} × ${qty} @ ₹${toRs(avgPaise).toFixed(2)} with stop ${stopId} (₹${toRs(stopPaise).toFixed(2)}).`;
  logEvent(active, 'SYNC', msg);
  return { synced: true, message: msg, status: status() };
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
    strikeSelection: active.strikeSelection || null,
    config: active.config,
    position: pos ? { ...pos, runningPnl } : null,
    dayGrossPnlInr: active.dayGrossPnlInr,
    dayChargesInr: active.dayChargesInr,
    dayNetPnlInr: active.dayNetPnlInr,
    dayPeakNetPnlInr: active.dayPeakNetPnlInr,
    tradesCount: active.tradesCount,
    rolloversCount: active.rolloversCount || 0,
    consecutiveLosses: active.consecutiveLosses,
    locks: active.locks,
    autoTuning: active.autoTuning || null,
    donchian10: active.donchian10 || null,
    parentInfo: active.parentInfo || null,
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
  let indexCandles = [];
  if (normalized.useParentIndex) {
    try {
      const meta = await marketData.contracts('NIFTY', null, true);
      if (meta?.indexId) {
        const idx = await marketData.candles({ instrumentId: meta.indexId, size: normalized.candleSize, from, to });
        indexCandles = idx.candles || [];
      }
    } catch {
      indexCandles = [];
    }
  }
  return runScalperBacktest({ ceCandles: ce.candles || [], peCandles: pe.candles || [], indexCandles, config: normalized, date });
}

function recentWeekdaysIST(todayDate, count = 5) {
  const out = [];
  const d = new Date(`${todayDate}T12:00:00+05:30`);
  for (let i = 0; i < 18 && out.length < count; i += 1) {
    const day = d.getUTCDay(); // safe because +05:30 at 12:00 IST is 06:30 UTC same calendar date
    if (day !== 0 && day !== 6) {
      out.push(d.toISOString().slice(0, 10));
    }
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out.reverse();
}

function weekdaysBetweenIST(fromDate, toDate, maxDays = 35) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(toDate || ''))) {
    throw Object.assign(new Error('Provide valid From and To dates (YYYY-MM-DD).'), { status: 400 });
  }
  const today = mongoStore.todayIST();
  const endStr = toDate > today ? today : toDate;
  if (fromDate > endStr) {
    throw Object.assign(new Error('From date must be on or before To date (and not in the future).'), { status: 400 });
  }
  const out = [];
  const d = new Date(`${fromDate}T12:00:00+05:30`);
  const end = new Date(`${endStr}T12:00:00+05:30`);
  while (d <= end) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  if (!out.length) {
    throw Object.assign(new Error('No weekdays (Mon–Fri) found in the selected date range.'), { status: 400 });
  }
  if (out.length > maxDays) {
    throw Object.assign(new Error(`Custom range has ${out.length} trading days; keep it to ${maxDays} weekdays or fewer per run.`), { status: 400 });
  }
  return out;
}

function istDateOf(timestampMs) {
  const d = new Date(Number(timestampMs) + 5.5 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

function pickDayAtmStrike(rows, spotOpenRs) {
  if (!Array.isArray(rows) || !rows.length) return null;
  if (!(spotOpenRs > 0)) return rows[Math.floor(rows.length / 2)];
  let best = rows[0];
  let bestDist = Infinity;
  for (const row of rows) {
    const dist = Math.abs(Number(row.strike) - spotOpenRs);
    if (dist < bestDist) {
      bestDist = dist;
      best = row;
    }
  }
  return best;
}

function aggregateExpiryDays(dayResults = []) {
  let totalTrades = 0;
  let totalWins = 0;
  let totalLosses = 0;
  let totalGrossPnlInr = 0;
  let totalChargesInr = 0;
  let totalNetPnlInr = 0;
  let greenDays = 0;
  let redDays = 0;
  let sumWin = 0;
  let sumLoss = 0;
  let bestDay = null;
  let worstDay = null;

  for (const d of dayResults) {
    totalTrades += d.metrics.trades;
    totalWins += d.metrics.wins;
    totalLosses += d.metrics.losses;
    totalGrossPnlInr += d.metrics.grossPnlInr;
    totalChargesInr += d.metrics.chargesInr;
    totalNetPnlInr += d.metrics.netPnlInr;
    if (d.metrics.trades > 0) {
      if (d.metrics.netPnlInr >= 0) greenDays += 1;
      else redDays += 1;
      if (!bestDay || d.metrics.netPnlInr > bestDay.netPnlInr) {
        bestDay = { date: d.date, netPnlInr: d.metrics.netPnlInr, strike: d.selectedStrike };
      }
      if (!worstDay || d.metrics.netPnlInr < worstDay.netPnlInr) {
        worstDay = { date: d.date, netPnlInr: d.metrics.netPnlInr, strike: d.selectedStrike };
      }
    }
    for (const t of d.trades || []) {
      if (t.netPnlInr > 0) sumWin += t.netPnlInr;
      else if (t.netPnlInr < 0) sumLoss += Math.abs(t.netPnlInr);
    }
  }

  return {
    daysWithData: dayResults.length,
    greenDays,
    redDays,
    totalTrades,
    totalWins,
    totalLosses,
    winRatePct: totalTrades ? Number(((totalWins / totalTrades) * 100).toFixed(1)) : 0,
    totalGrossPnlInr: Number(totalGrossPnlInr.toFixed(2)),
    totalChargesInr: Number(totalChargesInr.toFixed(2)),
    totalNetPnlInr: Number(totalNetPnlInr.toFixed(2)),
    profitFactor: sumLoss > 0 ? Number((sumWin / sumLoss).toFixed(2)) : sumWin > 0 ? 99 : 0,
    bestDay,
    worstDay,
  };
}

async function backtestExpiryDays({ expiry = null, days = 5, fromDate = null, toDate = null, config = {} } = {}) {
  const normalized = normalizeConfig(config);
  const useCustom = Boolean(fromDate && toDate);
  const count = Math.max(1, Math.min(35, Math.round(Number(days) || 5)));
  const meta = await marketData.contracts('NIFTY', null, true);
  const targetExpiry = expiry && meta.expiries?.includes(expiry) ? expiry : meta.expiries?.[0];
  if (!targetExpiry) {
    throw Object.assign(new Error('No active NIFTY expiry available.'), { status: 400 });
  }
  const rows = (meta.contracts || [])
    .filter((x) => x.expiry === targetExpiry && x.CE && x.PE)
    .sort((a, b) => Number(a.strike) - Number(b.strike));
  if (!rows.length) {
    throw Object.assign(new Error(`No paired NIFTY strikes found for ${targetExpiry}.`), { status: 400 });
  }
  const dates = useCustom
    ? weekdaysBetweenIST(String(fromDate), String(toDate), 35)
    : recentWeekdaysIST(mongoStore.todayIST(), count);
  const rangeFrom = Date.parse(`${dates[0]}T00:00:00+05:30`);
  const rangeTo = Math.min(Date.now(), Date.parse(`${dates[dates.length - 1]}T16:00:00+05:30`));

  // Group NIFTY Spot candles per IST date for dynamic daily ATM strike selection & parent filter
  const idxByDate = new Map();
  if (meta.indexId) {
    try {
      const idxRes = await marketData.candles({ instrumentId: meta.indexId, size: normalized.candleSize, from: rangeFrom, to: rangeTo });
      for (const bar of idxRes.candles || []) {
        const dKey = istDateOf(Array.isArray(bar) ? bar[0] : bar?.timestamp);
        if (!idxByDate.has(dKey)) idxByDate.set(dKey, []);
        idxByDate.get(dKey).push(bar);
      }
    } catch {
      // Proceed gracefully with fallback atmReference if index candles are unavailable
    }
  }

  const dayResults = [];
  const skippedDates = [];
  for (let i = 0; i < dates.length; i += 1) {
    const d = dates[i];
    const dayIdx = idxByDate.get(d) || [];
    const firstBar = dayIdx[0];
    const rawOpen = firstBar ? Number(Array.isArray(firstBar) ? firstBar[1] : firstBar?.open) : 0;
    const spotOpenRs = rawOpen > 0 ? rawOpen / 100 : Number(meta.atmReference || 0);
    const chosen = pickDayAtmStrike(rows, spotOpenRs);
    if (!chosen) {
      skippedDates.push({ date: d, reason: 'No strike found' });
      continue;
    }
    const from = Date.parse(`${d}T00:00:00+05:30`);
    const to = Math.min(Date.now(), Date.parse(`${d}T16:00:00+05:30`));
    if (i > 0) await new Promise((r) => setTimeout(r, dates.length > 10 ? 220 : 150));
    const fetchWithRetry = async (opts) => {
      try {
        return await marketData.candles(opts);
      } catch (err) {
        if (err?.status === 429 || /rate limit/i.test(String(err?.message || ''))) {
          await new Promise((r) => setTimeout(r, 1500));
          return marketData.candles(opts);
        }
        throw err;
      }
    };
    try {
      const ce = await fetchWithRetry({ instrumentId: chosen.CE.id, size: normalized.candleSize, from, to, oi: true });
      const pe = await fetchWithRetry({ instrumentId: chosen.PE.id, size: normalized.candleSize, from, to, oi: true });
      if (!(ce.candles?.length) || !(pe.candles?.length)) {
        skippedDates.push({ date: d, reason: 'No candles (holiday / no data)' });
        continue;
      }
      const res = runScalperBacktest({
        ceCandles: ce.candles,
        peCandles: pe.candles,
        indexCandles: dayIdx,
        config: normalized,
        date: d,
      });
      const weekday = new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'Asia/Kolkata' });
      dayResults.push({
        ...res,
        weekday,
        selectedStrike: chosen.strike,
        symbolCE: chosen.CE.symbol,
        symbolPE: chosen.PE.symbol,
        dayOpenSpot: spotOpenRs > 0 ? Number(spotOpenRs.toFixed(1)) : null,
      });
    } catch (err) {
      skippedDates.push({ date: d, reason: err.message });
    }
  }

  return {
    expiry: targetExpiry,
    candleSize: normalized.candleSize,
    requestedDays: dates.length,
    fromDate: dates[0] || null,
    toDate: dates[dates.length - 1] || null,
    customRange: useCustom,
    datesChecked: dates,
    skippedDates,
    config: normalized,
    summary: aggregateExpiryDays(dayResults),
    days: dayResults,
  };
}

async function backtestStrategy1({ expiry = null, days = 5, fromDate = null, toDate = null, config = {} } = {}) {
  const cfg = normalizeS1Config(config);
  const useCustom = Boolean(fromDate && toDate);
  const count = Math.max(1, Math.min(35, Math.round(Number(days) || 5)));
  const meta = await marketData.contracts('NIFTY', null, true);
  const targetExpiry = expiry && meta.expiries?.includes(expiry) ? expiry : meta.expiries?.[0];
  if (!targetExpiry) {
    throw Object.assign(new Error('No active NIFTY expiry available.'), { status: 400 });
  }
  const rows = (meta.contracts || [])
    .filter((x) => x.expiry === targetExpiry && x.CE && x.PE)
    .sort((a, b) => Number(a.strike) - Number(b.strike));
  if (!rows.length) {
    throw Object.assign(new Error(`No paired NIFTY strikes found for ${targetExpiry}.`), { status: 400 });
  }
  if (!meta.indexId) {
    throw Object.assign(new Error('NIFTY Spot Index instrument unavailable from SAHI.'), { status: 503 });
  }
  const dates = useCustom
    ? weekdaysBetweenIST(String(fromDate), String(toDate), 35)
    : recentWeekdaysIST(mongoStore.todayIST(), count);

  // Pull 7 extra prior calendar days of 15m Spot candles so EMA 20 & SMA 20 are fully warmed up on day 1
  const warmFrom = Date.parse(`${dates[0]}T00:00:00+05:30`) - 7 * 24 * 60 * 60 * 1000;
  const rangeTo = Math.min(Date.now(), Date.parse(`${dates[dates.length - 1]}T16:00:00+05:30`));
  const spotRes = await marketData.candles({ instrumentId: meta.indexId, size: '15m', from: warmFrom, to: rangeTo });
  const allSpot15m = spotRes.candles || [];
  const spotByDate = new Map();
  for (const bar of allSpot15m) {
    const dk = istDateOf(Array.isArray(bar) ? bar[0] : bar?.timestamp);
    if (!spotByDate.has(dk)) spotByDate.set(dk, []);
    spotByDate.get(dk).push(bar);
  }

  const fetchWithRetry = async (opts) => {
    try {
      return await marketData.candles(opts);
    } catch (err) {
      if (err?.status === 429 || /rate limit/i.test(String(err?.message || ''))) {
        await new Promise((r) => setTimeout(r, 1500));
        return marketData.candles(opts);
      }
      throw err;
    }
  };

  const dayResults = [];
  const skippedDates = [];
  for (let i = 0; i < dates.length; i += 1) {
    const d = dates[i];
    const daySpot = spotByDate.get(d) || [];
    if (!daySpot.length) {
      skippedDates.push({ date: d, reason: 'No 15m Spot candles (holiday)' });
      continue;
    }
    const first = daySpot[0];
    const rawOpen = Number(Array.isArray(first) ? first[1] : first?.open);
    const spotOpenRs = rawOpen > 0 ? rawOpen / 100 : Number(meta.atmReference || 0);
    const chosen = pickDayAtmStrike(rows, spotOpenRs);
    if (!chosen) {
      skippedDates.push({ date: d, reason: 'No strike found' });
      continue;
    }
    const from = Date.parse(`${d}T00:00:00+05:30`);
    const to = Math.min(Date.now(), Date.parse(`${d}T16:00:00+05:30`));
    if (i > 0) await new Promise((r) => setTimeout(r, dates.length > 10 ? 220 : 150));
    try {
      const ce = await fetchWithRetry({ instrumentId: chosen.CE.id, size: '15m', from, to, oi: true });
      const pe = await fetchWithRetry({ instrumentId: chosen.PE.id, size: '15m', from, to, oi: true });
      if (!(ce.candles?.length) || !(pe.candles?.length)) {
        skippedDates.push({ date: d, reason: 'No 15m option candles' });
        continue;
      }
      const res = runStrategy1Day({ date: d, allSpot15m, ce15m: ce.candles, pe15m: pe.candles, config: cfg });
      const weekday = new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'Asia/Kolkata' });
      dayResults.push({
        ...res,
        weekday,
        selectedStrike: chosen.strike,
        symbolCE: chosen.CE.symbol,
        symbolPE: chosen.PE.symbol,
        dayOpenSpot: spotOpenRs > 0 ? Number(spotOpenRs.toFixed(1)) : null,
      });
    } catch (err) {
      skippedDates.push({ date: d, reason: err.message });
    }
  }

  return {
    strategy: 'S1_ALL_TOUCH_15M',
    expiry: targetExpiry,
    candleSize: '15m',
    requestedDays: dates.length,
    fromDate: dates[0] || null,
    toDate: dates[dates.length - 1] || null,
    customRange: useCustom,
    datesChecked: dates,
    skippedDates,
    config: cfg,
    summary: aggregateExpiryDays(dayResults),
    days: dayResults,
  };
}

async function backtestAllStrategies({ expiry = null, days = 5, fromDate = null, toDate = null, config = {} } = {}) {
  const cfg = normalizeLabConfig(config);
  const useCustom = Boolean(fromDate && toDate);
  const count = Math.max(1, Math.min(35, Math.round(Number(days) || 5)));
  const meta = await marketData.contracts('NIFTY', null, true);
  const targetExpiry = expiry && meta.expiries?.includes(expiry) ? expiry : meta.expiries?.[0];
  if (!targetExpiry) {
    throw Object.assign(new Error('No active NIFTY expiry available.'), { status: 400 });
  }
  const rows = (meta.contracts || [])
    .filter((x) => x.expiry === targetExpiry && x.CE && x.PE)
    .sort((a, b) => Number(a.strike) - Number(b.strike));
  if (!rows.length) {
    throw Object.assign(new Error(`No paired NIFTY strikes found for ${targetExpiry}.`), { status: 400 });
  }
  if (!meta.indexId) {
    throw Object.assign(new Error('NIFTY Spot Index instrument unavailable from SAHI.'), { status: 503 });
  }
  const dates = useCustom
    ? weekdaysBetweenIST(String(fromDate), String(toDate), 35)
    : recentWeekdaysIST(mongoStore.todayIST(), count);

  const warmFrom = Date.parse(`${dates[0]}T00:00:00+05:30`) - 7 * 24 * 60 * 60 * 1000;
  const rangeTo = Math.min(Date.now(), Date.parse(`${dates[dates.length - 1]}T16:00:00+05:30`));

  const fetchWithRetry = async (opts) => {
    try {
      return await marketData.candles(opts);
    } catch (err) {
      if (err?.status === 429 || /rate limit/i.test(String(err?.message || ''))) {
        await new Promise((r) => setTimeout(r, 1500));
        return marketData.candles(opts);
      }
      throw err;
    }
  };

  // Single Spot 5m fetch (warmed up 7 days) -> resample 15m Spot directly (zero extra API call!)
  const spot5Res = await fetchWithRetry({ instrumentId: meta.indexId, size: '5m', from: warmFrom, to: rangeTo });
  const allSpot5m = normalizeBars(spot5Res.candles || []);
  const allSpot15m = resampleCandles(allSpot5m, 900000);
  const spot5ByDate = new Map();
  for (const bar of allSpot5m) {
    const dk = istDateOf(bar.timestamp);
    if (!spot5ByDate.has(dk)) spot5ByDate.set(dk, []);
    spot5ByDate.get(dk).push(bar);
  }

  const dayBundles = [];
  const skippedDates = [];
  for (let i = 0; i < dates.length; i += 1) {
    const d = dates[i];
    const daySpot = spot5ByDate.get(d) || [];
    if (!daySpot.length) {
      skippedDates.push({ date: d, reason: 'No Spot candles (holiday)' });
      continue;
    }
    const spotOpenRs = daySpot[0].open > 0 ? daySpot[0].open / 100 : Number(meta.atmReference || 0);
    const chosen = pickDayAtmStrike(rows, spotOpenRs);
    if (!chosen) {
      skippedDates.push({ date: d, reason: 'No strike found' });
      continue;
    }
    const from = Date.parse(`${d}T00:00:00+05:30`);
    const to = Math.min(Date.now(), Date.parse(`${d}T16:00:00+05:30`));
    if (i > 0) await new Promise((r) => setTimeout(r, dates.length > 10 ? 220 : 150));
    try {
      const ce = await fetchWithRetry({ instrumentId: chosen.CE.id, size: '5m', from, to, oi: true });
      const pe = await fetchWithRetry({ instrumentId: chosen.PE.id, size: '5m', from, to, oi: true });
      const ce5m = normalizeBars(ce.candles || []);
      const pe5m = normalizeBars(pe.candles || []);
      if (!ce5m.length || !pe5m.length) {
        skippedDates.push({ date: d, reason: 'No 5m option candles' });
        continue;
      }
      const weekday = new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'Asia/Kolkata' });
      dayBundles.push({
        date: d,
        weekday,
        selectedStrike: chosen.strike,
        dayOpenSpot: spotOpenRs > 0 ? Number(spotOpenRs.toFixed(1)) : null,
        ce5m,
        pe5m,
        ce15m: resampleCandles(ce5m, 900000),
        pe15m: resampleCandles(pe5m, 900000),
      });
    } catch (err) {
      skippedDates.push({ date: d, reason: err.message });
    }
  }

  const lab = runStrategyLab({ allSpot5m, allSpot15m, dayBundles, config: cfg });
  return {
    strategy: 'ALL_10_LAB',
    expiry: targetExpiry,
    fromDate: dates[0] || null,
    toDate: dates[dates.length - 1] || null,
    customRange: useCustom,
    datesChecked: dates,
    skippedDates,
    ...lab,
  };
}

async function backtestDonchian10({ expiry = null, days = 5, fromDate = null, toDate = null, config = {} } = {}) {
  const cfg = normalizeDonchian10Config(config);
  const useCustom = Boolean(fromDate && toDate);
  const count = Math.max(1, Math.min(35, Math.round(Number(days) || 5)));
  const meta = await marketData.contracts('NIFTY', null, true);
  const targetExpiry = expiry && meta.expiries?.includes(expiry) ? expiry : meta.expiries?.[0];
  if (!targetExpiry) {
    throw Object.assign(new Error('No active NIFTY expiry available.'), { status: 400 });
  }
  const rows = (meta.contracts || [])
    .filter((x) => x.expiry === targetExpiry && x.CE && x.PE)
    .sort((a, b) => Number(a.strike) - Number(b.strike));
  if (!rows.length) {
    throw Object.assign(new Error(`No paired NIFTY strikes found for ${targetExpiry}.`), { status: 400 });
  }
  if (!meta.indexId) {
    throw Object.assign(new Error('NIFTY Spot Index instrument unavailable from SAHI.'), { status: 503 });
  }
  const dates = useCustom
    ? weekdaysBetweenIST(String(fromDate), String(toDate), 35)
    : recentWeekdaysIST(mongoStore.todayIST(), count);

  const warmFrom = Date.parse(`${dates[0]}T00:00:00+05:30`) - 7 * 24 * 60 * 60 * 1000;
  const rangeTo = Math.min(Date.now(), Date.parse(`${dates[dates.length - 1]}T16:00:00+05:30`));

  const fetchWithRetry = async (opts) => {
    try {
      return await marketData.candles(opts);
    } catch (err) {
      if (err?.status === 429 || /rate limit/i.test(String(err?.message || ''))) {
        await new Promise((r) => setTimeout(r, 1500));
        return marketData.candles(opts);
      }
      throw err;
    }
  };

  const spot5Res = await fetchWithRetry({ instrumentId: meta.indexId, size: '5m', from: warmFrom, to: rangeTo });
  const allSpot5m = normalizeBars(spot5Res.candles || []);
  const spot5ByDate = new Map();
  for (const bar of allSpot5m) {
    const dk = istDateOf(bar.timestamp);
    if (!spot5ByDate.has(dk)) spot5ByDate.set(dk, []);
    spot5ByDate.get(dk).push(bar);
  }

  const dayBundles = [];
  const skippedDates = [];
  for (let i = 0; i < dates.length; i += 1) {
    const d = dates[i];
    const daySpot = spot5ByDate.get(d) || [];
    if (!daySpot.length) {
      skippedDates.push({ date: d, reason: 'No Spot candles (holiday)' });
      continue;
    }
    const spotOpenRs = daySpot[0].open > 0 ? daySpot[0].open / 100 : Number(meta.atmReference || 0);
    const chosen = pickDayAtmStrike(rows, spotOpenRs);
    if (!chosen) {
      skippedDates.push({ date: d, reason: 'No strike found' });
      continue;
    }
    const from = Date.parse(`${d}T00:00:00+05:30`);
    const to = Math.min(Date.now(), Date.parse(`${d}T16:00:00+05:30`));
    if (i > 0) await new Promise((r) => setTimeout(r, dates.length > 10 ? 220 : 150));
    try {
      const ce = await fetchWithRetry({ instrumentId: chosen.CE.id, size: '5m', from, to, oi: true });
      const pe = await fetchWithRetry({ instrumentId: chosen.PE.id, size: '5m', from, to, oi: true });
      const ce5m = normalizeBars(ce.candles || []);
      const pe5m = normalizeBars(pe.candles || []);
      if (!ce5m.length || !pe5m.length) {
        skippedDates.push({ date: d, reason: 'No 5m option candles' });
        continue;
      }
      const weekday = new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'Asia/Kolkata' });
      dayBundles.push({
        date: d,
        weekday,
        selectedStrike: chosen.strike,
        dayOpenSpot: spotOpenRs > 0 ? Number(spotOpenRs.toFixed(1)) : null,
        ce5m,
        pe5m,
      });
    } catch (err) {
      skippedDates.push({ date: d, reason: err.message });
    }
  }

  const res = runDonchian10Backtest({ allSpot5m, dayBundles, config: cfg });
  return {
    strategy: 'DONCHIAN_10',
    expiry: targetExpiry,
    candleSize: '5m',
    fromDate: dates[0] || null,
    toDate: dates[dates.length - 1] || null,
    customRange: useCustom,
    datesChecked: dates,
    skippedDates,
    config: cfg,
    ...res,
  };
}

module.exports = {
  arm,
  disarm,
  exitNow,
  sync,
  status,
  backtest,
  backtestExpiryDays,
  backtestStrategy1,
  backtestDonchian10,
  backtestAllStrategies,
  recentWeekdaysIST,
  weekdaysBetweenIST,
  pickDayAtmStrike,
  aggregateExpiryDays,
  hasV1Conflict,
  resolvedFilledQty,
  scoreStrikeForScalp,
  rankStrikesForScalp,
  recommendDynamicStrike,
};
