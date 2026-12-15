'use strict';

const URL = 'https://images.dhan.co/api-data/api-scrip-master.csv';
let cache = { loadedAt: 0, rows: [], futures: [], pending: null };

function parseCsv(text) {
  const rows = []; let row = []; let field = ''; let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field.length === 0) quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  return rows;
}

function isoDate(raw) {
  const value = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const dmy = value.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : '';
}

function parseMaster(text) {
  const rows = parseCsv(text);
  const headers = (rows.shift() || []).map(value => value.trim().toUpperCase());
  const idx = (...names) => names.map(name => headers.indexOf(name)).find(value => value >= 0) ?? -1;
  const col = {
    id: idx('SEM_SMST_SECURITY_ID'), exchange: idx('SEM_EXM_EXCH_ID'), segment: idx('SEM_SEGMENT'),
    kind: idx('SEM_INSTRUMENT_NAME'), symbol: idx('SEM_TRADING_SYMBOL'), custom: idx('SEM_CUSTOM_SYMBOL'),
    lot: idx('SEM_LOT_UNITS'), tick: idx('SEM_TICK_SIZE'), expiry: idx('SEM_EXPIRY_DATE'),
    strike: idx('SEM_STRIKE_PRICE'), option: idx('SEM_OPTION_TYPE')
  };
  if ([col.id, col.exchange, col.kind, col.lot, col.tick, col.expiry, col.strike, col.option].some(value => value < 0)) throw new Error('Dhan security master is missing required option contract columns.');
  const contracts = [];
  for (const row of rows) {
    const get = key => col[key] < 0 ? '' : String(row[col[key]] || '').trim();
    const exchange = get('exchange').toUpperCase();
    const kind = get('kind').toUpperCase();
    const optionType = get('option').toUpperCase();
    if (!['CE', 'PE', 'CALL', 'PUT'].includes(optionType) || !['OPTIDX', 'OPTFUT'].includes(kind)) continue;
    const symbol = get('symbol'); const custom = get('custom');
    const name = `${symbol} ${custom}`.toUpperCase();
    const underlying = name.includes('GOLDM') ? 'GOLDM' : name.includes('NIFTY') ? 'NIFTY' : '';
    if (!underlying || (underlying === 'NIFTY' && exchange !== 'NSE') || (underlying === 'GOLDM' && exchange !== 'MCX')) continue;
    const id = get('id'); const expiry = isoDate(get('expiry')); const strike = Number(get('strike'));
    const lotSize = Number(get('lot')); const tickSizePaise = Number(get('tick'));
    if (!/^\d+$/.test(id) || !expiry || !(strike > 0 && Number.isInteger(lotSize) && lotSize > 0 && tickSizePaise > 0)) continue;
    // Dhan SEM_TICK_SIZE is expressed in paise (e.g. 50 means ₹0.50).
    const tickSize = tickSizePaise / 100;
    contracts.push({ underlying, instrument: kind, exchangeSegment: underlying === 'NIFTY' ? 'NSE_FNO' : 'MCX_COMM', securityId: id, symbol: symbol || custom, expiry, strike, optionType: ['CE', 'CALL'].includes(optionType) ? 'CE' : 'PE', lotSize, tickSize });
  }
  return contracts;
}

