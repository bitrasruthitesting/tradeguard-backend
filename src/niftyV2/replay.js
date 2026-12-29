'use strict';
const strategy=require('../strategyEngine');
const {select}=require('./strikes');
const {profiles,initialProtection,decide}=require('./engines');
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
  const {start,tick,lotSize,multiplier}=validate(x);
  function parsePair(input){
    const {contract}=input;
    const meta=validate({...x,contract});
    if(contract.expiry!==x.contract.expiry||meta.tick!==tick||meta.lotSize!==lotSize||meta.multiplier!==multiplier)
      throw Error('Strike selection requires the same NIFTY expiry, tick, lot and multiplier.');
    const CE=candles(input.ceCandles,start),PE=candles(input.peCandles,start);
    if(!CE.length||CE.length!==PE.length) throw Error('CE and PE must cover the same completed minutes.');
    return {contract,CE,PE};
  }
  const reference=parsePair(x);
  if(!x.dynamic)return run(x,reference,null,null,'reference');
  if(!Array.isArray(x.alternatives)||x.alternatives.length>32)throw Error('Invalid V2 strike window.');
  const spot=candles(x.spotCandles,start);
  const chain=[reference,...x.alternatives.map(parsePair)].sort((a,b)=>a.contract.strike-b.contract.strike);
  if(chain.length<5||new Set(chain.map(p=>p.contract.strike)).size!==chain.length||
    chain.some(p=>p.CE.length!==spot.length))throw Error('Use distinct strikes and matching index and option minutes.');
  const result=run(x,reference,chain,spot,'auto');
  result.comparison=['reference',0,1,2,'auto'].map((mode,i)=>{
    const r=mode==='auto'?result:run(x,reference,mode==='reference'?null:chain,spot,mode);
    return {label:['Your strike','ATM','1 ITM','2 ITM','Automatic'][i],count:r.trades.length,net:r.net,drawdown:r.drawdown};
  });
  return result;
}

