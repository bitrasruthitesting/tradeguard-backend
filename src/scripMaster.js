const fs = require('node:fs');
const path = require('node:path');
const INSTRUMENTS_URL = 'https://assets.sahi.com/external/instruments.csv';
const ARCHIVE_DIR = path.join(__dirname, '..', 'data', 'scrip-master-archive');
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

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function parseInstrumentCsv(text) {
  const rows = parseCsv(text);
  const headers = rows.shift()?.map(value => value.trim()) || [];
  const indexes = Object.fromEntries(['id', 'price_multiplier', 'symbol', 'company_name', 'underlying_symbol', 'segment', 'instrument_type', 'option_type', 'expiry_date', 'strike_price', 'lot_size', 'tick_size'].map(name => [name, headers.indexOf(name)]));
  if (indexes.id < 0 || indexes.price_multiplier < 0 || indexes.symbol < 0) throw new Error('The CSV is not a valid SAHI scrip master.');
  const multipliers = new Map();
  const instruments = [];
  for (const row of rows) {
    const id = Number(row[indexes.id]);
    const multiplier = Number(row[indexes.price_multiplier]);
    if (Number.isInteger(id) && id > 0 && Number.isFinite(multiplier) && multiplier > 0) multipliers.set(id, multiplier);
    if (!Number.isInteger(id) || id <= 0) continue;
    const get = name => indexes[name] < 0 ? '' : String(row[indexes[name]] || '').trim();
    instruments.push({ id, symbol: get('symbol'), companyName: get('company_name'), underlying: get('underlying_symbol'), segment: get('segment'), instrumentType: get('instrument_type'), optionType: get('option_type'), expiryRaw: get('expiry_date'), strike: Number(get('strike_price')), lotSize: Number(get('lot_size')), tickSize: Number(get('tick_size')), priceMultiplier: multiplier });
  }
  if (!instruments.some(item => {
    const underlying = item.underlying.toUpperCase();
    return (underlying === 'NIFTY' && item.segment === 'NFO' && item.instrumentType === 'OPTIDX')
      || (underlying === 'GOLDM' && item.segment === 'MCX' && item.instrumentType === 'OPTFUT');
  })) throw new Error('The CSV contains no supported NIFTY or GOLDM option contracts.');
  return { multipliers, instruments };
}

function archivePath(date) {
  if (!validDate(date)) throw new Error('Provide the trading date in YYYY-MM-DD format.');
  return path.join(ARCHIVE_DIR, `${date}.csv`);
}

