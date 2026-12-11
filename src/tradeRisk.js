function marketRiskLimits(env = process.env) {
  // Retain compatibility with existing deployments while allowing each market
  // to override the old shared value independently.
  const legacy = Number(env.MAX_TRADE_RISK_INR);
  const fallback = Number.isFinite(legacy) && legacy > 0 ? legacy : 1000;
  const read = key => {
    const configured = Number(env[key]);
    return Number.isFinite(configured) && configured > 0 ? configured : fallback;
  };
  return { NIFTY: read('MAX_TRADE_RISK_NIFTY_INR'), GOLDM: read('MAX_TRADE_RISK_GOLDM_INR') };
}

function maxTradeRiskForSymbol(symbol, limits = marketRiskLimits()) {
  const value = String(symbol || '').toUpperCase();
  if (value.includes('NIFTY')) return Number(limits.NIFTY ?? limits.maxTradeRiskNiftyInr ?? limits.maxTradeRiskInr ?? 1000);
  if (value.includes('GOLDM') || value.includes('GOLD MINI')) return Number(limits.GOLDM ?? limits.maxTradeRiskGoldmInr ?? limits.maxTradeRiskInr ?? 1000);
  return Number(limits.NIFTY ?? limits.maxTradeRiskNiftyInr ?? limits.maxTradeRiskInr ?? 1000);
}

function sameContract(position, order) {
  const positionId = String(position.instrument_id ?? position.instrumentId ?? '').trim();
  const orderId = String(order.instrument_id ?? order.instrumentId ?? '').trim();
  const normalize = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const positionSymbol = normalize(position.symbol || position.tradingsymbol || position.trading_symbol);
  const orderSymbol = normalize(order.symbol || order.tradingsymbol || order.trading_symbol);
  if (positionId && orderId && positionId === orderId) return true;
  // Some SAHI account snapshots use different ID aliases for the same
  // contract. Fall back to an exact normalized trading-symbol match.
  return Boolean(positionSymbol && orderSymbol && positionSymbol === orderSymbol);
}

function isStopType(value) {
  const type = String(value || '').toUpperCase().replaceAll('-', '').replaceAll('_', '').replaceAll(' ', '');
  return type.startsWith('SL') || type.includes('STOPLOSS') || type.includes('STOPLIMIT') || type.includes('STOPMARKET');
}

function accountRiskBudget(positions, orders, multipliers, dailyLossLimit, perTradeLimits) {
  const realizedPnl = positions.reduce((sum, position) => sum + Number(position.realised_pnl || 0) / 100, 0);
  let reservedOpenRisk = 0;
  let pendingEntryRisk = 0;
  const unprotected = [];

  for (const position of positions.filter(item => Number(item.net_qty || 0) !== 0)) {
    const symbol = String(position.symbol || position.tradingsymbol || position.trading_symbol || '').toUpperCase();
    if (!symbol.includes('NIFTY') && !symbol.includes('GOLDM')) continue;
    const netQty = Number(position.net_qty || 0);
    const quantity = Math.abs(netQty);
    const multiplier = Number(multipliers[String(position.instrument_id)]);
    const average = Number(position.net_avg_price || 0) / 100;
    if (netQty < 0 || !(multiplier > 0) || !(average > 0)) {
      unprotected.push(symbol || String(position.instrument_id || 'unknown contract'));
      continue;
    }

    const stops = orders.filter(order => {
      const status = String(order.status || order.order_status || order.orderStatus || '').toUpperCase().replace(/[^A-Z]/g, '');
      const side = String(order.txn_type || order.transaction_type || order.transactionType || '').toUpperCase();
      const type = order.order_type || order.orderType || order.type;
      return sameContract(position, order) && ['OPEN', 'OPENPARTIAL', 'OPENPENDING', 'TRIGGERPENDING', 'TRIGGERWAIT', 'TRIGGERWAITING', 'PENDING'].includes(status)
        && isStopType(type) && (!side || ['S', 'SELL'].includes(side));
    }).sort((a, b) => Number(a.trigger_price || 0) - Number(b.trigger_price || 0));

    let uncovered = quantity;
    for (const order of stops) {
      const orderQty = Number(order.qty ?? order.quantity ?? order.order_quantity ?? order.orderQty);
      const filled = Number(order.filled_qty ?? order.filledQty ?? order.filled_quantity ?? 0);
      const trigger = Number(order.trigger_price ?? order.triggerPrice ?? 0) / 100;
      const limit = Number(order.price ?? order.limit_price ?? order.limitPrice ?? 0) / 100;
      if (!(orderQty > 0) || !(trigger > 0)) continue;
      const covered = Math.min(uncovered, Math.max(0, orderQty - filled));
      if (!covered) continue;
      const conservativeFill = limit > 0 ? Math.min(trigger, limit) : trigger;
      // A sell stop above a long entry is not downside protection.
      if (conservativeFill >= average) continue;
      reservedOpenRisk += Math.max(0, average - conservativeFill) * covered * multiplier;
      uncovered -= covered;
      if (uncovered <= 0) break;
    }
    if (uncovered > 0) unprotected.push(symbol || String(position.instrument_id || 'unknown contract'));
  }

  for (const order of orders) {
    const symbol = String(order.symbol || order.tradingsymbol || order.trading_symbol || '').toUpperCase();
    const status = String(order.status || order.order_status || order.orderStatus || '').toUpperCase().replace(/[^A-Z]/g, '');
    const side = String(order.txn_type || order.transaction_type || order.transactionType || '').toUpperCase();
    const type = String(order.order_type || order.orderType || order.type || '').toUpperCase();
    const quantity = Number(order.qty ?? order.quantity ?? order.order_quantity ?? order.orderQty);
    const filled = Number(order.filled_qty ?? order.filledQty ?? 0);
    const remaining = Math.max(0, quantity - filled);
    if ((symbol.includes('NIFTY') || symbol.includes('GOLDM'))
      && ['OPEN', 'OPENPARTIAL', 'OPENPENDING', 'TRIGGERPENDING', 'TRIGGERWAIT', 'TRIGGERWAITING', 'PENDING'].includes(status)
      && ['B', 'BUY'].includes(side) && isStopType(type) && quantity > 0 && remaining > 0) {
      pendingEntryRisk += maxTradeRiskForSymbol(symbol, perTradeLimits) * (remaining / quantity);
    }
  }

  const remainingDailyRisk = unprotected.length
    ? 0
    : Number(dailyLossLimit) + realizedPnl - reservedOpenRisk - pendingEntryRisk;
  return { realizedPnl, reservedOpenRisk, pendingEntryRisk, remainingDailyRisk, unprotected };
}

