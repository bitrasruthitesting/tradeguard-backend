const { MongoClient } = require('mongodb');
const crypto = require('crypto');

const IST = 'Asia/Kolkata';
let client = null;
let db = null;
let available = false;
let inputCleanupTimer = null;

const DEFAULT_RISK_DEFAULTS = Object.freeze({
  v1MaxLossPerLotInr: 2000,
  v1ProfitFloorPerLotInr: 2000,
  v1ProfitFloorPct: 0.5,
  v1MaxConsecutiveLosses: 3,
  v1MaxTradesPerDay: 5,
  scalperMaxLossPerLotInr: 1200,
  scalperProfitFloorPerLotInr: 1500,
  scalperProfitFloorPct: 0.5,
  scalperMaxConsecutiveLosses: 3,
  scalperMinAutoMaxLossInr: 2000,
});
let cachedRiskDefaults = { ...DEFAULT_RISK_DEFAULTS };

function sanitizeRiskDefaults(input = {}) {
  const num = (v, fallback, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };
  return {
    v1MaxLossPerLotInr: Math.round(num(input.v1MaxLossPerLotInr, DEFAULT_RISK_DEFAULTS.v1MaxLossPerLotInr, 500, 500000)),
    v1ProfitFloorPerLotInr: Math.round(num(input.v1ProfitFloorPerLotInr, DEFAULT_RISK_DEFAULTS.v1ProfitFloorPerLotInr, 500, 500000)),
    v1ProfitFloorPct: Number(num(input.v1ProfitFloorPct, DEFAULT_RISK_DEFAULTS.v1ProfitFloorPct, 0.1, 0.95).toFixed(2)),
    v1MaxConsecutiveLosses: Math.round(num(input.v1MaxConsecutiveLosses, DEFAULT_RISK_DEFAULTS.v1MaxConsecutiveLosses, 0, 20)),
    v1MaxTradesPerDay: Math.round(num(input.v1MaxTradesPerDay, DEFAULT_RISK_DEFAULTS.v1MaxTradesPerDay, 0, 50)),
    scalperMaxLossPerLotInr: Math.round(num(input.scalperMaxLossPerLotInr, DEFAULT_RISK_DEFAULTS.scalperMaxLossPerLotInr, 300, 500000)),
    scalperProfitFloorPerLotInr: Math.round(num(input.scalperProfitFloorPerLotInr, DEFAULT_RISK_DEFAULTS.scalperProfitFloorPerLotInr, 300, 500000)),
    scalperProfitFloorPct: Number(num(input.scalperProfitFloorPct, DEFAULT_RISK_DEFAULTS.scalperProfitFloorPct, 0.1, 0.95).toFixed(2)),
    scalperMaxConsecutiveLosses: Math.round(num(input.scalperMaxConsecutiveLosses, DEFAULT_RISK_DEFAULTS.scalperMaxConsecutiveLosses, 0, 20)),
    scalperMinAutoMaxLossInr: Math.round(num(input.scalperMinAutoMaxLossInr, DEFAULT_RISK_DEFAULTS.scalperMinAutoMaxLossInr, 500, 500000)),
  };
}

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
    db.collection('paper_runs').createIndex({ createdAt: -1 }),
    db.collection('live_plans').createIndex({ market: 1, date: 1 }, { unique: true }),
    db.collection('backtest_reports').createIndex({ kind: 1, paramsHash: 1, createdAt: -1 }),
    db.collection('backtest_reports').createIndex({ kind: 1, keyDate: 1, createdAt: -1 }),
    db.collection('backtest_reports').createIndex({ id: 1 }, { unique: true })
  ]);
  await strategyInputs.deleteMany({ scope: { $ne: 'paper' }, expiresAt: { $lte: new Date() } });
  await strategyInputs.updateMany({ scope: { $ne: 'paper' }, expiresAt: { $exists: false } }, { $set: { expiresAt: nextMidnightIST() } });
  await db.collection('temporary_data').deleteMany({ expiresAt: { $lte: new Date() } });
  const savedRisk = await db.collection('app_settings').findOne({ _id: 'risk_defaults' });
  if (savedRisk) cachedRiskDefaults = sanitizeRiskDefaults(savedRisk);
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


async function savePaperRun(run) {
  const c = collection('paper_runs');
  if (!c) return;
  await c.insertOne({ ...run, createdAt: new Date() });
}

