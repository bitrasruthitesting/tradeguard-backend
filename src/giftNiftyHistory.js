'use strict';

// NSE IX's free futures bhavcopy is a once-per-session summary, not intraday
// candles. Keep only the most actively traded NIFTY futures row per session.
// Backtests use a report strictly earlier than the replay date to avoid
// lookahead bias.
const fs = require('node:fs');
const path = require('node:path');

const STORE_PATH = path.join(__dirname, '..', 'data', 'gift-nifty-daily.json');
const SOURCE_URL = 'https://www.nseix.com/api/content/daily_report';
const MAX_CACHE_ROWS = 1500;
const REPORT_LOOKBACK_DAYS = 10;
const cache = new Map();
let loaded = false;

function parseCsvLine(line) {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"' && quoted && line[i + 1] === '"') { cell += '"'; i += 1; }
    else if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) { cells.push(cell.trim()); cell = ''; }
    else cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

function number(value) {
  const raw = String(value ?? '').replace(/,/g, '').trim();
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalized(value) { return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

function readReport(csv, reportDate) {
  const rows = String(csv || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim()).map(parseCsvLine);
  if (!rows.length) throw new Error('NSE IX returned an empty futures report.');
  const header = rows[0].map(normalized);
  const hasHeader = header.some(value => value.startsWith('CONTRACT'));
  const columns = hasHeader ? {
    contract: header.findIndex(value => value.startsWith('CONTRACT')),
    previous: header.findIndex(value => value.startsWith('PREVIOUS')),
    open: header.findIndex(value => value.startsWith('OPENPRICE')),
    high: header.findIndex(value => value.startsWith('HIGHPRICE')),
    low: header.findIndex(value => value.startsWith('LOWPRICE')),
    close: header.findIndex(value => value.startsWith('CLOSEPRIC')),
    settlement: header.findIndex(value => value.startsWith('SETTLEMENT')),
    change: header.findIndex(value => value.startsWith('NETCHANGE')),
    oi: header.findIndex(value => value.startsWith('OINOCON')),
    volume: header.findIndex(value => value.startsWith('TRADEDQUA'))
  } : { contract: 0, previous: 1, open: 2, high: 3, low: 4, close: 5, settlement: 6, change: 7, oi: 8, volume: 9 };
  const dataRows = hasHeader ? rows.slice(1) : rows;
  const contracts = dataRows.map(row => {
    const contract = String(row[columns.contract] || '').trim();
    const compact = normalized(contract);
    // Exclude BANKNIFTY/FINNIFTY/MIDCPNIFTY; the report symbol should begin
    // with the NIFTY index future family.
    if (!/^NIFTY(?:\d|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|$)/.test(compact) || /^(BANK|FIN|MIDCP|NIFTYNXT)/.test(compact)) return null;
    const close = number(row[columns.close]);
    if (!(close > 0)) return null;
    const previousClose = number(row[columns.previous]);
    const netChange = number(row[columns.change]) ?? (previousClose == null ? null : close - previousClose);
    return {
      reportDate,
      contract,
      previousClose,
      open: number(row[columns.open]),
      high: number(row[columns.high]),
      low: number(row[columns.low]),
      close,
      settlement: number(row[columns.settlement]),
      netChange,
      openInterest: number(row[columns.oi]),
      volume: number(row[columns.volume])
    };
  }).filter(Boolean);
  if (!contracts.length) throw new Error('NSE IX futures report contained no recognizable NIFTY futures row.');
  // The most traded contract is the most defensible single daily proxy when
  // the report contains multiple expiries.
  contracts.sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0));
  return contracts[0];
}

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const records = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    if (Array.isArray(records)) for (const row of records) {
      if (row && typeof row.reportDate === 'string' && typeof row.contract === 'string') cache.set(row.reportDate, row);
    }
  } catch { /* Missing/unreadable cache is rebuilt from the public reports. */ }
}

function persist() {
  try {
    fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
    const records = [...cache.values()].sort((a, b) => a.reportDate.localeCompare(b.reportDate)).slice(-MAX_CACHE_ROWS);
    cache.clear();
    for (const record of records) cache.set(record.reportDate, record);
    fs.writeFileSync(STORE_PATH, JSON.stringify(records));
  } catch (error) {
    console.warn(`Could not persist compact GIFT Nifty history: ${error.message}`);
  }
}

function dateParts(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!match) throw new Error('A valid replay date is required for GIFT Nifty context.');
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function dateString(date) { return date.toISOString().slice(0, 10); }

async function fetchReport(reportDate) {
  const { year, month, day } = dateParts(reportDate);
  const file = `G_T_Bhavcopy_FO_${String(day).padStart(2, '0')}${String(month).padStart(2, '0')}${String(year).slice(-2)}.CSV`;
  const response = await fetch(`${SOURCE_URL}/${file}`, {
    headers: { Accept: 'text/csv,text/plain,*/*', 'User-Agent': 'TradeGuardian/1.0 (NSE IX public historical report)' },
    signal: AbortSignal.timeout(12000)
  });
  if (response.status === 404 || response.status === 410) return null;
  if (!response.ok) throw new Error(`NSE IX returned HTTP ${response.status} for its futures report.`);
  const csv = await response.text();
  if (!csv || /^\s*</.test(csv) || !csv.includes(',')) throw new Error('NSE IX returned a non-CSV response for its futures report.');
  return readReport(csv, reportDate);
}

function context(record) {
  if (!record) return { status: 'UNAVAILABLE', message: 'No earlier NSE IX GIFT Nifty futures report was found for this replay date.' };
  const percent = record.previousClose > 0 && record.netChange != null
    ? Number((record.netChange / record.previousClose * 100).toFixed(3)) : null;
  return {
    status: 'AVAILABLE',
    source: 'NSE IX official Bhavcopy Futures CSV',
    reportDate: record.reportDate,
    contract: record.contract,
    previousClose: record.previousClose,
    open: record.open,
    high: record.high,
    low: record.low,
    close: record.close,
    settlement: record.settlement,
    netChange: record.netChange,
    changePercent: percent,
    openInterest: record.openInterest,
    volume: record.volume,
    usage: 'Prior-session context only. This daily report is not an intraday candle series and is not used to time an exit.'
  };
}

async function forBacktest(replayDate) {
  load();
  const { year, month, day } = dateParts(replayDate);
  const before = Date.UTC(year, month - 1, day);
  let lastFetchError = null;
  for (let offset = 1; offset <= REPORT_LOOKBACK_DAYS; offset += 1) {
    const candidate = dateString(new Date(before - offset * 86400000));
    if (cache.has(candidate)) return context(cache.get(candidate));
    try {
      const record = await fetchReport(candidate);
      if (!record) continue;
      cache.set(candidate, record);
      persist();
      return context(record);
    } catch (error) {
      lastFetchError = error;
      break;
    }
  }
  const cachedPrior = [...cache.values()].filter(item => item.reportDate < replayDate).sort((a, b) => b.reportDate.localeCompare(a.reportDate))[0];
  if (cachedPrior) return { ...context(cachedPrior), status: 'CACHED', message: 'Using the latest cached NSE IX report before this replay date.' };
  return {
    status: 'UNAVAILABLE',
    source: 'NSE IX official Bhavcopy Futures CSV',
    message: lastFetchError?.message || 'No earlier NSE IX GIFT Nifty futures report was found for this replay date.',
    usage: 'No GIFT Nifty input was applied to the backtest.'
  };
}

module.exports = { forBacktest };
