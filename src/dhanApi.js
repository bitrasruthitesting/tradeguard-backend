'use strict';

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
    clientIdConfigured: Boolean(auth.clientId),
    tokenConfigured: Boolean(auth.accessToken || generatedToken),
    autoAuthEnabled: autoAuth,
    totpAuthConfigured: Boolean(auth.pin && auth.totpSecret),
    apiKeyConfigured: Boolean(auth.apiKey),
    apiSecretConfigured: Boolean(auth.apiSecret),
    connected: false,
    dataPlan: 'unverified',
    liveOrdersEnabled: String(process.env.DHAN_LIVE_ORDERS_ENABLED || '').toLowerCase() === 'true',
    liveOrderWritesImplemented: false,
    liveReady: false,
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
    if (!response.ok) {
      const reason = String(body?.error || body?.message || body?.remarks || `Dhan API returned HTTP ${response.status}.`).slice(0, 300);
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
  return requestJson(`${API_BASE_URL}${path}`, { method, headers: await authHeaders(), ...(body == null ? {} : { body: JSON.stringify(body) }) });
}

async function profile() { return api('/profile'); }
async function orders() { return api('/orders'); }
async function positions() { return api('/positions'); }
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

module.exports = { DhanApiError, credentials, status, currentTotp, generateTotpAccessToken, profile, orders, positions, optionExpiryList, optionChain, historicalCandles, expiredOptionCandles };
