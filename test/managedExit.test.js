'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {runBacktest} = require('../src/backtestEngine');
const {brokerDecision,initial} = require('../src/managedExit');
const {validateRiskConfig} = require('../src/riskManager');
const start = Date.UTC(2025,10,20,3,45);
for (const market of ['NIFTY','GOLDM']) {
  const config = {market,exitMode:'managed',lots:1,tickSizePaise:5,highPaise:12000,lowPaise:10000,
    targetsPaise:[12500,13000,13500,14000,14500,15000]};
  const risk = validateRiskConfig(config);
  function replay(last,source='SAHI_LIVE') {
    const ceCandles=[],peCandles=[];
    for (let i=0;i<=22;i++) {
      const ts=start+i*300000;
      ceCandles.push([ts,...(i<21?[11000,11500,10800,11300]:i===21?[11900,12100,11800,12000]:last),100]);
      peCandles.push([ts,...(i<20?[11000,11500,10800,11300]:[8400,8600,8200,8300]),100]);
    }
    return runBacktest({config,ceCandles,peCandles,source,includeRuntime:true});
  }
  test(market+' bounds risk and rejects exhausted budget',()=>{
    const r=initial(risk,[{low:100,high:12000}],12000,risk.quantity);
    assert.ok(r.estimatedRiskInr<=risk.tradeLossCapInr);
    assert.equal(initial(risk,[],12000,risk.quantity,-5000).reason,'INSUFFICIENT_RISK_BUDGET');
  });
  for (const [reason,last] of [['ACTIVE_STOP',[12000,15500,8000,9500]],
      ['FAILED_ENTRY',[12000,12100,11600,11700]],['TARGET_WICK_REJECTION',[12300,13200,12200,12350]]]) {
    test(market+' '+reason+' in replay and monitor',()=>{
      for (const source of ['uploaded','SAHI_LIVE_READ_ONLY']) {
        const run=replay(last,source);
        assert.equal(run.trades[0]?.exitReason,reason,JSON.stringify(run.events.slice(-2)));
      }
    });
  }
  test(market+' live fill sets milestone floor without lowering existing protection',()=>{
    const plan={config,entrySide:'CE',protectedAt:start,fillPricePaise:12200,activeStopPaise:11800,effectiveTargetsPaise:config.targetsPaise};
    const check=()=>brokerDecision(plan,13100,13200,risk.quantity,start+10000);
    assert.equal(check().stop,12500);
    plan.activeStopPaise=12800;
    assert.equal(check().action,'HOLD');
  });
}

test('day book counts closed contracts once and excludes unfilled orders',()=>{
  const {dayLoss}=require('../src/managedExit');
  const fill=(txn_type,average_price,filled_qty)=>({symbol:'NIFTY29DEC25300CE',txn_type,average_price,filled_qty});
  assert.equal(dayLoss([fill('B',13000,65),fill('S',12000,65),fill('S',9000,0)],
    validateRiskConfig({market:'NIFTY',lots:1,estimatedRoundTripCostsInr:20})),670);
});
test('broker uses confirmed post-fill wick and positive bid, ignores pre-fill history',()=>{
  const rows=Array.from({length:21},(_,i)=>({timestamp:start+i*300000,open:11000,high:11500,low:10800,close:11300,volume:100}));
  rows.push({timestamp:start+21*300000,open:12300,high:13200,low:12200,close:12350,volume:100});
  const plan={config:{market:'NIFTY',lots:1},entrySide:'CE',protectedAt:start+20*300000,fillPricePaise:12000,
    activeStopPaise:11000,effectiveTargetsPaise:[12500,13000,13500],latestStrategyHistory:{CE:rows}};
  const check=()=>brokerDecision(plan,12350,12350,65,start+22*300000);
  assert.equal(check().reason,'TARGET_WICK_REJECTION');
  plan.protectedAt=start+21*300000+1;
  assert.equal(check().action,'HOLD');
});
