const { createHash } = require('node:crypto');

function numberOrNull(value) {
  if (value === '' || value == null) return null;
  const valueNumber = Number(value);
  return Number.isFinite(valueNumber) ? valueNumber : null;
}

function toDate(value) {
  if (value == null || value === '') return null;
  const numeric = Number(value);
  const date = Number.isFinite(numeric) && numeric > 0
    ? new Date(numeric < 1e12 ? numeric * 1000 : numeric)
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function istDate(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
} 

function normalizeOrder(order, capturedAt = new Date()) {
  const symbol = String(order.symbol || order.trading_symbol || order.tradingsymbol || '').trim().toUpperCase();
  const market = symbol.startsWith('NIFTY') ? 'NIFTY' : symbol.startsWith('GOLDM') ? 'GOLDM' : null;
  if (!market) return null;
  const orderId = String(order.order_id ?? order.orderId ?? order.id ?? '').trim();
  if (!orderId) return null;
  const time = toDate(order.created_at ?? order.placed_at ?? order.order_time ?? order.exchange_time ?? order.last_modified_at) || capturedAt;
  const avgPriceRaw = numberOrNull(order.avg_price ?? order.average_price ?? order.averagePrice);
  const orderPriceRaw = numberOrNull(order.price ?? order.order_price ?? order.limit_price);
  const triggerPriceRaw = numberOrNull(order.trigger_price ?? order.triggerPrice);
  const normalized = {
    orderId,
    market,
    date: istDate(time),
    orderTime: time.toISOString(),
    symbol,
    side: String(order.txn_type ?? order.transaction_type ?? order.side ?? '').toUpperCase(),
    status: String(order.status ?? order.order_status ?? 'UNKNOWN').toUpperCase(),
    qty: numberOrNull(order.qty ?? order.quantity) ?? 0,
    filledQty: numberOrNull(order.filled_qty ?? order.filledQty ?? order.filled_quantity) ?? 0,
    avgPriceRaw,
    avgPriceInr: avgPriceRaw == null ? null : avgPriceRaw / 100,
    orderPriceRaw,
    orderPriceInr: orderPriceRaw == null ? null : orderPriceRaw / 100,
    triggerPriceRaw,
    triggerPriceInr: triggerPriceRaw == null ? null : triggerPriceRaw / 100,
    orderType: String(order.order_type ?? order.orderType ?? ''),
    product: String(order.product ?? ''),
    exchangeSegment: String(order.exchange_segment ?? order.exchange ?? ''),
    exchangeOrderId: String(order.exchange_order_id ?? order.exchangeOrderId ?? ''),
    validity: String(order.validity ?? ''),
    rejectionReason: String(order.rejection_reason ?? order.reject_reason ?? ''),
    rawOrder: order
  };
  normalized.snapshotSignature = createHash('sha1').update(JSON.stringify({
    status: normalized.status, side: normalized.side, qty: normalized.qty, filledQty: normalized.filledQty,
    avgPriceRaw, orderPriceRaw, triggerPriceRaw, orderType: normalized.orderType,
    product: normalized.product, rejectionReason: normalized.rejectionReason
  })).digest('hex');
  return normalized;
}

function summarize(orders) {
  const grouped = new Map();
  for (const order of orders) {
    const key = order.symbol;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(order);
  }

  const matches = [];
  for (const [symbol, dayOrders] of grouped) {
    dayOrders.sort((a, b) => String(a.orderTime).localeCompare(String(b.orderTime)) || String(a.orderId).localeCompare(String(b.orderId), undefined, { numeric: true }));
    const openLots = [];
    for (const order of dayOrders) {
      const side = ['B', 'BUY'].includes(order.side) ? 1 : ['S', 'SELL'].includes(order.side) ? -1 : 0;
      let remaining = Math.max(0, Number(order.filledQty) || 0);
      const price = numberOrNull(order.avgPriceInr);
      if (!side || !remaining || price == null) continue;
      while (remaining > 0 && openLots.length && openLots[0].direction !== side) {
        const lot = openLots[0];
        const quantity = Math.min(remaining, lot.quantity);
        const pnl = (price - lot.price) * quantity * lot.direction;
        const isBuyFirst = lot.direction > 0;
        matches.push({
          date: order.date,
          symbol,
          entryOrderId: isBuyFirst ? lot.orderId : order.orderId,
          exitOrderId: isBuyFirst ? order.orderId : lot.orderId,
          entryTime: isBuyFirst ? lot.orderTime : order.orderTime,
          exitTime: isBuyFirst ? order.orderTime : lot.orderTime,
          quantity,
          entryPrice: isBuyFirst ? lot.price : price,
          exitPrice: isBuyFirst ? price : lot.price,
          grossPnl: pnl
        });
        lot.quantity -= quantity;
        remaining -= quantity;
        if (!lot.quantity) openLots.shift();
      }
      if (remaining > 0) openLots.push({ direction: side, quantity: remaining, price, orderId: order.orderId, orderTime: order.orderTime });
    }
  }

  const dayMap = new Map();
  for (const order of orders) {
    if (!dayMap.has(order.date)) dayMap.set(order.date, { date: order.date, orderCount: 0, filledOrders: 0, filledQty: 0, openOrders: 0, cancelledOrRejected: 0, realizedPnl: 0, closedTrades: 0, wins: 0, losses: 0 });
    const day = dayMap.get(order.date);
    day.orderCount += 1;
    day.filledQty += Math.max(0, Number(order.filledQty) || 0);
    if ((Number(order.filledQty) || 0) > 0) day.filledOrders += 1;
    if (/^(OPEN|OPENPARTIAL|PENDING|TRIGGERPENDING)$/.test(String(order.status).replace(/[-_ ]/g, '').toUpperCase())) day.openOrders += 1;
    if (/CANCEL|REJECT|EXPIRE/.test(String(order.status).toUpperCase())) day.cancelledOrRejected += 1;
  }
  for (const trade of matches) {
    const day = dayMap.get(trade.date);
    if (!day) continue;
    day.realizedPnl += trade.grossPnl;
    day.closedTrades += 1;
    if (trade.grossPnl > 0) day.wins += 1;
    else if (trade.grossPnl < 0) day.losses += 1;
  }
  const days = [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const winners = matches.filter(item => item.grossPnl > 0);
  const losers = matches.filter(item => item.grossPnl < 0);
  const gains = winners.reduce((sum, item) => sum + item.grossPnl, 0);
  const losses = Math.abs(losers.reduce((sum, item) => sum + item.grossPnl, 0));
  const summary = {
    orderCount: orders.length,
    filledOrders: orders.filter(item => (Number(item.filledQty) || 0) > 0).length,
    filledQty: orders.reduce((sum, item) => sum + Math.max(0, Number(item.filledQty) || 0), 0),
    openOrders: orders.filter(item => /^(OPEN|OPENPARTIAL|PENDING|TRIGGERPENDING)$/.test(String(item.status).replace(/[-_ ]/g, '').toUpperCase())).length,
    cancelledOrRejected: orders.filter(item => /CANCEL|REJECT|EXPIRE/.test(String(item.status).toUpperCase())).length,
    realizedPnl: matches.reduce((sum, item) => sum + item.grossPnl, 0),
    closedTrades: matches.length,
    wins: winners.length,
    losses: losers.length,
    winRate: matches.length ? (winners.length / matches.length) * 100 : null,
    averageWin: winners.length ? gains / winners.length : null,
    averageLoss: losers.length ? -losses / losers.length : null,
    profitFactor: losses ? gains / losses : gains > 0 ? null : 0
  };
  return { summary, days, matches };
}

module.exports = { normalizeOrder, summarize };
