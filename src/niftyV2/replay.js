'use strict';
const strategy=require('../strategyEngine');
const {select}=require('./strikes');
const {profiles,initialProtection,decide}=require('./engines');
const {indicators}=require('./evidence');
const {structure,analyze}=require('./context');
const {
  normalizeRiskPlan,
  weekdayNameIST,
  detectChop,
  setupQualityGrade,
  profitFloorFor,
  effectiveSlippagePaise,
  planPartialSplits,
  computeLotSize,
}=require('./riskPlan');
const minute=60000;
const money=n=>Math.round(n*100)/100;

function summarize(r){
  const trades=r.trades||[];
  const wins=trades.filter(t=>t.net>0);
  const losses=trades.filter(t=>t.net<0);
  const grossWins=wins.reduce((s,t)=>s+t.net,0);
  const grossLosses=Math.abs(losses.reduce((s,t)=>s+t.net,0));
  const largestLoss=losses.length?Math.min(...losses.map(t=>t.net)):0;
  return {
    trades:trades.length,
    wins:wins.length,
    losses:losses.length,
    winRate:trades.length?money((wins.length/trades.length)*100):0,
    gross:money(r.gross),
    costs:money(r.costs),
    net:money(r.net),
    drawdown:money(r.drawdown),
    largestLoss:money(largestLoss),
    profitFactor:grossLosses>0?money(grossWins/grossLosses):grossWins>0?null:0,
    orders:r.orders||0,
  };
}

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
  const rp=normalizeRiskPlan(x.riskPlan);
  if(![tradeCap,dailyCap,fees,spread,slippage,priorLoss].every(v=>Number.isFinite(v)&&v>=0)||
    !tradeCap||!dailyCap||(!rp.enabled&&(tradeCap>3000||dailyCap>5000)))
    throw Error('Enter valid costs and positive risk limits (₹3,000 per trade, ₹5,000 daily maximum).');
  const lots=x.lots===undefined?1:x.lots;
  if(!Number.isSafeInteger(lots)||lots<1||!Number.isSafeInteger(lots*lotSize))
    throw Error('Lots must be a positive whole number.');
  const quantity=lots*lotSize;
  const units=quantity*multiplier;
  return {start,tick,lots,lotSize,quantity,multiplier,units,costs:money(fees+(spread+2*slippage)*units),riskPlan:rp};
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
  const rp=normalizeRiskPlan(x.riskPlan);
  if(auto) {
    const tickPrice=x.contract?.CE?.tickSizePaise/100;
    x={...x,tradeCap:rp.enabled?rp.tradeRiskBudgetInr:3000,dailyCap:rp.enabled?rp.dailyLossCapInr:5000,priorLoss:0,fees:0,spread:tickPrice,slippage:tickPrice,volume:true};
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
  let chain=null,spot=null;
  if(x.dynamic){
    if(!Array.isArray(x.alternatives)||x.alternatives.length>32)throw Error('Invalid V2 strike window.');
    spot=candles(x.spotCandles,start);
    chain=[reference,...x.alternatives.map(parsePair)].sort((a,b)=>a.contract.strike-b.contract.strike);
    if(chain.length<5||new Set(chain.map(p=>p.contract.strike)).size!==chain.length||
      chain.some(p=>p.CE.length!==spot.length))throw Error('Use distinct strikes and matching index and option minutes.');
  }
  const managed=run(x,reference,chain,spot);
  if(rp.enabled&&x.compareBaseline===true){
    const baseInput={...x,riskPlan:{enabled:false},compareBaseline:false,
      tradeCap:auto?3000:Math.min(x.tradeCap,3000),dailyCap:auto?5000:Math.min(x.dailyCap,5000)};
    const baseline=run(baseInput,reference,chain,spot);
    managed.comparison={baseline:summarize(baseline),managed:summarize(managed)};
  }
  return managed;
}

