'use strict';
const { profiles, decide } = require('./exitEngines');
const { evidence, indicators } = require('./exitEvidence');
const { estimatedCostsInr, ceilTick, floorTick } = require('./riskManager');

function initial(risk, rows, entry, quantity, realized = 0) {
  const tick = risk.tickSizePaise;
  const costs = estimatedCostsInr(risk, quantity);
  const units = quantity * risk.priceMultiplier;
  const budget = Math.min(risk.tradeLossCapInr, risk.dailyLossCapInr - risk.dailyLossSoFarInr + realized);
  const floor = ceilTick(entry - (budget - costs)*100/units, tick);
  if (!Number.isFinite(floor) || floor >= entry) return {reason:'INSUFFICIENT_RISK_BUDGET'};
  const profile = profiles[risk.market];
  const recent = rows.slice(-14);
  const atr = indicators(rows).at(-1)?.atr || recent.reduce((sum,b)=>sum+b.high-b.low,0)/Math.max(1,recent.length) || tick;
  const support = Math.min(entry,...recent.slice(-3).map(b=>b.low));
  const raw = Math.min(entry-profile.initial*atr,support-profile.buffer*atr);
  const stopPaise = Math.max(tick,floor,floorTick(raw,tick));
  if (!(stopPaise < entry)) return {reason:'INVALID_STOP'};
  return {stopPaise,estimatedRiskInr:(entry-stopPaise)*units/100+costs,budgetInr:budget};
}

// Only closed bars provide pattern evidence. A live bid supplies the executable price.
function evaluate({risk,rows,entry,quantity,targets,active,peak,quote,level,elapsed,minutes,realized=0,confirmed=true}) {
  const profile = profiles[risk.market], tick = risk.tickSizePaise;
  const e = confirmed && rows.length>=2 ? evidence(rows,tick,level,profile.penetration,true) : {available:false};
  const units = quantity*risk.priceMultiplier;
  const costs = estimatedCostsInr(risk,quantity);
  const net = (quote-entry)*units/100-costs;
  const stage = targets.filter(t=>peak>=t).length;
  const bar = rows.at(-1), previous = rows.at(-2);
  if (confirmed && previous && minutes>0) {
    // A close below both the fill and prior low confirms a failed breakout.
    if (net<=0 && bar.close<entry && bar.close<previous.low && bar.close<bar.open && !e.sweep) {
      e.failed = true;
      e.reversal = true;
    }
    if (stage && e.upper && bar.high>=level && bar.close<level && quote<level) e.targetRejected = true;
  }
  const result = decide({profile,d:1,entry,initial:active,active,peakQ:peak,mfe:peak-entry,
    quote,net,tick,stage,regime:e.regime || 'normal',costPerUnit:costs*100/units,
    scale:risk.market==='GOLDM'?(e.atr || 1000)/10:100,fresh:true,final:false,
    minuteBars:minutes,elapsedMs:elapsed,dailyRisk:net+realized-risk.dailyLossSoFarInr<=-risk.dailyLossCapInr,
    sweep:e.sweep,evidence:e});
  if (result.action==='EXIT') return result;
  const milestone = stage>=2 ? targets[stage-2] : stage===1 ? entry+(targets[0]-entry)*.25 : 0;
  const stop = Math.max(active,result.stop || 0,floorTick(milestone,tick));
  if (stop>active && quote<=stop) return {action:'EXIT',reason:'MILESTONE_REVERSAL'};
  return stop>active ? {action:'AMEND',stop,reason:'ADAPTIVE_TRAIL'} : result;
}
function brokerDecision(plan, quote, peak, quantity, now) {
  const risk = require('./riskManager').validateRiskConfig(plan.config);
  const rows = plan.latestStrategyHistory?.[plan.entrySide] || [];
  const targets = plan.effectiveTargetsPaise || [];
  const last = rows.at(-1)?.timestamp;
  const start = plan.protectedAt || now;
  const confirmed = last >= start && last+300000 <= now && now-last < 600000;
  if (confirmed) peak = Math.max(peak,rows.at(-1).high);
  return evaluate({risk,rows,entry:plan.fillPricePaise,quantity,targets,
    active:plan.activeStopPaise,peak,quote,level:targets.filter(t=>peak>=t).at(-1) || plan.fillPricePaise,
    elapsed:now-(plan.lastStopModifyAt || start),minutes:(now-start)/60000,confirmed});
}

// Recompute matched intraday fills from the broker day book on every poll.
// Ignore unmatched sells instead of assuming they closed a strategy long.
function dayLoss(orders,risk) {
  const book = new Map();
  for (const order of orders) {
    const symbol = String(order.symbol || order.trading_symbol || '').toUpperCase();
    if (!/^(NIFTY\d|GOLDM\d)/.test(symbol) || !['B','S','BUY','SELL'].includes(order.txn_type)) continue;
    const qty = Number(order.filled_qty ?? order.filled_quantity ?? order.filledQty);
    const price = Number(order.average_price ?? order.avg_price);
    if (!(qty>0 && price>0)) continue;
    const line = book.get(symbol) || {buy:0,sell:0,spent:0,received:0};
    if (order.txn_type.startsWith('B')) { line.buy+=qty; line.spent+=qty*price; }
    else { line.sell+=qty; line.received+=qty*price; }
    book.set(symbol,line);
  }
  let loss = 0;
  for (const line of book.values()) {
    if (!line.buy || line.buy!==line.sell) continue;
    loss += Math.max(0,(line.spent-line.received)/100 + estimatedCostsInr(risk,line.buy));
  }
  return loss;
}

module.exports = {initial,evaluate,brokerDecision,dayLoss};
