const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const tradeRisk = require('./tradeRisk');
const mongoStore = require('./mongoStore');

const stateFile = path.join(__dirname, '..', 'data', 'guardian-state.json');
let state = { protections: {}, alerts: [], seen: {}, dailyRealizedPnl: 0 };
try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch {}
function save() {
  if (mongoStore.status().connected) {
    mongoStore.saveGuardianState(state).catch(error => console.error(`Could not persist guardian state to MongoDB: ${error.message}`));
    return;
  }
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}
const keyOf = p => `${p.exchange_segment}:${p.symbol}:${p.product}`;
const normalizeText = value => String(value || '').trim().toUpperCase().replace(/[\s_]+/g, '-');
function sameSegment(positionSegment, orderSegment) {
  const position = normalizeText(positionSegment);
  const order = normalizeText(orderSegment);
  if (!position || !order || position === order) return true;
  const commoditySegments = new Set(['MCX', 'NCOM', 'COMMODITY']);
  return commoditySegments.has(position) && commoditySegments.has(order);
}
function isStopOrder(order) {
  const type = normalizeText(order.order_type || order.orderType);
  return new Set(['SL', 'SL-L', 'SL-M', 'SL-LMT', 'SL-MKT', 'STOP', 'STOP-LOSS', 'STOPLOSS', 'STOP-LIMIT', 'STOP-MARKET', 'STOP-LOSS-LIMIT', 'STOP-LOSS-MARKET', 'STOPLOSS-LIMIT', 'STOPLOSS-MARKET']).has(type) || Number(order.trigger_price ?? order.triggerPrice ?? 0) > 0;
}
function isActiveOrder(order) { return ['OPEN', 'OPENPARTIAL'].includes(normalizeText(order.status || order.order_status).replace(/-/g, '')); }
function closesPosition(order, position) {
  const side = normalizeText(order.txn_type || order.transaction_type);
  const net = Number(position.net_qty || 0);
  if (!side) return true;
  return net > 0 ? ['S', 'SELL'].includes(side) : ['B', 'BUY'].includes(side);
}
function matchesPosition(order, position) {
  const symbol = String(order.symbol || order.trading_symbol || '').trim().toUpperCase();
  const positionSymbol = String(position.symbol || position.trading_symbol || '').trim().toUpperCase();
  if (order.instrument_id != null && position.instrument_id != null) {
    if (Number(order.instrument_id) !== Number(position.instrument_id)) return false;
  } else if (!symbol || !positionSymbol || symbol.replace(/\s+/g, '') !== positionSymbol.replace(/\s+/g, '')) return false;
  if (!sameSegment(position.exchange_segment, order.exchange_segment)) return false;
  const pProduct = normalizeText(position.product);
  const oProduct = normalizeText(order.product);
  return !pProduct || !oProduct || pProduct === oProduct;
}
function resolveAlert(positionKey, title) {
  const now = Date.now();
  let changed = false;
  for (const alert of state.alerts) {
    if (alert.positionKey === positionKey && alert.title === title && !alert.acknowledged) {
      alert.acknowledged = true;
      alert.resolvedAt = now;
      alert.updatedAt = now;
      changed = true;
    }
  }
  return changed;
}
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

  const ordersReliable = Boolean(status?.connected && !status?.stale && !status?.errors?.orders && Array.isArray(orders));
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
    const lossLimit = tradeRisk.maxTradeRiskForSymbol(p.symbol, config);
    if (p.pnl <= -lossLimit) pushAlert({ type: 'CRITICAL', priority: 'P0', title: 'Trade risk threshold exceeded', message: `${p.symbol}: open loss is ₹${Math.abs(p.pnl).toFixed(2)}; configured ${/GOLDM|GOLD MINI/i.test(p.symbol) ? 'GOLDM' : 'NIFTY'} per-trade threshold is ₹${lossLimit}. This is an alert, not an automatic exit.`, positionKey: p.positionKey, action: 'Follow your predefined protective exit plan. Never widen your stop.' });
    if (p.protection?.stopLoss != null) {
      const breached = Number(p.net_qty) > 0 ? p.ltp <= p.protection.stopLoss : p.ltp >= p.protection.stopLoss;
      if (breached) pushAlert({ type: 'CRITICAL', priority: 'P0', title: 'Your defined stop level was reached', message: `${p.symbol}: last price ₹${p.ltp.toFixed(2)} crossed your saved stop level ₹${p.protection.stopLoss.toFixed(2)}.`, positionKey: p.positionKey, action: 'Check the broker for executable price and order status; this alert does not place an exit.' });
      if (p.protection.target != null && (Number(p.net_qty) > 0 ? p.ltp >= p.protection.target : p.ltp <= p.protection.target)) pushAlert({ type: 'PROFIT', priority: 'P2', title: 'Target level reached', message: `${p.symbol}: price reached your saved target ₹${p.protection.target.toFixed(2)}.`, positionKey: p.positionKey, action: 'Review your plan and broker position. No order is placed automatically.' });
    }
    const matchingOrders = orders.filter(order => matchesPosition(order, p) && closesPosition(order, p));
    const activeStops = matchingOrders.filter(order => isStopOrder(order) && isActiveOrder(order));
    const openQty = Math.abs(Number(p.net_qty || 0));
    const knownCoverage = activeStops.reduce((sum, order) => {
      const qty = Number(order.qty ?? order.quantity);
      if (!Number.isFinite(qty) || qty <= 0) return sum;
      const filled = Math.max(0, Number(order.filled_qty ?? order.filledQty ?? 0));
      return sum + Math.max(0, qty - filled);
    }, 0);
    p.brokerStops = activeStops.map(order => ({
      orderId: order.order_id || order.orderId || null,
      stopLoss: Number(order.trigger_price ?? order.triggerPrice ?? 0) > 0 ? Number(order.trigger_price ?? order.triggerPrice) / 100 : null,
      remainingQty: Number(order.qty ?? order.quantity) > 0 ? Math.max(0, Number(order.qty ?? order.quantity) - Number(order.filled_qty ?? order.filledQty ?? 0)) : null,
      status: order.status || order.order_status || null
    }));
    if (ordersReliable && activeStops.length) {
      resolveAlert(p.positionKey, 'Protective order not confirmed');
      resolveAlert(p.positionKey, 'Protective order rejected');
      if (knownCoverage > 0 && knownCoverage < openQty) {
        pushAlert({ type: 'SYSTEM', priority: 'P1', title: 'Protective stop covers only part of the position', message: `${p.symbol}: active stop orders cover ${knownCoverage} of ${openQty} open units.`, positionKey: p.positionKey, action: 'Check SAHI and confirm the remaining open quantity is protected.' });
      } else {
        resolveAlert(p.positionKey, 'Protective stop covers only part of the position');
      }
    } else if (ordersReliable) {
      const rejectedStop = matchingOrders.find(order => isStopOrder(order) && normalizeText(order.status || order.order_status) === 'REJECTED');
      if (rejectedStop) pushAlert({ type: 'SYSTEM', priority: 'P0', title: 'Protective order rejected', message: `${p.symbol}: SAHI reports a rejected stop order${rejectedStop.rejection_reason ? ` (${rejectedStop.rejection_reason})` : ''}.`, positionKey: p.positionKey, action: 'Check the position and protection in your broker immediately. This read-only app cannot submit a replacement.' });
      else pushAlert({ type: 'SYSTEM', priority: 'P1', title: 'Protective order not confirmed', message: `${p.symbol}: no active stop order matched this position in the latest SAHI order snapshot.`, positionKey: p.positionKey, action: 'Verify the stop is open in SAHI for the same contract, product and exit side.' });
    }
  }

  const openPnl = active.some(p => p.pnl == null) ? null : active.reduce((sum, p) => sum + p.pnl, 0);
  const realizedPnl = positions.reduce((sum, p) => sum + Number(p.realised_pnl || 0) / 100, 0);
  const dailyPnl = openPnl == null ? null : openPnl + realizedPnl;
  const accountRisk = tradeRisk.accountRiskBudget(positions, orders, multipliers, Number(config.maxDailyLossInr), { GOLDM: config.maxTradeRiskGoldmInr, NIFTY: config.maxTradeRiskNiftyInr });
  if (accountRisk.remainingDailyRisk <= 0) pushAlert({ type: 'EMOTIONAL', priority: 'P0', title: 'Daily risk budget exhausted', message: `Realized account P&L is ₹${accountRisk.realizedPnl.toFixed(2)}, open NIFTY/GOLDM stop risk is ₹${accountRisk.reservedOpenRisk.toFixed(2)}, and pending-entry risk is ₹${accountRisk.pendingEntryRisk.toFixed(2)} against the ₹${config.maxDailyLossInr} shared daily threshold. New entries pause; open positions are not auto-closed.`, action: accountRisk.unprotected.length ? `Protect or reconcile these positions first: ${accountRisk.unprotected.join(', ')}.` : 'Review open positions and their broker-held stops. Existing trades continue under their current protection plan.' });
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

async function initializeMongo() {
  if (!mongoStore.status().connected) return;
  const saved = await mongoStore.loadGuardianState();
  if (saved) state = { ...state, ...saved };
  else await mongoStore.saveGuardianState(state);
}

module.exports = { evaluate, getState, saveProtection, acknowledge, pushAlert, initializeMongo };
