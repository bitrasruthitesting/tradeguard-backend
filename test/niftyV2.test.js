'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {replay}=require('../src/niftyV2/replay');
const {decide,profiles,executable}=require('../src/niftyV2/engines');
const {indicators,pivots}=require('../src/niftyV2/evidence');
const {aggregate}=require('../src/niftyV2/context');
function fixture() {
  const pair={expiry:'2025-11-25',strike:25000};
  const leg=optionType=>({...pair,underlying:'NIFTY',optionType,lotSize:75,tickSizePaise:5,priceMultiplier:1});
  const x={market:'NIFTY',date:'2025-11-20',contract:{...pair,CE:leg('CE'),PE:leg('PE')},
    highPaise:12000,lowPaise:10000,targetsPaise:[12500,13000,13500,14000,14500,15000,15500],
    fees:20,spread:.1,slippage:.05,tradeCap:3000,dailyCap:5000,priorLoss:0,volume:true,ceCandles:[],peCandles:[]};
  for(let i=0;i<80;i++){
    const ts=Date.UTC(2025,10,20,3,45)+i*60000;
    const open=12000+Math.max(0,i-21)*75;
    x.ceCandles.push([ts,...(i<21?[11700,11900,11600,11800]:[open,open+100,open-50,open+75]),100]);
    x.peCandles.push([ts,...(i<20?[11000,11500,10800,11300]:[8400,8600,8200,8300]),100]);
  }
  return x;
}
test('one coordinated position with all three checks, target floors and fees once',()=>{
  const x=fixture(),a=replay(x);
  assert.equal(a.variants,undefined);
  assert.equal(a.trades.length,1);
  const t=a.trades[0];
  assert.equal(t.entry,12000);assert.equal(t.reason,'FINAL_TARGET');
  assert.equal(a.net,2590);assert.equal(a.costs,35);assert.equal(a.orders,2);
  const checks=a.events.filter(e=>e.proposals);
  assert.equal(checks.length,(t.exitTime-t.entryTime)/60000+1);
  assert.ok(checks.every((e,i)=>e.proposals.protection&&e.proposals.trail&&e.proposals.booking&&(!i||e.stop>=checks[i-1].stop)));
  assert.ok(t.stop>t.entry);
  assert.deepEqual(replay(x),a);
  const put=replay({...x,ceCandles:x.peCandles,peCandles:x.ceCandles});
  assert.equal(put.trades[0].side,'PE');assert.equal(put.net,a.net);
});
test('risk limits and invalid inputs',()=>{
  const x=fixture();
  for(const [values,type] of [[{spread:2},'WIDE_SPREAD']]){
    const r=replay({...x,...values});
    assert.equal(r.orders,0);assert.ok(r.events.some(e=>e.type===type));
  }
  assert.throws(()=>replay({...x,market:'GOLDM'}));
  assert.throws(()=>replay({...x,tradeCap:0}));
  assert.throws(()=>replay({...x,fees:undefined}));
});
test('stop before target on ambiguous bar, then re-entry after loss cooldown',()=>{
  const x=fixture(); x.ceCandles[22]=[x.ceCandles[22][0],10800,15900,10700,11800,400];
  for(let i=23;i<40;i++)x.ceCandles[i]=[x.ceCandles[i][0],11700,11900,11600,11800,100];
  x.ceCandles[40]=[x.ceCandles[40][0],11900,12100,11800,12050,100];
  const a=replay(x);
  assert.equal(a.trades[0].price,10800);assert.ok(a.events.some(e=>e.collision));
  assert.equal(a.trades[0].stage,0);
  assert.equal(a.trades[1].entryTime,x.ceCandles[40][0]);
  assert.equal(a.orders,4);
});
test('no forming, missing, duplicate or future bars accepted',()=>{
  const x=fixture(); x.peCandles.splice(5,1);
  assert.throws(()=>replay(x));
  const y=fixture(); y.ceCandles[3]=y.ceCandles[2];
  assert.throws(()=>replay(y));
  const z=fixture(); z.ceCandles[5].complete=false;
  assert.throws(()=>replay(z));
});
test('closed buckets, pivot confirmation and ADX warmup',()=>{
  const rows=Array.from({length:100},(_,i)=>({timestamp:i*60000,high:100+i,low:90+i,close:95+i,open:94+i,volume:10}));
  assert.equal(aggregate(rows,15).length,6);
  const series=indicators(rows);assert.equal(series[98].adx,null);assert.equal(series[99].adx,100);
  const r=[1,2,3,2,1].map(high=>({high}));assert.deepEqual(pivots(r.slice(0,-1),'high'),[]);assert.deepEqual(pivots(r,'high'),[2]);
});
test('stop priority, structural exhaustion, sweep freeze and stale quote',()=>{
  const s={profile:profiles.NIFTY,entry:12000,initial:11000,active:12100,peakQ:14000,quote:13200,
    net:800,mfe:2000,tick:5,stage:2,scale:100,d:1,fresh:true,elapsedMs:5000,regime:'normal',costPerUnit:7,
    evidence:{available:true,atr:200,support:13000,reversal:true}};
  assert.equal(decide(s).reason,'PROFIT_STRUCTURE');
  assert.equal(decide({...s,quote:11900,sweep:true}).reason,'ACTIVE_STOP');
  assert.equal(decide({...s,sweep:true,evidence:{available:true,atr:200,support:13000}}).action,'HOLD');
  assert.equal(decide({...s,net:-1}).reason,'FAILED_ENTRY');
  assert.equal(executable({bid:100,ask:105,timestamp:0,connected:true},4000,'NIFTY',1),null);
});

