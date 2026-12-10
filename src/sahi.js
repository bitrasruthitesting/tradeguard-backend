const env = process.env;
const crypto = require('node:crypto');

const configured = () => Boolean(env.SAHI_KEY_ID && env.SAHI_API_SECRET && env.SAHI_API_BASE_URL && env.SAHI_AUTH_BASE_URL);
function keyType() {
  const type = String(env.SAHI_KEY_TYPE || (env.SAHI_TOTP_SECRET ? 'totp' : 'regular')).trim().toLowerCase();
  if (!['regular', 'totp'].includes(type)) throw new Error('SAHI_KEY_TYPE must be either regular or totp.');
  return type;
}
const tokenCache = new Map();
const quoteMinIntervalMs = Math.max(4000, Number(env.SAHI_QUOTE_MIN_INTERVAL_MS || 4000));
const quoteCacheTtlMs = Math.max(1000, Number(env.SAHI_QUOTE_CACHE_MS || 1800));
let quoteNextAt = 0;
let quoteBackoffUntil = 0;
let quoteQueue = Promise.resolve();
const quoteCache = new Map();
const readLimits = {
  // Guard every code path (dashboard and strategy) against daily as well as
  // burst limits; see the per-endpoint 10k/day budget in SAHI's API docs.
  // 12s allows at most 7,200 calls per rolling 24h per endpoint from this
  // process, leaving margin under SAHI's 10,000/day budget for other clients.
  orders: { minIntervalMs: 12000 },
  positions: { minIntervalMs: 12000 },
  quotes: { minIntervalMs: 1100 },
  candles: { minIntervalMs: 600 },
  optionchain: { minIntervalMs: 1100 },
  expiries: { minIntervalMs: 1250 }
};
const readQueues = new Map(Object.entries(readLimits).map(([name, settings]) => [name, { ...settings, nextAt: 0, blockedUntil: 0, queue: Promise.resolve() }]));

function currentTotp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const normalized = String(secret || '').replace(/\s+/g, '').toUpperCase().replace(/=+$/, '');
  if (!normalized || !/^[A-Z2-7]+$/.test(normalized)) throw new Error('SAHI_TOTP_SECRET must be the Base32 setup seed from SAHI, not a six-digit code or password.');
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
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter) {
      const seconds = Number(retryAfter);
      error.retryAfterMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(retryAfter) - Date.now());
    }
    throw error;
  }

function rateLimitError(retryAfterMs) {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  const error = new Error(`SAHI rate limit exceeded; this endpoint is paused for ${seconds}s before retry.`);
  error.status = 429;
  error.retryAfterMs = retryAfterMs;
  return error;
}

function readBucket(path) {
  if (path === '/orders' || path.startsWith('/orders/')) return 'orders';
  if (path === '/positions') return 'positions';
  if (path.startsWith('/marketdata/quotes') || path.startsWith('/marketdata/ltp')) return 'quotes';
  if (path.startsWith('/marketdata/candles')) return 'candles';
  if (path.startsWith('/marketdata/optionchain/expiries')) return 'expiries';
  if (path.startsWith('/marketdata/optionchain')) return 'optionchain';
  return null;
}

function scheduleRead(bucketName, operation) {
  const bucket = readQueues.get(bucketName);
  if (!bucket) return operation();
  const run = bucket.queue.then(async () => {
    const now = Date.now();
    if (now < bucket.blockedUntil) throw rateLimitError(bucket.blockedUntil - now);
    const waitMs = bucket.nextAt - now;
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    const sendAt = Date.now();
    if (sendAt < bucket.blockedUntil) throw rateLimitError(bucket.blockedUntil - sendAt);
    bucket.nextAt = sendAt + bucket.minIntervalMs;
    try { return await operation(); }
    catch (error) {
      if (error.status === 429) {
        const retryAfterMs = Math.max(error.retryAfterMs || 0, bucket.minIntervalMs, 1000);
        bucket.blockedUntil = Date.now() + retryAfterMs;
        throw rateLimitError(retryAfterMs);
      }
      throw error;
    }
  });
  bucket.queue = run.catch(() => {});
  return run;
}
  return body;
}

