'use strict';

const crypto = require('node:crypto');

const MASTER_URL = 'https://assets.sahi.com/external/instruments.csv';
let tokenState = null;
let masterState = null;
// SAHI market-data calls share a process-wide queue so the UI preview and the
// live worker cannot burst paired candle/quote requests at the same time.
let apiQueue = Promise.resolve();
let lastApiRequestAt = 0;
let rateLimitedUntil = 0;

function config() {
  const env = process.env;
  const missing = ['SAHI_KEY_ID', 'SAHI_API_SECRET', 'SAHI_API_BASE_URL', 'SAHI_AUTH_BASE_URL'].filter(key => !String(env[key] || '').trim());
  if (missing.length) throw Object.assign(new Error(`Read-only market-data settings are incomplete: ${missing.join(', ')}.`), { status: 503, code: 'SAHI_NOT_CONFIGURED' });
  return {
    keyId: env.SAHI_KEY_ID.trim(),
    secret: env.SAHI_API_SECRET.trim(),
    apiBase: env.SAHI_API_BASE_URL.trim().replace(/\/$/, ''),
    authBase: env.SAHI_AUTH_BASE_URL.trim().replace(/\/$/, ''),
    keyType: String(env.SAHI_KEY_TYPE || 'regular').trim().toLowerCase(),
    totpSecret: String(env.SAHI_TOTP_SECRET || '').replace(/\s/g, '').toUpperCase()
  };
}

function base32Decode(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of value.replace(/=+$/, '')) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error('SAHI_TOTP_SECRET must be a Base32 seed.');
    bits += index.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let offset = 0; offset + 8 <= bits.length; offset += 8) bytes.push(parseInt(bits.slice(offset, offset + 8), 2));
  return Buffer.from(bytes);
}

function currentTotp(secret) {
  const key = base32Decode(secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const digest = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1000000;
  return String(code).padStart(6, '0');
}

async function fetchText(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(Number(process.env.SAHI_HTTP_TIMEOUT_MS || 10000)) });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!response.ok) {
    const error = new Error(body?.message || body?.error || `Market-data request failed with HTTP ${response.status}.`);
    error.status = response.status;
    error.code = body?.code || (response.status === 429 ? 'RATE_LIMITED' : 'MARKET_DATA_ERROR');
    error.retryAfter = response.headers.get('retry-after');
    throw error;
  }
  if (body == null && !options.rawText) throw new Error('Market-data response was not valid JSON.');
  return options.rawText ? text : body;
}