test('requested lots stay fixed above both budgets and automatic costs scale',()=>{
  const x=fixture(),single=replay(x).trades[0],multi=replay({...x,lots:3}).trades[0];
  assert.equal(multi.costs,65);assert.equal(multi.gross,single.gross*3);
  assert.equal(replay({...x,lots:3,tradeCap:single.risk}).trades[0].lots,3);
  assert.equal(replay({...x,lots:3,priorLoss:5000-single.risk}).trades[0].lots,3);
  const auto=replay({...x,automaticCosts:true,lots:10}).trades[0];
  assert.ok(auto.lots===10&&auto.risk>3000&&auto.fees>20);
  assert.equal(Math.round((auto.costs-auto.fees)*100),auto.lots*75*15);
  for(const lots of [0,-1,1.5,null,'2',Number.MAX_SAFE_INTEGER])
    assert.throws(()=>replay({...x,lots}),/Lots/);
});
test('target wick exits once and confirmed re-entry cannot fill retrospectively',()=>{
  const x=fixture();
  const bar=(i,...v)=>x.ceCandles[i]=[x.ceCandles[i][0],...v];
  bar(22,12100,12800,12050,12200,100);
  bar(23,12200,12400,12190,12390,100);
  bar(24,12390,12530,12380,12520,300);
  bar(25,12500,12600,12480,12570,100);
  const r=replay(x);
  assert.equal(r.trades[0].reason,'TARGET_WICK_REJECTION');
  assert.equal(r.trades[1].entryTime,x.ceCandles[25][0]);
  assert.equal(r.trades[1].targets[0],13000);
});

test('actual losses trigger exits after entry, including when daily budget is exhausted',()=>{
  const x=fixture();
  x.ceCandles[22]=[x.ceCandles[22][0],12075,12100,11550,11575,100];
  for(const [settings,reason] of [[{lots:10},'TRADE_RISK'],[{lots:1,priorLoss:5000},'DAILY_RISK']]){
    const r=replay({...x,...settings});
    assert.equal(r.trades[0].lots,settings.lots);
    assert.equal(r.trades[0].entryTime,x.ceCandles[21][0]);
    assert.equal(r.trades[0].exitTime,x.ceCandles[22][0]);
    assert.equal(r.trades[0].reason,reason);
    assert.ok(!r.events.some(e=>['RISK_CAP','DAILY_LOCK'].includes(e.type)));
  }
});

