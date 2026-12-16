const { MongoClient } = require('mongodb');

const IST = 'Asia/Kolkata';
let client = null;
let db = null;
let available = false;
let inputCleanupTimer = null;

const todayIST = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date());

function nextMidnightIST(date = todayIST()) {
  return new Date(new Date(`${date}T00:00:00+05:30`).getTime() + 24 * 60 * 60 * 1000);
}

function isValidDate(value) { return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')); }

async function initialize() {
  const uri = String(process.env.MONGODB_URI || '').trim();
  if (!uri) {
    console.warn('MongoDB is not configured. Set MONGODB_URI and MONGODB_DB to enable database persistence.');
    return false;
  }
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000, maxPoolSize: 10 });
  await client.connect();
  db = client.db(process.env.MONGODB_DB || undefined);
  const strategyInputs = db.collection('strategy_inputs');
  // Backtest inputs are keyed by replay date and remain saved. Only live inputs
  // carry a midnight IST TTL.
  await strategyInputs.updateMany({ scope: 'paper', expiresAt: { $exists: true } }, { $unset: { expiresAt: '' } });
  await Promise.all([
    db.collection('strategy_inputs').createIndex({ scope: 1, market: 1, date: 1 }, { unique: true }),
    db.collection('strategy_inputs').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('live_timelines').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('live_plan_history').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('temporary_data').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    db.collection('paper_runs').createIndex({ createdAt: -1 }),
    db.collection('gift_nifty_candles').createIndex({ date: 1 }, { unique: true }),
    db.collection('nifty_order_ledger').createIndex({ orderId: 1 }, { unique: true }),
    db.collection('nifty_order_ledger').createIndex({ date: -1, orderTime: -1 }),
    db.collection('nifty_order_ledger').createIndex({ symbol: 1, date: -1 }),
    db.collection('guardian_state').createIndex({ key: 1 }, { unique: true })
  ]);
  await strategyInputs.deleteMany({ scope: { $ne: 'paper' }, expiresAt: { $lte: new Date() } });
  await strategyInputs.updateMany({ scope: { $ne: 'paper' }, expiresAt: { $exists: false } }, { $set: { expiresAt: nextMidnightIST() } });
  await db.collection('temporary_data').deleteMany({ expiresAt: { $lte: new Date() } });
  available = true;
  scheduleInputCleanup();
  return true;
}

function scheduleInputCleanup() {
  clearTimeout(inputCleanupTimer);
  if (!available || !db) return;
  const midnight = nextMidnightIST(todayIST()).getTime();
  inputCleanupTimer = setTimeout(async () => {
    try { await db.collection('strategy_inputs').deleteMany({ scope: { $ne: 'paper' }, expiresAt: { $lte: new Date() } }); }
    catch (error) { console.error(`Could not clear expired strategy inputs: ${error.message}`); }
    scheduleInputCleanup();
  }, Math.max(1, midnight - Date.now() + 25));
  inputCleanupTimer.unref?.();
}

function collection(name) {
  if (!available || !db) return null;
  return db.collection(name);
}

function status() {
  return { configured: Boolean(process.env.MONGODB_URI), connected: available, database: available ? db.databaseName : null };
}

async function getInput(scope, market, date) {
  if (!isValidDate(date)) throw new Error('A valid YYYY-MM-DD date is required.');
  const c = collection('strategy_inputs');
  if (!c) return null;
  return c.findOne({ scope, market, date, $or: [{ expiresAt: { $gt: new Date() } }, { expiresAt: { $exists: false } }] }, { projection: { _id: 0, scope: 0, market: 0, date: 0, expiresAt: 0 } });
}

async function putInput(scope, market, date, value) {
  if (!isValidDate(date)) throw new Error('A valid YYYY-MM-DD date is required.');
  const c = collection('strategy_inputs');
  if (!c) throw new Error('MongoDB persistence is unavailable.');
  const safeValue = { ...value };
  delete safeValue.scope; delete safeValue.market; delete safeValue.date;
  const persists = scope === 'paper';
  const set = { ...safeValue, scope, market, date, updatedAt: new Date() };
  if (!persists) set.expiresAt = nextMidnightIST();
  await c.updateOne({ scope, market, date }, { $set: set, ...(persists ? { $unset: { expiresAt: '' } } : {}) }, { upsert: true });
  return true;
}

