'use strict';
const strategy=require('../strategyEngine');
const {profiles,entryGate,decide}=require('./engines');
const {indicators}=require('./evidence');
const {structure,analyze}=require('./context');
const minute=60000;
const money=n=>Math.round(n*100)/100;

function validate(x) {
  const {date,contract:c,market,tradeCap,dailyCap,priorLoss,fees,spread,slippage}=x;
  const start=Date.parse(date+'T09:15:00+05:30');
  if(market!=='NIFTY'||!Number.isFinite(start)||new Date(start).toISOString().slice(0,10)!==date||
    !c?.expiry||c.expiry<date||!(c.strike>0)) throw Error('Choose a valid NIFTY date, expiry and strike.');
  const tick=c.CE?.tickSizePaise,lotSize=c.CE?.lotSize,multiplier=c.CE?.priceMultiplier;
  if(!Number.isSafeInteger(tick)||tick<1||!Number.isSafeInteger(lotSize)||lotSize<1||!Number.isFinite(multiplier)||multiplier<=0||
    !['CE','PE'].every(k=>c[k]?.underlying==='NIFTY'&&c[k].optionType===k&&c[k].strike===c.strike&&c[k].expiry===c.expiry&&
      c[k].lotSize===lotSize&&c[k].tickSizePaise===tick&&c[k].priceMultiplier===multiplier))
    throw Error('Missing or inconsistent NIFTY lot size, tick, multiplier or contract pair.');
  if(![tradeCap,dailyCap,fees,spread,slippage,priorLoss].every(v=>Number.isFinite(v)&&v>=0)||
    !tradeCap||!dailyCap||tradeCap>3000||dailyCap>5000) throw Error('Enter valid costs and positive risk limits (₹3,000 per trade, ₹5,000 daily maximum).');
  const lots=x.lots===undefined?1:x.lots;
  if(!Number.isSafeInteger(lots)||lots<1||!Number.isSafeInteger(lots*lotSize))
    throw Error('Lots must be a positive whole number.');
  const quantity=lots*lotSize;
  const units=quantity*multiplier;
  return {start,tick,lots,lotSize,quantity,multiplier,units,costs:money(fees+(spread+2*slippage)*units)};
}

function candles(raw,start) {
  if(!Array.isArray(raw)||!raw.length||raw.length>375) throw Error('Expected one NIFTY session of one-minute candles.');
  const rows=raw.filter(r=>r?.complete!==false).map(strategy.normalizeCandle);
  for(const [i,b] of rows.entries()) {
    if(b.timestamp!==start+i*minute || b.timestamp+minute>Date.now() || ![b.open,b.high,b.low,b.close].every(Number.isSafeInteger))
      throw Error('Use consecutive closed one-minute candles starting at 09:15 IST. Missing, duplicate or out-of-order data detected.');
  }
  return rows;
}

// Standard intraday options estimate using https://www.sahi.com/pricing.
// Premium inputs are paise. Use the same schedule for historical comparisons.
function estimateFees(entry,exit,units,ordersPerSide) {
  const buy=entry*units/100, sell=exit*units/100;
  const taxable=20*ordersPerSide+(buy+sell)*(.000355299+.000001+.000000001);
  return money(taxable*1.18+sell*.0015+buy*.00003);
}

