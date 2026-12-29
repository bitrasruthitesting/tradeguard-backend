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
test('same entry for four variants, lot from master, costs once, full final exit',()=>{
  const x=fixture(), a=replay(x);
  assert.equal(a.entry,12000);assert.equal(a.quantity,75);assert.equal(a.costs,35);
  assert.equal(a.variants.length,4);
  for(const v of a.variants.slice(1)){
    assert.equal(v.exit.reason,'FINAL_TARGET');
    assert.equal(v.exit.net,2590);
    assert.ok(v.events.every((e,i)=>!i||e.stop>=v.events[i-1].stop));
  }
  assert.ok(a.variants[2].active>12000);
  assert.equal(a.variants[1].active,a.gate.stop);
  assert.deepEqual(replay(x),a);
  const put=replay({...x,ceCandles:x.peCandles,peCandles:x.ceCandles});
  assert.equal(put.side,'PE');assert.deepEqual(put.variants,a.variants);
});
test('risk gate, daily loss, costs, wide spread and invalid markets',()=>{
  const x=fixture();
  for(const [values,expected] of [[{tradeCap:1},'RISK_CAP'],[{priorLoss:5000},'DAILY_LOCK'],[{spread:2},'WIDE_SPREAD']]){
    const r=replay({...x,...values});
    assert.ok(r.variants[0].exit);
    for(const v of r.variants.slice(1))assert.equal(v.blocked,expected);
  }
  assert.throws(()=>replay({...x,market:'GOLDM'}));
  assert.throws(()=>replay({...x,tradeCap:0}));
  assert.throws(()=>replay({...x,fees:undefined}));
});
test('gap and simultaneous target/stop use adverse opening price',()=>{
  const x=fixture(); x.ceCandles[22]=[x.ceCandles[22][0],10800,15900,10700,11800,400];
  const v=replay(x).variants[3];
  assert.equal(v.exit.price,10800);assert.ok(v.events.at(-1).collision);
  assert.equal(v.stage,0);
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

test('lots scale all four results and planned risk, with fixed fees charged once',()=>{
  const x=fixture(),single=replay(x),multi=replay({...x,lots:3});
  assert.equal(multi.quantity,225);
  assert.equal(multi.costs,65);
  assert.equal(multi.gate.risk,3*(single.gate.risk-20)+20);
  multi.variants.forEach((v,i)=>{
    assert.equal(v.exit.gross,single.variants[i].exit.gross*3);
    assert.equal(v.exit.net,v.exit.gross-65);
  });
  const capped=replay({...x,lots:3,tradeCap:single.gate.risk});
  assert.ok(capped.variants.slice(1).every(v=>v.blocked==='RISK_CAP'));
  for(const lots of [0,-1,1.5,null,'2',Number.MAX_SAFE_INTEGER])
    assert.throws(()=>replay({...x,lots}),/Lots/);
});

test('automatic risk, fees, spread and slippage require no manual inputs',()=>{
  const x=fixture();
  for(const key of ['fees','slippage','spread','tradeCap','dailyCap','priorLoss','volume'])delete x[key];
  const a=replay({...x,automaticCosts:true,lots:3});
  const exit=a.variants[3].exit;
  assert.equal(Math.round((exit.costs-exit.fees)*100),3375);
  assert.equal(exit.net,Math.round((exit.gross-exit.costs)*100)/100);
  assert.ok(exit.fees>20 && exit.costs>a.costs);
  assert.equal(replay({...x,automaticCosts:true,lots:10}).gate.reason,'RISK_CAP');
});
