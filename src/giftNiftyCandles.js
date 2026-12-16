'use strict';

const MONTHS = new Map(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((name, index) => [name.toLowerCase(), index]));

function csvCells(line) {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"' && quoted && line[index + 1] === '"') { cell += '"'; index += 1; }
    else if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) { cells.push(cell.trim()); cell = ''; }
    else cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

function number(value) {
  const parsed = Number(String(value ?? '').replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function parseTimestamp(value) {
  const match = /^(?:\w{3}\s+)?(\d{1,2})\s+([A-Za-z]{3})\s+'?(\d{2}|\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value || '').trim());
  if (!match) return null;
  const month = MONTHS.get(match[2].toLowerCase());
  if (month == null) return null;
  let year = Number(match[3]);
  if (year < 100) year += year >= 70 ? 1900 : 2000;
  // TradingView exports these exchange timestamps in IST without a timezone.
  return Date.UTC(year, month, Number(match[1]), Number(match[4]), Number(match[5]), Number(match[6] || 0)) - 330 * 60_000;
}

function dateIST(timestamp) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function parseCsv(source, expectedDate) {
  const lines = String(source || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim());
  if (lines.length < 3 || lines.length > 2005) throw new Error('Upload a GIFT Nifty 5-minute CSV with between 1 and 2,000 candle rows.');
  const headings = lines.slice(0, 3).map(csvCells);
  const headerIndex = headings.findIndex(row => row.some(cell => /^open$/i.test(cell)) && row.some(cell => /^high$/i.test(cell)) && row.some(cell => /^low$/i.test(cell)) && row.some(cell => /^close$/i.test(cell)));
  if (headerIndex < 0) throw new Error('CSV must include Date, Open, High, Low, and Close columns.');
  const header = headings[headerIndex].map(value => value.toLowerCase());
  const dateColumn = header.findIndex(value => value.startsWith('date') || value.startsWith('time'));
  const columns = { date: dateColumn < 0 ? 0 : dateColumn, open: header.indexOf('open'), high: header.indexOf('high'), low: header.indexOf('low'), close: header.indexOf('close') };
  const candles = [];
  const dates = new Set();
  for (const line of lines.slice(headerIndex + 1)) {
    const row = csvCells(line);
    const timestamp = parseTimestamp(row[columns.date]);
    if (timestamp == null) continue;
    const open = number(row[columns.open]); const high = number(row[columns.high]); const low = number(row[columns.low]); const close = number(row[columns.close]);
    if ([open, high, low, close].some(value => !(value > 0)) || high < Math.max(open, close) || low > Math.min(open, close)) throw new Error(`CSV has invalid OHLC values near ${row[columns.date]}.`);
    dates.add(dateIST(timestamp));
    candles.push([timestamp, open, high, low, close, 1]);
  }
  if (!candles.length) throw new Error('No valid timestamped 5-minute candle rows were found in this CSV.');
  if (dates.size !== 1) throw new Error('Upload one trading date per CSV.');
  const tradingDate = [...dates][0];
  if (expectedDate && tradingDate !== expectedDate) throw new Error(`CSV candles are dated ${tradingDate}, but the selected import date is ${expectedDate}.`);
  candles.sort((a, b) => a[0] - b[0]);
  const unique = candles.filter((candle, index) => index === 0 || candle[0] !== candles[index - 1][0]);
  return { date: tradingDate, symbol: lines[0].split(',')[1]?.trim() || 'GIFT NIFTY', interval: '5m', candles: unique };
}

module.exports = { parseCsv, dateIST };
