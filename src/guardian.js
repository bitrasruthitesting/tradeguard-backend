const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const stateFile = path.join(__dirname, '..', 'data', 'guardian-state.json');
let state = { protections: {}, alerts: [], seen: {}, dailyRealizedPnl: 0 };
try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch {}
function save() {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}
const keyOf = p => `${p.exchange_segment}:${p.symbol}:${p.product}`;
const pushAlert = (alert) => {
  const key = `${alert.type}:${alert.positionKey || ''}:${alert.title}`;
  const existing = state.alerts.find(a => a.key === key && Date.now() - a.createdAt < 15 * 60_000 && !a.acknowledged);
  if (existing) { existing.updatedAt = Date.now(); existing.details = alert.details; return; }
  state.alerts.unshift({ id: crypto.randomUUID(), key, createdAt: Date.now(), updatedAt: Date.now(), acknowledged: false, ...alert });
  state.alerts = state.alerts.slice(0, 100);
};

function evaluate({ positions, orders, quotes, multipliers, status, config }) {
  const active = positions.filter(p => Number(p.net_qty) !== 0).map(p => {
    const quote = quotes[String(p.instrument_id)];
    const ltpPaise = quote?.last_trade_price ?? null;
    const avgPaise = Number(p.net_avg_price || 0);
    const qty = Number(p.net_qty || 0);
    const priceMultiplier = multipliers[String(p.instrument_id)] ?? null;
    const pnl = ltpPaise == null || priceMultiplier == null ? null : ((ltpPaise - avgPaise) * qty * priceMultiplier) / 100;
    const positionKey = keyOf(p);
    const protection = state.protections[positionKey] || null;
    return { ...p, positionKey, ltp: ltpPaise == null ? null : ltpPaise / 100, entryPrice: avgPaise / 100, priceMultiplier, pnl, quoteTime: quote?.last_trade_time || null, quote, protection };
  });

  const pendingStops = orders.filter(o => ['SL-LMT', 'SL-MKT'].includes(o.order_type) && ['Open', 'OpenPartial'].includes(o.status));
  for (const p of active) {
    if (p.ltp == null) {
      pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'Live price unavailable', message: `${p.symbol}: do not assume the position is protected. Verify your broker directly.`, positionKey: p.positionKey, action: 'Use your broker to confirm current price and any protective order.' });
      continue;
    }
    if (p.priceMultiplier == null) {
      pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'Contract multiplier unavailable', message: `${p.symbol}: P&L is withheld because SAHI's current scrip-master multiplier could not be loaded.`, positionKey: p.positionKey, action: 'Verify P&L in your broker; do not rely on a calculated value until instrument data is available.' });
    }
    const lotSize = Number(config.lotSizes[p.symbol]);
    const maxLots = /NIFTY/i.test(p.symbol) ? config.maxLotsNifty : /GOLD/i.test(p.symbol) ? config.maxLotsGold : null;
    if (lotSize > 0 && maxLots && Math.abs(Number(p.net_qty)) > lotSize * maxLots) pushAlert({ type: 'CRITICAL', priority: 'P0', title: 'Position size limit exceeded', message: `${p.symbol}: position is above ${maxLots} configured lot(s), using the supplied scrip-master lot size.`, positionKey: p.positionKey, action: 'Do not add to this position. Review size in your broker.' });
    const lossLimit = Number(config.maxTradeRiskInr);
    if (p.pnl <= -lossLimit) pushAlert({ type: 'CRITICAL', priority: 'P0', title: 'Trade risk limit reached', message: `${p.symbol}: open loss is ₹${Math.abs(p.pnl).toFixed(2)}; configured risk limit is ₹${lossLimit}.`, positionKey: p.positionKey, action: 'Follow your predefined protective exit plan. Never widen your stop.' });
    if (p.protection?.stopLoss != null) {
      const breached = Number(p.net_qty) > 0 ? p.ltp <= p.protection.stopLoss : p.ltp >= p.protection.stopLoss;
      if (breached) pushAlert({ type: 'CRITICAL', priority: 'P0', title: 'Your defined stop level was reached', message: `${p.symbol}: last price ₹${p.ltp.toFixed(2)} crossed your saved stop level ₹${p.protection.stopLoss.toFixed(2)}.`, positionKey: p.positionKey, action: 'Check the broker for executable price and order status; this alert does not place an exit.' });
      if (p.protection.target != null && (Number(p.net_qty) > 0 ? p.ltp >= p.protection.target : p.ltp <= p.protection.target)) pushAlert({ type: 'PROFIT', priority: 'P2', title: 'Target level reached', message: `${p.symbol}: price reached your saved target ₹${p.protection.target.toFixed(2)}.`, positionKey: p.positionKey, action: 'Review your plan and broker position. No order is placed automatically.' });
    }
    const sameInstrumentOrders = orders.filter(o => o.symbol === p.symbol && o.exchange_segment === p.exchange_segment);
    const rejectedStop = sameInstrumentOrders.find(o => ['SL-LMT', 'SL-MKT'].includes(o.order_type) && o.status === 'Rejected');
    if (rejectedStop) pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'Protective order rejected', message: `${p.symbol}: SAHI reports a rejected stop order${rejectedStop.rejection_reason ? ` (${rejectedStop.rejection_reason})` : ''}.`, positionKey: p.positionKey, action: 'Check the position and protection in your broker immediately. This app cannot submit a replacement.' });
    else {
      const stop = pendingStops.find(o => o.symbol === p.symbol && o.exchange_segment === p.exchange_segment);
      if (!stop) pushAlert({ type: 'SYSTEM', priority: 'P1', title: 'Protective order not confirmed', message: `${p.symbol}: no open stop order was found in the current SAHI order snapshot.`, positionKey: p.positionKey, action: 'Verify protection directly in SAHI; this read-only app cannot place or amend a stop.' });
    }
  }

  const openPnl = active.some(p => p.pnl == null) ? null : active.reduce((sum, p) => sum + p.pnl, 0);
  const realizedPnl = positions.reduce((sum, p) => sum + Number(p.realised_pnl || 0) / 100, 0);
  const dailyPnl = openPnl == null ? null : openPnl + realizedPnl;
  if (dailyPnl != null && dailyPnl <= -Number(config.maxDailyLossInr)) pushAlert({ type: 'EMOTIONAL', priority: 'P0', title: 'Daily loss limit reached', message: `Today's realized and open P&L is ₹${dailyPnl.toFixed(2)}. Your configured daily limit is ₹${config.maxDailyLossInr}.`, action: 'Stop opening new trades and take a break. Trading lock is a reminder only; SAHI order entry remains manual.' });
  if ((!status.connected || status.stale) && sahiConfigured()) pushAlert({ type: 'SYSTEM', priority: 'P0', title: status.stale ? 'SAHI data is stale' : 'SAHI data connection unavailable', message: status.error || 'Live account data is unavailable or older than the freshness limit.', action: 'Check your broker directly. Do not rely on stale prices or protection status.' });
  save();
  return { positions: active, alerts: state.alerts, dailyOpenPnl: openPnl, dailyPnl, protectionCount: Object.keys(state.protections).length };
}
function sahiConfigured() { return process.env.SAHI_KEY_ID && process.env.SAHI_API_SECRET; }
function getState() { return state; }
function saveProtection(positionKey, body, positions) {
  const position = positions.find(p => keyOf(p) === positionKey);
  if (!position) throw new Error('Position not found or no longer open.');
  const current = state.protections[positionKey];
  const nextStop = body.stopLoss == null || body.stopLoss === '' ? null : Number(body.stopLoss);
  const target = body.target == null || body.target === '' ? null : Number(body.target);
  if ([nextStop, target].some(v => v != null && (!Number.isFinite(v) || v <= 0))) throw new Error('Stop and target must be positive prices.');
  if (current?.stopLoss != null && nextStop != null) {
    const long = Number(position.net_qty) > 0;
    if ((long && nextStop < current.stopLoss) || (!long && nextStop > current.stopLoss)) throw new Error('A saved stop cannot be widened.');
  }
  if (current?.stopLoss != null && nextStop == null) throw new Error('A saved stop cannot be removed while the position is open.');
  state.protections[positionKey] = { stopLoss: nextStop, target, updatedAt: Date.now() };
  save();
  return state.protections[positionKey];
}
function acknowledge(id) { const alert = state.alerts.find(a => a.id === id); if (alert) { alert.acknowledged = true; save(); } return alert; }

module.exports = { evaluate, getState, saveProtection, acknowledge, pushAlert };
