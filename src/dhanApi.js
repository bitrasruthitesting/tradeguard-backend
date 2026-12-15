'use strict';

const requestGate = require('./dhanRequestGate');

const API_BASE_URL = String(process.env.DHAN_API_BASE_URL || 'https://api.dhan.co/v2').replace(/\/$/, '');
const AUTH_BASE_URL = String(process.env.DHAN_AUTH_BASE_URL || 'https://auth.dhan.co').replace(/\/$/, '');
const requestTimeoutMs = Math.max(1000, Number(process.env.DHAN_REQUEST_TIMEOUT_MS || 10000));
let generatedToken = '';
let generatedTokenExpiresAt = 0;

class DhanApiError extends Error {
  constructor(message, statusCode = 502, code = 'DHAN_API_ERROR') {
    super(message);
    this.name = 'DhanApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function credentials() {
  return {
    clientId: String(process.env.DHAN_CLIENT_ID || '').trim(),
    accessToken: String(process.env.DHAN_ACCESS_TOKEN || '').trim(),
    apiKey: String(process.env.DHAN_API_KEY || '').trim(),
    apiSecret: String(process.env.DHAN_API_SECRET || '').trim(),
    pin: String(process.env.DHAN_PIN || '').trim(),
    totpSecret: String(process.env.DHAN_TOTP_SECRET || '').replace(/\s+/g, '').trim()
  };
}

function status() {
  const auth = credentials();
  const autoAuth = String(process.env.DHAN_AUTO_AUTH_ENABLED || '').toLowerCase() === 'true';
  const configured = Boolean(auth.clientId && (auth.accessToken || (autoAuth && auth.pin && auth.totpSecret)));
  const missing = [];
  if (!auth.clientId) missing.push('DHAN_CLIENT_ID');
  if (!auth.accessToken && !(autoAuth && auth.pin && auth.totpSecret)) {
    missing.push('DHAN_ACCESS_TOKEN or DHAN_PIN + DHAN_TOTP_SECRET');
  }
  return {
    configured,
    rateLimit: requestGate.status(),
    clientIdConfigured: Boolean(auth.clientId),
    tokenConfigured: Boolean(auth.accessToken || generatedToken),
    autoAuthEnabled: autoAuth,
    totpAuthConfigured: Boolean(auth.pin && auth.totpSecret),
    apiKeyConfigured: Boolean(auth.apiKey),
    apiSecretConfigured: Boolean(auth.apiSecret),
    connected: false,
    dataPlan: 'unverified',
    liveOrdersEnabled: String(process.env.DHAN_LIVE_ORDERS_ENABLED || '').toLowerCase() === 'true',
    liveOrderWritesImplemented: true,
    liveReady: false,
    executionBlockers: ['Dhan strategy plan is not armed.'],
    missing
  };
}

function base32Decode(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const input = String(value || '').toUpperCase().replace(/=+$/g, '');
  let bits = '';
  for (const char of input) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new DhanApiError('DHAN_TOTP_SECRET must be a Base32 setup seed.', 503, 'DHAN_TOTP_CONFIG_INVALID');
    bits += index.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let offset = 0; offset + 8 <= bits.length; offset += 8) bytes.push(parseInt(bits.slice(offset, offset + 8), 2));
  return Buffer.from(bytes);
}

function currentTotp(secret, at = Date.now()) {
  const key = base32Decode(secret);
  const counter = Math.floor(at / 30000);
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));
  const digest = require('node:crypto').createHmac('sha1', key).update(counterBuffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const value = (digest.readUInt32BE(offset) & 0x7fffffff) % 1000000;
  return String(value).padStart(6, '0');
}