function dynamicFixture(){
  const x=fixture();
  x.dynamic=true;
  x.spotCandles=x.ceCandles.map(([t],i)=>{
    const p=2500000+(i%5)*100;
    return [t,p,p,p,p,0];
  });
  x.alternatives=[-2,-1,1,2].map(offset=>{
    const strike=x.contract.strike+50*offset;
    const contract=structuredClone(x.contract);
    for(const part of [contract,contract.CE,contract.PE])part.strike=strike;
    const scale=(rows,d)=>rows.map(([t,...v],i)=>[t,...v.slice(0,4).map(p=>Math.round(p*(1+d*offset/10))),
      Math.abs(offset)===1&&i===20?600:100]);
    return {contract,ceCandles:scale(x.ceCandles,-1),peCandles:scale(x.peCandles,1)};
  });
  return x;
}
test('dynamic CE and PE select opposite strike directions, scale levels and return one result',()=>{
  for(const put of [false,true]){
    const x=dynamicFixture();
    if(put)for(const pair of [x,...x.alternatives])[pair.ceCandles,pair.peCandles]=[pair.peCandles,pair.ceCandles];
    const a=replay(x),t=a.trades[0];
    assert.equal(t.strike,put?25050:24950);
    assert.equal(t.side,put?'PE':'CE');
    assert.equal(t.selection.label,'1 ITM');
    assert.equal(t.selection.candidates,undefined);
    assert.equal(t.entry,put?10800:13200);
    assert.equal(a.dynamic,true);
    assert.equal(a.comparison,undefined);
    assert.equal(replay({...x,dynamic:false}).dynamic,false);
  }
});
test('future prices and volume cannot change the chosen strike or ladder',()=>{
  const x=dynamicFixture(),s=replay(x).trades[0].selection;
  for(const p of x.alternatives)for(const row of p.ceCandles.slice(21))row[5]=50000;
  for(const row of x.spotCandles.slice(21))row.fill(2505000,1,5);
  assert.deepEqual(replay(x).trades[0].selection,s);
  x.alternatives[0].peCandles.pop();
  assert.throws(()=>replay(x),/same completed minutes/);
});
test('a new setup can select another strike after the previous position closes',()=>{
  const x=dynamicFixture();
  for(const pair of [x,...x.alternatives]){
    const factor=1-(pair.contract.strike-25000)/500;
    function bar(i,prices,volume=100){
      pair.ceCandles[i]=[x.spotCandles[i][0],...prices.map(p=>Math.round(p*factor)),volume];
    }
    bar(22,[10800,11000,10700,10800]);
    for(let i=23;i<40;i++)bar(i,[11700,11900,11600,11800],i===32&&factor===1.2?800:100);
    bar(40,[11900,12100,11800,12050]);
  }
  const r=replay(x);
  assert.deepEqual(r.trades.slice(0,2).map(t=>t.strike),[24950,24900]);
  assert.equal(r.trades[1].entryTime,x.spotCandles[40][0]);
});

test('V2 riskPlan splits lots properly for 1, 2, 3 and 4+ lots',()=>{
  const {planPartialSplits}=require('../src/niftyV2/riskPlan');
  assert.deepEqual(planPartialSplits(1),{t1:0,t2:0,runner:1});
  assert.deepEqual(planPartialSplits(2),{t1:1,t2:0,runner:1});
  assert.deepEqual(planPartialSplits(3),{t1:1,t2:1,runner:1});
  assert.deepEqual(planPartialSplits(12,35,35),{t1:4,t2:4,runner:4});
  for(const n of [1,2,3,4,5,8,10,12,15]){
    const s=planPartialSplits(n,35,35);
    assert.equal(s.t1+s.t2+s.runner,n);
  }
});

