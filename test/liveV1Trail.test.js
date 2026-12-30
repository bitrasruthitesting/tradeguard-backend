'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {trailStopOnLiveTick} = require('../src/liveExecution');
const orders = require('../src/sahiOrders');
const store = require('../src/mongoStore');

test('NIFTY live uses V1 target steps only and leaves unresolved exits alone', async t => {
  const triggers = [];
  t.mock.method(store, 'saveLivePlan', async () => {});
  t.mock.method(orders, 'modifyOrder', async (id, change) => {
    assert.equal(id, 'stop');
    assert.equal(change.order_type, 'SL-LMT');
    triggers.push(change.trigger_price);
  });
  t.mock.method(orders, 'orders', async () => ({orders:[
    {order_id:'stop',status:'Open',trigger_price:triggers.at(-1)}
  ]}));
  const plan = {state:'POSITION_PROTECTED', market:'NIFTY', contract:{CE:{id:123}}, entrySide:'CE',
    stopOrderId:'stop', activeStopPaise:9000, fillPricePaise:10000, trailDistancePaise:5,
    effectiveTargetsPaise:[12015,14000,16000,18000,20000,22000,24000],config:{tickSizePaise:5}};
  async function tick(price) {
    plan.lastStopModifyAt=0;
    await trailStopOnLiveTick(plan,{instrument_id:123,last_trade_price:price});
  }
  await tick(12010);
  assert.deepEqual(triggers,[]);
  await tick(12015);
  await tick(14000);
  await tick(13000);
  await tick(22100);
  assert.deepEqual(triggers,[10500,12015,20000]);
  plan.state='BROKER_RECONCILIATION_REQUIRED';
  plan.activeStopPaise=9000;
  await tick(23000);
  assert.equal(triggers.length,3);
});
test('only an idle plan can report nothing to sync without a conflict', () => {
  const {noPositionSyncResult} = require('../src/liveExecution');
  const symbol = 'NIFTY05JAN27C25400';
  const plan = {market:'NIFTY',state:'MONITORING',contract:{CE:{symbol},PE:{symbol:'NIFTY05JAN27P25400'}}};
  const check = (changes={}, orders=[], positions=[]) => noPositionSyncResult({...plan,...changes},{orders,positions});
  assert.equal(check().synced,false);
  assert.equal(check({},[],[{symbol,net_qty:0}]).code,'SAHI_NO_OPEN_POSITION');
  assert.throws(()=>check({stopOrderId:'123'}),{status:409,code:'SAHI_TRACKED_POSITION_MISSING'});
  assert.throws(()=>check({state:'TARGET_RECONCILE_REQUIRED'}),{status:409});
  assert.throws(()=>check({},[{symbol,status:'Open',order_id:'123'}]),{status:409,code:'SAHI_POSITION_MISSING_WITH_ORDERS'});
  assert.throws(()=>check({},[],[{symbol:'NIFTY05JAN27C25500',net_qty:65}]),{status:409,code:'SAHI_POSITION_MISMATCH'});
});
test('NIFTY re-entry scans a leg reversal on the invalidation bar and rearms both sides', () => {
  const engine = require('../src/strategyEngine');
  const session = engine.createSession({market:'NIFTY',candleSize:'5m',lots:1,lotSize:65,tickSizePaise:5,
    highPaise:18293,lowPaise:12542,targetsPaise:[21100,24000,26900,29700,32600,36000],
    estimatedRoundTripCostsInr:20,slippagePaisePerUnit:0});
  session.reentryEligible=true;
  const start = Date.parse('2026-12-30T09:40:00+05:30');
  const step = (slot,side,high=11400) => {
    const ts=start+slot*300000;
    const broken=[ts,11000,high,10600,10860,100];
    const other=[ts,20900,21000,20500,20735,100];
    engine.advance(session,side==='CE'?{CE:broken,PE:other}:{CE:other,PE:broken});
  };
  step(0,'PE');
  assert.equal(session.pending.entrySide,'CE');
  step(12,'CE');
  assert.equal(session.pending.entrySide,'PE');
  assert.equal(session.pending.waitingForHighRetest,true);
  assert.deepEqual(session.events.slice(-2).map(e=>e.type),['SIGNAL_INVALIDATED','REENTRY_SIGNAL']);
  assert.equal(session.events.at(-1).timestamp,start+3600000);
  step(13,'PE',11542);
  assert.equal(session.pending,null);
  step(14,'PE');
  assert.equal(session.pending.entrySide,'CE');
});
test('a deferred re-entry releases only the unsent reservation, never an uncertain broker write', async t => {
  const {submitEntry} = require('../src/liveExecution');
  const plan = {enabled:false, market:'NIFTY', date:'2026-12-30',dynamicExpiry:'2027-01-05',
    contract:{PE:{id:2,symbol:'PE'},CE:{id:1,symbol:'CE'}}, config:{tickSizePaise:5,highPaise:18293},
    lastSignalKey:'previous',entrySide:'CE',breakSide:'PE'};
  const signal={timestamp:1,type:'ENTRY_ORDER_READY',entrySide:'PE',breakSide:'CE',
    isReentry:true,quantity:65,triggerPaise:21100,stopPaise:12500};
  const quotes={data:{2:{last_trade_price:20735},1:{last_trade_price:10860}}};
  t.mock.method(store,'saveLivePlan',async()=>{});
  const broker=t.mock.method(orders,'placeOrder',async()=>{throw Error('timeout');});
  await submitEntry(plan,signal,quotes);
  assert.equal(broker.mock.callCount(),0);
  assert.equal(plan.lastSignalKey,'previous');
  assert.equal(plan.entrySide,'CE');
  assert.equal(plan.state,'MONITORING');
  // Simulate the fixed-strike submission branch with an unknown broker outcome.
  plan.dynamicExpiry=null;
  await assert.rejects(submitEntry(plan,signal,quotes),/timeout/);
  assert.equal(broker.mock.callCount(),1);
  assert.equal(plan.state,'ENTRY_SUBMISSION_PENDING');
  assert.equal(plan.lastSignalKey,'ENTRY_ORDER_READY:1:CE:PE');
});
test('poll diagnostics distinguish replay gates from actual broker orders without changing state',()=>{
  const {reentryCheck}=require('../src/liveExecution');
  const now=Date.parse('2026-12-30T11:18:00+05:30');
  const plan=Object.freeze({state:'MONITORING'});
  const session=Object.freeze({reentryEligible:true,executedOrders:2,maxDailyOrderCount:30,tradesStarted:1,maxTradesPerDay:10,cooldownUntilTimestamp:0});
  const read=(changes={},state={})=>reentryCheck({...plan,...state},{...session,...changes},null,now,true);
  assert.match(read(),/Scanning/);
  assert.match(read({cooldownUntilTimestamp:now+60000}),/LOSS_COOLDOWN/);
  assert.match(read({maxTradesPerDay:1}),/ENTRY_LIMIT/);
  assert.match(read({position:{}}),/replay has an open trade/);
  assert.match(read({pending:{waitingForHighRetest:true}}),/retest/);
  assert.match(read({},{entryOrderId:'123'}),/Broker entry ID 123/);
  assert.match(read({},{state:'STRIKE_WAIT',message:'Missing Greeks'}),/Missing Greeks/);
});
test('ready PE re-entry stages at the next V1 level without waiting for a touch',()=>{
  const strategy=require('../src/strategyEngine');
  const {intrabarReentryReady}=require('../src/liveExecution');
  const session=strategy.createSession({market:'NIFTY',candleSize:'5m',lots:1,lotSize:65,tickSizePaise:5,
    highPaise:18293,lowPaise:12542,targetsPaise:[21100,24000,26900,29700,32600,36000],
    estimatedRoundTripCostsInr:20,slippagePaisePerUnit:0});
  session.reentryEligible=true;
  const timestamp=Date.parse('2026-12-30T11:50:00+05:30');
  const CE={timestamp,open:11200,high:11400,low:11000,close:11370,volume:100};
  const PE={timestamp,open:18600,high:19600,low:18500,close:19470,volume:100};
  const run=(ce,pe)=>intrabarReentryReady({session},{CE:ce,PE:pe});
  const signal=run(CE,PE);
  assert.equal(signal.entrySide,'PE');
  assert.equal(signal.triggerPaise,21100);
  assert.equal(signal.limitPaise,21150);
  assert.equal(run(CE,{...PE,open:18000,high:18100,low:17500,close:17900}).triggerPaise,18295);
  assert.equal(run({...CE,high:12175},PE),null);
  assert.equal(run(CE,{...PE,open:20100,high:20200}),null);
  assert.equal(session.pending,null);
});