async function requestJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let body;
    try { body = text ? JSON.parse(text) : {}; } catch { body = { error: 'Dhan returned an unreadable response.' }; }
    const serialized = JSON.stringify(body);
    if (response.status === 429 || /"805"\s*:|"(?:errorCode|error_code|code)"\s*:\s*"?805\b|too many requests/i.test(serialized)) {
      requestGate.recordLimit(response.headers.get('retry-after'));
      const error = new DhanApiError('Dhan rate limit reached. Polling is cooling down. Reconcile any submitted order before retrying.', 429, 'DHAN_RATE_LIMITED');
      error.retryAfterMs = requestGate.status().retryAfterSeconds * 1000;
      throw error;
    }
    if (!response.ok || String(body?.status || '').toLowerCase() === 'failed') {
      const detail = body?.error || body?.message || body?.remarks || body?.errorMessage || body?.error_message || body?.error_description || body?.errors;
      const reason = String(typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : Object.keys(body || {}).length ? JSON.stringify(body) : `Dhan API returned HTTP ${response.status}.`).slice(0, 500);
      throw new DhanApiError(reason, response.status >= 400 && response.status < 500 ? response.status : 502, 'DHAN_API_REJECTED');
    }
    return body;
  } catch (error) {
    if (error instanceof DhanApiError) throw error;
    if (error?.name === 'AbortError') throw new DhanApiError('Dhan API request timed out.', 504, 'DHAN_API_TIMEOUT');
    throw new DhanApiError(`Could not reach Dhan API: ${error?.message || 'network error'}.`, 502, 'DHAN_API_UNREACHABLE');
  } finally { clearTimeout(timer); }
}

async function generateTotpAccessToken() {
  const auth = credentials();
  if (!auth.clientId || !auth.pin || !auth.totpSecret) {
    throw new DhanApiError('Configure DHAN_CLIENT_ID, DHAN_PIN and DHAN_TOTP_SECRET on the VPS to enable automatic token generation.', 503, 'DHAN_AUTO_AUTH_NOT_CONFIGURED');
  }
  const query = new URLSearchParams({ dhanClientId: auth.clientId, pin: auth.pin, totp: currentTotp(auth.totpSecret) });
  const result = await requestJson(`${AUTH_BASE_URL}/app/generateAccessToken?${query}`, { method: 'POST', headers: { Accept: 'application/json' } });
  const token = String(result?.accessToken || result?.access_token || '').trim();
  if (!token) throw new DhanApiError('Dhan token generation succeeded without returning an access token.', 502, 'DHAN_TOKEN_MISSING');
  generatedToken = token;
  generatedTokenExpiresAt = Date.now() + 23 * 60 * 60 * 1000;
  return result;
}

async function activeToken() {
  const auth = credentials();
  if (String(process.env.DHAN_AUTO_AUTH_ENABLED || '').toLowerCase() === 'true' && auth.clientId && auth.pin && auth.totpSecret) {
    if (!generatedToken || Date.now() >= generatedTokenExpiresAt) await generateTotpAccessToken();
    return generatedToken;
  }
  if (!auth.accessToken) throw new DhanApiError('Set DHAN_ACCESS_TOKEN or configure automatic TOTP auth on the VPS.', 503, 'DHAN_NOT_CONFIGURED');
  return auth.accessToken;
}
async function authHeaders() {
  const auth = credentials();
  const token = await activeToken();
  if (!auth.clientId) throw new DhanApiError('DHAN_CLIENT_ID is not configured on the backend.', 503, 'DHAN_NOT_CONFIGURED');
  return { 'access-token': token, 'client-id': auth.clientId, 'Content-Type': 'application/json', Accept: 'application/json' };
}

async function api(path, { method = 'GET', body } = {}) {
  const read = method === 'GET' || /^\/(marketfeed|charts|optionchain)\//.test(path);
  const ttl = !read ? 0 : path === '/profile' ? 60000 : /^\/(orders|positions|super\/orders)$/.test(path) ? 8000 : path.startsWith('/charts/intraday') ? 240000 : path.startsWith('/marketfeed/') ? 2500 : 5000;
  const key = read ? `${method}:${path}:${JSON.stringify(body ?? null)}` : null;
  return requestGate.run({ key, ttl, write: !read, execute: async () => {
    const headers = await authHeaders();
    try { return await requestJson(`${API_BASE_URL}${path}`, { method, headers, ...(body == null ? {} : { body: JSON.stringify(body) }) }); }
    catch (error) { if (!read) error.writeAttempted = true; throw error; }
  } });
}

