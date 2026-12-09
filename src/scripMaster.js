const INSTRUMENTS_URL = 'https://assets.sahi.com/external/instruments.csv';
let cache = { day: null, multipliers: new Map(), retryAt: 0, loading: null, error: null };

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
      if (idIndex < 0 || multiplierIndex < 0) throw new Error('SAHI scrip master is missing id or price_multiplier.');
      const multipliers = new Map();
      for (const row of rows) {
        const id = Number(row[idIndex]);
        const multiplier = Number(row[multiplierIndex]);
        if (Number.isInteger(id) && id > 0 && Number.isFinite(multiplier) && multiplier > 0) multipliers.set(id, multiplier);
      }
      if (!multipliers.size) throw new Error('SAHI scrip master contained no instrument multipliers.');
      cache = { day: today, multipliers, retryAt: 0, loading: null, error: null };
    } catch (error) {
      cache.day = today;
      cache.multipliers = new Map();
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

module.exports = { forPositions };
