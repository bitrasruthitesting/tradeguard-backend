const env = process.env;
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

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
let orderWriteCount = 0;
const quoteCache = new Map();
const rateLimitStateFile = path.join(__dirname, '..', 'data', 'sahi-rate-limits.json');
let persistedReadState = {};
try {
  fs.mkdirSync(path.dirname(rateLimitStateFile), { recursive: true });
  persistedReadState = JSON.parse(fs.readFileSync(rateLimitStateFile, 'utf8'));
} catch {}
let manualReadsPaused = persistedReadState.manualPaused === true;
let writeBlockedUntil = Number(persistedReadState.writeBlockedUntil) > Date.now() ? Number(persistedReadState.writeBlockedUntil) : 0;
let writeFailures = Math.max(0, Number(persistedReadState.writeFailures) || 0);
const readLimits = {
  // Share one conservative 15-second gate across dashboard and live-strategy
  // reads. This caps this process at 5,760 calls per endpoint per 24h and
  // leaves headroom under SAHI's 10,000/day account-wide limit.
  orders: { minIntervalMs: 15000 },
  positions: { minIntervalMs: 15000 },
  quotes: { minIntervalMs: 1100 },
  candles: { minIntervalMs: 600 },
  optionchain: { minIntervalMs: 1100 },
  expiries: { minIntervalMs: 1250 }
};
const readQueues = new Map(Object.entries(readLimits).map(([name, settings]) => {
  const saved = persistedReadState[name] || {};
  return [name, {
    ...settings,
    nextAt: Number(saved.nextAt) > Date.now() ? Number(saved.nextAt) : 0,
    blockedUntil: Number(saved.blockedUntil) > Date.now() ? Number(saved.blockedUntil) : 0,
    failures: Math.max(0, Number(saved.failures) || 0),
    queue: Promise.resolve()
  }];
}));

function persistReadState() {
  const state = Object.fromEntries([...readQueues].map(([name, bucket]) => [name, {
    nextAt: bucket.nextAt,
    blockedUntil: bucket.blockedUntil,
    failures: bucket.failures
  }]));
  state.manualPaused = manualReadsPaused;
  state.writeBlockedUntil = writeBlockedUntil;
  state.writeFailures = writeFailures;
  try {
    fs.mkdirSync(path.dirname(rateLimitStateFile), { recursive: true });
    fs.writeFileSync(rateLimitStateFile, JSON.stringify(state));
  }
  catch (error) { console.error(`Could not persist SAHI read pacing state: ${error.message}`); }
}

function readPauseStatus() {
  const now = Date.now();
  const pausedEndpoints = [...readQueues.entries()]
    .filter(([, bucket]) => bucket.blockedUntil > now)
    .map(([name, bucket]) => ({ name, until: bucket.blockedUntil }));
  if (writeBlockedUntil > now) pausedEndpoints.push({ name: 'order writes', until: writeBlockedUntil });
  const cooldownUntil = pausedEndpoints.reduce((latest, item) => Math.max(latest, item.until), 0);
  return {
    manualPaused: manualReadsPaused,
    cooldownActive: cooldownUntil > now,
    cooldownUntil,
    retryAfterSeconds: cooldownUntil > now ? Math.ceil((cooldownUntil - now) / 1000) : 0,
    endpoints: pausedEndpoints.map(item => item.name)
  };
}

