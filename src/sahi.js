const env = process.env;
const crypto = require('node:crypto');

const configured = () => Boolean(env.SAHI_KEY_ID && env.SAHI_API_SECRET && env.SAHI_API_BASE_URL && env.SAHI_AUTH_BASE_URL);
let tokenCache = { value: null, expiresAt: 0 };

function currentTotp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const normalized = secret.toUpperCase().replace(/=+$/, '');
  let bits = '';
  for (const char of normalized) {
    const value = alphabet.indexOf(char);
    if (value < 0) throw new Error('SAHI_TOTP_SECRET must be a base32 secret.');
    bits += value.toString(2).padStart(5, '0');
  }
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const counter = Math.floor(Date.now() / 30000);
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = digest[digest.length - 1] & 15;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

async function jsonRequest(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(12000) });
  const body = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body?.message || `SAHI returned HTTP ${response.status}`);
    error.status = response.status;
    error.code = body?.code;
    throw error;
  }
  return body;
}

async function accessToken() {
  if (!configured()) throw new Error('SAHI credentials or API base URLs are not configured.');
  if (tokenCache.value && Date.now() < tokenCache.expiresAt - 60000) return tokenCache.value;
  const body = { key_id: env.SAHI_KEY_ID, secret: env.SAHI_API_SECRET, scopes: ['orders.read', 'positions.read', 'marketdata.read'] };
  if (env.SAHI_TOTP_SECRET) body.totp = currentTotp(env.SAHI_TOTP_SECRET);
  const minted = await jsonRequest(`${env.SAHI_AUTH_BASE_URL.replace(/\/$/, '')}/api/v1/apikeys/token`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  tokenCache = { value: minted.access_token, expiresAt: minted.expires_at ? Date.parse(minted.expires_at) : Date.now() + minted.expires_in * 1000 };
  return tokenCache.value;
}

async function get(path) {
  const call = async () => {
    const token = await accessToken();
    return jsonRequest(`${env.SAHI_API_BASE_URL.replace(/\/$/, '')}/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
  };
  try { return await call(); }
  catch (error) { if (error.status !== 401) throw error; tokenCache = { value: null, expiresAt: 0 }; return call(); }
}

const sahi = {
  configured,
  async positions() { return (await get('/positions')).positions || []; },
  async orders() { return (await get('/orders')).orders || []; },
  async quotes(instrumentIds) {
    if (!instrumentIds.length) return {};
    const params = new URLSearchParams();
    for (const id of instrumentIds.slice(0, 100)) params.append('i', String(id));
    return (await get(`/marketdata/quotes?${params}`)).data || {};
  },
  async candles(instrumentId, size, from, to) {
    const params = new URLSearchParams({ instrument_id: String(instrumentId), size, from: String(from), to: String(to), include_partial: 'false' });
    return (await get(`/marketdata/candles?${params}`)).candles || [];
  }
};

module.exports = sahi;