async function recentPaperRuns(limit = 25) {
  const c = collection('paper_runs');
  if (!c) return [];
  return c.find({}, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(limit).toArray();
}

async function latestPaperRunForDateMarket(date, market) {
  const c = collection('paper_runs');
  if (!c) return null;
  return c.findOne({ date, market: String(market || '').toUpperCase() }, { projection: { _id: 0, metrics: 1, createdAt: 1 } , sort: { createdAt: -1 } });
}

async function saveLivePlan(plan) {
  const c = collection('live_plans');
  if (!c) throw new Error('MongoDB persistence is unavailable; live plans cannot be safely resumed.');
  await c.updateOne({ market: plan.market, date: plan.date }, { $set: { ...plan, updatedAt: new Date() } }, { upsert: true });
}

async function getLivePlan(market, date) {
  const c = collection('live_plans');
  if (!c) return null;
  return c.findOne({ market: String(market).toUpperCase(), date }, { projection: { _id: 0 } });
}

async function activeLivePlans(date) {
  const c = collection('live_plans');
  if (!c) return [];
  return c.find({ date, enabled: true }, { projection: { _id: 0 } }).toArray();
}

async function disableLivePlans(date) {
  const c = collection('live_plans');
  if (!c) return;
  await c.updateMany({ date }, { $set: { enabled: false, updatedAt: new Date() } });
}

function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function hashReportParams(kind, params) {
  return crypto.createHash('sha256').update(`${kind}:${canonicalJson(params)}`).digest('hex');
}

async function findBacktestReport(kind, paramsHash) {
  const c = collection('backtest_reports');
  if (!c) return null;
  return c.findOne(
    { kind: String(kind), paramsHash: String(paramsHash) },
    { projection: { _id: 0 }, sort: { createdAt: -1 } },
  );
}

// Always inserts a new record (never overwrites) so changed inputs keep full history.
async function saveBacktestReport({ kind, keyDate, label, paramsHash, params, metrics, result }) {
  const doc = {
    id: crypto.randomUUID(),
    kind: String(kind),
    keyDate: String(keyDate || todayIST()),
    label: String(label || ''),
    paramsHash: String(paramsHash),
    params,
    metrics: metrics || null,
    result,
    createdAt: new Date(),
  };
  const c = collection('backtest_reports');
  if (c) await c.insertOne({ ...doc });
  return { ...doc, persisted: Boolean(c) };
}

async function listBacktestReports({ kind = null, keyDate = null, limit = 30 } = {}) {
  const c = collection('backtest_reports');
  if (!c) return [];
  const query = {};
  if (kind) query.kind = String(kind);
  if (keyDate) query.keyDate = String(keyDate);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  return c.find(query, { projection: { _id: 0, result: 0 } }).sort({ createdAt: -1 }).limit(safeLimit).toArray();
}

async function getBacktestReportById(id) {
  const c = collection('backtest_reports');
  if (!c) return null;
  return c.findOne({ id: String(id) }, { projection: { _id: 0 } });
}

async function deleteBacktestReportById(id) {
  const c = collection('backtest_reports');
  if (!c) return { deletedCount: 0, persisted: false };
  const res = await c.deleteOne({ id: String(id) });
  return { deletedCount: Number(res.deletedCount || 0), persisted: true };
}

async function deleteBacktestReports({ ids = null, kind = null } = {}) {
  const c = collection('backtest_reports');
  if (!c) return { deletedCount: 0, persisted: false };
  let query = null;
  if (Array.isArray(ids) && ids.length) {
    query = { id: { $in: ids.map(String).slice(0, 500) } };
  } else if (kind) {
    query = { kind: String(kind) };
  }
  if (!query) throw new Error('Supply report ids or a report kind to delete.');
  const res = await c.deleteMany(query);
  return { deletedCount: Number(res.deletedCount || 0), persisted: true };
}

function getRiskDefaultsSync() {
  return { ...cachedRiskDefaults };
}

async function getRiskDefaults() {
  const c = collection('app_settings');
  if (c) {
    const doc = await c.findOne({ _id: 'risk_defaults' });
    if (doc) cachedRiskDefaults = sanitizeRiskDefaults(doc);
  }
  return { ...cachedRiskDefaults };
}

async function saveRiskDefaults(patch = {}) {
  const merged = sanitizeRiskDefaults({ ...cachedRiskDefaults, ...patch });
  cachedRiskDefaults = merged;
  const c = collection('app_settings');
  if (c) {
    await c.updateOne(
      { _id: 'risk_defaults' },
      { $set: { ...merged, updatedAt: new Date() } },
      { upsert: true },
    );
  }
  return { ...merged, persisted: Boolean(c) };
}

async function close() { clearTimeout(inputCleanupTimer); if (client) await client.close(); available = false; db = null; client = null; }

module.exports = {
  initialize, status, todayIST, getInput, putInput, importInputIfMissing, deleteInput,
  savePaperRun, recentPaperRuns, latestPaperRunForDateMarket, saveLivePlan, getLivePlan, activeLivePlans, disableLivePlans,
  hashReportParams, findBacktestReport, saveBacktestReport, listBacktestReports, getBacktestReportById,
  deleteBacktestReportById, deleteBacktestReports,
  DEFAULT_RISK_DEFAULTS, sanitizeRiskDefaults, getRiskDefaultsSync, getRiskDefaults, saveRiskDefaults,
  close
};