function setReadCallsPaused(paused) {
  manualReadsPaused = Boolean(paused);
  persistReadState();
  return readPauseStatus();
}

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
    error.code = body?.code;
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter) {
      const seconds = Number(retryAfter);
      error.retryAfterMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(retryAfter) - Date.now());
    }
    // Some intermediary/API versions return the rate-limit body with HTTP 400.
    // Normalize it so the endpoint gate and app route still honor Retry-After.
    const rateLimited = response.status === 429 || error.code === 'RATE_LIMITED' || /rate[\s_-]*limit/i.test(error.message);
    error.upstreamStatus = response.status;
    error.status = rateLimited ? 429 : response.status;
    throw error;
  }
  return body;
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
    if (manualReadsPaused) {
      const error = new Error('SAHI read APIs are paused from the Trade Guardian header. Resume them to continue account and market-data refreshes.');
      error.status = 503;
      throw error;
    }
    const now = Date.now();
    const globalCooldown = readPauseStatus();
    if (globalCooldown.cooldownActive) throw rateLimitError(globalCooldown.cooldownUntil - now);
    if (now < bucket.blockedUntil) throw rateLimitError(bucket.blockedUntil - now);
    const waitMs = bucket.nextAt - now;
    if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
    const sendAt = Date.now();
    if (manualReadsPaused) {
      const error = new Error('SAHI read APIs are paused from the Trade Guardian header. Resume them to continue account and market-data refreshes.');
      error.status = 503;
      throw error;
    }
    const latestCooldown = readPauseStatus();
    if (latestCooldown.cooldownActive) throw rateLimitError(latestCooldown.cooldownUntil - sendAt);
    if (sendAt < bucket.blockedUntil) throw rateLimitError(bucket.blockedUntil - sendAt);
    bucket.nextAt = sendAt + bucket.minIntervalMs;
    persistReadState();
    try {
      const value = await operation();
      bucket.blockedUntil = 0;
      bucket.failures = 0;
      persistReadState();
      return value;
    }
    catch (error) {
      if (error.status === 429) {
        bucket.failures += 1;
        const fallbackMs = Math.min(30 * 60_000, 60_000 * (2 ** Math.min(bucket.failures - 1, 5)));
        const retryAfterMs = Math.max(error.retryAfterMs ?? fallbackMs, bucket.minIntervalMs, 1000);
        bucket.blockedUntil = Date.now() + retryAfterMs;
        persistReadState();
        throw rateLimitError(retryAfterMs);
      }
      throw error;
    }
  });
  bucket.queue = run.catch(() => {});
  return run;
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
  const invokeWithAuthRetry = async () => {
    try { return await invoke(); }
    catch (error) {
      if (error.status !== 401 || error.authError) throw error;
      tokenCache.delete(['orders.read', 'positions.read', 'marketdata.read', ...(write ? ['orders.write'] : [])].join(' '));
      return invoke();
    }
  };
  try {
    if (method !== 'GET') orderWriteCount += 1;
    if (method !== 'GET' && writeBlockedUntil > Date.now()) throw rateLimitError(writeBlockedUntil - Date.now());
    const result = await invokeWithAuthRetry();
    if (method !== 'GET') { writeBlockedUntil = 0; writeFailures = 0; persistReadState(); }
    return result;
  }
  catch (error) {
    if (method === 'GET' && bucket && error.status === 429) {
      error.readEndpoint = path.split('?')[0];
      error.readBucket = bucket;
    }
    if (method !== 'GET' && error.status === 429) {
      writeFailures += 1;
      const fallbackMs = Math.min(30 * 60_000, 60_000 * (2 ** Math.min(writeFailures - 1, 5)));
      const retryAfterMs = Math.max(error.retryAfterMs ?? fallbackMs, 1000);
      writeBlockedUntil = Date.now() + retryAfterMs;
      persistReadState();
      throw rateLimitError(retryAfterMs);
    }
    throw error;
  }
}

const get = path => request('GET', path);

const sahi = {
  configured,
  readPauseStatus,
  setReadCallsPaused,
  orderWriteCount() { return orderWriteCount; },
  authStatus() {
    let type = 'invalid';
    try { type = keyType(); } catch {}
    return { configured: configured(), keyType: type, totpSecretConfigured: Boolean(env.SAHI_TOTP_SECRET) };
  },
  async positions() { return (await get('/positions')).positions || []; },
  async orders() {
    const body = await get('/orders');
    // The documented Sahi order book is { orders: [...] }. Accept common
    // transport wrappers too, but never silently turn an unexpected response
    // into an empty order book: that makes a failed/mismatched read look like
    // the user has no trades.
    const orders = Array.isArray(body) ? body
      : Array.isArray(body?.orders) ? body.orders
        : Array.isArray(body?.data?.orders) ? body.data.orders
          : null;
    if (!orders) {
      const keys = body && typeof body === 'object' ? Object.keys(body).slice(0, 8).join(', ') : typeof body;
      throw new Error(`SAHI order-book response did not contain an orders array (received: ${keys || 'empty response'}).`);
    }
    return orders;
  },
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
  async candles(instrumentId, size, from, to, includeOi = false) {
    const params = new URLSearchParams({ instrument_id: String(instrumentId), size, from: String(from), to: String(to), include_partial: 'false' });
    if (includeOi) params.set('oi', 'true');
    return (await get(`/marketdata/candles?${params}`)).candles || [];
  }
};

module.exports = sahi;