function run(x,reference,chain,spot,mode){
  const {tick,lots,lotSize,quantity,multiplier}=validate(x);
  const {tradeCap,dailyCap,priorLoss,highPaise,lowPaise,targetsPaise}=x;
  const auto=x.automaticCosts===true;
  let data=reference,selection=null;
  if(!(lowPaise>0)) throw Error('Low must be positive.');
  const session=strategy.createSession({market:'NIFTY',lots,candleSize:'1m',tickSizePaise:tick,
    highPaise,lowPaise,targetsPaise,maxTradesPerDay:20});
  // Historical lot sizes can differ from the shared live defaults.
  Object.assign(session.risk,{lotSize,quantity,priceMultiplier:multiplier});
  const baseLevels=session.levels;
  let history;
  const events=[],trades=[];
  const result={date:x.date,lots,lotSize,quantity,tick,bars:data.CE.length,events,trades,
    gross:0,costs:0,net:0,drawdown:0,orders:0};
  let pos=null,peakEquity=0;
  const price=p=>'₹'+(p/100).toFixed(2);
  const mark=pnl=>{
    const equity=result.net+pnl;
    peakEquity=Math.max(peakEquity,equity);
    result.drawdown=Math.max(result.drawdown,money(peakEquity-equity));
  };

  function protectionPlan(fill) {
    const {entryPaise:entry,side}=fill;
    const before=history[side], atr=indicators(before).at(-1)?.atr;
    const support=structure(before).support;
    const level=support>0&&support<entry?support:Math.min(...before.slice(-5).map(b=>b.low));
    const freeze=Number(data.contract[side].freezeQuantity);
    const units=quantity*multiplier;
    const orders=freeze>=lotSize?Math.ceil(lots/Math.floor(freeze/lotSize)):1;
    const friction=money((x.spread+2*x.slippage)*units);
    const costAt=q=>money(friction+(auto?estimateFees(entry,q,units,orders):x.fees));
    const gate=initialProtection({market:'NIFTY',entry,structure:level,atr,quantity,tick,multiplier,costs:costAt(entry)});
    if(atr>0&&x.spread*100>.3*atr) gate.reason='WIDE_SPREAD';
    return {gate,units,orders,costAt,friction};
  }

  for(let i=0;i<data.CE.length;i++){
    const timestamp=reference.CE[i].timestamp;
    if(i<14) continue;
    if(!pos && i>=360){
      events.push({timestamp,type:'ENTRY_CUTOFF'});
      break;
    }
    if(chain&&!pos&&!session.pending){
      const pick=select(chain,reference,baseLevels,spot,i,session,mode);
      if(pick?.unavailable){
        if(events.at(-1)?.type!=='STRIKE_WAIT')events.push({timestamp,type:'STRIKE_WAIT',message:'No candidate confirmed the reference break.'});
        continue;
      }
      data=pick?.pair??reference;
      selection=pick?.selection??null;
      session.levels=pick?.legs??baseLevels;
    }
    const bars={CE:data.CE[i],PE:data.PE[i]};
    history={CE:data.CE.slice(0,i),PE:data.PE.slice(0,i)};
    // Run the shared rules on a disposable copy. Only V2 commits fills and P&L.
    const trial={...session,events:[],trades:[],pending:session.pending&&{...session.pending},
      consumedBreaks:{...session.consumedBreaks},position:pos?{...pos.shared}:null};
    // Confirmation uses the close. The confirmed order can only fill on a later bar.
    if(trial.pending?.confirmedAtClose){
      if(i>=359){events.push({timestamp,type:'REENTRY_CUTOFF'});break;}
      trial.pending.isReentry=false;
    }
    strategy.advance(trial,bars,{history});
    if(!pos){
      if(selection&&!session.pending&&trial.pending){
        const leg=selection.legs[selection.side];
        events.push({timestamp,type:'STRIKE_SELECTED',selection,message:selection.label+' · '+selection.strike+' '+selection.side+
          ' · score '+selection.score+'/100 · High '+price(leg.highPaise)+' · Low '+price(leg.lowPaise)+
          ' · targets '+leg.targetsPaise.map(price).join(' / ')});
      }
      const fill=trial.events.find(e=>e.type==='ENTRY');
      for(const e of trial.events){
        if(e===fill) break;
        events.push({timestamp,type:e.type,message:e.triggerPaise&&e.breakSide?
          e.breakSide+' below Low · '+e.entrySide+' trigger '+price(e.triggerPaise)+' · limit '+price(e.limitPaise):e.message});
      }
      if(!fill){Object.assign(session,trial);continue;}
      const {side,entryPaise:entry,effectiveTargetsPaise:targets}=fill;
      const pending=session.pending;
      if(pending.isReentry && trial.events.some(e=>e.type==='ENTRY_ORDER_READY'&&e.triggerPaise>session.levels[side].highPaise)){
        const ready=trial.events.filter(e=>e.type==='ENTRY_ORDER_READY').at(-1);
        session.pending={...pending,confirmedAtClose:true,timestamp,triggerPaise:ready.triggerPaise,
          limitPaise:ready.limitPaise,waitingForHighRetest:false};
        events.push({timestamp,type:'REENTRY_CONFIRMED',message:'Waiting for a subsequent fill at '+price(ready.triggerPaise)+' within the limit.'});
        continue;
      }
      const plan=protectionPlan(fill),{gate,orders}=plan;
      session.pending=null;
      session.state='WAITING_FOR_BREAK';
      if(gate.reason||!targets.length||session.executedOrders+2*orders>session.maxDailyOrderCount){
        const type=gate.reason||(!targets.length?'NO_REMAINING_TARGET':'DAILY_ORDER_LIMIT');
        events.push({timestamp,type,message:side+' at '+price(entry)});
        session.consumedBreaks[pending.breakSide]=false;
        continue;
      }
      session.tradesStarted++;
      session.executedOrders+=orders;
      session.reentryEligible=false;
      const shared=trial.position||{...fill,entryTimestamp:timestamp,breakSide:pending.breakSide,
        entryReferencePaise:pending.entryReferencePaise,targetHits:0,maxFavorableExcursionPaise:0,maxAdverseExcursionPaise:0};
      Object.assign(shared,{quantity,lots,stopPaise:gate.stop});
      pos={...plan,shared,side,entry,targets,index:i,peak:entry,modified:timestamp,ctx:{regime:'normal'}};
      events.push({timestamp,type:'ENTRY',message:side+' at '+price(entry)+' · '+lots+
        ' lots · stop '+price(gate.stop)+' · planned risk ₹'+gate.risk.toFixed(2)+' · effective targets '+targets.map(price).join(' / ')});
    }
    const {side,entry,targets,shared,ctx,units,costAt,gate,orders}=pos;
    const b=bars[side],prior=shared.stopPaise,first=i===pos.index;
    const hit=b.low<=prior,final=!hit&&b.high>=targets.at(-1);
    const legacy=first?null:trial.trades[0];
    const reversal=legacy?.exitReason==='PRE_T1_REVERSAL_LEVEL_TOUCHED';
    const q=hit?(first?prior:Math.min(prior,b.open)):final?targets.at(-1):
      reversal?Math.min(b.open,legacy.exitPaise):b.close;
    const net=p=>money((p-entry)*units/100-costAt(p));
    const evidence=analyze(data[side].slice(0,i+1),tick,entry,x.volume===true,ctx);
    if(!hit&&!reversal) pos.peak=Math.max(pos.peak,final?q:b.high);
    const stage=targets.filter(t=>t<=pos.peak).length;
    const snapshot={profile:profiles.NIFTY,d:1,entry,initial:gate.stop,active:prior,quote:q,
      tick,stage,peakQ:pos.peak,mfe:pos.peak-entry,net:net(q),regime:ctx.regime,
      costPerUnit:costAt(q)*100/units,scale:100,fresh:true,final,minuteBars:i-pos.index,
      elapsedMs:timestamp-pos.modified,tradeRisk:net(q)<=-tradeCap,
      dailyRisk:money(net(q)+result.net-priorLoss)<=-dailyCap,sweep:evidence.sweep,evidence};
    const decision=decide(snapshot);
    let {action,reason}=decision;
    if(!hit&&!final&&!snapshot.dailyRisk&&!snapshot.tradeRisk&&legacy){
      action='EXIT';reason=legacy.exitReason;
    } else if(final){action='EXIT';reason='FINAL_TARGET';}
    for(let j=shared.targetHits;j<stage;j++)
      events.push({timestamp,type:'TARGET',message:'Effective T'+(j+1)+' at '+price(targets[j])});
    shared.targetHits=stage;
    // Keep the original target floors alongside the adaptive candidate.
    if(action!=='EXIT'&&stage&&!evidence.sweep&&net(q)>0){
      const floor=stage===1?entry+(targets[0]-entry)*session.firstTargetProtectPct/100:targets[stage-2];
      const stop=Math.floor(floor/tick)*tick;
      if(q<=stop){action='EXIT';reason='TARGET_TRAIL_CROSSED';}
      else if(stop>=(prior+2*tick)&&stop>(decision.stop||0)){
        action='AMEND';reason='TARGET_TRAIL';decision.stop=stop;
      }
    }
    if(i===data.CE.length-1&&action!=='EXIT'){action='EXIT';reason='END_OF_DATA';}
    if(action==='AMEND'){shared.stopPaise=Math.max(prior,decision.stop);pos.modified=timestamp;}
    mark(net(pos.peak));mark(net(q));
    events.push({timestamp,type:action,reason,side,quote:q,stop:shared.stopPaise,stage,regime:ctx.regime,
      peak:pos.peak,net:net(q),collision:hit&&targets.some(t=>t>pos.peak&&t<=b.high),proposals:decision.proposals,evidence});
    if(action!=='EXIT') continue;
    const gross=money((q-entry)*units/100),costs=costAt(q);
    trades.push({side,strike:data.contract.strike,selection,lots,entry,entryTime:shared.entryTimestamp,initial:gate.stop,risk:gate.risk,targets,
      later:targets[stage]==null?null:data[side].slice(i+1,i+16).some(row=>row.high>=targets[stage])?true:i+15<data.CE.length?false:null,
      stage,stop:shared.stopPaise,exitTime:timestamp,reason,price:q,gross,costs,fees:money(costs-pos.friction),net:net(q),
      capture:pos.peak>entry?money(100*(q-entry)/(pos.peak-entry)):null});
    result.gross=money(result.gross+gross);result.costs=money(result.costs+costs);
    result.net=money(result.net+net(q));
    session.dayRealizedPnlInr=result.net;
    session.executedOrders+=orders;
    result.orders=session.executedOrders;
    session.consumedBreaks[shared.breakSide]=false;
    session.reentryEligible=true;
    if(net(q)<0) session.cooldownUntilTimestamp=timestamp+session.cooldownBarsAfterLoss*5*minute;
    pos=null;
  }
  if(!trades.length) result.reason=result.bars<16?'ATR_WARMUP_INCOMPLETE':session.pending?'TRIGGER_NOT_FILLED':'NO_ENTRY';
  return result;
}
module.exports={replay};