test('V2 riskPlan enforces weekday caps, risk budget, pyramiding, loss step-down and locks',()=>{
  const {normalizeRiskPlan,computeLotSize,detectChop}=require('../src/niftyV2/riskPlan');
  const plan=normalizeRiskPlan({enabled:true,capitalInr:500000,maxRiskPerTradePct:2,maxDailyLossPct:4,maxLots:15});
  const base={plan,entryPaise:20000,stopPaise:19000,lotSize:65,multiplier:1,estCostPerLotInr:50,grade:'A'};
  // Wed (2026-12-30) caps to 1 lot even with large risk budget.
  assert.equal(computeLotSize({...base,date:'2026-12-30'}).lots,1);
  // Tue (2026-12-29) allows up to riskLots / 15.
  const tue=computeLotSize({...base,date:'2026-12-29'});
  assert.equal(tue.lots,14);
  // Late re-entry (T4) pyramids down to 40%.
  assert.ok(computeLotSize({...base,date:'2026-12-29',reentryTargetIndex:4}).lots<tue.lots);
  // 1 loss steps down by 50%.
  assert.equal(computeLotSize({...base,date:'2026-12-29',consecutiveLosses:1}).lots,7);
  // Daily loss lock blocks completely.
  assert.equal(computeLotSize({...base,date:'2026-12-29',realizedNet:-20000}).reason,'DAILY_LOSS_LOCK');
  // Profit floor lock blocks when realized drops to 70% of peak (>= 1R).
  assert.equal(computeLotSize({...base,date:'2026-12-29',peakRealizedNet:20000,realizedNet:13000}).reason,'PROFIT_FLOOR_LOCK');
  // Chop detection triggers on >=5% straddle decay over 30 bars.
  const ce=Array.from({length:35},(_,i)=>({close:i<5?10000:9000}));
  const pe=Array.from({length:35},(_,i)=>({close:i<5?10000:9000}));
  assert.equal(detectChop({ceRows:ce,peRows:pe,index:34,chopDecayPct:5}).isChop,true);
});

test('V2 replay executes partial booking tranches, Wednesday single-lot mode and comparison',()=>{
  const x=fixture();
  // Test Tuesday (2025-11-25) with enough budget for multi-lot partial booking.
  const tue=new Date(Date.parse('2025-11-25T09:15:00+05:30'));
  const tx={...x,date:'2025-11-25',lots:10,
    ceCandles:x.ceCandles.map((r,i)=>[tue.getTime()+i*60000,...r.slice(1)]),
    peCandles:x.peCandles.map((r,i)=>[tue.getTime()+i*60000,...r.slice(1)]),
    compareBaseline:true,
    riskPlan:{enabled:true,autoSize:false,capitalInr:1000000,maxRiskPerTradePct:5,maxDailyLossPct:10,
      maxLots:15,partialBooking:true,t1BookPct:35,t2BookPct:35,breakevenAfterT1:true,
      profitFloorEnabled:true,chopFilter:false,lossStepDown:false,pyramidLateReentry:false}};
  const res=replay(tx);
  assert.ok(res.comparison);
  assert.ok(res.riskSummary);
  assert.equal(res.trades[0].lots,10);
  assert.equal(res.trades[0].tranches.length,3);
  assert.deepEqual(res.trades[0].tranches.map(t=>t.label),['T1','T2','Runner']);
  assert.equal(res.trades[0].tranches.reduce((s,t)=>s+t.lots,0),10);
  const sumTranches=Math.round(res.trades[0].tranches.reduce((s,t)=>s+t.net,0)*100)/100;
  assert.equal(res.trades[0].net,sumTranches);
  assert.equal(res.net,sumTranches);
  // Test Wednesday (2025-11-19) auto-size caps to 1 lot (no partial split, single Full tranche).
  const wed=Date.parse('2025-11-19T09:15:00+05:30');
  const wx={...x,date:'2025-11-19',lots:10,
    ceCandles:x.ceCandles.map((r,i)=>[wed+i*60000,...r.slice(1)]),
    peCandles:x.peCandles.map((r,i)=>[wed+i*60000,...r.slice(1)]),
    riskPlan:{enabled:true,autoSize:true,capitalInr:500000,maxRiskPerTradePct:5,maxDailyLossPct:10,maxLots:15,chopFilter:false}};
  const wr=replay(wx);
  assert.equal(wr.trades[0].lots,1);
  assert.equal(wr.trades[0].tranches.length,1);
  assert.equal(wr.trades[0].tranches[0].label,'Full');
});
