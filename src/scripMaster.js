const INSTRUMENTS_URL = 'https://assets.sahi.com/external/instruments.csv';
let cache = { day: null, multipliers: new Map(), instruments: [], retryAt: 0, loading: null, error: null };

function tradingDayIST() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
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
    } else if (char === '"' && field.length === 0) quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += char;
  }
  if (field.length || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  return rows;
}

async function loadForToday() {
  const today = tradingDayIST();
  if (cache.day === today && cache.multipliers.size) return;
  if (cache.loading) return cache.loading;
  if (Date.now() < cache.retryAt) return;
  cache.loading = (async () => {
    try {
      const response = await fetch(INSTRUMENTS_URL, { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(`SAHI scrip master returned HTTP ${response.status}`);
      const rows = parseCsv(await response.text());
      const headers = rows.shift()?.map(value => value.trim()) || [];
      const idIndex = headers.indexOf('id');
      const multiplierIndex = headers.indexOf('price_multiplier');
      const indexes = Object.fromEntries(['symbol', 'underlying_symbol', 'segment', 'instrument_type', 'option_type', 'expiry_date', 'strike_price', 'lot_size', 'tick_size'].map(name => [name, headers.indexOf(name)]));
      if (idIndex < 0 || multiplierIndex < 0) throw new Error('SAHI scrip master is missing id or price_multiplier.');
      const multipliers = new Map();
      const instruments = [];
      for (const row of rows) {
        const id = Number(row[idIndex]);
        const multiplier = Number(row[multiplierIndex]);
        if (Number.isInteger(id) && id > 0 && Number.isFinite(multiplier) && multiplier > 0) multipliers.set(id, multiplier);
        if (Number.isInteger(id) && id > 0 && indexes.symbol >= 0) {
          const get = name => indexes[name] < 0 ? '' : String(row[indexes[name]] || '').trim();
          instruments.push({ id, symbol: get('symbol'), underlying: get('underlying_symbol'), segment: get('segment'), instrumentType: get('instrument_type'), optionType: get('option_type'), expiryRaw: get('expiry_date'), strike: Number(get('strike_price')), lotSize: Number(get('lot_size')), tickSize: Number(get('tick_size')) });
        }
      }
      if (!multipliers.size) throw new Error('SAHI scrip master contained no instrument multipliers.');
      cache = { day: today, multipliers, instruments, retryAt: 0, loading: null, error: null };
    } catch (error) {
      cache.day = today;
      cache.multipliers = new Map();
      cache.instruments = [];
      cache.retryAt = Date.now() + 60_000;
      cache.error = error.message;
      cache.loading = null;
    }
  })();
  await cache.loading;
}

async function forPositions(positions) {
  await loadForToday();
  const multipliers = {};
  const standardSegments = new Set(['NSE', 'NFO', 'BSE', 'BFO']);
  for (const position of positions) {
    const id = Number(position.instrument_id);
    const fromMaster = cache.multipliers.get(id);
    if (fromMaster != null) multipliers[String(id)] = fromMaster;
    else if (standardSegments.has(position.exchange_segment)) multipliers[String(id)] = 1;
    else multipliers[String(id)] = null;
  }
  return { multipliers, error: cache.error };
}

function toIsoDate(value) {
  const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(value || '');
  return match ? `${match[3]}-${match[2]}-${match[1]}` : value;
}

async function niftyOptionPair(strike, expiry) {
  await loadForToday();
  if (!cache.instruments.length) throw new Error(cache.error || 'SAHI scrip master has no instrument records.');
  const matches = cache.instruments.filter(item => item.underlying.toUpperCase() === 'NIFTY' && item.segment === 'NFO' && item.instrumentType === 'OPTIDX' && item.strike === Number(strike) && toIsoDate(item.expiryRaw) === expiry);
  const ce = matches.find(item => item.optionType === 'CE');
  const pe = matches.find(item => item.optionType === 'PE');
  if (!ce || !pe) throw new Error('Could not find both NIFTY CE and PE contracts for that strike and expiry in today’s SAHI scrip master.');
  if (ce.lotSize !== pe.lotSize) throw new Error('The CE and PE contracts have different lot sizes in the scrip master.');
  return { ce, pe, lotSize: ce.lotSize, tickSize: ce.tickSize };
}

async function niftyOptionPairs() {
  await loadForToday();
  if (!cache.instruments.length) throw new Error(cache.error || 'SAHI scrip master has no instrument records.');
  const rows = cache.instruments.filter(item => item.underlying.toUpperCase() === 'NIFTY' && item.segment === 'NFO' && item.instrumentType === 'OPTIDX');
  const grouped = new Map();
  for (const item of rows) {
    const expiry = toIsoDate(item.expiryRaw);
    const key = `${expiry}:${item.strike}`;
    const pair = grouped.get(key) || { expiry, strike: item.strike, lotSize: item.lotSize, tickSize: item.tickSize };
    if (item.optionType === 'CE') pair.ce = { id: item.id, symbol: item.symbol };
    if (item.optionType === 'PE') pair.pe = { id: item.id, symbol: item.symbol };
    grouped.set(key, pair);
  }
  return [...grouped.values()].filter(pair => pair.ce && pair.pe && Number.isFinite(pair.strike)).sort((a, b) => a.expiry.localeCompare(b.expiry) || a.strike - b.strike);
}

module.exports = { forPositions, niftyOptionPair, niftyOptionPairs };