function run(x,reference,chain,spot){
  const {tick,lots,lotSize,quantity,multiplier,riskPlan:rp}=validate(x);
  const tradeCap=rp.enabled?rp.tradeRiskBudgetInr:x.tradeCap;
  const dailyCap=rp.enabled?rp.dailyLossCapInr:x.dailyCap;
  const {priorLoss,highPaise,lowPaise,targetsPaise}=x;
  const auto=x.automaticCosts===true;
  const weekday=weekdayNameIST(x.date);
  const isExpiryDay=weekday==='Tue'||x.contract?.expiry===x.date;
  let data=reference,selection=null;
  if(!(lowPaise>0)) throw Error('Low must be positive.');
  const session=strategy.createSession({market:'NIFTY',lots,candleSize:'1m',tickSizePaise:tick,
    highPaise,lowPaise,targetsPaise,maxTradesPerDay:20});
  // Historical lot sizes can differ from the shared live defaults.
  Object.assign(session.risk,{lotSize,quantity,priceMultiplier:multiplier});
  const baseLevels=session.levels;
  let history;
  const events=[],trades=[];
  const result={dynamic:Boolean(chain),date:x.date,weekday,isExpiryDay,lots,lotSize,quantity,tick,bars:data.CE.length,events,trades,
    gross:0,costs:0,net:0,drawdown:0,orders:0,
    ...(rp.enabled?{riskPlan:rp,riskSummary:{weekday,weekdayCap:rp.weekdayCaps[weekday]??rp.maxLots,isExpiryDay,peakRealizedNet:0,profitFloorInr:null,dailyLossLocked:false,profitFloorLocked:false,blockedSetups:0,chopSkips:0,partialBookings:0}}:{})};
  let pos=null,peakEquity=0,peakRealizedNet=0,consecutiveLosses=0;
  const price=p=>'₹'+(p/100).toFixed(2);
  const mark=pnl=>{
    const equity=result.net+pnl;
    peakEquity=Math.max(peakEquity,equity);
    result.drawdown=Math.max(result.drawdown,money(peakEquity-equity));
  };

  function protectionPlan(fill,activeLots=lots) {
    const {entryPaise:entry,side}=fill;
    const before=history[side], atr=indicators(before).at(-1)?.atr;
    const support=structure(before).support;
    const level=support>0&&support<entry?support:Math.min(...before.slice(-5).map(b=>b.low));
    const freeze=Number(data.contract[side].freezeQuantity);
    const activeQty=activeLots*lotSize;
    const units=activeQty*multiplier;
    const orders=freeze>=lotSize?Math.ceil(activeLots/Math.floor(freeze/lotSize)):1;
    const perSideSlipPaise=rp.enabled?effectiveSlippagePaise(Math.round(x.slippage*100),activeLots,rp.bigLotSlippageTicks):Math.round(x.slippage*100);
    const frictionFor=(trancheUnits)=>money(((x.spread*100)+2*perSideSlipPaise)*trancheUnits/100);
    const friction=frictionFor(units);
    const costFor=(q,trancheLots=activeLots)=>{
      const trancheUnits=trancheLots*lotSize*multiplier;
      const trancheOrders=freeze>=lotSize?Math.ceil(trancheLots/Math.floor(freeze/lotSize)):1;
      const rawFees=auto?estimateFees(entry,q,trancheUnits,trancheOrders):(x.fees*(trancheLots/Math.max(1,activeLots)));
      return money(frictionFor(trancheUnits)+rawFees);
    };
    const costAt=q=>costFor(q,activeLots);
    const gate=initialProtection({market:'NIFTY',entry,structure:level,atr,quantity:activeQty,tick,multiplier,costs:costAt(entry)});
    if(atr>0&&x.spread*100>.3*atr) gate.reason='WIDE_SPREAD';
    return {gate,units,orders,costAt,costFor,friction,atr:atr||0,support,perSideSlipPaise,activeLots,activeQty};
  }

  function commitTranche(posObj,label,trancheLots,exitPrice,timestamp,reason){
    const trancheUnits=trancheLots*lotSize*multiplier;
    const freeze=Number(data.contract[posObj.side].freezeQuantity);
    const exitOrders=freeze>=lotSize?Math.ceil(trancheLots/Math.floor(freeze/lotSize)):1;
    const gross=money((exitPrice-posObj.entry)*trancheUnits/100);
    const costs=posObj.costFor(exitPrice,trancheLots);
    const net=money(gross-costs);
    const tranche={label,lots:trancheLots,quantity:trancheUnits,price:exitPrice,time:timestamp,reason,gross,costs,net,orders:exitOrders};
    posObj.tranches.push(tranche);
    posObj.remainingLots-=trancheLots;
    posObj.remainingQty=posObj.remainingLots*lotSize;
    result.gross=money(result.gross+gross);
    result.costs=money(result.costs+costs);
    result.net=money(result.net+net);
    peakRealizedNet=Math.max(peakRealizedNet,result.net);
    session.dayRealizedPnlInr=result.net;
    session.executedOrders+=exitOrders;
    result.orders=session.executedOrders;
    if(result.riskSummary){
      result.riskSummary.peakRealizedNet=money(peakRealizedNet);
      result.riskSummary.profitFloorInr=rp.profitFloorEnabled?profitFloorFor(peakRealizedNet,rp.tradeRiskBudgetInr,rp.profitFloorGivebackPct):null;
      if(label==='T1'||label==='T2') result.riskSummary.partialBookings++;
    }
    return tranche;
  }

  for(let i=0;i<data.CE.length;i++){
    const timestamp=reference.CE[i].timestamp;
    if(i<14+(rp.enabled?rp.skipOpeningMinutes:0)) continue;
    if(!pos && i>=360){
      events.push({timestamp,type:'ENTRY_CUTOFF'});
      break;
    }
    if(chain&&!pos&&!session.pending){
      const pick=select(chain,reference,baseLevels,spot,i,session);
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
      let plan=protectionPlan(fill,lots);
      let sizing=null,gradeInfo=null,chopInfo=null,splits={t1:0,t2:0,runner:lots};
      session.pending=null;
      session.state='WAITING_FOR_BREAK';
      if(plan.gate.reason||!targets.length||session.executedOrders+2*plan.orders>session.maxDailyOrderCount){
        const type=plan.gate.reason||(!targets.length?'NO_REMAINING_TARGET':'DAILY_ORDER_LIMIT');
        events.push({timestamp,type,message:side+' at '+price(entry)});
        session.consumedBreaks[pending.breakSide]=false;
        continue;
      }
      if(rp.enabled){
        const otherSide=side==='CE'?'PE':'CE';
        const breakDepthPaise=Math.max(0,session.levels[otherSide].lowPaise-data[otherSide][i].high);
        const origTargets=session.levels[side].targetsPaise;
        const reentryTargetIndex=Math.max(0,origTargets.filter(v=>v<=entry).length);
        chopInfo=detectChop({ceRows:data.CE,peRows:data.PE,index:i,chopDecayPct:rp.chopDecayPct});
        gradeInfo=setupQualityGrade({breakDepthPaise,atr:plan.atr,spreadPaise:Math.round(x.spread*100),isChop:chopInfo.isChop,reentryTargetIndex});
        const oneLotPlan=protectionPlan(fill,1);
        sizing=computeLotSize({
          plan:rp,date:x.date,requestedLots:lots,entryPaise:entry,stopPaise:oneLotPlan.gate.stop,
          lotSize,multiplier,estCostPerLotInr:oneLotPlan.costAt(entry),
          realizedNet:result.net,peakRealizedNet,consecutiveLosses,reentryTargetIndex,
          isChop:chopInfo.isChop,grade:gradeInfo.grade,
        });
        if(sizing.blocked){
          result.riskSummary.blockedSetups++;
          if(sizing.reason==='DAILY_LOSS_LOCK') result.riskSummary.dailyLossLocked=true;
          if(sizing.reason==='PROFIT_FLOOR_LOCK') result.riskSummary.profitFloorLocked=true;
          events.push({timestamp,type:sizing.reason,message:`${sizing.reason.replaceAll('_',' ')} blocked ${side} entry at ${price(entry)} (net ₹${result.net.toFixed(2)}, floor ${sizing.breakdown.profitFloorInr!=null?'₹'+sizing.breakdown.profitFloorInr.toFixed(2):'—'}).`});
          break;
        }
        if(chopInfo.isChop) result.riskSummary.chopSkips++;
        plan=protectionPlan(fill,sizing.lots);
        if(session.executedOrders+2*plan.orders>session.maxDailyOrderCount){
          events.push({timestamp,type:'DAILY_ORDER_LIMIT',message:side+' at '+price(entry)});
          session.consumedBreaks[pending.breakSide]=false;
          continue;
        }
        splits=planPartialSplits(sizing.lots,rp.t1BookPct,rp.t2BookPct,rp.partialBooking);
      }
      const {gate,orders,activeLots,activeQty}=plan;
      session.tradesStarted++;
      session.executedOrders+=orders;
      session.reentryEligible=false;
      const shared=trial.position||{...fill,entryTimestamp:timestamp,breakSide:pending.breakSide,
        entryReferencePaise:pending.entryReferencePaise,targetHits:0,maxFavorableExcursionPaise:0,maxAdverseExcursionPaise:0};
      Object.assign(shared,{quantity:activeQty,lots:activeLots,stopPaise:gate.stop});
      pos={...plan,shared,side,entry,targets,index:i,peak:entry,modified:timestamp,ctx:{regime:'normal'},
        splits,t1Booked:false,t2Booked:false,remainingLots:activeLots,remainingQty:activeQty,tranches:[],sizing,grade:gradeInfo,chop:chopInfo};
      const sizingNote=sizing?` · Grade ${gradeInfo.grade} (${gradeInfo.score}) · ${sizing.limitingFactor}${splits.t1||splits.t2?` · Split T1:${splits.t1}/T2:${splits.t2}/Run:${splits.runner}`:' · Single-lot breakeven trail'}`:'';
      events.push({timestamp,type:'ENTRY',message:side+' at '+price(entry)+' · '+activeLots+
        ' lots · stop '+price(gate.stop)+' · planned risk ₹'+gate.risk.toFixed(2)+sizingNote+' · effective targets '+targets.map(price).join(' / ')});
    }
    const {side,entry,targets,shared,ctx,costFor}=pos;
    const b=bars[side],prior=shared.stopPaise,first=i===pos.index;
    const hit=b.low<=prior,final=!hit&&b.high>=targets.at(-1);
    const legacy=first?null:trial.trades[0];
    const reversal=legacy?.exitReason==='PRE_T1_REVERSAL_LEVEL_TOUCHED';
    const q=hit?(first?prior:Math.min(prior,b.open)):final?targets.at(-1):
      reversal?Math.min(b.open,legacy.exitPaise):b.close;
    const remUnits=pos.remainingLots*lotSize*multiplier;
    const netRem=p=>money((p-entry)*remUnits/100-costFor(p,pos.remainingLots));
    const realizedInTrade=()=>money(pos.tranches.reduce((s,tr)=>s+tr.net,0));
    const net=p=>money(realizedInTrade()+netRem(p));
    const evidence=analyze(data[side].slice(0,i+1),tick,entry,x.volume===true,ctx);
    if(!hit&&!reversal) pos.peak=Math.max(pos.peak,final?q:b.high);
    const stage=targets.filter(t=>t<=pos.peak).length;
    if(rp.enabled&&!hit&&!reversal&&stage>=1){
      if(rp.breakevenAfterT1){
        const beCostUnit=Math.ceil((costFor(entry,pos.remainingLots)*100)/Math.max(1,remUnits));
        const beStop=Math.ceil((entry+beCostUnit)/tick)*tick;
        if(beStop>shared.stopPaise && q>beStop){
          shared.stopPaise=beStop;
          events.push({timestamp,type:'BREAKEVEN_LOCK',message:`SL locked to breakeven + charges ${price(beStop)} after T1.`});
        }
      }
      if(pos.splits.t1>0&&!pos.t1Booked&&pos.remainingLots>pos.splits.t1){
        const tr=commitTranche(pos,'T1',pos.splits.t1,targets[0],timestamp,'PARTIAL_T1');
        pos.t1Booked=true;
        events.push({timestamp,type:'PARTIAL_BOOK',message:`Booked T1: ${tr.lots} lot(s) at ${price(tr.price)} · net ₹${tr.net.toFixed(2)} · ${pos.remainingLots} lot(s) remaining.`});
      }
      if(stage>=2&&pos.splits.t2>0&&!pos.t2Booked&&pos.remainingLots>pos.splits.t2){
        const tr=commitTranche(pos,'T2',pos.splits.t2,targets[1],timestamp,'PARTIAL_T2');
        pos.t2Booked=true;
        const t1Floor=Math.floor(targets[0]/tick)*tick;
        if(t1Floor>shared.stopPaise&&q>t1Floor) shared.stopPaise=t1Floor;
        events.push({timestamp,type:'PARTIAL_BOOK',message:`Booked T2: ${tr.lots} lot(s) at ${price(tr.price)} · net ₹${tr.net.toFixed(2)} · ${pos.remainingLots} lot(s) remaining · SL ${price(shared.stopPaise)}.`});
      }
    }
    const liveRemUnits=pos.remainingLots*lotSize*multiplier;
    const remCostAtQ=costFor(q,pos.remainingLots);
    const openNetQ=money((q-entry)*liveRemUnits/100-remCostAtQ);
    const snapshot={profile:profiles.NIFTY,d:1,entry,initial:pos.gate.stop,active:shared.stopPaise,quote:q,
      tick,stage,peakQ:pos.peak,mfe:pos.peak-entry,net:openNetQ,regime:ctx.regime,
      costPerUnit:remCostAtQ*100/Math.max(1,liveRemUnits),scale:100,fresh:true,final,minuteBars:i-pos.index,
      elapsedMs:timestamp-pos.modified,tradeRisk:net(q)<=-tradeCap,
      dailyRisk:money(openNetQ+result.net-priorLoss)<=-dailyCap,sweep:evidence.sweep,evidence};
    const decision=decide(snapshot);
    let {action,reason}=decision;
    if(rp.enabled&&isExpiryDay&&rp.stalledExpiryBars>0&&!stage&&!hit&&!final&&
      (i-pos.index)>=rp.stalledExpiryBars&&evidence.atr>0&&(pos.peak-entry)<0.5*evidence.atr){
      action='EXIT';reason='EXPIRY_STALLED_EXIT';
    }
    if(!hit&&!final&&!snapshot.dailyRisk&&!snapshot.tradeRisk&&legacy){
      action='EXIT';reason=legacy.exitReason;
    } else if(final){action='EXIT';reason='FINAL_TARGET';}
    for(let j=shared.targetHits;j<stage;j++)
      events.push({timestamp,type:'TARGET',message:'Effective T'+(j+1)+' at '+price(targets[j])});
    shared.targetHits=stage;
    // Keep the original target floors alongside the adaptive candidate.
    if(action!=='EXIT'&&stage&&!evidence.sweep&&openNetQ>0){
      const floor=stage===1?entry+(targets[0]-entry)*session.firstTargetProtectPct/100:targets[stage-2];
      const stop=Math.floor(floor/tick)*tick;
      if(q<=stop){action='EXIT';reason='TARGET_TRAIL_CROSSED';}
      else if(stop>=(shared.stopPaise+2*tick)&&stop>(decision.stop||0)){
        action='AMEND';reason='TARGET_TRAIL';decision.stop=stop;
      }
    }
    if(i===data.CE.length-1&&action!=='EXIT'){action='EXIT';reason='END_OF_DATA';}
    if(action==='AMEND'){shared.stopPaise=Math.max(shared.stopPaise,decision.stop);pos.modified=timestamp;}
    mark(netRem(pos.peak));mark(openNetQ);
    events.push({timestamp,type:action,reason,side,quote:q,stop:shared.stopPaise,stage,regime:ctx.regime,
      peak:pos.peak,net:openNetQ,collision:hit&&targets.some(t=>t>pos.peak&&t<=b.high),proposals:decision.proposals,evidence});
    if(action!=='EXIT') continue;
    const finalLabel=pos.tranches.length?'Runner':'Full';
    commitTranche(pos,finalLabel,pos.remainingLots,q,timestamp,reason);
    const totalGross=money(pos.tranches.reduce((s,tr)=>s+tr.gross,0));
    const totalCosts=money(pos.tranches.reduce((s,tr)=>s+tr.costs,0));
    const totalNet=money(pos.tranches.reduce((s,tr)=>s+tr.net,0));
    const totalFees=money(totalCosts-pos.friction);
    trades.push({side,strike:data.contract.strike,selection,lots:pos.activeLots,entry,entryTime:shared.entryTimestamp,initial:pos.gate.stop,risk:pos.gate.risk,targets,
      later:targets[stage]==null?null:data[side].slice(i+1,i+16).some(row=>row.high>=targets[stage])?true:i+15<data.CE.length?false:null,
      stage,stop:shared.stopPaise,exitTime:timestamp,reason,price:q,gross:totalGross,costs:totalCosts,fees:totalFees,net:totalNet,
      ...(rp.enabled?{tranches:pos.tranches,sizing:pos.sizing,grade:pos.grade,chop:pos.chop}:{}),
      capture:pos.peak>entry?money(100*(q-entry)/(pos.peak-entry)):null});
    if(totalNet<0) consecutiveLosses++;
    else if(totalNet>0) consecutiveLosses=0;
    result.orders=session.executedOrders;
    session.consumedBreaks[shared.breakSide]=false;
    session.reentryEligible=true;
    if(totalNet<0) session.cooldownUntilTimestamp=timestamp+session.cooldownBarsAfterLoss*5*minute;
    pos=null;
  }
  if(!trades.length) result.reason=result.bars<16?'ATR_WARMUP_INCOMPLETE':session.pending?'TRIGGER_NOT_FILLED':'NO_ENTRY';
  return result;
}
module.exports={replay};
