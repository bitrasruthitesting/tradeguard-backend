'use strict';

const { profiles, entryGate, decide } = require('./exitEngines');
const { evidence, indicators } = require('./exitEvidence');
const { estimatedCostsInr } = require('./riskManager');

function compare(pairs, session, options, interval, monitoring) {
  const {market,risk} = session;
  const profile = profiles[market];
  const tradeCap = Number.isFinite(options.tradeCap) ? Math.min(options.tradeCap,risk.tradeLossCapInr) : null;
  const dailyCap = Number.isFinite(options.dailyCap) ? Math.min(options.dailyCap,risk.dailyLossCapInr) : null;
  const tick = risk.tickSizePaise;
  const quantity = Number.isSafeInteger(options.units) && options.units>0 ? options.units : null;
  const multiplier = risk.priceMultiplier;
  const costs = estimatedCostsInr(risk,quantity);
  const data = {mode:'SHADOW', market, tradeCap, dailyCap, interval, quantity, costs,
    basis:'Paired OHLC · simulated fills · first entry only', rows:[]};
  if (!Number.isSafeInteger(quantity) || quantity<=0 || quantity!==risk.quantity || !options.confirmed || options.tick!==tick)
    return {...data,reason:risk.lots!==1?'ONE_LOT_REQUIRED':'VERIFY_CONTRACT_AND_COSTS'};
  if (!(Number.isFinite(tradeCap) && tradeCap>0 && Number.isFinite(dailyCap) && dailyCap>0)
    || options.tradeCap>risk.tradeLossCapInr || options.dailyCap>risk.dailyLossCapInr)
    return {...data,reason:'CHECK_CAPS'};
  if (risk.dailyLossSoFarInr>=dailyCap) return {...data,reason:'DAILY_LOCK'};
  const pos = session.trades[0] || session.position;
  if (!pos) return {...data,reason:'WAITING_FOR_ENTRY'};
  const {entryPaise:entry,side,entryTimestamp,effectiveTargetsPaise:targets} = pos;
  const rows = pairs.map(pair=>pair[side]);
  const start = rows.findIndex(b=>b.timestamp===entryTimestamp);
  if (start<1 || rows.at(-1).timestamp+interval>Date.now()) return {...data,reason:'INCOMPLETE_HISTORY'};
  const history = rows.slice(0,start);
  if (history.some((b,i)=>rows[i+1].timestamp-b.timestamp!==interval)) return {...data,reason:'CANDLE_GAP'};
  const level = session.levels[side].highPaise;
  data.configVersion = 'shadow-v1';
  data.underlyingDirection = side==='CE'?1:-1;
  data.premiumDirection = 1;
  const e = evidence(history,tick,level,profile.penetration,false);
  const atr = indicators(history).at(-1)?.atr;
  const structure = e.support ?? history.at(-1)?.low;
  const gate = entryGate({market,entry,structure,atr,quantity,tick,multiplier,costs,tradeCap,dailyCap,realized:-risk.dailyLossSoFarInr});
  Object.assign(data,{entry,side,entryTimestamp,targets,gate});
  const units = quantity*multiplier/100;
  const net = price => (price-entry)*units-costs;
  const baseline = session.trades[0];
  data.rows.push({name:'A · Existing',action:baseline?'EXIT':'OPEN',reason:baseline?.exitReason,
    price:baseline?.exitPaise,net:baseline ? net(baseline.exitPaise) : net(rows.at(-1).close), timestamp:baseline?.exitTimestamp});
  if (gate.reason) return {...data,reason:gate.reason};

  const states = ['B · Capital','C · Capital + trail','D · All engines'].map(name=>({
    name,active:gate.stop,peak:entry,stage:0,events:[],regime:'normal',modified:0
  }));
  let pendingSweep = false, previousRegime = null;
  const historyWindow = rows.slice(0,start+1);
  const ceiling = targets.at(-1);
  const costPerUnit = costs/units;
  const closedAt = Date.now();
  for (let i=start+1;i<rows.length;i++) {
    const bar = rows[i];
    if (bar.timestamp+interval>closedAt) return {...data,reason:'INCOMPLETE_BAR'};
    if (states.every(s=>s.closed)) break;
    if (bar.timestamp-historyWindow.at(-1)?.timestamp!==interval)
      return {...data,reason:'CANDLE_GAP'};
    historyWindow.push(bar);
    // Retain the full session for Wilder smoothing.
    const signals = evidence(historyWindow,tick,level,profile.penetration,options.volume===true);
    if (!signals.available) previousRegime = null;
    const sweep = signals.sweep || (pendingSweep && bar.close>=level && bar.low>=rows[i-1].low);
    pendingSweep = signals.sweep;
    for (const state of states) {
      if (state.closed) continue;
      const gap = bar.open<=state.active;
      const dailyFloor = entry+(costs+risk.dailyLossSoFarInr-dailyCap)/units;
      const boundary = Math.max(state.active,dailyFloor);
      const touched = bar.low<=boundary;
      const ambiguous = touched && targets.some(t=>t>state.peak && t<=bar.high);
      // A stop takes precedence over a favorable extreme with unknown ordering.
      const quote = touched ? Math.max(tick,Math.floor(Math.min(boundary,bar.open)/tick)*tick)
        : ceiling && bar.high>=ceiling ? ceiling : bar.close;
      state.peak = Math.max(state.peak,touched ? bar.open : Math.min(bar.high,ceiling ?? Infinity));
      state.stage = targets.filter(t=>state.peak>=t).length;
      if (signals.available && (signals.reversal || previousRegime===signals.regime)) state.regime=signals.regime;
      const final = targets.length>0 && state.stage===targets.length && !touched;
      const snapshot = {d:1,profile,entry,initial:gate.stop,active:state.active,peakQ:state.peak,
        mfe:state.peak-entry,quote,net:net(quote),tick,stage:state.stage,regime:state.regime,
        costPerUnit,scale:market==='GOLDM'?atr/10:100, fresh:true, final,
        minuteBars:interval===60000 ? i-start : 0,elapsedMs:bar.timestamp-state.modified,
        dailyRisk:net(quote)-risk.dailyLossSoFarInr<=-dailyCap, sweep,evidence:signals};
      const decision = decide(snapshot,state.name[0]);
      const event = {timestamp:bar.timestamp,quote,net:net(quote),peak:state.peak,active:state.active,stage:state.stage,regime:state.regime,
        sweep,ambiguous,gap,decision,evidence:signals};
      state.latest = event;
      if (decision.action!=='HOLD' || sweep || decision.proposals?.booking.score>=50 || decision.proposals?.protection.score>=30)
        state.events.push(event);
      if (decision.action==='AMEND') {
        state.active = decision.stop;
        state.modified = bar.timestamp;
      }
      if (decision.action==='EXIT') {
        const reference = final ? targets.at(-1) : quote;
        if (final) state.peak = targets.at(-1);
        state.price = Math.max(tick,Math.floor((reference-risk.slippagePaisePerUnit)/tick)*tick);
        state.closed = true;
        state.timestamp = bar.timestamp;
      }
    }
    previousRegime = signals.regime;
  }
  for (const state of states) {
    const mark = rows.at(-1);
    const price = state.price ?? mark.close;
    const gross = (price-entry)*units;
    const mfe = state.peak-entry;
    const subsequent = rows.filter(b=>b.timestamp>state.timestamp).slice(0,5);
    data.rows.push({...state, price, net:net(price),gross,mfe,capture:mfe? (price-entry)/mfe:null,
      giveback:state.peak-price,action:state.closed?'EXIT':monitoring?'OPEN':'MARK',
      reason:state.latest?.decision.reason || 'WAIT_NEXT_BAR',
      finalReachedLater:subsequent.length===5 && targets.length && state.stage<targets.length ? subsequent.some(b=>b.high>=targets.at(-1)) : null});
  }
  return data;
}
module.exports = {compare};