function archiveScripMaster(date, csvText) {
  if (!validDate(date) || date > tradingDayIST()) throw new Error('Only a valid current or past trading date can be archived.');
  const parsed = parseInstrumentCsv(csvText);
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  fs.writeFileSync(archivePath(date), csvText, 'utf8');
  return { date, niftyOptions: parsed.instruments.filter(item => item.underlying.toUpperCase() === 'NIFTY' && item.segment === 'NFO' && item.instrumentType === 'OPTIDX').length, mcxGoldMiniOptions: parsed.instruments.filter(item => item.underlying.toUpperCase() === 'GOLDM' && item.segment === 'MCX' && item.instrumentType === 'OPTFUT').length };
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
      const csvText = await response.text();
      const { multipliers, instruments } = parseInstrumentCsv(csvText);
      if (!multipliers.size) throw new Error('SAHI scrip master contained no instrument multipliers.');
      fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
      const todayArchive = archivePath(today);
      if (!fs.existsSync(todayArchive)) fs.writeFileSync(todayArchive, csvText, 'utf8');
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

function snapshotForDate(date, underlying) {
  if (!fs.existsSync(ARCHIVE_DIR)) return null;
  const targetTime = Date.parse(`${date}T00:00:00Z`);
  const dates = fs.readdirSync(ARCHIVE_DIR)
    .map(name => name.match(/^(\d{4}-\d{2}-\d{2})\.csv$/)?.[1])
    .filter(value => value && validDate(value) && value <= tradingDayIST())
    .sort((a, b) => {
      const beforeDate = Number(a > date) - Number(b > date);
      if (beforeDate) return beforeDate;
      const delta = Math.abs(Date.parse(`${a}T00:00:00Z`) - targetTime) - Math.abs(Date.parse(`${b}T00:00:00Z`) - targetTime);
      return delta;
    });
  for (const catalogDate of dates) {
    const filePath = path.join(ARCHIVE_DIR, `${catalogDate}.csv`);
    let instruments;
    try { instruments = parseInstrumentCsv(fs.readFileSync(filePath, 'utf8')).instruments; } catch { continue; }
    const eligiblePairs = pairRows(instruments, underlying).filter(pair => pair.expiry >= date);
    if (eligiblePairs.length) return { instruments, catalogDate, archived: true, exactSnapshot: catalogDate === date, error: null };
  }
  return null;
}

async function instrumentsForDate(date, underlying = 'NIFTY') {
  const today = tradingDayIST();
  if (!date || date === today) {
    await loadForToday();
    return { instruments: cache.instruments, catalogDate: cache.day, archived: cache.instruments.length > 0, exactSnapshot: true, error: cache.error };
  }
  const filePath = archivePath(date);
  if (fs.existsSync(filePath)) {
    const { instruments } = parseInstrumentCsv(fs.readFileSync(filePath, 'utf8'));
    return { instruments, catalogDate: date, archived: true, exactSnapshot: true, error: null };
  }
  // Historical backtests often target dates without an exact daily snapshot.
  // Load/archive today's master if needed, then use the nearest saved master
  // containing contracts that were still unexpired on the requested date.
  await loadForToday();
  const fallback = snapshotForDate(date, underlying);
  if (fallback) return fallback;
  return { instruments: [], catalogDate: null, archived: false, exactSnapshot: false, error: `No saved SAHI contract snapshot contains ${String(underlying).toUpperCase()} options that were unexpired on ${date}.` };
}

function pairRows(instruments, underlying = 'NIFTY') {
  const key = String(underlying).toUpperCase();
  if (!['NIFTY', 'GOLDM'].includes(key)) throw new Error('Choose NIFTY or GOLDM.');
  const market = key === 'NIFTY' ? 'NFO' : 'MCX';
  const type = key === 'NIFTY' ? 'OPTIDX' : 'OPTFUT';
  const rows = instruments.filter(item => item.underlying.toUpperCase() === key && item.segment === market && item.instrumentType === type && ['CE', 'PE'].includes(item.optionType));
  const grouped = new Map();
  for (const item of rows) {
    const expiry = toIsoDate(item.expiryRaw);
    const key = `${expiry}:${item.strike}`;
    const pair = grouped.get(key) || { underlying: key, market, expiry, strike: item.strike, lotSize: item.lotSize, tickSize: item.tickSize, priceMultiplier: item.priceMultiplier };
    if (item.optionType === 'CE') pair.ce = { id: item.id, symbol: item.symbol };
    if (item.optionType === 'PE') pair.pe = { id: item.id, symbol: item.symbol };
    grouped.set(key, pair);
  }
  return [...grouped.values()].filter(pair => pair.ce && pair.pe && Number.isFinite(pair.strike)).sort((a, b) => a.expiry.localeCompare(b.expiry) || a.strike - b.strike);
}

async function optionPairForDate(underlying, strike, expiry, date) {
  const catalog = await instrumentsForDate(date, underlying);
  if (!catalog.archived) throw new Error(catalog.error);
  if (expiry < date) throw new Error(`The ${String(underlying).toUpperCase()} option expiry ${expiry} is before the selected backtest date ${date}. Choose an expiry on or after the trading date.`);
  const pairs = pairRows(catalog.instruments, underlying);
  const pair = pairs.find(item => item.strike === Number(strike) && item.expiry === expiry);
  const ce = pair && catalog.instruments.find(item => item.id === pair.ce.id);
  const pe = pair && catalog.instruments.find(item => item.id === pair.pe.id);
  if (!ce || !pe) {
    const source = catalog.exactSnapshot ? `the ${date} SAHI scrip master` : `the nearest available SAHI master dated ${catalog.catalogDate}`;
    throw new Error(`Could not find both ${String(underlying).toUpperCase()} CE and PE contracts for strike ${strike} and expiry ${expiry} in ${source}.`);
  }
  if (ce.lotSize !== pe.lotSize) throw new Error('The CE and PE contracts have different lot sizes in the scrip master.');
  if (ce.priceMultiplier !== pe.priceMultiplier) throw new Error('The CE and PE contracts have different price multipliers in the scrip master.');
  return { underlying: pair.underlying, market: pair.market, ce, pe, lotSize: ce.lotSize, tickSize: ce.tickSize, priceMultiplier: ce.priceMultiplier, catalogDate: catalog.catalogDate, exactSnapshot: catalog.exactSnapshot };
}

async function optionPairs(underlying = 'NIFTY', date = tradingDayIST()) {
  const market = String(underlying).toUpperCase();
  const catalog = await instrumentsForDate(date, market);
  if (!catalog.archived) return { pairs: [], catalogDate: null, archived: false, error: catalog.error };
  const pairs = pairRows(catalog.instruments, market).filter(pair => pair.expiry >= date);
  return {
    pairs,
    catalogDate: catalog.catalogDate,
    requestedDate: date,
    archived: true,
    exactSnapshot: catalog.exactSnapshot,
    error: pairs.length ? null : `No ${market} option contracts with expiry on or after ${date} are in the selected SAHI contract snapshot.`
  };
}

async function niftyOptionPairForDate(strike, expiry, date) {
  return optionPairForDate('NIFTY', strike, expiry, date);
}

async function niftyOptionPairs(date = tradingDayIST()) {
  return optionPairs('NIFTY', date);
}

async function niftyIndexForDate(date = tradingDayIST()) {
  const catalog = await instrumentsForDate(date, 'NIFTY');
  if (!catalog.archived) return { instrumentId: null, archived: false, error: catalog.error };
  // The scrip-master CSV encodes the NIFTY 50 index as `IDX` (not `INDEX`).
  const index = catalog.instruments.find(item => item.segment === 'NSE' && ['IDX', 'INDEX'].includes(item.instrumentType.toUpperCase()) && /nifty\s*50/i.test(item.companyName));
  return { instrumentId: index?.id || null, archived: true, error: index ? null : 'NIFTY 50 index instrument is missing from this date’s SAHI scrip master.' };
}

async function niftyRiskIndicesForDate(date = tradingDayIST()) {
  const catalog = await instrumentsForDate(date, 'NIFTY');
  if (!catalog.archived) return { indices: {}, archived: false, error: catalog.error };
  const nameOf = item => `${item.companyName || ''} ${item.symbol || ''} ${item.underlying || ''}`.toUpperCase();
  const rows = catalog.instruments.filter(item => ['IDX', 'INDEX'].includes(String(item.instrumentType).toUpperCase()));
  const find = (key, predicate) => {
    const row = rows.find(item => predicate(nameOf(item)));
    return row ? { instrumentId: row.id, symbol: row.symbol, companyName: row.companyName } : null;
  };
  const indices = {
    NIFTY: find('NIFTY', name => /NIFTY\s*50|NIFTY50/.test(name) && !/NEXT|BANK|FINANCIAL|MIDCAP|SMALLCAP/.test(name)),
    BANKNIFTY: find('BANKNIFTY', name => /NIFTY\s*BANK|BANK\s*NIFTY/.test(name)),
    SENSEX: find('SENSEX', name => /SENSEX/.test(name)),
    FINNIFTY: find('FINNIFTY', name => /NIFTY\s*FINANCIAL|NIFTY\s*FIN|FIN\s*NIFTY/.test(name))
  };
  const missing = Object.entries(indices).filter(([, item]) => !item).map(([key]) => key);
  return { indices, archived: true, catalogDate: catalog.catalogDate, exactSnapshot: catalog.exactSnapshot, error: missing.length ? `Missing SAHI index instruments: ${missing.join(', ')}.` : null };
}

async function goldMiniFutureForDate(expiry, date = tradingDayIST()) {
  const catalog = await instrumentsForDate(date, 'GOLDM');
  if (!catalog.archived) return { instrumentId: null, archived: false, error: catalog.error };
  const optionExpiry = toIsoDate(expiry);
  if (!validDate(optionExpiry)) return { instrumentId: null, archived: true, error: 'Choose a valid GOLDM option expiry.' };
  const optionExpiryTime = Date.parse(`${optionExpiry}T00:00:00Z`);
  const futures = catalog.instruments.filter(item => item.segment === 'MCX'
    && item.underlying.toUpperCase() === 'GOLDM'
    && item.instrumentType.toUpperCase() === 'FUTBLN')
    .map(item => ({ ...item, expiry: toIsoDate(item.expiryRaw) }))
    .filter(item => validDate(item.expiry))
    .map(item => ({ ...item, expiryTime: Date.parse(`${item.expiry}T00:00:00Z`) }))
    .filter(item => item.expiryTime >= optionExpiryTime && item.expiryTime - optionExpiryTime <= 45 * 24 * 60 * 60 * 1000)
    .sort((a, b) => a.expiryTime - b.expiryTime);
  if (!futures.length) return { instrumentId: null, archived: true, error: `No GOLDM futures contract expiring within 45 days after the ${optionExpiry} option expiry exists in the selected date’s SAHI scrip master.` };
  return { instrumentId: futures[0].id, symbol: futures[0].symbol, expiry: futures[0].expiry, archived: true, error: null };
}

module.exports = { forPositions, niftyOptionPair: niftyOptionPairForDate, niftyOptionPairs, optionPair: optionPairForDate, optionPairs, niftyIndexForDate, niftyRiskIndicesForDate, goldMiniFutureForDate, archiveScripMaster };