async function accessToken({ write = false } = {}) {
  if (!configured()) throw new Error('SAHI credentials or API base URLs are not configured.');
  const scopes = ['orders.read', 'positions.read', 'marketdata.read', ...(write ? ['orders.write'] : [])];
  const cacheKey = scopes.join(' ');
  const cached = tokenCache.get(cacheKey);
  if (cached?.value && Date.now() < cached.expiresAt - 60000) return cached.value;
  const body = { key_id: env.SAHI_KEY_ID, secret: env.SAHI_API_SECRET, scopes };
  const type = keyType();
  if (type === 'totp') {
    if (!env.SAHI_TOTP_SECRET) throw new Error('SAHI_KEY_TYPE is totp but SAHI_TOTP_SECRET is empty. Set the Base32 setup seed from SAHI in the backend environment.');
    body.totp = currentTotp(env.SAHI_TOTP_SECRET);
  }
  let minted;
  try {
    minted = await jsonRequest(`${env.SAHI_AUTH_BASE_URL.replace(/\/$/, '')}/api/v1/apikeys/token`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
  } catch (error) { error.authError = true; throw error; }
  tokenCache.set(cacheKey, { value: minted.access_token, expiresAt: minted.expires_at ? Date.parse(minted.expires_at) : Date.now() + minted.expires_in * 1000 });
  return minted.access_token;
}

async function request(method, path, payload = null, { write = false } = {}) {
  const call = async () => {
    const token = await accessToken({ write });
    const headers = { authorization: `Bearer ${token}` };
    if (payload != null) headers['content-type'] = 'application/json';
    return jsonRequest(`${env.SAHI_API_BASE_URL.replace(/\/$/, '')}/v1${path}`, { method, headers, ...(payload == null ? {} : { body: JSON.stringify(payload) }) });
  };
  const bucket = method === 'GET' ? readBucket(path) : null;
  const invoke = () => bucket ? scheduleRead(bucket, call) : call();
  try { return await invoke(); }
  catch (error) {
    if (error.status !== 401 || error.authError) throw error;
    tokenCache.delete(['orders.read', 'positions.read', 'marketdata.read', ...(write ? ['orders.write'] : [])].join(' '));
    return invoke();
  }
}

const get = path => request('GET', path);

const sahi = {
  configured,
  authStatus() {
    let type = 'invalid';
    try { type = keyType(); } catch {}
    return { configured: configured(), keyType: type, totpSecretConfigured: Boolean(env.SAHI_TOTP_SECRET) };
  },
  async positions() { return (await get('/positions')).positions || []; },
  async orders() { return (await get('/orders')).orders || []; },
  async placeOrder(order) { return request('POST', '/orders', order, { write: true }); },
  async modifyOrder(orderId, changes) { return request('PUT', `/orders/${encodeURIComponent(orderId)}`, changes, { write: true }); },
  async cancelOrder(orderId) { return request('DELETE', `/orders/${encodeURIComponent(orderId)}`, null, { write: true }); },
  async quotes(instrumentIds) {
    if (!instrumentIds.length) return {};
    const ids = [...new Set(instrumentIds.map(Number).filter(Number.isInteger))].slice(0, 100);
    const cacheKey = [...ids].sort((a, b) => a - b).join(',');
    const cached = quoteCache.get(cacheKey);
    if (cached && Date.now() - cached.at < quoteCacheTtlMs) return cached.data;
    const request = quoteQueue.then(async () => {
      const queuedCache = quoteCache.get(cacheKey);
      if (queuedCache && Date.now() - queuedCache.at < quoteCacheTtlMs) return queuedCache.data;
      const waitUntil = Math.max(quoteNextAt, quoteBackoffUntil);
      const waitMs = waitUntil - Date.now();
      if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
      const params = new URLSearchParams();
      for (const id of ids) params.append('i', String(id));
      try {
        const data = (await get(`/marketdata/quotes?${params}`)).data || {};
        quoteNextAt = Date.now() + quoteMinIntervalMs;
        quoteCache.set(cacheKey, { at: Date.now(), data });
        if (quoteCache.size > 50) quoteCache.delete(quoteCache.keys().next().value);
        return data;
      } catch (error) {
        if (error.status === 429) {
          const retryMs = Math.max(error.retryAfterMs || 0, 10000);
          quoteBackoffUntil = Date.now() + retryMs;
          quoteNextAt = quoteBackoffUntil;
          error.message = `SAHI quotes rate-limited; pausing for ${Math.ceil(retryMs / 1000)} seconds.`;
        }
        throw error;
      }
    });
    quoteQueue = request.catch(() => {});
    return request;
  },
  async candles(instrumentId, size, from, to) {
    const params = new URLSearchParams({ instrument_id: String(instrumentId), size, from: String(from), to: String(to), include_partial: 'false' });
    return (await get(`/marketdata/candles?${params}`)).candles || [];
  }
};

module.exports = sahi;