function replay(x) {
  const auto=x.automaticCosts===true;
  if(auto) {
    const tickPrice=x.contract?.CE?.tickSizePaise/100;
    x={...x,tradeCap:3000,dailyCap:5000,priorLoss:0,fees:0,spread:tickPrice,slippage:tickPrice,volume:true};
  }
  const {start,tick,lots,lotSize,quantity,multiplier,units,costs}=validate(x);
  const {tradeCap,dailyCap,priorLoss,highPaise,lowPaise,targetsPaise}=x;
  const data={CE:candles(x.ceCandles,start),PE:candles(x.peCandles,start)};
  if(!data.CE.length||data.CE.length!==data.PE.length) throw Error('CE and PE must cover the same completed minutes.');
  if(!(lowPaise>0)) throw Error('Low must be positive.');
  const session=strategy.createSession({market:'NIFTY',lots,candleSize:'1m',tickSizePaise:tick,
    highPaise,lowPaise,targetsPaise,maxTradesPerDay:1});
  // Historical lot sizes can differ from the shared live defaults.
  Object.assign(session.risk,{lotSize,quantity,priceMultiplier:multiplier});
  const history={CE:[],PE:[]};
  const result={date:x.date,lots,lotSize,quantity,tick,costs,bars:data.CE.length,variants:[],signals:[]};
  // Seed ATR using 15 completed minutes. A signal on that close can fill from 09:30.
  if(data.CE.length<16) return {...result,reason:'ATR_WARMUP_INCOMPLETE'};
  let entryIndex=-1;
  for(let i=0;i<data.CE.length;i++) {
    const CE=data.CE[i], PE=data.PE[i];
    if(i>=14 && (entryIndex>=0 || i<360)) strategy.advance(session,{CE,PE},{history});
    history.CE.push(CE);history.PE.push(PE);
    if(entryIndex<0 && session.tradesStarted) entryIndex=i;
    if(session.trades.length) break;
  }
  const fill=session.events.find(e=>e.type==='ENTRY');
  result.signals=session.events.filter(e=>!fill||e.timestamp<fill.timestamp).map(e=>({
    timestamp:e.timestamp,type:e.type,message:e.triggerPaise?
      e.breakSide+' below Low · '+e.entrySide+' trigger ₹'+(e.triggerPaise/100).toFixed(2)+' · limit ₹'+(e.limitPaise/100).toFixed(2):e.message}));
  if(!fill) return {...result,reason:session.pending?'TRIGGER_NOT_FILLED':'NO_ENTRY'};
  const {side,entryPaise:entry,effectiveTargetsPaise:targets}=fill;
  const rows=data[side], opposite=data[side==='CE'?'PE':'CE'],before=rows.slice(0,entryIndex);
  const atr=indicators(before).at(-1)?.atr;
  const support=structure(before).support;
  const level=support>0&&support<entry?support:Math.min(...before.slice(-5).map(b=>b.low));
  const freeze=Number(x.contract[side].freezeQuantity);
  const ordersPerSide=freeze>=lotSize?Math.ceil(lots/Math.floor(freeze/lotSize)):1;
  const costAt=q=>auto?money(costs+estimateFees(entry,q,units,ordersPerSide)):costs;
  const plannedCosts=costAt(entry);
  result.costs=plannedCosts;
  const gate=entryGate({market:'NIFTY',entry,structure:level,atr,quantity,tick,multiplier,costs:plannedCosts,tradeCap,dailyCap,realized:-priorLoss});
  if(atr>0 && x.spread*100>.3*atr) gate.reason='WIDE_SPREAD';
  Object.assign(result,{entry,side,entryTime:fill.timestamp,targets,gate,atr,level});
  const net=q=>money((q-entry)*units/100-costAt(q));
  const baseline=session.trades[0];
  const states=['A','B','C','D'].map(id=>({id,initial:id==='A'?fill.stopPaise:gate.stop,active:id==='A'?fill.stopPaise:gate.stop,
    peak:entry,stage:0,events:[],drawdown:0,best:0,modified:fill.timestamp,blocked:id==='A'?null:gate.reason}));
  const ctx={regime:'normal'};
  for(let i=entryIndex;i<rows.length;i++) {
    const b=rows[i],ts=b.timestamp;
    const evidence=i===entryIndex?{available:false}:analyze(rows.slice(0,i+1),tick,entry,x.volume===true,ctx);
    for(const state of states) {
      if(state.exit || state.blocked) continue;
      const base=state.id==='A', prior=state.active;
      const hit=b.low<=prior, collision=hit&&targets.some(t=>t>state.peak&&t<=b.high);
      const final=!hit&&i>entryIndex&&targets.length>0&&b.high>=targets.at(-1);
      const baseExit=base&&baseline?.exitTimestamp===ts;
      let q=baseExit?baseline.exitPaise:hit?Math.min(prior,b.open):!base&&final?targets.at(-1):b.close;
      if(i>entryIndex&&!hit) state.peak=Math.max(state.peak,!base&&final?targets.at(-1):b.high);
      else state.peak=Math.max(state.peak,q);
      const stage=targets.filter(t=>t<=state.peak).length;
      const snapshot={profile:profiles.NIFTY,d:1,entry,initial:state.initial,active:prior,quote:q,
        tick,stage,peakQ:state.peak,mfe:state.peak-entry,net:net(q),regime:ctx.regime,
        costPerUnit:costAt(q)*100/units,scale:100,fresh:true,final,minuteBars:i-entryIndex,
        elapsedMs:ts-state.modified,dailyRisk:net(q)-priorLoss<=-dailyCap,sweep:evidence.sweep,evidence};
      let decision;
      if(base) {
        const trail=session.events.filter(e=>e.timestamp===ts&&e.type==='TRAIL').at(-1);
        decision=baseExit?{action:'EXIT',reason:baseline.exitReason}:trail?
          {action:'AMEND',reason:'BASELINE_TRAIL',stop:trail.stopPaise}:{action:'HOLD',reason:'HOLD'};
      } else {
        decision=decide(snapshot,state.id);
        if(!hit&&!final&&decision.reason!=='DAILY_RISK'&&opposite[i].high>=lowPaise+session.oppositeRecoveryPaise)
          decision={...decision,action:'EXIT',reason:'OPPOSITE_LEG_RECOVERY'};
      }
      if(i===rows.length-1&&decision.action!=='EXIT') decision={...decision,action:'EXIT',reason:'END_OF_DATA'};
      const {action,reason,proposals}=decision;
      if(action==='AMEND') {state.active=Math.max(prior,decision.stop);state.modified=ts;}
      state.best=Math.max(state.best,net(state.peak));
      state.drawdown=Math.max(state.drawdown,money(state.best-net(q)));
      const event={timestamp:ts,action,reason,quote:q,stop:state.active,stage,regime:ctx.regime,
        peak:state.peak,net:net(q),collision,proposals,tags:evidence.tags,atr:evidence.atr,adx:evidence.adx,
        rsi:evidence.rsi,velocity:evidence.velocity,patterns:evidence.patterns,sweep:evidence.sweep};
      if(i>entryIndex&&!base) event.evidence=evidence;
      state.events.push(event);
      state.stage=stage;
      if(action==='EXIT') {
        const next=targets[stage];
        state.exit={timestamp:ts,reason,price:q,costs:costAt(q),fees:money(costAt(q)-(auto?costs:0)),gross:money((q-entry)*units/100),net:net(q),
          capture:state.peak>entry?money(100*(q-entry)/(state.peak-entry)):null,giveback:money((state.peak-q)/100),
          laterTarget:next==null?null:rows.slice(i+1,i+16).some(r=>r.high>=next)?true:i+15<rows.length?false:null};
      }
    }
    if(states.every(s=>s.exit||s.blocked)) break;
  }
  result.variants=states;
  return result;
}
module.exports={replay};