function adjustStopToRisk({ entryPrice, referenceStop, quantity, multiplier = 1, riskBudget, tickSize = 0.05, exitBufferPrice = 0 }) {
  const entry = Number(entryPrice);
  const original = Number(referenceStop);
  const units = Number(quantity) * Number(multiplier);
  const budget = Number(riskBudget);
  const tick = Number(tickSize);
  const buffer = Math.max(0, Number(exitBufferPrice) || 0);
  if (!(entry > 0 && original > 0 && units > 0 && budget > 0 && tick > 0) || original >= entry) return null;

  const maxDistance = budget / units - buffer;
  if (!(maxDistance > 0)) return null;
  const rawStop = entry - maxDistance;
  const roundedStop = Math.ceil((rawStop / tick) - 1e-8) * tick;
  const stop = Number(Math.max(original, roundedStop).toFixed(2));
  if (!(stop < entry)) return null;
  const estimatedRisk = Number(((entry - stop + buffer) * units).toFixed(2));
  if (estimatedRisk > budget + 0.01) return null;
  return { stop, estimatedRisk, adjusted: stop > original + 0.001 };
}

// Apply a hard per-entry loss limit after the entry has filled. The returned
// stop is rounded upward for a long position and reserves room for the SL-LMT
// limit gap. If one tick plus the gap alone exceeds the budget, use the nearest
// valid protective tick and report that the requested cap is not achievable.
function limitStopAtRisk({ entryPrice, referenceStop, quantity, multiplier = 1, maxLoss, tickSize = 0.05, exitBufferPrice = 0.5 }) {
  const entry = Number(entryPrice);
  const requestedStop = Number(referenceStop);
  const units = Number(quantity) * Number(multiplier);
  const budget = Number(maxLoss);
  const tick = Number(tickSize);
  const buffer = Math.max(0, Number(exitBufferPrice) || 0);
  if (!(entry > 0 && requestedStop > 0 && units > 0 && budget > 0 && tick > 0) || requestedStop >= entry) return null;

  const strategyStop = Number((Math.ceil((requestedStop / tick) - 1e-8) * tick).toFixed(2));
  if (!(strategyStop < entry)) return null;
  const existingRisk = Number(((entry - strategyStop + buffer) * units).toFixed(2));
  if (existingRisk <= budget + 0.01) return { stop: strategyStop, estimatedRisk: existingRisk, adjusted: strategyStop > requestedStop + 0.001, thresholdMet: true };

  const maxDistance = budget / units - buffer;
  let candidate;
  if (maxDistance > tick) {
    candidate = Number((Math.ceil(((entry - maxDistance) / tick) - 1e-8) * tick).toFixed(2));
  } else {
    candidate = Number((Math.floor(((entry - 1e-8) / tick) + 1e-8) * tick).toFixed(2));
  }
  const stop = Math.min(entry - tick, Math.max(strategyStop, candidate));
  const actualRisk = Number(((entry - stop + buffer) * units).toFixed(2));
  return { stop, estimatedRisk: actualRisk, adjusted: stop > requestedStop + 0.001, thresholdMet: actualRisk <= budget + 0.01 };
}

// Preserve the strategy's stop reference; use the configured risk amount only
// as an entry gate. The protective sell stop rounds upward to a valid tick.
function estimateStopRisk({ entryPrice, referenceStop, quantity, multiplier = 1, tickSize = 0.05, exitBufferPrice = 0.5 }) {
  const entry = Number(entryPrice);
  const requestedStop = Number(referenceStop);
  const units = Number(quantity) * Number(multiplier);
  const tick = Number(tickSize);
  const buffer = Math.max(0, Number(exitBufferPrice) || 0);
  if (!(entry > 0 && requestedStop > 0 && units > 0 && tick > 0) || requestedStop >= entry) return null;
  const stop = Number((Math.ceil((requestedStop / tick) - 1e-8) * tick).toFixed(2));
  if (!(stop > 0 && stop < entry)) return null;
  const estimatedRisk = Number(((entry - stop + buffer) * units).toFixed(2));
  return { stop, estimatedRisk, requestedStop, adjusted: stop > requestedStop + 0.001 };
}

module.exports = { accountRiskBudget, adjustStopToRisk, estimateStopRisk, limitStopAtRisk, marketRiskLimits, maxTradeRiskForSymbol, sameContract };