async function accessToken(force = false) {
  const cfg = config();
  if (!force && tokenState && tokenState.expiresAt - Date.now() > 120000) return tokenState.value;
  const payload = { key_id: cfg.keyId, secret: cfg.secret, scopes: ['marketdata.read'] };
  if (cfg.keyType === 'totp') {
    if (!cfg.totpSecret) throw Object.assign(new Error('SAHI_TOTP_SECRET is required for a TOTP key.'), { status: 503, code: 'SAHI_TOTP_MISSING' });
    payload.totp = currentTotp(cfg.totpSecret);
  } else if (cfg.keyType !== 'regular') throw new Error('SAHI_KEY_TYPE must be regular or totp.');
  const result = await fetchText(`${cfg.authBase}/api/v1/apikeys/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  if (!result?.access_token) throw new Error('SAHI token response did not include an access token.');
  tokenState = { value: result.access_token, expiresAt: result.expires_at ? Date.parse(result.expires_at) : Date.now() + Number(result.expires_in || 3600) * 1000 };
  return tokenState.value;
}

async function apiRequest(path, query = {}) {
  const cfg = config();
  const url = new URL(`${cfg.apiBase}/v1${path}`);
  for (const [key, value] of Object.entries(query)) if (value != null) url.searchParams.set(key, String(value));
  let token = await accessToken();
  try {
    return await fetchText(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  } catch (error) {
    if (error.status !== 401) throw error;
    token = await accessToken(true);
    return fetchText(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  }
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function api(path, query = {}) {
  const task = apiQueue.then(async () => {
    const spacingMs = Math.max(1000, Number(process.env.SAHI_MARKETDATA_MIN_INTERVAL_MS || 1100));
    const waitMs = Math.max(lastApiRequestAt + spacingMs, rateLimitedUntil) - Date.now();
    if (waitMs > 0) await delay(waitMs);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      lastApiRequestAt = Date.now();
      try {
        const result = await apiRequest(path, query);
        rateLimitedUntil = 0;
        return result;
      } catch (error) {
        if (Number(error.status) !== 429 || attempt > 0) throw error;
        const retryMs = Math.max(1000, Number(error.retryAfter) * 1000 || 1000);
        rateLimitedUntil = Date.now() + retryMs;
        await delay(retryMs);
      }
    }
    throw new Error('SAHI market-data retry was exhausted.');
  });
  // Keep the queue alive after one rejected request while returning its error
  // to the caller unchanged.
  apiQueue = task.catch(() => undefined);
  return task;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.some(cell => cell !== '')) rows.push(row);
      row = [];
    } else field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const headers = rows.shift()?.map(value => value.trim()) || [];
  if (!headers.includes('id') || !headers.includes('symbol') || !headers.includes('segment')) throw new Error('The instrument master is missing required columns.');
  return rows.map(values => Object.fromEntries(headers.map((header, index) => [header, (values[index] || '').trim()])));
}

function numberOrNull(value) { const number = Number(value); return Number.isFinite(number) ? number : null; }
function toPaise(rupees) { return Math.round(Number(rupees) * 100); }
function expiryIso(raw) {
  const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(raw || ''));
  return match ? `${match[3]}-${match[2]}-${match[1]}` : null;
}

async function getInstrumentMaster(force = false) {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  if (!force && masterState?.date === date) return masterState;
  const csv = await fetchText(MASTER_URL, { rawText: true, headers: { 'user-agent': 'TradeGuardian/1.0', accept: 'text/csv' } });
  const instruments = parseCsv(csv).map(row => ({
    id: Number(row.id), symbol: row.symbol, companyName: row.company_name, underlying: row.underlying_symbol.toUpperCase(), exchange: row.exchange.toUpperCase(), segment: row.segment.toUpperCase(),
    type: row.instrument_type.toUpperCase(), optionType: row.option_type.toUpperCase(), expiry: expiryIso(row.expiry_date), strike: numberOrNull(row.strike_price),
    lotSize: Number(row.lot_size), tickSizePaise: toPaise(row.tick_size), priceMultiplier: numberOrNull(row.price_multiplier), freezeQuantity: Number(row.freeze_quantity)
  })).filter(item => Number.isSafeInteger(item.id));
  masterState = { date, loadedAt: Date.now(), instruments };
  return masterState;
}

function findUnderlyingInstrument(master, market) {
  if (market === 'NIFTY') {
    return master.instruments.find(item => item.type === 'IDX' && item.exchange === 'NSE' && (/^NIFTY$/.test(item.symbol) || /nifty\s*50/i.test(item.companyName || ''))) || null;
  }
  const futures = master.instruments
    .filter(item => item.underlying === 'GOLDM' && item.expiry && !item.optionType && item.type !== 'OPTFUT')
    .sort((a, b) => a.expiry.localeCompare(b.expiry));
  if (futures.length) return futures[0];
  return master.instruments.find(item => item.type === 'UNDCOM' && item.symbol === 'GOLDM') || null;
}

function istSessionStart(date, market) {
  const minute = market === 'NIFTY' ? '15' : '00';
  return Date.parse(`${date}T09:${minute}:00+05:30`);
}

async function atmReference(master, market, date) {
  const instrument = findUnderlyingInstrument(master, market);
  if (!instrument) return { pricePaise: null, timestamp: null, source: null, error: `Could not find a SAHI underlying instrument for ${market}.` };
  try {
    if (date) {
      const timestamp = istSessionStart(date, market);
      const candleData = await api('/marketdata/candles', {
        instrument_id: instrument.id,
        size: '5m',
        from: timestamp,
        to: timestamp + 299999,
        oi: 'false'
      });
      const candle = candleData?.candles?.find(row => Array.isArray(row) && row[0] === timestamp);
      if (candle && Number.isSafeInteger(candle[4]) && candle[4] > 0) {
        return { pricePaise: candle[4], timestamp: candle[0] + 300000, source: 'SAHI_5M_OPENING_CANDLE', error: null };
      }
      return { pricePaise: null, timestamp: null, source: null, error: `No completed opening 5-minute ${market} underlying candle was returned for ${date}.` };
    }
    const quote = await api(`/marketdata/ltp?i=${instrument.id}`);
    const ltp = quote?.data?.[String(instrument.id)]?.last_trade_price;
    if (!Number.isSafeInteger(ltp) || ltp <= 0) return { pricePaise: null, timestamp: null, source: null, error: `SAHI has no current ${market} underlying price.` };
    return { pricePaise: ltp, timestamp: quote.data[String(instrument.id)].last_trade_time || null, source: 'SAHI_LTP', error: null };
  } catch (error) {
    return { pricePaise: null, timestamp: null, source: null, error: error.message };
  }
}

function marketOptions(master, market) {
  const key = String(market || '').toUpperCase();
  if (!['NIFTY', 'GOLDM'].includes(key)) throw new Error('Market must be NIFTY or GOLDM.');
  const rows = master.instruments.filter(item => item.underlying === key && item.optionType && item.expiry && item.strike != null);
  const pairs = new Map();
  for (const row of rows) {
    const pairKey = `${row.expiry}:${row.strike}`;
    const pair = pairs.get(pairKey) || { expiry: row.expiry, strike: row.strike, CE: null, PE: null };
    if (row.optionType === 'CE') pair.CE = row;
    if (row.optionType === 'PE') pair.PE = row;
    pairs.set(pairKey, pair);
  }
  const contracts = Array.from(pairs.values()).filter(pair => pair.CE && pair.PE).sort((a, b) => a.expiry.localeCompare(b.expiry) || a.strike - b.strike);
  return { market: key, contracts, expiries: Array.from(new Set(contracts.map(row => row.expiry))).sort() };
}

async function contracts(market, date = null, includeNiftyIndex = false) {
  const master = await getInstrumentMaster();
  const result = marketOptions(master, market);
  if (date != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('date must use YYYY-MM-DD.');
  const reference = await atmReference(master, result.market, date ? String(date) : null);
  return {
    market: result.market,
    ...(includeNiftyIndex && result.market==='NIFTY' ? {indexId:findUnderlyingInstrument(master,'NIFTY')?.id} : {}),
    expiries: result.expiries,
    contracts: result.contracts.map(row => ({ expiry: row.expiry, strike: row.strike, CE: row.CE, PE: row.PE })),
    masterDate: master.date,
    masterLoadedAt: master.loadedAt,
    atmReference: reference.pricePaise == null ? null : reference.pricePaise / 100,
    atmReferenceAt: reference.timestamp,
    atmReferenceSource: reference.source,
    atmReferenceError: reference.error
  };
}

async function niftyOptionChain(expiry) {
  const master = await getInstrumentMaster();
  const index = findUnderlyingInstrument(master, 'NIFTY');
  if (!index || !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) throw Error('Missing NIFTY index or expiry.');
  const response = await api('/marketdata/optionchain', { underlying_id: index.id, expiry });
  const chain = response?.data ?? response;
  if (Number(chain?.underlying_id) !== index.id || chain?.expiry !== expiry || !Array.isArray(chain.strikes))
    throw Error('SAHI option chain did not match the requested NIFTY expiry.');
  return { chain, pairs: marketOptions(master, 'NIFTY').contracts.filter(pair => pair.expiry === expiry) };
}

async function candles({ instrumentId, size, from, to, oi = false }) {
  const id = Number(instrumentId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('instrumentId must be a positive Sahi instrument ID.');
  if (!['1m', '3m', '5m', '15m', '30m', '1h', '1d'].includes(size)) throw new Error('Unsupported candle interval.');
  if (![from, to].every(value => Number.isSafeInteger(Number(value))) || Number(to) < Number(from)) throw new Error('from and to must be ordered epoch-millisecond timestamps.');
  const result = await api('/marketdata/candles', { instrument_id: id, size, from, to, oi: oi ? 'true' : 'false' });
  return { ...result, fetchedAt: Date.now(), source: 'SAHI' };
}

async function quotes(instrumentIds) {
  const ids = Array.from(new Set((instrumentIds || []).map(Number)));
  if (!ids.length || ids.length > 100 || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('Supply 1–100 valid Sahi instrument IDs.');
  const urlQuery = new URLSearchParams();
  ids.forEach(id => urlQuery.append('i', String(id)));
  const result = await api(`/marketdata/quotes?${urlQuery.toString()}`);
  return { ...result, fetchedAt: Date.now(), source: 'SAHI' };
}

function status() {
  const configured = ['SAHI_KEY_ID', 'SAHI_API_SECRET', 'SAHI_API_BASE_URL', 'SAHI_AUTH_BASE_URL'].every(key => String(process.env[key] || '').trim());
  return { configured, tokenReady: Boolean(tokenState && tokenState.expiresAt > Date.now()), instrumentMasterDate: masterState?.date || null, instrumentMasterLoadedAt: masterState?.loadedAt || null, mode: 'READ_ONLY' };
}

function websocketUrl(path) {
  const cfg = config();
  const url = new URL(cfg.apiBase);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/$/, '')}/v1${path}`;
  return url.toString();
}

module.exports = { contracts, niftyOptionChain, candles, quotes, status, parseCsv, marketOptions, currentTotp, findUnderlyingInstrument, istSessionStart, atmReference, accessToken, websocketUrl };