async function profile() { return api('/profile'); }
async function orders() { return api('/orders'); }
async function positions() { return api('/positions'); }
async function superOrders() { return api('/super/orders'); }
async function tradeHistory(fromDate, toDate, page = 0) {
  return api(`/trades/${encodeURIComponent(fromDate)}/${encodeURIComponent(toDate)}/${encodeURIComponent(String(page))}`);
}
function marketFeedGroups(instruments) {
  const groups = {};
  for (const item of Array.isArray(instruments) ? instruments : []) {
    const segment = String(item?.exchangeSegment || '').toUpperCase();
    const securityId = Number(item?.securityId);
    if (!['IDX_I', 'NSE_EQ', 'NSE_FNO', 'MCX_COMM', 'BSE_EQ', 'BSE_FNO'].includes(segment) || !Number.isSafeInteger(securityId) || securityId <= 0) continue;
    groups[segment] ||= [];
    if (!groups[segment].includes(securityId)) groups[segment].push(securityId);
  }
  if (!Object.keys(groups).length) throw new DhanApiError('Provide at least one valid Dhan security ID and exchange segment.', 400, 'DHAN_QUOTES_INVALID');
  return groups;
}
async function quotes(instruments) { return api('/marketfeed/quote', { method: 'POST', body: marketFeedGroups(instruments) }); }
async function ltp(instruments) { return api('/marketfeed/ltp', { method: 'POST', body: marketFeedGroups(instruments) }); }
async function placeSuperOrder({ correlationId, transactionType, exchangeSegment, productType, orderType, securityId, quantity, price, targetPrice, stopLossPrice, trailingJump = 0 }) {
  const auth = credentials();
  const side = String(transactionType || '').toUpperCase();
  const segment = String(exchangeSegment || '').toUpperCase();
  const product = String(productType || '').toUpperCase();
  const type = String(orderType || '').toUpperCase();
  const qty = Number(quantity);
  const entry = Number(price); const target = Number(targetPrice); const stop = Number(stopLossPrice); const jump = Number(trailingJump);
  if (!auth.clientId) throw new DhanApiError('DHAN_CLIENT_ID is not configured.', 503, 'DHAN_NOT_CONFIGURED');
  if (!['BUY', 'SELL'].includes(side) || !['NSE_FNO', 'MCX_COMM'].includes(segment) || !['INTRADAY', 'MARGIN'].includes(product) || !['LIMIT', 'MARKET'].includes(type)) throw new DhanApiError('Invalid Dhan super-order side, segment, product, or order type.', 400, 'DHAN_ORDER_INVALID');
  if (!/^\d+$/.test(String(securityId || '')) || !Number.isSafeInteger(qty) || qty <= 0 || ![entry, target, stop, jump].every(Number.isFinite) || entry <= 0 || target <= 0 || stop <= 0 || jump < 0 || (side === 'BUY' && !(stop < entry && target > entry)) || (side === 'SELL' && !(target < entry && stop > entry))) throw new DhanApiError('Dhan super-order quantity and entry/target/stop prices are invalid for the order side.', 400, 'DHAN_ORDER_INVALID');
  return api('/super/orders', { method: 'POST', body: {
    dhanClientId: auth.clientId,
    ...(correlationId ? { correlationId: String(correlationId).slice(0, 30) } : {}),
    transactionType: side, exchangeSegment: segment, productType: product, orderType: type,
    securityId: String(securityId), quantity: qty, price: entry, targetPrice: target,
    stopLossPrice: stop, trailingJump: jump
  } });
}
async function placeMarketExit({ correlationId, exchangeSegment, securityId, quantity }) {
  const auth = credentials();
  const qty = Number(quantity);
  const segment = String(exchangeSegment || '').toUpperCase();
  if (!auth.clientId || !['NSE_FNO', 'MCX_COMM'].includes(segment) || !/^\d+$/.test(String(securityId || '')) || !Number.isSafeInteger(qty) || qty <= 0) throw new DhanApiError('Dhan exit order requires a valid option contract, segment and whole-unit quantity.', 400, 'DHAN_EXIT_INVALID');
  return api('/orders', { method: 'POST', body: { dhanClientId: auth.clientId, ...(correlationId ? { correlationId: String(correlationId).slice(0, 30) } : {}), transactionType: 'SELL', exchangeSegment: segment, productType: 'INTRADAY', orderType: 'MARKET', validity: 'DAY', securityId: String(securityId), quantity: qty, price: 0, triggerPrice: 0, afterMarketOrder: false } });
}
async function modifySuperOrder(orderId, { legName, targetPrice, stopLossPrice, trailingJump }) {
  const auth = credentials();
  const leg = String(legName || '').toUpperCase();
  if (!auth.clientId || !/^\d+$/.test(String(orderId || '')) || !['TARGET_LEG', 'STOP_LOSS_LEG'].includes(leg)) throw new DhanApiError('Dhan super-order modification requires an order ID and target or stop-loss leg.', 400, 'DHAN_ORDER_MODIFY_INVALID');
  const body = { dhanClientId: auth.clientId, orderId: String(orderId), legName: leg };
  if (targetPrice != null) body.targetPrice = Number(targetPrice);
  if (stopLossPrice != null) body.stopLossPrice = Number(stopLossPrice);
  if (trailingJump != null) body.trailingJump = Number(trailingJump);
  const values = [body.targetPrice, body.stopLossPrice, body.trailingJump].filter(value => value != null);
  if (!values.length || values.some(value => !Number.isFinite(value) || value < 0) || (body.targetPrice != null && body.targetPrice <= 0) || (body.stopLossPrice != null && body.stopLossPrice <= 0)) throw new DhanApiError('Provide a valid positive target/stop price or nonnegative trailing jump.', 400, 'DHAN_ORDER_MODIFY_INVALID');
  return api(`/super/orders/${encodeURIComponent(String(orderId))}`, { method: 'PUT', body });
}
async function cancelSuperOrderLeg(orderId, legName) {
  const leg = String(legName || '').toUpperCase();
  if (!/^\d+$/.test(String(orderId || '')) || !['ENTRY_LEG', 'TARGET_LEG', 'STOP_LOSS_LEG'].includes(leg)) throw new DhanApiError('Provide a valid Dhan super-order ID and leg name.', 400, 'DHAN_ORDER_CANCEL_INVALID');
  return api(`/super/orders/${encodeURIComponent(String(orderId))}/${encodeURIComponent(leg)}`, { method: 'DELETE' });
}
async function optionExpiryList({ underlyingSecurityId, exchangeSegment }) {
  return api('/optionchain/expirylist', { method: 'POST', body: { UnderlyingScrip: Number(underlyingSecurityId), UnderlyingSeg: exchangeSegment } });
}
async function optionChain({ underlyingSecurityId, exchangeSegment, expiry }) {
  return api('/optionchain', { method: 'POST', body: { UnderlyingScrip: Number(underlyingSecurityId), UnderlyingSeg: exchangeSegment, Expiry: expiry } });
}
async function historicalCandles({ securityId, exchangeSegment, instrument, fromDate, toDate, interval = '5', oi = true }) {
  return api('/charts/intraday', { method: 'POST', body: { securityId: String(securityId), exchangeSegment, instrument, fromDate, toDate, interval, oi } });
}
async function expiredOptionCandles({ securityId, exchangeSegment, instrument, expiryFlag, expiryCode, strike, optionType, fromDate, toDate, interval = '5' }) {
  return api('/charts/rollingoption', { method: 'POST', body: {
    securityId: String(securityId), exchangeSegment, instrument, expiryFlag, expiryCode,
    strike, drvOptionType: optionType, requiredData: ['open', 'high', 'low', 'close', 'volume', 'oi', 'spot'],
    fromDate, toDate, interval: String(interval)
  } });
}

module.exports = { DhanApiError, credentials, status, rateLimitStatus: requestGate.status, currentTotp, generateTotpAccessToken, profile, orders, positions, superOrders, tradeHistory, quotes, ltp, placeSuperOrder, placeMarketExit, modifySuperOrder, cancelSuperOrderLeg, optionExpiryList, optionChain, historicalCandles, expiredOptionCandles };
