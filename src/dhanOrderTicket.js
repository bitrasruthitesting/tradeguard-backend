'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dhan = require('./dhanApi');
const live = require('./dhanLive');
const master = require('./dhanInstrumentMaster');
const paper = require('./paperTrading');
const risk = require('./tradeRisk');

const intentFile = path.join(__dirname, '..', 'data', 'dhan-ticket-intent.json');
const previews = new Map();
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const tickAligned = (price, tick) => Number.isFinite(price) && price > 0 && tick > 0 && Math.abs(price / tick - Math.round(price / tick)) < 1e-6;

function readIntent() {
  try { return JSON.parse(fs.readFileSync(intentFile, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw fail('Cannot read the Dhan order ticket journal. Check the backend before placing orders.', 503); }
}
function assertNoUnresolved() {
  const intent = readIntent();
  if (intent && !intent.orderId && !intent.reviewedAbsent) throw fail('A previous submission is unresolved. Reconcile its correlation ID in the Dhan Super Order ticket before placing another order.', 409);
  if (intent?.orderId && Date.now() - intent.submittedAt < 60000) throw fail('A Super Order was just submitted. Wait for Dhan to report its status before placing another order.', 409);
}
function saveIntent(value) {
  fs.mkdirSync(path.dirname(intentFile), { recursive: true });
  const tmp = intentFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, intentFile);
}
function rows(value) { return Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : []; }
function securityId(row) { return String(row.securityId ?? row.security_id ?? ''); }
function active(row) {
  const status = String(row.orderStatus ?? row.order_status ?? row.status ?? '').toUpperCase().replaceAll('_', '');
  return !['TRADED', 'FILLED', 'COMPLETE', 'COMPLETED', 'CLOSED', 'CANCELLED', 'CANCELED', 'REJECTED', 'EXPIRED'].includes(status);
}
function validatePrices(entry, target, stop, tick) {
  if (![entry, target, stop].every(value => tickAligned(value, tick))) throw fail(`Entry, TP and SL must align to the contract tick of ₹${tick.toFixed(2)}.`);
  if (!(stop < entry && entry < target)) throw fail('For a BUY, SL must be below entry and TP above entry.');
}
async function prepare(input, key) {
  if (!live.liveEnabled()) throw fail('Dhan live writes are locked in the VPS configuration.', 403);
  if (!live.keyMatches(key)) throw fail('Incorrect Dhan live arm key.', 403);
  if (!live.orderWindow('GOLDM').open || paper.isEntryCutoffReached('GOLDM')) throw fail('GOLDM entry window is closed.', 409);
  const expiry = String(input.expiry || '');
  const strike = Number(input.strike);
  const side = String(input.optionType || '').toUpperCase();
  const lots = Number(input.lots);
  if (!['CE', 'PE'].includes(side) || !/^\d{4}-\d{2}-\d{2}$/.test(expiry) || !Number.isFinite(strike)) throw fail('Select a GOLDM expiry, strike and CE or PE.');
  const maxLots = Number(process.env.DHAN_MAX_LOTS_GOLDM || 1);
  if (!Number.isSafeInteger(lots) || lots < 1 || !Number.isSafeInteger(maxLots) || lots > maxLots) throw fail(`Lots must be between 1 and the VPS limit (${maxLots}).`);
  const pair = (await master.pairs('GOLDM')).find(item => item.expiry === expiry && item.strike === strike);
  if (!pair || pair.exchangeSegment !== 'MCX_COMM' || !/GOLDM/i.test(pair[side]?.symbol || '') || expiry < new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())) throw fail('Select an active Dhan MCX GOLDM option.');
  const entry = Number(input.entry), target = Number(input.target), stop = Number(input.stop);
  validatePrices(entry, target, stop, Number(pair.tickSize));
  const trailingJump = Number(input.trailingJump || 0);
  if (trailingJump !== 0 && !tickAligned(trailingJump, Number(pair.tickSize))) throw fail('Trailing jump must be zero or a positive multiple of the contract tick.');
  const quantity = lots * Number(pair.lotSize);
  if (!Number.isSafeInteger(quantity) || quantity <= 0) throw fail('Invalid contract lot size.');
  const estimatedRisk = (entry - stop + 0.5) * quantity * Number(pair.priceMultiplier);
  const limit = risk.marketRiskLimits().GOLDM;
  if (!Number.isFinite(estimatedRisk) || estimatedRisk > limit + 1e-6) throw fail(`Estimated stop risk ₹${estimatedRisk.toFixed(2)} exceeds the configured ₹${limit.toFixed(2)} limit.`);
  assertNoUnresolved();
  const profile = await dhan.profile();
  if (String(profile?.dhanClientId || '') !== dhan.credentials().clientId) throw fail('Dhan profile does not match the configured client ID.', 403);
  const [positions, orders, supers] = await Promise.all([dhan.positions(), dhan.orders(), dhan.superOrders()]);
  const id = String(pair[side].securityId);
  if (rows(positions).some(row => securityId(row) === id && Number(row.netQty ?? row.net_qty ?? row.netQuantity ?? 0) !== 0)
    || [...rows(orders), ...rows(supers)].some(row => securityId(row) === id && active(row))) throw fail('An existing position or active order matches this contract. Review it in Dhan first.', 409);
  const realized = rows(positions).filter(row => /GOLDM/i.test(String(row.tradingSymbol ?? row.trading_symbol ?? row.symbol ?? ''))).reduce((sum, row) => sum + Number(row.realizedProfit ?? row.realized_profit ?? 0), 0);
  const dailyLimit = Math.max(1, Number(process.env.DHAN_MAX_DAILY_LOSS_INR || process.env.MAX_DAILY_LOSS_INR || 2000));
  if (realized <= -dailyLimit) throw fail('The configured daily loss limit has been reached.', 409);
  return { expiry, strike, optionType: side, symbol: pair[side].symbol, securityId: id, quantity, lots, entry, target, stop, trailingJump, estimatedRisk, exchangeSegment: 'MCX_COMM' };
}
async function preview(input, key) {
  return live.exclusiveOrderAction(async () => {
    const ticket = await prepare(input, key);
    for (const [id, value] of previews) if (value.expires < Date.now()) previews.delete(id);
    const token = crypto.randomBytes(24).toString('hex');
    previews.set(token, { ticket, expires: Date.now() + 60000 });
    return { ticket, token, expiresInSeconds: 60 };
  });
}
async function submit(token, key) {
  return live.exclusiveOrderAction(async () => {
    const preview = previews.get(String(token || ''));
    if (!preview || preview.expires < Date.now()) throw fail('Review the ticket again before submitting.', 409);
    const ticket = await prepare(preview.ticket, key);
    if (JSON.stringify(ticket) !== JSON.stringify(preview.ticket)) throw fail('Contract details changed. Review the ticket again.', 409);
    if (!live.orderWindow('GOLDM').open || paper.isEntryCutoffReached('GOLDM')) throw fail('GOLDM entry window is closed.', 409);
    previews.delete(String(token));
    const correlationId = 'TGMT' + crypto.randomBytes(10).toString('hex');
    saveIntent({ correlationId, ticket, submittedAt: Date.now(), orderId: null });
    const result = await dhan.placeSuperOrder({ correlationId, transactionType: 'BUY', exchangeSegment: 'MCX_COMM', productType: 'INTRADAY', orderType: 'LIMIT', securityId: ticket.securityId, quantity: ticket.quantity, price: ticket.entry, targetPrice: ticket.target, stopLossPrice: ticket.stop, trailingJump: ticket.trailingJump });
    const orderId = String(result?.orderId ?? result?.order_id ?? result?.data?.orderId ?? '');
    if (!orderId) throw fail('Dhan did not return an order ID. Check the Dhan order book and ticket journal before retrying.', 409);
    saveIntent({ correlationId, ticket, submittedAt: Date.now(), orderId });
    return { orderId, correlationId, ticket, message: 'Dhan acknowledged the Super Order. Check its fill and protection status in Dhan.' };
  });
}
async function reconcile(key, reviewedCorrelationId) {
  return live.exclusiveOrderAction(async () => {
    if (!live.keyMatches(key)) throw fail('Incorrect Dhan live arm key.', 403);
    const intent = readIntent();
    if (!intent || intent.orderId || intent.reviewedAbsent) return { unresolved: false };
    const [orders, supers] = await Promise.all([dhan.orders(), dhan.superOrders()]);
    const match = [...rows(orders), ...rows(supers)].find(row => String(row.correlationId ?? row.correlation_id ?? '') === intent.correlationId);
    const orderId = String(match?.orderId ?? match?.order_id ?? '');
    if (orderId) {
      saveIntent({ ...intent, orderId });
      return { unresolved: false, orderId };
    }
    // Absence from a snapshot alone cannot prove that a timed-out write failed.
    // Require explicit broker review and a settling period before unlocking.
    if (reviewedCorrelationId === intent.correlationId && Date.now() - intent.submittedAt >= 120000) {
      saveIntent({ ...intent, reviewedAbsent: true });
      return { unresolved: false, reviewedAbsent: true };
    }
    return { unresolved: true, correlationId: intent.correlationId, submittedAt: intent.submittedAt };
  });
}
module.exports = { preview, submit, reconcile, assertNoUnresolved, validatePrices };