function parseReferenceContracts(text) {
  const rows = parseCsv(text);
  const headers = (rows.shift() || []).map(value => value.trim().toUpperCase());
  const idx = (...names) => names.map(name => headers.indexOf(name)).find(value => value >= 0) ?? -1;
  const col = { id: idx('SEM_SMST_SECURITY_ID'), exchange: idx('SEM_EXM_EXCH_ID'), segment: idx('SEM_SEGMENT'), kind: idx('SEM_INSTRUMENT_NAME'), symbol: idx('SEM_TRADING_SYMBOL'), custom: idx('SEM_CUSTOM_SYMBOL'), expiry: idx('SEM_EXPIRY_DATE') };
  if ([col.id, col.exchange, col.segment, col.kind, col.expiry].some(value => value < 0)) return [];
  const references = [];
  for (const row of rows) {
    const get = key => col[key] < 0 ? '' : String(row[col[key]] || '').trim();
    const name = `${get('symbol')} ${get('custom')}`.toUpperCase();
    const exchange = get('exchange').toUpperCase(); const segment = get('segment').toUpperCase(); const kind = get('kind').toUpperCase();
    const securityId = get('id'); const expiry = isoDate(get('expiry'));
    if (!/^\d+$/.test(securityId)) continue;
    const symbol = get('symbol').toUpperCase().replace(/\s+/g, ' ').trim();
    const custom = get('custom').toUpperCase().replace(/\s+/g, ' ').trim();
    // Use the NIFTY 50 index itself for ATM selection. A substring match also
    // catches other NIFTY indices (for example NIFTY NEXT 50), which shifts the
    // live strike list away from the contracts the user is viewing.
    const isNifty50 = securityId === '13' || custom === 'NIFTY 50' || symbol === 'NIFTY 50' || (symbol === 'NIFTY' && custom === 'NIFTY 50');
    if (exchange === 'NSE' && segment === 'I' && isNifty50) {
      references.push({ underlying: 'NIFTY', securityId, exchangeSegment: 'IDX_I', expiry: '' });
    }
    if (exchange === 'MCX' && kind === 'FUTCOM' && name.includes('GOLDM') && expiry) {
      references.push({ underlying: 'GOLDM', securityId, expiry, exchangeSegment: 'MCX_COMM' });
    }
  }
  return references.sort((a, b) => a.expiry.localeCompare(b.expiry));
}

async function load(force = false) {
  if (!force && cache.rows.length && Date.now() - cache.loadedAt < 6 * 60 * 60 * 1000) return cache.rows;
  if (cache.pending) return cache.pending;
  cache.pending = (async () => {
    const response = await fetch(URL, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Dhan security master returned HTTP ${response.status}.`);
    const text = await response.text();
    const rows = parseMaster(text);
    if (!rows.length) throw new Error('Dhan security master contains no supported NIFTY/GOLDM option contracts.');
    cache = { loadedAt: Date.now(), rows, futures: parseReferenceContracts(text), pending: null };
    return rows;
  })();
  try { return await cache.pending; } finally { cache.pending = null; }
}

function buildPairs(rows, market) {
  const groups = new Map();
  for (const row of rows.filter(row => row.underlying === market)) {
    const key = `${row.expiry}|${row.strike}`;
    const pair = groups.get(key) || { underlying: market, expiry: row.expiry, strike: row.strike, lotSize: row.lotSize, tickSize: row.tickSize, priceMultiplier: market === 'GOLDM' ? 10 : 1, exchangeSegment: row.exchangeSegment };
    if (pair.lotSize !== row.lotSize || pair.tickSize !== row.tickSize || pair.exchangeSegment !== row.exchangeSegment) {
      pair.invalid = true;
    }
    pair[row.optionType] = { securityId: row.securityId, symbol: row.symbol };
    groups.set(key, pair);
  }
  return [...groups.values()].filter(pair => pair.CE && pair.PE && !pair.invalid).sort((a, b) => a.expiry.localeCompare(b.expiry) || a.strike - b.strike);
}

async function pairs(underlying) {
  const market = String(underlying || '').toUpperCase();
  if (!['NIFTY', 'GOLDM'].includes(market)) throw new Error('Choose NIFTY or GOLDM.');
  const rows = (await load()).filter(row => row.underlying === market);
  // Dhan reports GOLDM quantity in lots (SEM_LOT_UNITS = 1). One
  // 100 g contract is quoted per 10 g, so each premium point is ₹10.
  return buildPairs(rows, market);
}

async function referenceContract(underlying) {
  const market = String(underlying || '').toUpperCase();
  if (!['NIFTY', 'GOLDM'].includes(market)) throw new Error('Choose NIFTY or GOLDM.');
  await load();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const reference = market === 'NIFTY' ? cache.futures.find(item => item.underlying === 'NIFTY') : cache.futures.find(item => item.underlying === 'GOLDM' && item.expiry >= today);
  if (!reference) throw new Error(`Could not find an active ${market} underlying in the Dhan security master to locate ATM.`);
  return { securityId: reference.securityId, exchangeSegment: reference.exchangeSegment };
}

module.exports = { load, pairs, parseMaster, buildPairs, referenceContract };
