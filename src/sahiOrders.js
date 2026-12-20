'use strict';

const crypto = require('node:crypto');

// Read-only order-book access for the live trading journal. Order submission is
// intentionally kept out of this module until a persistent execution/recovery
// worker is in place.
let tokenState = null;

function config() {
  const missing = ['SAHI_KEY_ID', 'SAHI_API_SECRET', 'SAHI_API_BASE_URL', 'SAHI_AUTH_BASE_URL']
    .filter(key => !String(process.env[key] || '').trim());
  if (missing.length) throw Object.assign(new Error(`SAHI order journal settings are incomplete: ${missing.join(', ')}.`), { status: 503, code: 'SAHI_ORDERS_NOT_CONFIGURED' });
  return {
    keyId: process.env.SAHI_KEY_ID.trim(), secret: process.env.SAHI_API_SECRET.trim(),
    apiBase: process.env.SAHI_API_BASE_URL.trim().replace(/\/$/, ''),
    authBase: process.env.SAHI_AUTH_BASE_URL.trim().replace(/\/$/, ''),
    keyType: String(process.env.SAHI_KEY_TYPE || 'regular').trim().toLowerCase()
  };
}

async function responseJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(Number(process.env.SAHI_HTTP_TIMEOUT_MS || 10000)) });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = {}; }
  if (!response.ok) throw Object.assign(new Error(body.message || body.error || `SAHI returned HTTP ${response.status}.`), { status: response.status, code: body.code || 'SAHI_ORDER_API_ERROR' });
  return body;
}

function currentTotp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of String(secret).replace(/=+$/, '').replace(/\s/g, '').toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error('SAHI_TOTP_SECRET must be a Base32 seed.');
    bits += index.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let offset = 0; offset + 8 <= bits.length; offset += 8) bytes.push(parseInt(bits.slice(offset, offset + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}

async function accessToken(force = false) {
  const cfg = config();
  if (!force && tokenState && tokenState.expiresAt - Date.now() > 120000) return tokenState.value;
  const payload = { key_id: cfg.keyId, secret: cfg.secret, scopes: ['orders.read'] };
  if (cfg.keyType === 'totp') {
    if (!process.env.SAHI_TOTP_SECRET) throw Object.assign(new Error('SAHI_TOTP_SECRET is required for a TOTP key.'), { status: 503, code: 'SAHI_TOTP_MISSING' });
    payload.totp = currentTotp(process.env.SAHI_TOTP_SECRET);
  } else if (cfg.keyType !== 'regular') {
    throw Object.assign(new Error('SAHI_KEY_TYPE must be regular or totp.'), { status: 503, code: 'SAHI_KEY_TYPE_INVALID' });
  }
  const result = await responseJson(`${cfg.authBase}/api/v1/apikeys/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  if (!result.access_token) throw new Error('SAHI token response did not include an access token.');
  tokenState = { value: result.access_token, expiresAt: result.expires_at ? Date.parse(result.expires_at) : Date.now() + Number(result.expires_in || 3600) * 1000 };
  return tokenState.value;
}

async function orders() {
  const cfg = config();
  let token = await accessToken();
  try {
    return await responseJson(`${cfg.apiBase}/v1/orders`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  } catch (error) {
    if (error.status !== 401) throw error;
    token = await accessToken(true);
    return responseJson(`${cfg.apiBase}/v1/orders`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  }
}

function status() {
  return { configured: ['SAHI_KEY_ID', 'SAHI_API_SECRET', 'SAHI_API_BASE_URL', 'SAHI_AUTH_BASE_URL'].every(key => Boolean(String(process.env[key] || '').trim())), readScope: 'orders.read' };
}

module.exports = { orders, status };
