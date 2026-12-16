'use strict';

const POLL_INTERVAL_MS = Math.max(30_000, Number(process.env.GIFT_NIFTY_POLL_INTERVAL_MS || 30_000));
const REQUEST_TIMEOUT_MS = 5_000;
const state = { quote: null, lastAttemptAt: null, lastSuccessAt: null, error: null, nextAllowedAt: 0 };
let timer = null;
let inFlight = false;

function sessionStatus(at = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(at)).map(part => [part.type, part.value]));
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  const beforeDawn = !['Sun', 'Mon'].includes(parts.weekday) && minute < 2 * 60 + 45;
  const daytime = !['Sat', 'Sun'].includes(parts.weekday) && minute >= 3 * 60 + 15 && minute < 15 * 60 + 55;
  const evening = !['Sat', 'Sun'].includes(parts.weekday) && minute >= 16 * 60 + 5;
  return beforeDawn || daytime || evening ? 'OPEN' : 'CLOSED';
}

async function refresh() {
  if (inFlight || Date.now() < state.nextAllowedAt) return;
  inFlight = true;
  state.lastAttemptAt = Date.now();
  try {
    const url = `https://www.nseindia.com/api/NextApi/apiClient?functionName=getGiftNifty&_=${Date.now()}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0',
        Referer: 'https://www.nseindia.com/',
        Accept: 'application/json, text/plain, */*',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache'
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) {
      const retryAfter = Number(response.headers.get('retry-after'));
      if (response.status === 429) state.nextAllowedAt = Date.now() + (retryAfter > 0 ? retryAfter * 1000 : 60_000);
      throw new Error(`NSE India returned HTTP ${response.status}.`);
    }
    const body = await response.json();
    const item = body?.data?.giftNifty;
    const lastPrice = Number(item?.lastprice);
    if (!Number.isFinite(lastPrice) || lastPrice <= 0) throw new Error('NSE India returned no valid GIFT Nifty price.');
    const updatedAt = Date.now();
    state.quote = {
      lastPrice,
      change: Number.isFinite(Number(item.daychange)) ? Number(item.daychange) : null,
      changePercent: Number.isFinite(Number(item.perchange)) ? Number(item.perchange) : null,
      symbol: item.symbol || 'NIFTY',
      expiry: item.expirydate || null,
      exchangeTime: item.timestmp || null,
      updatedAt
    };
    state.lastSuccessAt = updatedAt;
    state.error = null;
    state.nextAllowedAt = 0;
  } catch (error) {
    state.error = error.name === 'TimeoutError' ? 'NSE India quote request timed out.' : error.message;
    if (!state.nextAllowedAt) state.nextAllowedAt = Date.now() + POLL_INTERVAL_MS;
  } finally {
    inFlight = false;
  }
}

function schedule() {
  if (timer) return;
  const tick = async () => {
    await refresh();
    timer = setTimeout(tick, Math.max(POLL_INTERVAL_MS, state.nextAllowedAt - Date.now()));
    timer.unref?.();
  };
  tick();
}

function status(at = Date.now()) {
  const marketState = sessionStatus(at);
  const quoteAgeMs = state.lastSuccessAt ? Math.max(0, at - state.lastSuccessAt) : null;
  const fresh = quoteAgeMs != null && quoteAgeMs <= Math.max(90_000, POLL_INTERVAL_MS * 3);
  return {
    marketState,
    feedStatus: fresh ? 'LIVE' : state.quote ? 'STALE' : 'UNAVAILABLE',
    source: 'NSE India getGiftNifty',
    quote: state.quote ? { ...state.quote, stale: !fresh } : null,
    checkedAt: state.lastAttemptAt,
    lastUpdatedAt: state.lastSuccessAt,
    pollIntervalMs: POLL_INTERVAL_MS,
    quoteAgeMs,
    error: state.error
  };
}

module.exports = { refresh, schedule, status };
