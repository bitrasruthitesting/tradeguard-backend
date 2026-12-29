'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {entryGate,decide,profiles,executable} = require('../src/exitEngines');
const {indicators,rejection,pivots} = require('../src/exitEvidence');
const {runBacktest} = require('../src/backtestEngine');

const base = {d:1,profile:profiles.NIFTY,entry:20000,initial:19000,active:19500,quote:23800,peakQ:25000,
  mfe:5000,stage:2,fresh:true,net:2400,costPerUnit:30,tick:5,scale:100,regime:'strong',elapsedMs:5000,
  evidence:{available:true,atr:600,support:23200,regime:'strong'}};

test('mandatory stop wins against sweep, target and profit, stale marks hold',()=>{
  const s = {...base,sweep:true,final:true,quote:18900};
  assert.equal(decide(s).reason,'HARD_STOP');
  assert.equal(decide({...s,quote:19400}).reason,'ACTIVE_STOP');
  assert.equal(decide({...s,fresh:false}).reason,'STALE_RECONCILE');
  assert.equal(decide({...s,dailyRisk:true}).reason,'DAILY_RISK');
  assert.equal(decide({...base,sweep:true}).action,'HOLD');
});
test('confirmed reversal books positive net only, healthy trend allows a retest',()=>{
  assert.equal(decide({...base,active:23050}).action,'HOLD');
  const s = {...base,evidence:{...base.evidence,reversal:true,broken:true}};
  assert.equal(decide(s).reason,'PROFIT_STRUCTURE');
  assert.equal(decide({...s,net:-1}).reason,'FAILED_ENTRY');
  assert.equal(decide({...s,final:true}).reason,'FINAL_TARGET');
});
test('exhaustion groups and cost-aware directional amendments',()=>{
  const evidence = {...base.evidence,failed:true,repeated:true,momentum:true,expansion:true,context:true,displacement:true};
  const s = {...base,quote:22500,regime:'weak',evidence};
  assert.equal(decide({...s,evidence:{...evidence,reversal:true,broken:false}}).proposals.booking.score,100);
  assert.equal(decide(base).stop,23050);
  assert.equal(decide({...base,d:-1,entry:100000,active:98000,initial:99000,peakQ:-95000,quote:96500,
    evidence:{...base.evidence,support:95800}}).stop,96800);
  assert.equal(decide({...base,active:23500}).action,'HOLD');
  assert.equal(decide({...base,quote:23000}).reason,'NEW_TRAIL_CROSSED');
});
test('entry risk rounds outward, accounts for costs, fails closed',()=>{
  const gate = {entry:20000,structure:19000,tick:5,quantity:65,market:'NIFTY',atr:400,multiplier:1,costs:10,tradeCap:725,dailyCap:900,realized:0};
  assert.deepEqual(entryGate(gate),{reason:null,stop:18900,risk:725});
  assert.equal(entryGate({...gate,tradeCap:724}).reason,'RISK_CAP');
  assert.equal(entryGate({...gate,realized:-900}).reason,'DAILY_LOCK');
  assert.ok(entryGate({...gate,structure:null}).reason);
  const quote = {connected:true,bid:100,ask:105,timestamp:1000};
  assert.equal(executable(quote,4001,'NIFTY',1),null);
  assert.equal(executable(quote,4001,'GOLDM',-1),105);
});
test('confirmed pivots, rejection geometry, warm up',()=>{
  const bars = [1,2,3,2,1].map(high=>({high,low:1,close:1}));
  assert.deepEqual(pivots(bars.slice(0,4),'high'),[]);
  assert.deepEqual(pivots(bars,'high'),[2]);
  assert.equal(rejection({open:15,high:20,low:10,close:14},10,1,true),true);
  assert.equal(rejection({open:15,high:20,low:10,close:14},null,1,true),false);
  assert.equal(indicators(Array(15).fill(bars[0])).at(-1).rsi,50);
});
test('paired replay isolates comparison, skips pre-fill history and runtime',()=>{
  const config = {market:'NIFTY',candleSize:'5m',lots:1,tickSizePaise:5,highPaise:12000,lowPaise:10000,
    targetsPaise:[12500,13000,13500,14000,14500,15000]};
  const ceCandles=[],peCandles=[];
  for(let i=0;i<30;i++){
    const ts = Date.UTC(2025,10,20,3,45)+i*300000;
    ceCandles.push([ts,...(i<21?[11000,11500,10800,11300]:i===21?[11900,12100,11800,12000]:[12000,12300,9400,9500]),100]);
    peCandles.push([ts,...(i<20?[11000,11500,10800,11300]:[8400,8600,8200,8300]),100]);
  }
  const input={config,ceCandles,peCandles};
  const enabled={...input,exitShadow:{enabled:true,confirmed:true,tick:5,units:65,tradeCap:3000,dailyCap:5000}};
  const {exitShadow,...original}=runBacktest(enabled);
  assert.deepEqual(original,runBacktest(input));
  assert.equal(exitShadow.rows.length,4,JSON.stringify([exitShadow,original.events.slice(-3)]));
  assert.equal(exitShadow.rows[3].reason,'HARD_STOP');
  assert.equal(runBacktest({...enabled,includeRuntime:true}).exitShadow,undefined);
  const variants = overrides => runBacktest({...enabled,exitShadow:{...enabled.exitShadow,...overrides}}).exitShadow;
  assert.equal(variants({tradeCap:1}).reason,'RISK_CAP');
  assert.equal(variants({confirmed:false}).reason,'VERIFY_CONTRACT_AND_COSTS');
  assert.equal(variants({dailyCap:0}).reason,'CHECK_CAPS');
  const locked = runBacktest({...enabled,config:{...config,dailyLossSoFarInr:5000}});
  assert.equal(locked.exitShadow.reason,'DAILY_LOCK');
  const collision = ceCandles.slice();
  collision[22]=[ceCandles[22][0],12000,15500,9400,9500,100];
  const result = runBacktest({...enabled,ceCandles:collision}).exitShadow.rows.at(-1);
  assert.equal(result.latest.ambiguous,true);
  assert.equal(result.reason,'HARD_STOP');
  const missing = runBacktest({...enabled,ceCandles:ceCandles.filter((_,i)=>i!==22)});
  assert.equal(missing.exitShadow.reason,'CANDLE_GAP');
  const gold = runBacktest({...enabled,config:{...config,market:'GOLDM'},
    exitShadow:{...enabled.exitShadow,units:100,tradeCap:1000}}).exitShadow;
  assert.equal(gold.reason,'RISK_CAP');
  const pe = runBacktest({...enabled,ceCandles:peCandles,peCandles:ceCandles}).exitShadow;
  assert.equal(pe.side,'PE');
  assert.equal(pe.underlyingDirection,-1);
  assert.equal(pe.premiumDirection,1);
  assert.equal(pe.rows.at(-1).net,exitShadow.rows.at(-1).net);
});