async function importInputIfMissing(scope, market, date, value) {
  if (!isValidDate(date)) throw new Error('A valid YYYY-MM-DD date is required.');
  const c = collection('strategy_inputs');
  if (!c) throw new Error('MongoDB persistence is unavailable.');
  const safeValue = { ...value };
  delete safeValue.scope; delete safeValue.market; delete safeValue.date;
  const expires = scope === 'paper' ? {} : { expiresAt: nextMidnightIST() };
  await c.updateOne({ scope, market, date }, { $setOnInsert: { ...safeValue, ...expires, scope, market, date, createdAt: new Date(), updatedAt: new Date() } }, { upsert: true });
  return true;
}

async function deleteInput(scope, market, date) {
  if (!isValidDate(date)) throw new Error('A valid YYYY-MM-DD date is required.');
  const c = collection('strategy_inputs');
  if (!c) throw new Error('MongoDB persistence is unavailable.');
  await c.deleteOne({ scope, market, date });
}

async function getTimeline(market, date = todayIST()) {
  if (!isValidDate(date)) throw new Error('A valid YYYY-MM-DD date is required.');
  const c = collection('live_timelines');
  if (!c) return [];
  const found = await c.findOne({ _id: `${market}:${date}` }, { projection: { events: 1 } });
  return found?.events || [];
}

async function putTimeline(market, date = todayIST(), events = []) {
  if (!isValidDate(date) || !Array.isArray(events)) throw new Error('A valid date and timeline array are required.');
  const c = collection('live_timelines');
  if (!c) throw new Error('MongoDB persistence is unavailable.');
  await c.updateOne({ _id: `${market}:${date}` }, { $set: { market, date, events: events.slice(-500), expiresAt: nextMidnightIST(date), updatedAt: new Date() } }, { upsert: true });
}

async function appendPlanHistory(market, item) {
  const c = collection('live_plan_history');
  if (!c) return;
  const date = todayIST();
  await c.updateOne({ _id: `${market}:${date}` }, {
    $set: { market, date, expiresAt: nextMidnightIST(date) },
    $push: { events: { $each: [item], $slice: -500 } }
  }, { upsert: true });
}

async function getPlanHistory(market, date = todayIST()) {
  const c = collection('live_plan_history');
  if (!c) return [];
  const found = await c.findOne({ _id: `${market}:${date}` }, { projection: { events: 1 } });
  return found?.events || [];
}

async function savePaperRun(run) {
  const c = collection('paper_runs');
  if (!c) return;
  await c.insertOne({ ...run, createdAt: new Date() });
  const old = await c.find({}, { projection: { _id: 1 } }).sort({ createdAt: -1 }).skip(100).toArray();
  if (old.length) await c.deleteMany({ _id: { $in: old.map(item => item._id) } });
}

