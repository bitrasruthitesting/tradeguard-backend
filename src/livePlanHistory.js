const fs = require('node:fs');
const path = require('node:path');
const mongoStore = require('./mongoStore');

const stateFile = path.join(__dirname, '..', 'data', 'live-plan-history.json');
const todayIST = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date());
let history = { date: todayIST(), NIFTY: [], GOLDM: [] };
try {
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (saved.date === todayIST()) history = { ...history, ...saved };
} catch {}

function save() {
  if (mongoStore.status().connected) return;
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(history));
  } catch (error) {
    console.error(`Could not persist live-plan history: ${error.message}`);
  }
}

function currentDay() {
  const date = todayIST();
  if (history.date !== date) history = { date, NIFTY: [], GOLDM: [] };
}

function append(market, state, message, details = {}) {
  currentDay();
  const key = String(market).toUpperCase();
  if (!Array.isArray(history[key])) history[key] = [];
  const previous = history[key].at(-1);
  const eventAt = Number(details.lastEvent?.at);
  const previousEventAt = Number(previous?.event?.at || previous?.at || 0);
  if (previous?.state === state && previous?.message === message
      && (!Number.isFinite(eventAt) || eventAt <= previousEventAt)) return;
  history[key].push({
    at: Number.isFinite(eventAt) && eventAt > 0 ? eventAt : Date.now(), state, message,
    ...(details.lastEvent ? { event: details.lastEvent } : {})
  });
  history[key] = history[key].slice(-500);
  const item = history[key].at(-1);
  if (mongoStore.status().connected) mongoStore.appendPlanHistory(key, item).catch(error => console.error(`Could not persist live-plan history to MongoDB: ${error.message}`));
  else save();
}

function get(market) {
  currentDay();
  return [...(history[String(market).toUpperCase()] || [])].reverse();
}

async function initializeMongo() {
  if (!mongoStore.status().connected) return;
  const date = todayIST();
  for (const market of ['NIFTY', 'GOLDM']) {
    const saved = await mongoStore.getPlanHistory(market, date);
    if (saved.length) history[market] = saved;
    else for (const item of history[market] || []) await mongoStore.appendPlanHistory(market, item);
  }
  history.date = date;
}

module.exports = { append, get, initializeMongo };
