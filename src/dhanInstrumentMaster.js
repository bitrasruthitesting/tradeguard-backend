'use strict';

const URL = 'https://images.dhan.co/api-data/api-scrip-master.csv';
let cache = { loadedAt: 0, rows: [], pending: null };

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
    const lotSize = Number(get('lot')); const tickSize = Number(get('tick'));
    if (!/^\d+$/.test(id) || !expiry || !(strike > 0 && Number.isInteger(lotSize) && lotSize > 0 && tickSize > 0)) continue;
    contracts.push({ underlying, instrument: kind, exchangeSegment: underlying === 'NIFTY' ? 'NSE_FNO' : 'MCX_COMM', securityId: id, symbol: symbol || custom, expiry, strike, optionType: ['CE', 'CALL'].includes(optionType) ? 'CE' : 'PE', lotSize, tickSize });
  }
  return contracts;
}

async function load(force = false) {
  if (!force && cache.rows.length && Date.now() - cache.loadedAt < 6 * 60 * 60 * 1000) return cache.rows;
  if (cache.pending) return cache.pending;
  cache.pending = (async () => {
    const response = await fetch(URL, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Dhan security master returned HTTP ${response.status}.`);
    const rows = parseMaster(await response.text());
    if (!rows.length) throw new Error('Dhan security master contains no supported NIFTY/GOLDM option contracts.');
    cache = { loadedAt: Date.now(), rows, pending: null };
    return rows;
  })();
  try { return await cache.pending; } finally { cache.pending = null; }
}

async function pairs(underlying) {
  const market = String(underlying || '').toUpperCase();
  if (!['NIFTY', 'GOLDM'].includes(market)) throw new Error('Choose NIFTY or GOLDM.');
  const rows = (await load()).filter(row => row.underlying === market);
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.expiry}|${row.strike}`;
    const pair = groups.get(key) || { underlying: market, expiry: row.expiry, strike: row.strike, lotSize: row.lotSize, tickSize: row.tickSize, priceMultiplier: market === 'GOLDM' ? 0.1 : 1, exchangeSegment: row.exchangeSegment };
    pair[row.optionType] = { securityId: row.securityId, symbol: row.symbol };
    groups.set(key, pair);
  }
  return [...groups.values()].filter(pair => pair.CE && pair.PE).sort((a, b) => a.expiry.localeCompare(b.expiry) || a.strike - b.strike);
}

module.exports = { load, pairs, parseMaster };