async function recentPaperRuns(limit = 25) {
  const c = collection('paper_runs');
  if (!c) return [];
  return c.find({}, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(limit).toArray();
}

async function putGiftNiftyCandles(record) {
  const c = collection('gift_nifty_candles');
  if (!c) throw new Error('MongoDB persistence is unavailable.');
  if (!isValidDate(record?.date) || !Array.isArray(record?.candles)) throw new Error('A valid date and candle series are required.');
  await c.updateOne({ date: record.date }, { $set: { ...record, uploadedAt: new Date() } }, { upsert: true });
  return true;
}

async function getGiftNiftyCandles(date) {
  if (!isValidDate(date)) throw new Error('A valid YYYY-MM-DD date is required.');
  const c = collection('gift_nifty_candles');
  if (!c) return null;
  return c.findOne({ date }, { projection: { _id: 0 } });
}

async function saveNiftyOrderRecords(records) {
  const c = collection('nifty_order_ledger');
  if (!c || !Array.isArray(records) || !records.length) return 0;
  const valid = records.filter(item => item?.orderId && item?.date && /^(NIFTY|GOLDM)/.test(item?.symbol || ''));
  if (!valid.length) return 0;
  const ids = valid.map(item => item.orderId);
  const previous = await c.find({ orderId: { $in: ids } }, { projection: { orderId: 1, snapshotSignature: 1 } }).toArray();
  const signatures = new Map(previous.map(item => [item.orderId, item.snapshotSignature]));
  const changed = valid.filter(item => signatures.get(item.orderId) !== item.snapshotSignature);
  if (!changed.length) return 0;
  const capturedAt = new Date();
  await c.bulkWrite(changed.map(item => ({
    updateOne: {
      filter: { orderId: item.orderId },
      update: {
        $set: { ...item, updatedAt: capturedAt },
        $setOnInsert: { firstSeenAt: capturedAt },
        $push: { snapshots: { $each: [{ capturedAt, signature: item.snapshotSignature, status: item.status, filledQty: item.filledQty, avgPriceInr: item.avgPriceInr }], $slice: -80 } }
      },
      upsert: true
    }
  })), { ordered: false });
  return changed.length;
}

async function getNiftyOrderRecords(from, to) {
  if (!isValidDate(from) || !isValidDate(to) || from > to) throw new Error('Supply a valid NIFTY order date range.');
  const c = collection('nifty_order_ledger');
  if (!c) throw new Error('MongoDB persistence is unavailable.');
  return c.find({ date: { $gte: from, $lte: to } }, { projection: { _id: 0 } })
    .sort({ date: -1, orderTime: -1, orderId: -1 }).toArray();
}

async function getSahiOrderRecords(from, to, market = 'ALL') {
  if (!isValidDate(from) || !isValidDate(to) || from > to) throw new Error('Supply a valid SAHI order date range.');
  const normalizedMarket = String(market || 'ALL').toUpperCase();
  if (!['ALL', 'NIFTY', 'GOLDM'].includes(normalizedMarket)) throw new Error('Market must be ALL, NIFTY, or GOLDM.');
  const c = collection('nifty_order_ledger');
  if (!c) throw new Error('MongoDB persistence is unavailable.');
  const filter = { date: { $gte: from, $lte: to } };
  if (normalizedMarket === 'NIFTY') filter.symbol = /^NIFTY/;
  else if (normalizedMarket === 'GOLDM') filter.symbol = /^GOLDM/;
  else filter.symbol = /^(NIFTY|GOLDM)/;
  return c.find(filter, { projection: { _id: 0 } }).sort({ date: -1, orderTime: -1, orderId: -1 }).toArray();
}

async function saveNiftyOrderRealizedPnl(orders, matches) {
  const c = collection('nifty_order_ledger');
  if (!c || !Array.isArray(orders) || !orders.length) return;
  const realized = new Map();
  for (const match of matches || []) {
    const current = realized.get(match.exitOrderId) || { pnl: 0, quantity: 0 };
    current.pnl += Number(match.grossPnl) || 0;
    current.quantity += Number(match.quantity) || 0;
    realized.set(match.exitOrderId, current);
  }
  await c.bulkWrite(orders.map(order => {
    const item = realized.get(order.orderId) || { pnl: 0, quantity: 0 };
    return { updateOne: { filter: { orderId: order.orderId }, update: { $set: { realizedPnl: item.pnl, realizedQty: item.quantity, pnlMethod: 'fifo-average-fill-gross', realizedUpdatedAt: new Date() } } } };
  }), { ordered: false });
}

async function loadGuardianState() {
  const c = collection('guardian_state');
  if (!c) return null;
  const saved = await c.findOne({ key: 'main' }, { projection: { _id: 0, key: 0 } });
  return saved || null;
}

async function saveGuardianState(state) {
  const c = collection('guardian_state');
  if (!c) return;
  await c.updateOne({ key: 'main' }, { $set: { ...state, key: 'main', updatedAt: new Date() } }, { upsert: true });
}

async function getTemporary(key) {
  const c = collection('temporary_data');
  if (!c) return null;
  const found = await c.findOne({ _id: String(key), expiresAt: { $gt: new Date() } }, { projection: { _id: 0, value: 1 } });
  return found?.value ?? null;
}

async function putTemporary(key, value, date = todayIST()) {
  if (!isValidDate(date)) throw new Error('A valid YYYY-MM-DD expiry date is required.');
  const c = collection('temporary_data');
  if (!c) throw new Error('MongoDB persistence is unavailable.');
  await c.updateOne({ _id: String(key) }, { $set: { value, expiresAt: nextMidnightIST(date), updatedAt: new Date() } }, { upsert: true });
}

async function close() { clearTimeout(inputCleanupTimer); if (client) await client.close(); available = false; db = null; client = null; }

module.exports = {
  initialize, status, todayIST, getInput, putInput, importInputIfMissing, deleteInput, getTimeline, putTimeline,
  appendPlanHistory, getPlanHistory, savePaperRun, recentPaperRuns, putGiftNiftyCandles, getGiftNiftyCandles, saveNiftyOrderRecords, getNiftyOrderRecords, getSahiOrderRecords, saveNiftyOrderRealizedPnl,
  loadGuardianState, saveGuardianState, getTemporary, putTemporary, close
};