test('SAHI frame decoder skips length prefixes and rejects truncated tick data',()=>{
  const {decodeServerFrame}=require('../src/sahiLiveStreams');
  assert.equal(decodeServerFrame([10,1,9]),null);
  assert.deepEqual(decodeServerFrame([18,7,8,7,18,1,9,32,55]),{instrument_id:7,last_trade_price:55});
  assert.deepEqual(decodeServerFrame([10,128,1,...Array(128).fill(9),18,4,8,7,32,55]),{instrument_id:7,last_trade_price:55});
  assert.throws(()=>decodeServerFrame([18,5,8,7,32,55]),/Truncated/);
});
test('missing current candles use continuous per-contract ticks without inventing a wick or volume',t=>{
  const {observeTick,formingCandle}=require('../src/sahiLiveStreams');
  const {partialCandle}=require('../src/liveExecution');
  const slot=Date.parse('2026-12-30T12:05:00+05:30');
  t.mock.method(Date,'now',()=>slot+4000);
  const tick=(id,offset,price)=>observeTick({instrument_id:id,last_trade_time:slot+offset,receivedAt:slot+offset,last_trade_price:price});
  tick(1,-1000,11700);
  tick(1,100,11400);
  tick(1,1000,11960);
  tick(1,2000,11200);
  tick(1,3000,11400);
  tick(2,3000,19385);
  const bar=partialCandle({},null,slot,1);
  assert.deepEqual([bar.open,bar.high,bar.low,bar.close,bar.volume],[11400,11960,11200,11400,0]);
  assert.equal(partialCandle({},null,slot,2),null);
  assert.equal(formingCandle(1,slot,slot+14000),null);
  const raw={candles:[[slot,11400,12000,11100,11300,90]]};
  assert.equal(partialCandle(raw,null,slot,1).high,12000);
  assert.equal(partialCandle(raw,null,slot,1).volume,90);
  tick(1,17000,11000);
  assert.equal(formingCandle(1,slot,slot+17000),null);
});
test('manual sync reads the tracked entry without overwriting executor state',async t=>{
  const {syncPlan}=require('../src/liveExecution');
  const plan=Object.freeze({market:'NIFTY',entryOrderId:'123',state:'ENTRY_ORDER_PENDING'});
  const book=[{order_id:'123',status:'Open',filled_qty:0,qty:65}];
  t.mock.method(orders,'orders',async()=>({orders:book}));
  const result=await syncPlan(plan,'NIFTY');
  assert.equal(result.state,'ENTRY_ORDER_PENDING');
  assert.match(result.message,/OPEN .*0\/65 filled/);
  book.length=0;
  await assert.rejects(syncPlan(plan,'NIFTY'),{code:'SAHI_TRACKED_ENTRY_MISSING'});
});
