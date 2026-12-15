'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const api = require('./fyersApi');
const paper = require('./paperTrading');
const risk = require('./tradeRisk');
const { strategyProfile } = require('./strategyProfile');
const { assessEarlyBreak } = require('./earlyBreak');
const { assessGoldmReentry, candleObjects } = require('./dhanLiveReentry');

const file = process.env.FYERS_GOLDM_STATE_FILE || path.join(__dirname, '..', 'data', 'fyers-goldm-live.json');
const day = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata' }).format(new Date());
function sessionOpen(at = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at)).map(p => [p.type, p.value]));
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return !['Sat', 'Sun'].includes(parts.weekday) && minute >= 540 && minute < 1410;
}
function closeDue(at = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at)).map(p => [p.type, p.value]));
  return Number(parts.hour) * 60 + Number(parts.minute) >= 23 * 60 + 25;
}
const multiplier = () => Number(process.env.FYERS_GOLDM_PRICE_MULTIPLIER);
const tickRound = (n, tick) => Number((Math.ceil(n / tick - 1e-8) * tick).toFixed(2));
const aligned = (n, tick) => Number.isFinite(n) && Math.abs(n / tick - Math.round(n / tick)) < 1e-6;
let plan = null, history = [], busy = false, timer = null;
const candleCache = new Map();
try {
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  plan = saved && Object.hasOwn(saved, 'plan') ? saved.plan : saved;
  history = saved?.history || [];
  if (plan) { plan.paused = true; plan.state = 'RECONCILE_REQUIRED'; plan.message = 'Backend restarted. Check FYERS orders and positions before arming again.'; }
} catch {}
function persist() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify({ plan, history }), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}
function state(name, message) {
  if (!plan) return;
  if (plan.state !== name || plan.message !== message) {
    plan.history = [{ at: Date.now(), state: name, message }, ...(plan.history || [])].slice(0, 200);
    plan.state = name; plan.message = message; persist();
  }
}
function status() {
  const config = api.status();
  return { enabled: config.liveOrdersEnabled, liveGates: config.liveGates, armed: Boolean(plan), state: plan?.state || 'DISARMED',
    message: plan?.message || 'No GOLDM FYERS plan is armed.', plan: plan && { levels: plan.levels, pair: plan.pair,
      paused: plan.paused, orderId: plan.orderId, unresolved: Boolean(plan.intent || plan.modifyIntent || plan.exitPending), stop: plan.stop, lastRead: plan.lastRead }, history: plan?.history || history };
}
function checkKey(key) {
  const a = Buffer.from(String(process.env.FYERS_LIVE_ARM_KEY || '').trim());
  const b = Buffer.from(String(key || '').trim());
  if (!a.length || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('Incorrect FYERS live arm key.');
}
async function pairs() {
  const contracts = await api.goldmContracts();
  const map = new Map();
  for (const c of contracts) {
    if (!(c.strike > 0 && c.tickSize > 0 && Number.isInteger(c.lotSize) && c.lotSize > 0)) continue;
    const key = c.expiry + ':' + c.strike;
    if (!map.has(key)) map.set(key, { expiry: c.expiry, strike: c.strike });
    map.get(key)[c.optionType] = c;
  }
  return [...map.values()].filter(p => p.CE && p.PE && p.CE.tickSize === p.PE.tickSize && p.CE.lotSize === p.PE.lotSize);
}
async function quotes(symbols, requireFresh = false) {
  const body = await api.dataRead('/quotes', { symbols: symbols.join(',') });
  return Object.fromEntries((body.d || []).filter(r => {
    if (r.s !== 'ok') return false;
    if (!requireFresh) return true;
    const time = Number(r.v?.tt) * 1000;
    return time > 0 && time <= Date.now() + 5000 && Date.now() - time <= 120000;
  }).map(r => [r.n, Number(r.v?.lp)]));
}
async function nearby() {
  const all = (await pairs()).filter(p => p.expiry >= day());
  const future = await api.goldmFuture(day());
  if (!future) throw new Error('No active FYERS GOLDM future was found for the ATM reference.');
  const spot = (await quotes([future.symbol]))[future.symbol];
  if (!(spot > 0)) throw new Error('FYERS did not return a GOLDM futures quote for the ATM reference.');
  const result = [];
  for (const expiry of [...new Set(all.map(p => p.expiry))].sort()) {
    const rows = all.filter(p => p.expiry === expiry).sort((a, b) => a.strike - b.strike);
    const atm = rows.reduce((best, row, i) => Math.abs(row.strike - spot) < Math.abs(rows[best].strike - spot) ? i : best, 0);
    result.push(...rows.slice(Math.max(0, atm - 2), atm + 3).map(p => ({ ...p, step: rows.indexOf(p) - atm })));
  }
  return { contracts: result, reference: spot, referenceSymbol: future.symbol };
}
async function candles(symbol, date) {
  const key = symbol + ':' + date;
  const cached = candleCache.get(key);
  if (cached && Date.now() - cached.at < 45000) return cached.rows;
  const body = await api.dataRead('/history', { symbol, resolution: '5', date_format: '1', range_from: date, range_to: date, cont_flag: '0', oi_flag: '1' });
  const rows = (body.candles || []).map(r => [Number(r[0]) * 1000, ...r.slice(1, 5).map(v => Math.round(Number(v) * 100)), Number(r[5] || 0), Number(r[6] || 0)])
    .filter(r => r.every(Number.isFinite) && r[0] + 300000 <= Date.now()).sort((a, b) => a[0] - b[0]);
  candleCache.set(key, { at: Date.now(), rows });
  return rows;
}
async function account() {
  const [p, o] = await Promise.all([api.read('/positions'), api.read('/orders')]);
  if (!Array.isArray(p.netPositions) || !Array.isArray(o.orderBook)) throw new Error('FYERS account response is incomplete. Check positions and order book.');
  return { positions: p.netPositions, orders: o.orderBook };
}
const pendingOrder = row => ![1, 2, 5, 7].includes(Number(row.status));
const qty = row => Number(row?.netQty || 0);
async function arm(input, key, confirmed) {
  checkKey(key);
  if (!confirmed || !api.status().liveOrdersEnabled) throw new Error('Enable the FYERS live gates and explicitly authorize the plan first.');
  if (busy || plan) throw new Error('A FYERS plan already exists or is being reconciled. Disarm after checking the broker.');
  busy = true;
  try {
    const levels = paper.validate({ ...input, date: day(), underlying: 'GOLDM' });
    if (!(levels.takeProfit > levels.high)) throw new Error('Enter a separate fixed TP above High.');
    const maxLots = Number(process.env.FYERS_GOLDM_MAX_LOTS || 1);
    if (!Number.isInteger(maxLots) || levels.lots > maxLots) throw new Error('Lots exceed FYERS_GOLDM_MAX_LOTS.');
    const pair = (await pairs()).find(p => p.expiry === levels.expiry && p.strike === levels.strike);
    if (!pair || pair.expiry < day()) throw new Error('Select an active FYERS MCX GOLDM CE/PE pair.');
    if (levels.lotSize !== pair.CE.lotSize) throw new Error('Units per lot must match the FYERS symbol master (' + pair.CE.lotSize + ').');
    if (![levels.high, levels.low, ...levels.targets, levels.takeProfit].every(n => aligned(n, pair.CE.tickSize))) throw new Error('Prices must align to the FYERS contract tick of ' + pair.CE.tickSize + '.');
    const { positions, orders } = await account();
    const symbols = [pair.CE.symbol, pair.PE.symbol];
    if (positions.some(p => symbols.includes(p.symbol) && qty(p) !== 0) || orders.some(o => symbols.includes(o.symbol) && pendingOrder(o))) throw new Error('A position or pending order already exists for this pair. Reconcile it in FYERS first.');
    plan = { levels, pair, state: '', message: '', history: [], paused: false, armedAt: Date.now(), stop: null, orderId: null, intent: null, reentry: null };
    state('ARMED_WAITING_SIGNAL', 'GOLDM FYERS plan armed. Waiting for an eligible strategy signal.');
    return status();
  } finally { busy = false; }
}
async function disarm(key, reconciled = false) {
  checkKey(key);
  if (busy) throw new Error('Monitor is busy. Try again after reconciliation.');
  if (!plan) return status();
  busy = true;
  try {
    const { positions, orders } = await account();
    const symbols = [plan.pair.CE.symbol, plan.pair.PE.symbol];
    if (positions.some(p => symbols.includes(p.symbol) && qty(p) !== 0) || orders.some(o => symbols.includes(o.symbol) && pendingOrder(o)))
      throw new Error('The plan may have a position, pending order or unresolved request. Reconcile in FYERS before disarming.');
    if ((plan.intent || plan.modifyIntent || plan.exitPending) && (!reconciled || Date.now() - Number(plan.intent?.at || plan.exitPending?.at || plan.modifyAt || plan.armedAt) < 120000))
      throw new Error('Check FYERS manually, wait at least two minutes after the request, then confirm reconciliation to clear this plan.');
    history = [{ at: Date.now(), state: 'DISARMED', message: 'Plan cleared after FYERS reconciliation.' }, ...(plan.history || [])].slice(0, 200);
    plan = null; persist();
    return status();
  } finally { busy = false; }
}
async function resume(key, confirmed) {
  checkKey(key);
  if (!confirmed || !api.status().liveOrdersEnabled || busy || !plan?.paused) throw new Error('A paused plan and explicit broker reconciliation are required.');
  if (plan.levels.date !== day() || plan.intent || plan.modifyIntent || plan.exitPending) throw new Error('Unresolved action or expired plan. Reconcile in FYERS before clearing it.');
  busy = true;
  try {
    const { positions, orders } = await account();
    const symbols = [plan.pair.CE.symbol, plan.pair.PE.symbol];
    const open = positions.filter(p => symbols.includes(p.symbol) && qty(p) !== 0);
    const order = orders.find(o => String(o.id) === plan.orderId);
    if (open.length && (open.length !== 1 || !order || order.symbol !== open[0].symbol || Number(order.side) !== 1 || qty(open[0]) <= 0 || !(Number(order.stopLoss) > 0 && Number(order.takeProfit) > 0)))
      throw new Error('The position and protected entry could not be matched. Check FYERS directly.');
    if (!plan.orderId && (open.length || orders.some(o => symbols.includes(o.symbol) && pendingOrder(o)))) throw new Error('Unexpected broker activity for this pair.');
    plan.paused = false; state('RESUMED', 'Broker reconciliation confirmed. GOLDM monitoring resumed.'); return status();
  } finally { busy = false; }
}
async function submit(side, price, referenceStop) {
  const { levels, pair } = plan;
  const contract = pair[side], tick = pair.CE.tickSize;
  if (!sessionOpen() || paper.isEntryCutoffReached('GOLDM') || price >= levels.targets[4] || price >= levels.takeProfit) return;
  const quantity = levels.lots * levels.lotSize;
  const stopPlan = risk.limitStopAtRisk({ entryPrice: price, referenceStop, quantity, multiplier: multiplier(), maxLoss: risk.marketRiskLimits().GOLDM, tickSize: tick, exitBufferPrice: 0.5 });
  if (!stopPlan?.thresholdMet) { state('RISK_BLOCKED', 'The proposed stop exceeds the GOLDM risk limit. No order sent.'); return; }
  const { positions, orders } = await account();
  const pnl = positions.reduce((sum, p) => sum + Number(p.realized_profit || 0), 0);
  const dailyLimit = Number(process.env.MAX_DAILY_LOSS_INR || 2000);
  if (!(dailyLimit > 0) || !Number.isFinite(pnl) || pnl <= -dailyLimit) { state('DAILY_RISK_BLOCKED', 'FYERS realized P&L reached the daily loss guard.'); return; }
  if (stopPlan.estimatedRisk > dailyLimit + pnl) { state('DAILY_RISK_BLOCKED', 'The proposed trade exceeds the remaining FYERS daily loss budget.'); return; }
  if (positions.some(p => String(p.symbol).startsWith('MCX:GOLDM') && qty(p) !== 0)
    || orders.some(o => String(o.symbol).startsWith('MCX:GOLDM') && pendingOrder(o))) {
    plan.paused = true; state('RECONCILE_REQUIRED', 'Another FYERS GOLDM position or pending order uses risk capacity. Reconcile it before continuing.'); return;
  }
  const symbols = [pair.CE.symbol, pair.PE.symbol];
  if (positions.some(p => symbols.includes(p.symbol) && qty(p) !== 0) || orders.some(o => symbols.includes(o.symbol) && pendingOrder(o))) {
    plan.paused = true; state('RECONCILE_REQUIRED', 'A position or pending order already exists for the selected pair. No order sent.'); return;
  }
  const stopOffset = Number((price - stopPlan.stop).toFixed(2));
  const tpOffset = Number((levels.takeProfit - price).toFixed(2));
  if (![price, stopOffset, tpOffset].every(n => aligned(n, tick) && n > 0)) throw new Error('Invalid tick alignment for FYERS order protection.');
  const tag = 'TG' + Date.now();
  plan.intent = { tag, side, price, stop: stopPlan.stop, at: Date.now() }; persist();
  const result = await api.write('/orders/sync', 'POST', { symbol: contract.symbol, qty: quantity, type: 1, side: 1, productType: 'INTRADAY',
    limitPrice: price, stopPrice: 0, stopLoss: stopOffset, takeProfit: tpOffset, validity: 'DAY', disclosedQty: 0, offlineOrder: false, orderTag: tag, isSliceOrder: false });
  if (!result.id || Number(result.code) === 201) throw new Error('FYERS did not acknowledge the order. Check the order book before any retry.');
  plan.orderId = String(result.id); plan.side = side; plan.stop = stopPlan.stop; plan.entryLimit = price; plan.intent = null;
  plan.entryAt = Date.now(); plan.lastBar = Math.floor(Date.now() / 300000) * 300000; plan.reentry = null; plan.lastTarget = -1;
  plan.brokerStop = stopPlan.stop; plan.protectionAdjusted = false; plan.positionSeen = false; plan.t2At = null; plan.structureTrail = false;
  plan.priorOrderIds = orders.map(o => String(o.id)); persist();
  state('ORDER_SUBMITTED', 'FYERS acknowledged ' + contract.symbol + ' order ' + plan.orderId + ' with SL and TP offsets. Fill and protection are being checked.');
}
async function exitPosition(reason, position) {
  if (plan.exitPending) return;
  if (!position.id || qty(position) <= 0) throw new Error('Cannot identify the exact FYERS position for exit.');
  plan.exitPending = { id: position.id, reason, at: Date.now(), target: plan.lastTarget }; persist();
  const result = await api.write('/positions', 'DELETE', { id: [position.id] });
  if (Number(result.code) === 201) throw new Error('FYERS exit acknowledgement is uncertain. Check the broker.');
  state('EXIT_SUBMITTED', reason + ' exit requested for ' + position.symbol + '. Waiting for FYERS to confirm the position is flat.');
}
async function manage(ce, pe, prices) {
  const { positions, orders } = await account();
  const symbol = plan.pair[plan.side].symbol;
  const order = orders.find(o => String(o.id) === plan.orderId);
  const position = positions.find(p => p.symbol === symbol && qty(p) !== 0);
  const sell = orders.find(o => o.symbol === symbol && Number(o.side) === -1 && Number(o.status) === 2
    && Number(o.filledQty) >= plan.levels.lots * plan.levels.lotSize && Number(o.tradedPrice) > 0
    && String(o.id) !== plan.orderId && !(plan.priorOrderIds || []).includes(String(o.id)));
  if (plan.exitPending) {
    if (position) { state('EXIT_SUBMITTED', 'Waiting for FYERS to confirm the requested exit.'); return; }
    if (!sell) { state('EXIT_CONFIRMATION_WAIT', 'Position is flat; waiting for the matching FYERS sell fill.'); return; }
    const exit = plan.exitPending;
    plan.reentry = exit.reason.startsWith('Target rejection') && sell && Number(sell.tradedPrice) > Number(plan.entryAverage) && exit.target < plan.levels.targets.length - 1
      ? { kind: 'TARGET', entrySide: plan.side, targetIndex: exit.target, stop: plan.stop, exitCandle: Math.floor(Date.now() / 300000) * 300000 } : null;
    plan.orderId = null; plan.exitPending = null; plan.lastExitAt = Date.now(); plan.breakSide = null; plan.requireReset = !plan.reentry; persist();
    state('POSITION_CLOSED', 'FYERS confirms the position is flat. Waiting for a fresh setup.'); return;
  }
  if (!position) {
    if (!order) throw new Error('The submitted order is missing from the FYERS order book. Reconcile before continuing.');
    if ([1, 5, 7].includes(Number(order.status))) {
      if (Number(order.filledQty || 0) > 0) throw new Error('A partially filled entry needs broker reconciliation.');
      plan.orderId = null; plan.lastExitAt = Date.now(); plan.requireReset = true; plan.cancelIntent = false; persist();
      state('ORDER_CLOSED', 'FYERS reports the entry cancelled, rejected or expired. Check the order book.'); return;
    }
    if (Number(order.status) === 2) {
      if (!sell) {
        if (Date.now() - plan.entryAt > 120000 && !plan.positionSeen) throw new Error('Filled entry has no matching position or exit fill.');
        state('FILL_RECONCILIATION', 'Waiting for the FYERS position or matching exit fill.'); return;
      }
      plan.reentry = plan.side ? { kind: 'BREAK', entrySide: plan.side } : null;
      plan.orderId = null; plan.lastExitAt = Date.now(); persist();
      state('POSITION_CLOSED', 'FYERS reports no open position after the filled entry. Waiting for a fresh setup.'); return;
    }
    if (paper.isEntryCutoffReached('GOLDM') && !plan.cancelIntent) {
      plan.cancelIntent = true; persist();
      await api.write('/orders/sync', 'DELETE', { id: plan.orderId });
      state('CANCEL_REQUESTED', 'Entry cancellation requested at the GOLDM cutoff. Checking the order book.');
      return;
    }
    state('ORDER_PENDING', 'FYERS entry ' + plan.orderId + ' is awaiting fill.'); return;
  }
  if (qty(position) < 0 || position.productType !== 'INTRADAY' || !order || order.symbol !== symbol || Number(order.side) !== 1 || Number(order.filledQty || 0) < qty(position)) throw new Error('FYERS position and entry fill do not reconcile.');
  if (Number(position.qtyMulti_com) > 0 && Math.abs(Number(position.qtyMulti_com) - multiplier()) > 1e-6) throw new Error('FYERS commodity multiplier differs from the configured risk multiplier.');
  const average = Number(position.netAvg || position.buyAvg || order.tradedPrice);
  if (!(average > 0)) throw new Error('FYERS did not return a confirmed entry average.');
  if (!(Number(order.stopLoss) > 0 && Number(order.takeProfit) > 0)) throw new Error('FYERS has not confirmed the entry SL/TP fields. Check protection immediately.');
  if (qty(position) !== plan.levels.lots * plan.levels.lotSize || Number(order.filledQty) !== qty(position)) throw new Error('Partial or mismatched fill. Check FYERS protection and reconcile before continuing.');
  plan.entryAverage = average;
  if (!plan.positionSeen) {
    plan.positionSeen = true; plan.lastBar = Math.floor(Date.now() / 300000) * 300000; persist();
  }
  if (!plan.protectionAdjusted) {
    const tick = plan.pair.CE.tickSize;
    const stopLoss = Number((Math.floor((average - plan.stop) / tick + 1e-8) * tick).toFixed(2));
    const takeProfit = Number((Math.ceil((plan.levels.takeProfit - average) / tick - 1e-8) * tick).toFixed(2));
    if (!position.id || !(stopLoss > 0 && takeProfit > 0)) throw new Error('Filled price is outside the configured SL/TP range.');
    plan.modifyIntent = true; plan.modifyAt = Date.now(); persist();
    await api.write('/positions', 'PATCH', { positionId: position.id, stopLoss, takeProfit, legType: 1, qty: qty(position) });
    plan.protectionAdjusted = true; plan.modifyIntent = false; persist();
  }
  if (closeDue()) { await exitPosition('Session close', position); return; }
  const bars = plan.side === 'CE' ? ce : pe, opposite = plan.side === 'CE' ? pe : ce;
  const latest = bars.at(-1), other = opposite.find(r => r[0] === latest?.[0]);
  if (!latest || !other || latest[0] + 300000 <= plan.entryAt) return;
  if (plan.lastBar === latest[0]) return;
  plan.lastBar = latest[0]; persist();
  const high = latest[2] / 100, close = latest[4] / 100;
  const low = latest[3] / 100;
  if (plan.lastTarget >= 0 && (plan.structureTrail ? close <= plan.stop : low <= plan.stop)) {
    await exitPosition(plan.structureTrail ? 'Candle-close trail' : 'Breakeven stop', position); return;
  }
  if (other[5] > 0 && other[2] / 100 >= plan.levels.low) { await exitPosition('Opposite-leg reversal', position); return; }
  const targets = plan.levels.targets;
  const touched = targets.map((v, i) => high >= v ? i : -1).filter(i => i >= 0).at(-1);
  if (touched != null && close < targets[touched]) { plan.lastTarget = touched; await exitPosition('Target rejection T' + (touched + 1), position); return; }
  if (touched != null) {
    plan.lastTarget = Math.max(plan.lastTarget, touched);
    if (touched >= 1 && !plan.t2At) plan.t2At = latest[0];
    let nextStop = Math.max(plan.stop, average);
    if (touched >= 5) { nextStop = Math.max(nextStop, targets[touched]); plan.structureTrail = true; }
    plan.stop = nextStop; persist();
  }
  if (plan.lastTarget >= 1) {
    const objects = bars.map(r => ({ time: r[0], low: r[3] / 100, high: r[2] / 100, close: r[4] / 100 }));
    const candidate = paper.structureTrailCandidate(objects, objects.length - 1, { afterCandleTime: plan.t2At || Date.now(), entryPrice: average, existingStop: plan.stop, tickSize: plan.pair.CE.tickSize });
    if (candidate) { plan.stop = candidate.stop; plan.structureTrail = true; persist(); }
  }
  // FYERS accepts point offsets for broker stops. A profitable trail above
  // entry is enforced on completed candles while the original hard SL stays.
  if (plan.stop < average && plan.stop > Number(plan.brokerStop || 0) && position.id) {
    plan.modifyIntent = true; plan.modifyAt = Date.now(); persist();
    await api.write('/positions', 'PATCH', { positionId: position.id, stopLoss: Number((average - plan.stop).toFixed(2)), legType: 1, qty: qty(position) });
    plan.brokerStop = plan.stop; plan.modifyIntent = false; persist();
  }
  if (plan.lastTarget >= 0) state('TRAIL_MONITORING', 'GOLDM checkpoint confirmed. Strategy trail ₹' + plan.stop.toFixed(2) + ' is monitored on completed candles; verify broker protection in FYERS.');
  else state('POSITION_MONITORING', 'FYERS confirms an open GOLDM position. Monitoring strategy exits and broker protection.');
}
async function tick() {
  if (!plan || plan.paused || busy || !api.status().liveOrdersEnabled) return;
  if (plan.levels.date !== day()) { plan.paused = true; state('RECONCILE_REQUIRED', 'Previous session plan. Check FYERS before clearing it.'); return; }
  if (!sessionOpen()) return;
  busy = true;
  try {
    const { pair, levels } = plan;
    const prices = await quotes([pair.CE.symbol, pair.PE.symbol], !plan.orderId);
    const ceQuote = prices[pair.CE.symbol], peQuote = prices[pair.PE.symbol];
    if (!(ceQuote > 0 && peQuote > 0) && !plan.orderId) { state('WAITING_FOR_FRESH_QUOTES', 'Waiting for recent trades in both GOLDM option legs. No order sent.'); return; }
    const [rawCe, rawPe] = await Promise.all([candles(pair.CE.symbol, levels.date), candles(pair.PE.symbol, levels.date)]);
    const common = new Set(rawCe.map(r => r[0]).filter(t => rawPe.some(r => r[0] === t)));
    const ce = rawCe.filter(r => common.has(r[0])), pe = rawPe.filter(r => common.has(r[0]));
    plan.lastRead = Date.now();
    if (!ce.length) { state('WAITING_FOR_CANDLES', 'Waiting for aligned completed GOLDM option candles.'); return; }
    if (plan.orderId) { await manage(ce, pe, prices); return; }
    if (plan.intent) throw new Error('An earlier order request is unresolved.');
    if (paper.isEntryCutoffReached('GOLDM')) { state('ENTRY_CUTOFF', 'New GOLDM entries stop at 11:15 pm IST.'); return; }
    if (plan.modifyIntent || plan.exitPending) throw new Error('An earlier broker action needs reconciliation.');
    if (plan.requireReset) {
      if (ceQuote < levels.low || peQuote < levels.low) { state('WAITING_FOR_RESET', 'Waiting for the previous break to reset before another entry.'); return; }
      plan.requireReset = false; persist();
    }
    const tickSize = pair.CE.tickSize;
    if (plan.reentry) {
      const decision = assessGoldmReentry({ context: plan.reentry, ce: candleObjects(ce), pe: candleObjects(pe), ceQuote, peQuote, levels, tickSize, quantity: levels.lots * levels.lotSize, multiplier: multiplier(), maxRisk: risk.marketRiskLimits().GOLDM });
      if (decision.state === 'READY') await submit(decision.entrySide, decision.limit, decision.confirmation.stop);
      else if (decision.state === 'INVALIDATED') { plan.reentry = null; plan.requireReset = true; persist(); state('SIGNAL_INVALIDATED', decision.reason); }
      else state('WAITING_FOR_CONTINUATION', decision.reason || 'Waiting for continuation.');
      return;
    }
    if (plan.lastExitAt && Date.now() - plan.lastExitAt < 300000) { state('WAITING_FOR_FRESH_SETUP', 'Waiting for a fresh completed candle after the exit.'); return; }
    const signal = assessEarlyBreak({ ce: ceQuote, pe: peQuote, low: levels.low, high: levels.high, threshold: strategyProfile('GOLDM').deepBreak, previousSide: plan.breakSide });
    plan.breakSide = signal.breakSide || null;
    if (signal.state === 'TRIGGERED') {
      const limit = tickRound(signal.entryQuote > levels.high ? signal.entryQuote + strategyProfile('GOLDM').entryOffset : levels.high, tickSize);
      if (limit >= levels.targets[0]) {
        plan.reentry = { kind: 'BREAK', entrySide: signal.entrySide }; persist();
        state('WAITING_FOR_CONTINUATION', 'Entry has passed T1. Checking completed-candle continuation before entering.'); return;
      }
      await submit(signal.entrySide, limit, levels.low); return;
    }
    // Use the same completed-candle replay for setups missed between quote polls.
    const run = paper.simulate({ ceCandles: ce, peCandles: pe, levels: { ...levels, priceMultiplier: multiplier() }, instruments: { ce: pair.CE, pe: pair.PE, tickSize, priceMultiplier: multiplier() }, finalize: false });
    const entry = run.events.filter(e => ['ENTRY', 'CONTINUATION_ENTRY', 'BREAK_REENTRY_ENTRY'].includes(e.type)).at(-1);
    const newest = Math.max(0, ...ce.map(c => c[0]));
    if (entry && entry.timestamp === newest && newest + 600000 > Date.now() && newest + 300000 > Math.max(plan.armedAt, plan.lastExitAt || 0)) {
      const side = /\bPE\b/.test(entry.message) ? 'PE' : /\bCE\b/.test(entry.message) ? 'CE' : null;
      const quote = side === 'CE' ? ceQuote : peQuote;
      const riskEvent = run.events.find(e => e.type === 'TRADE_RISK_ESTIMATE' && e.timestamp === entry.timestamp);
      if (side && quote <= entry.price && riskEvent?.stop) { await submit(side, Number(entry.price), Number(riskEvent.stop)); return; }
    }
    state('ARMED_WAITING_SIGNAL', signal.state === 'WAITING_HIGH' ? signal.entrySide + ' is waiting to reach High.' : 'Waiting for a fresh GOLDM strategy setup.');
  } catch (error) {
    plan.paused = true;
    state('RECONCILE_REQUIRED', error.message + ' Plan paused. Check FYERS orders and positions before resuming.');
  } finally { busy = false; }
}
function start() {
  if (timer) return;
  timer = setInterval(tick, Math.max(15000, Number(process.env.FYERS_MONITOR_INTERVAL_MS || 30000)));
  timer.unref();
}
module.exports = { status, arm, disarm, resume, nearby, start, tick, sessionOpen };
