'use strict';

const profiles = Object.freeze({
  NIFTY: {initial:1.8, buffer:0.25, trail:[3,2,1.3], activation:1.5, penetration:0.1, bars:5, age:3000},
  GOLDM: {initial:2, buffer:0.35, trail:[3,2.2,1.5], activation:2, penetration:0.15, bars:7, age:5000}
});
const tiers = [[10,.3,.5,.7],[20,.4,.6,.8],[30,.5,.65,.85],[50,.6,.7,.85],
  [75,.65,.75,.9],[100,.7,.8,.9],[150,.75,.85,.92],[200,.8,.85,.95]];
const regimeIndex = {strong:0,normal:1,weak:2};
const hold = reason => ({action:'HOLD',reason});
const exit = reason => ({action:'EXIT',reason});

function executable(quote, now, market, d) {
  const age = now-quote?.timestamp;
  if (!Number.isSafeInteger(quote?.timestamp) || !(age>=0 && age<=profiles[market].age)
    || quote.connected!==true || !Number.isSafeInteger(quote.bid) || !Number.isSafeInteger(quote.ask)
    || quote.bid<=0 || quote.ask<quote.bid) return null;
  return d===1 ? quote.bid : quote.ask;
}

function entryGate({market, entry, structure, atr, quantity, tick, multiplier, costs, tradeCap, dailyCap, realized, d=1}) {
  if (![entry,structure,atr,quantity,tick,multiplier,tradeCap,dailyCap].every(x=>Number.isFinite(x)&&x>0)
    || !Number.isFinite(realized) || !(Number.isFinite(costs)&&costs>=0) || ![1,-1].includes(d)
    || !Number.isSafeInteger(quantity) || !Number.isSafeInteger(tick) || d*(entry-structure)<=0)
    return {reason:'MISSING_RISK_OR_STRUCTURE'};
  const profile = profiles[market];
  const distance = Math.max(profile.initial*atr,d*(entry-structure)+profile.buffer*atr);
  const stop = d*Math.floor((d*entry-distance)/tick)*tick;
  const risk = Math.ceil(d*(entry-stop)*quantity*multiplier+100*costs)/100;
  const reason = stop<=0 ? 'INVALID_STOP' : realized<=-dailyCap ? 'DAILY_LOCK'
    : risk>Math.min(tradeCap,dailyCap+realized) ? 'RISK_CAP' : null;
  return {stop,risk,reason};
}

function capital(s) {
  const e = s.evidence;
  const score = 25*!!e.failed + 30*!!e.reversal + 15*!!(e.displacement||e.upper)
    + 10*!!e.momentum + 10*!!e.expansion + 10*!!e.context;
  const invalid = (e.reversal && (s.net<=0 || e.failed)) || (e.displacement && e.failed);
  if (s.dailyRisk) return exit('DAILY_RISK');
  if (s.d*s.quote<=s.d*s.initial) return exit('HARD_STOP');
  if (s.d*s.quote<=s.d*s.active) return exit('ACTIVE_STOP');
  if (invalid) return {...exit('FAILED_ENTRY'),score};
  if (!s.sweep && e.failed && e.momentum && s.mfe<0.5*e.atr && s.minuteBars>=s.profile.bars)
    return {...exit('STALLED_ENTRY'),score};
  if (!s.sweep && score>=70 && e.broken && (e.expansion || e.context)) return {...exit('CAPITAL_INVALIDATION'),score};
  return {...hold(score>=50?'CAPITAL_WARNING':score>=30?'MONITOR':'HOLD'),score};
}

function adaptive(s) {
  const {d,active,initial,tick,peakQ,profile,stage,evidence:e} = s;
  if (s.sweep || !e.available || s.net<=0 || (!stage && s.mfe<profile.activation*e.atr)) return hold('KEEP_STOP');
  const volatility = peakQ-profile.trail[regimeIndex[s.regime]]*e.atr;
  const structural = e.support>0 ? d*e.support-profile.buffer*e.atr : NaN;
  if (!Number.isFinite(structural)) return hold('WAIT_STRUCTURE');
  let next = s.regime==='weak' && e.regime==='weak' ? Math.max(volatility,structural) : Math.min(volatility,structural);
  if (stage>=2) next = Math.max(next,Math.ceil((d*s.entry+s.costPerUnit)/tick)*tick);
  next = Math.max(d*active,d*initial,Math.floor(next/tick)*tick);
  if (d*s.quote<=next) return exit('NEW_TRAIL_CROSSED');
  if (next-d*active<2*tick || s.elapsedMs<2000) return hold('NO_AMEND');
  return {action:'AMEND',reason:'ADAPTIVE_TRAIL',stop:d*next};
}

function profit(s) {
  const e = s.evidence, index = regimeIndex[s.regime];
  const retention = tiers.filter(t=>t[0]*s.scale<=s.mfe).at(-1)?.[index+1] ?? null;
  const threshold = retention==null ? null : Math.max(s.mfe*(1-retention),e.atr*[2.5,1.8,1.2][index]);
  const giveback = s.peakQ-s.d*s.quote;
  const score = 25*!!(e.reversal || e.broken || e.engulfing) + 15*!!e.failed + 10*!!e.repeated + 15*!!e.momentum
    + 10*!!e.expansion + 15*!!(threshold!=null && giveback>=threshold) + 10*!!e.context;
  let proposal = hold(score>=50?'PROFIT_WARNING':'HOLD');
  if (s.net>0 && e.available) {
    if (e.reversal) proposal = exit('PROFIT_STRUCTURE');
    else if (s.sweep) proposal = hold('SWEEP_KEEP_STOP');
    else if (e.targetRejected) proposal = exit('TARGET_WICK_REJECTION');
    else if (retention!=null && score>=80 && (e.failed||e.repeated) && (e.momentum||e.expansion||e.context)) proposal = exit('PROFIT_EXHAUSTION');
    else if (threshold!=null && giveback>=threshold && e.failed && (e.displacement||e.momentum)) proposal = exit('PROFIT_GIVEBACK');
  }
  return {...proposal,score,retention,threshold,giveback};
}

function decide(snapshot, variant='D') {
  const s = Object.freeze({...snapshot,evidence:Object.freeze({...snapshot.evidence})});
  if (!s.fresh || ![1,-1].includes(s.d) || ![s.entry,s.active,s.initial,s.quote,s.tick].every(x=>Number.isFinite(x)&&x>0))
    return s.dailyRisk ? exit('DAILY_RISK') : hold('STALE_RECONCILE');
  const protection = capital(s);
  const trail = variant==='B' ? hold('OFF') : adaptive(s);
  const booking = variant==='D' ? profit(s) : hold('OFF');
  const proposals = {protection,trail,booking};
  // A profitable change of character belongs to profit booking unless the
  // original entry thesis also failed.
  const winner = [protection, s.final && exit('FINAL_TARGET'), booking, trail].find(p=>p && p.action!=='HOLD');
  return {...(winner || hold(s.sweep?'SWEEP_KEEP_STOP':'HOLD')),proposals};
}
module.exports = { profiles, executable, entryGate, capital, adaptive, profit, decide };
