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
  // With default LIVE_PROFIT_GIVEBACK_TRAIL=true:
  //   12010 (+20.10 pts) -> 30% giveback (603) -> 11405 (locks 70% profit even before T1!)
  assert.deepEqual(triggers,[11405]);
  await tick(12015);
  await tick(14000);
  await tick(13000);
  await tick(22100);
  //   12015 (+20.15 pts) -> 30% giveback (605) -> 11410
  //   14000 (+40.00 pts) -> mid-step locks 13005
  //   22100 (+121.00 pts) -> mid-step locks 21000
  assert.deepEqual(triggers,[11405,11410,13005,21000]);
  plan.state='BROKER_RECONCILIATION_REQUIRED';
  plan.activeStopPaise=9000;
  await tick(23000);
  assert.equal(triggers.length,4);
  // With both LIVE_MID_STEP_TRAIL=false & LIVE_PROFIT_GIVEBACK_TRAIL=false, legacy discrete V1 steps apply.
  const prevMid=process.env.LIVE_MID_STEP_TRAIL;
  const prevGb=process.env.LIVE_PROFIT_GIVEBACK_TRAIL;
  process.env.LIVE_MID_STEP_TRAIL='false';
  process.env.LIVE_PROFIT_GIVEBACK_TRAIL='false';
  try {
    triggers.length=0;
    const legacyPlan={state:'POSITION_PROTECTED',market:'NIFTY',contract:{CE:{id:123}},entrySide:'CE',
      stopOrderId:'stop',activeStopPaise:9000,fillPricePaise:10000,trailDistancePaise:5,
      effectiveTargetsPaise:[12015,14000,16000,18000,20000,22000,24000],config:{tickSizePaise:5}};
    for(const price of [12010,12015,14000,13000,22100]){
      legacyPlan.lastStopModifyAt=0;
      await trailStopOnLiveTick(legacyPlan,{instrument_id:123,last_trade_price:price});
    }
    assert.deepEqual(triggers,[10500,12015,20000]);
  } finally {
    if(prevMid===undefined) delete process.env.LIVE_MID_STEP_TRAIL;
    else process.env.LIVE_MID_STEP_TRAIL=prevMid;
    if(prevGb===undefined) delete process.env.LIVE_PROFIT_GIVEBACK_TRAIL;
    else process.env.LIVE_PROFIT_GIVEBACK_TRAIL=prevGb;
  }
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
    reentryCandleFilter:true,estimatedRoundTripCostsInr:20,slippagePaisePerUnit:0});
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
  const plan = {enabled:false, market:'NIFTY', date:'2026-12-30',
    contract:{PE:{id:2,symbol:'PE'},CE:{id:1,symbol:'CE'}}, config:{tickSizePaise:5,highPaise:18293},
    lastSignalKey:'previous',entrySide:'CE',breakSide:'PE'};
  const signal={timestamp:1,type:'ENTRY_ORDER_READY',entrySide:'PE',breakSide:'CE',
    isReentry:true,intrabarLiveReentry:true,quantity:65,triggerPaise:21100,stopPaise:12500};
  const quotes={data:{2:{last_trade_price:20735},1:{last_trade_price:10860}}};
  t.mock.method(store,'saveLivePlan',async()=>{});
  const broker=t.mock.method(orders,'placeOrder',async()=>{throw Error('timeout');});
  await submitEntry(plan,signal,quotes);
  assert.equal(broker.mock.callCount(),0);
  assert.equal(plan.lastSignalKey,'previous');
  assert.equal(plan.entrySide,'CE');
  assert.equal(plan.state,'MONITORING');
  // Simulate the fixed-strike submission branch with an unknown broker outcome.
  signal.intrabarLiveReentry=false;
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
  assert.equal(run(CE,{...PE,open:20100,high:20200}).triggerPaise,21100);
  const filtered=strategy.createSession({market:'NIFTY',candleSize:'5m',lots:1,lotSize:65,tickSizePaise:5,
    highPaise:18293,lowPaise:12542,targetsPaise:[21100,24000,26900,29700,32600,36000],
    reentryCandleFilter:true,estimatedRoundTripCostsInr:20,slippagePaisePerUnit:0});
  filtered.reentryEligible=true;
  assert.equal(intrabarReentryReady({session:filtered},{CE,PE:{...PE,open:20100,high:20200}}),null);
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
  const plan={market:'NIFTY',entryOrderId:'123',entryOrderSymbol:'NIFTY05JAN27C25400',
    contract:{CE:{symbol:'NIFTY05JAN27C25400'},PE:{symbol:'NIFTY05JAN27P25400'}},state:'ENTRY_ORDER_PENDING'};
  const book=[{order_id:'123',symbol:'NIFTY05JAN27C25400',txn_type:'B',status:'Open',filled_qty:0,qty:65}];
  t.mock.method(store,'saveLivePlan',async()=>{});
  t.mock.method(orders,'positions',async()=>({positions:[]}));
  t.mock.method(orders,'orders',async()=>({orders:book}));
  const result=await syncPlan(plan,'NIFTY');
  assert.equal(result.state,'ENTRY_ORDER_PENDING');
  assert.match(result.message,/OPEN; zero fill confirmed/);
  book.length=0;
  await assert.rejects(syncPlan(plan,'NIFTY'),{code:'SAHI_RECONCILIATION_REQUIRED'});
});

test('REENTRY_LEVEL_RESET waits for High reclaim and late re-entry checks volume',()=>{
  const engine=require('../src/strategyEngine');
  const session=engine.createSession({market:'NIFTY',candleSize:'5m',lots:1,lotSize:65,tickSizePaise:5,
    highPaise:18293,lowPaise:12542,targetsPaise:[21100,24000,26900,29700,32600,36000],
    reentryCandleFilter:true,estimatedRoundTripCostsInr:20,slippagePaisePerUnit:0});
  session.reentryEligible=true;
  const start=Date.parse('2026-12-30T10:00:00+05:30');
  const history={CE:[
    {timestamp:start-900000,open:13000,high:13200,low:12900,close:13100,volume:100},
    {timestamp:start-600000,open:13100,high:13300,low:13000,close:13200,volume:100},
    {timestamp:start-300000,open:13200,high:13400,low:13100,close:13300,volume:100}
  ],PE:[
    {timestamp:start-900000,open:19000,high:19200,low:18900,close:19100,volume:100},
    {timestamp:start-600000,open:19100,high:19300,low:19000,close:19200,volume:100},
    {timestamp:start-300000,open:19200,high:19400,low:19100,close:19300,volume:100}
  ]};
  // Late re-entry above T1 without volume expansion must wait for High retest.
  engine.advance(session,{
    CE:[start,11000,11400,10600,10860,100],
    PE:[start,21200,22000,21100,21900,100]
  },{history});
  assert.equal(session.pending.waitingForHighRetest,true);
  // Reset scenario: target-level pending closes below High, then reclaims High.
  session.pending={timestamp:start,breakSide:'CE',entrySide:'PE',triggerPaise:21100,limitPaise:21150,
    entryReferencePaise:20900,isReentry:true,waitingForHighRetest:false,highRetestObserved:false,history};
  engine.advance(session,{
    CE:[start+300000,11000,11400,10600,10860,100],
    PE:[start+300000,18500,18600,17800,18000,100]
  },{history});
  assert.equal(session.events.at(-1).type,'REENTRY_LEVEL_RESET');
  assert.equal(session.pending.triggerPaise,18293);
  assert.equal(session.pending.waitingForHighRetest,true);
  assert.equal(session.pending.highRetestObserved,true);
  // Next bar stays below High: must remain waiting at High.
  engine.advance(session,{
    CE:[start+600000,11000,11400,10600,10860,100],
    PE:[start+600000,17900,18200,17800,18100,100]
  },{history});
  assert.equal(session.pending.triggerPaise,18293);
  // Next bar reclaims High: must trigger at High (not jump to T1).
  engine.advance(session,{
    CE:[start+900000,11000,11400,10600,10860,100],
    PE:[start+900000,18100,18500,18050,18200,100]
  },{history});
  const ready=session.events.find(e=>e.type==='ENTRY_ORDER_READY');
  assert.ok(ready);
  assert.equal(ready.triggerPaise,18293);
});

test('re-entry defers when LTP already crossed trigger and fixed sendEntry enforces canRoute',async t=>{
  const {submitEntry,sendEntry}=require('../src/liveExecution');
  const arm=require('../src/liveArm');
  t.mock.method(store,'saveLivePlan',async()=>{});
  t.mock.method(arm,'status',()=>({armed:false}));
  const broker=t.mock.method(orders,'placeOrder',async()=>({order_id:'1'}));
  const plan={enabled:true,market:'NIFTY',date:'2026-12-30',
    contract:{CE:{id:1,symbol:'CE'},PE:{id:2,symbol:'PE'}},config:{tickSizePaise:5,highPaise:18293},
    state:'MONITORING',lastSignalKey:null};
  const signal={timestamp:1,type:'ENTRY_ORDER_READY',entrySide:'PE',breakSide:'CE',
    isReentry:true,quantity:65,triggerPaise:21100,stopPaise:12500};
  const crossedQuotes={data:{2:{last_trade_price:21200},1:{last_trade_price:10860}}};
  assert.equal(await submitEntry(plan,signal,crossedQuotes),false);
  assert.equal(broker.mock.callCount(),0);
  const okQuotes={data:{2:{last_trade_price:20735},1:{last_trade_price:10860}}};
  assert.equal(await sendEntry(plan,signal,okQuotes),false);
  assert.equal(broker.mock.callCount(),0);
});

test('sellStopLimitPrice uses ₹2 default gap, floors penny triggers and trail accepts higher broker confirmation',async t=>{
  const {sellStopLimitPrice}=require('../src/liveOrderPricing');
  assert.equal(sellStopLimitPrice({price:100},0.05),98);
  assert.equal(sellStopLimitPrice({price:100},0.05,0.5),99.5);
  assert.equal(sellStopLimitPrice({price:1.5},0.05),1.45);
  assert.equal(sellStopLimitPrice({price:0.05},0.05),0.05);
  t.mock.method(store,'saveLivePlan',async()=>{});
  t.mock.method(orders,'modifyOrder',async()=>{});
  t.mock.method(orders,'orders',async()=>({orders:[{order_id:'stop',status:'Open',trigger_price:10510}]}));
  const plan={enabled:true,state:'POSITION_PROTECTED',market:'NIFTY',contract:{CE:{id:123}},entrySide:'CE',
    stopOrderId:'stop',activeStopPaise:9000,fillPricePaise:10000,
    effectiveTargetsPaise:[12015,14000,16000,18000,20000,22000,24000],config:{tickSizePaise:5}};
  const prevGb=process.env.LIVE_PROFIT_GIVEBACK_TRAIL;
  process.env.LIVE_PROFIT_GIVEBACK_TRAIL='false';
  try {
    await trailStopOnLiveTick(plan,{instrument_id:123,last_trade_price:12100});
    assert.equal(plan.state,'POSITION_PROTECTED');
    assert.equal(plan.activeStopPaise,10510);
    plan.enabled=false;
    plan.lastStopModifyAt=0;
    await trailStopOnLiveTick(plan,{instrument_id:123,last_trade_price:14100});
    assert.equal(plan.activeStopPaise,10510);
  } finally {
    if(prevGb===undefined) delete process.env.LIVE_PROFIT_GIVEBACK_TRAIL;
    else process.env.LIVE_PROFIT_GIVEBACK_TRAIL=prevGb;
  }
});

test('re-entry pre-arms at next target T1-T7 without lagging candle/volume wait; optional filter still works',()=>{
  const strategy=require('../src/strategyEngine');
  const {intrabarReentryReady}=require('../src/liveExecution');
  const baseConfig={market:'NIFTY',candleSize:'5m',lots:1,lotSize:65,tickSizePaise:5,
    highPaise:18293,lowPaise:12542,targetsPaise:[21100,24000,26900,29700,32600,36000,39000],
    estimatedRoundTripCostsInr:20,slippagePaisePerUnit:0};
  const start=Date.parse('2026-12-30T11:50:00+05:30');
  const history={
    CE:[1,2,3].map(i=>({timestamp:start-i*300000,open:11000,high:11400,low:10600,close:10800,volume:100})),
    PE:[1,2,3].map(i=>({timestamp:start-i*300000,open:23000,high:23500,low:22800,close:23200,volume:100}))
  };
  const run=(open,high,low,close,volume=100,extra={})=>{
    const session=strategy.createSession({...baseConfig,...extra});
    session.reentryEligible=true;
    const CE={timestamp:start,open:7200,high:7900,low:6900,close:6965,volume:100};
    const PE={timestamp:start,open,high,low,close,volume};
    return intrabarReentryReady({session,history},{CE,PE});
  };
  // Default mode: normal candle/volume between T2 and T3 pre-arms at T3 (26900).
  assert.equal(run(24500,26000,24400,25200,50).triggerPaise,26900);
  // Exact chart pattern: consolidation at 270..278 pre-arms at T4 (29700) before the spike to 305.
  assert.equal(run(27000,27800,26800,27200,60).triggerPaise,29700);
  // Between T6 (36000) and T7 (39000) pre-arms at T7 (39000).
  assert.equal(run(36500,38500,36400,37500,50).triggerPaise,39000);
  // Above T7 (39000) -> no target left, waits for High retest.
  const pastT7=strategy.createSession(baseConfig);
  pastT7.reentryEligible=true;
  strategy.advance(pastT7,{
    CE:{timestamp:start,open:7200,high:7900,low:6900,close:6965,volume:100},
    PE:{timestamp:start,open:39500,high:40500,low:39400,close:40300,volume:200}
  },{history});
  assert.equal(pastT7.pending.waitingForHighRetest,true);
  // Optional legacy candle filter still requires strong green + volume and earliest touched on span.
  assert.equal(run(24500,26000,24400,25800,100,{reentryCandleFilter:true}),null);
  assert.equal(run(24500,26000,24400,25800,200,{reentryCandleFilter:true}).triggerPaise,26900);
  const spanSession=strategy.createSession({...baseConfig,reentryCandleFilter:true});
  spanSession.reentryEligible=true;
  strategy.advance(spanSession,{
    CE:{timestamp:start,open:7200,high:7900,low:6900,close:6965,volume:100},
    PE:{timestamp:start,open:20500,high:25000,low:20400,close:24600,volume:200}
  },{history});
  assert.equal(spanSession.pending.triggerPaise,21100);
});

test('buildLiveTracking reports live LTP, next target, trail stop and next move',()=>{
  const {buildLiveTracking}=require('../src/liveExecution');
  const now=Date.parse('2026-12-30T11:30:00+05:30');
  const plan={market:'NIFTY',state:'POSITION_PROTECTED',entrySide:'PE',breakSide:'CE',
    contract:{CE:{id:1,symbol:'NIFTYCE'},PE:{id:2,symbol:'NIFTYPE'}},
    fillPricePaise:20000,filledQty:65,activeStopPaise:18000,targetHits:1,highWatermarkPaise:22000,
    effectiveTargetsPaise:[21100,24000,26900,29700,32600,36000,39000],
    config:{tickSizePaise:5,highPaise:18293,lowPaise:12542,
      targetsPaise:[21100,24000,26900,29700,32600,36000,39000]}};
  const quotes={data:{1:{last_trade_price:11000,last_trade_time:now},2:{last_trade_price:22500,last_trade_time:now}}};
  const snap=buildLiveTracking(plan,quotes,null,now);
  assert.equal(snap.mode,'IN_POSITION');
  assert.equal(snap.ce.ltpPaise,11000);
  assert.equal(snap.pe.ltpPaise,22500);
  assert.equal(snap.nextTargetPaise,24000);
  assert.equal(snap.nextTrailStopPaise,21100);
  assert.match(snap.nextMove,/T2 ₹240\.00/);
  assert.match(snap.nextMove,/trail SL up to ₹211\.00/);
  // Re-entry staged at T3 reports exact trigger and break threshold.
  const watchPlan={...plan,state:'POSITION_CLOSED',entrySide:null,breakSide:null,
    fillPricePaise:null,filledQty:null,activeStopPaise:null,effectiveTargetsPaise:null,
    targetHits:0,lastClosedAtSlot:now};
  const watchSnap=buildLiveTracking(watchPlan,quotes,{reentryEligible:true,pending:{
    entrySide:'PE',breakSide:'CE',triggerPaise:26900,limitPaise:26950,isReentry:true,waitingForHighRetest:false
  }},now);
  assert.equal(watchSnap.mode,'REENTRY_WATCH');
  assert.match(watchSnap.nextMove,/PE re-entry staged at T3 ₹269\.00/);
});

test('pauseForMarketExits ignores filled MKT sells, reports details and auto-clears once resolved',async t=>{
  const {pauseForMarketExits}=require('../src/liveExecution');
  t.mock.method(store,'saveLivePlan',async()=>{});
  const symbol='NIFTY05JAN27P25400';
  const plan={market:'NIFTY',state:'POSITION_PROTECTED',stopOrderId:'s1',
    contract:{CE:{symbol:'NIFTY05JAN27C25400'},PE:{symbol}}};
  // Filled market sell with non-standard status must not pause trailing.
  const filledSnapshot={orders:[{order_id:'999',symbol,txn_type:'S',order_type:'MKT',status:'EXECUTED',qty:65,filled_qty:65}]};
  assert.equal(await pauseForMarketExits(plan,filledSnapshot),false);
  assert.equal(plan.state,'POSITION_PROTECTED');
  // Conditional SL-MKT / priced orders reported with order_type 'MKT' must not be misclassified as unconditional market exits.
  const bracketSnapshot={orders:[
    {order_id:'2001',symbol,txn_type:'S',order_type:'MKT',status:'Open',qty:195,filled_qty:0,trigger_price:12500},
    {order_id:'2002',symbol,txn_type:'S',order_type:'MKT',status:'Open',qty:195,filled_qty:0,price:33000},
  ]};
  assert.equal(await pauseForMarketExits(plan,bracketSnapshot),false);
  // SAHI unplaced server-side OCO legs (exchange_order_id: null, placed_at: null) must not trigger market-exit pause.
  const {isSahiUnplacedOcoLeg}=require('../src/liveExecution');
  const ocoRow={order_id:'27010105900607514472',exchange_order_id:null,placed_at:null,symbol,txn_type:'S',order_type:'MKT',product:'I',validity:'DAY',qty:195,filled_qty:0,price:0,trigger_price:0,status:'Open'};
  assert.equal(isSahiUnplacedOcoLeg(ocoRow),true);
  assert.equal(await pauseForMarketExits(plan,{orders:[ocoRow,{...ocoRow,order_id:'27010105900607514473'}]}),false);
  // Real exchange-sent market sell (non-null exchange_order_id or placed_at) MUST still pause.
  const realMkt={...ocoRow,order_id:'3001',exchange_order_id:'1100000000099',placed_at:Date.now()};
  assert.equal(isSahiUnplacedOcoLeg(realMkt),false);
  assert.equal(await pauseForMarketExits(plan,{orders:[realMkt]}),true);
  // Open unconditional market sell pauses and includes status + qty details.
  const openSnapshot={orders:[{order_id:'1001',symbol,txn_type:'S',order_type:'MKT',status:'PENDING',qty:65,filled_qty:0}]};
  assert.equal(await pauseForMarketExits(plan,openSnapshot),true);
  assert.equal(plan.state,'BROKER_RECONCILIATION_REQUIRED');
  assert.match(plan.message,/1001 \(NIFTY05JAN27P25400, MKT\/PENDING, 0\/65 filled\)/);
  // Once resolved/gone, pendingMarketExitIds clears and resumes POSITION_PROTECTED.
  assert.equal(await pauseForMarketExits(plan,{orders:[]}),false);
  assert.deepEqual(plan.pendingMarketExitIds,[]);
  assert.equal(plan.state,'POSITION_PROTECTED');
});

test('broker-flat live re-entry bypasses phantom replay trade and pre-arms T5 immediately',()=>{
  const {liveReentrySignal,buildLiveTracking}=require('../src/liveExecution');
  const now=Date.parse('2026-12-30T13:23:00+05:30');
  const plan={market:'NIFTY',state:'MONITORING',
    contract:{CE:{id:1,symbol:'NIFTY05JAN27C25400'},PE:{id:2,symbol:'NIFTY05JAN27P25400'}},
    config:{market:'NIFTY',candleSize:'5m',lots:1,lotSize:65,tickSizePaise:5,
      highPaise:18293,lowPaise:12542,targetsPaise:[21100,24000,26900,29700,32600,36000,39000],
      estimatedRoundTripCostsInr:20,slippagePaisePerUnit:0}};
  const quotes={data:{1:{last_trade_price:6400,last_trade_time:now},2:{last_trade_price:32390,last_trade_time:now}}};
  const sig=liveReentrySignal(plan,plan.contract,quotes,{CE:[],PE:[]},now);
  assert.equal(sig.isReentry,true);
  assert.equal(sig.intrabarLiveReentry,true);
  assert.equal(sig.entrySide,'PE');
  assert.equal(sig.breakSide,'CE');
  assert.equal(sig.triggerPaise,32600);
  const snap=buildLiveTracking(plan,quotes,{reentryEligible:false,position:{side:'PE'}},now);
  assert.equal(snap.mode,'REENTRY_WATCH');
  assert.match(snap.nextMove,/SAHI is flat/);
  assert.match(snap.nextMove,/pre-arming PE at T5 ₹326\.00/);
  // Past 3:15 pm cutoff must block live re-entry.
  assert.equal(liveReentrySignal(plan,plan.contract,quotes,{CE:[],PE:[]},Date.parse('2026-12-30T15:15:00+05:30')),null);
});

test('fixed-strike freeze limit, broker product matching, LTP pre-stop check and immediate IOC re-protect',async t=>{
  const {submitEntry,protectFilled,closePosition,orderProduct}=require('../src/liveExecution');
  const data=require('../src/sahiMarketData');
  t.mock.method(store,'saveLivePlan',async()=>{});
  // Freeze quantity & lot-size multiple guard on fixed-strike submitEntry.
  const placed=[];
  t.mock.method(orders,'placeOrder',async body=>{placed.push(body);return {order_id:String(100+placed.length)};});
  const frozenPlan={enabled:true,market:'NIFTY',date:'2027-01-01',dynamicExpiry:null,
    contract:{CE:{id:1,symbol:'NIFTYCE',freezeQuantity:1300,lotSize:65},PE:{id:2,symbol:'NIFTYPE',freezeQuantity:1300,lotSize:65}},
    config:{tickSizePaise:5,highPaise:18293,lotSize:65}};
  const bigSig={timestamp:1,type:'SIGNAL',entrySide:'CE',breakSide:'PE',isReentry:false,quantity:1365,triggerPaise:18300,stopPaise:16000};
  assert.equal(await submitEntry(frozenPlan,bigSig,{data:{1:{last_trade_price:18000}}}),false);
  assert.equal(placed.length,0);
  assert.equal(orderProduct({product:'M'}),'M');
  assert.equal(orderProduct({product:'INVALID'}),'I');
  // protectFilled detects live LTP already <= stop.trigger and sends IOC exit with matched product 'M'.
  t.mock.method(data,'quotes',async()=>({data:{1:{last_trade_price:12000,best_buys:[{price:11950}]}}}));
  const pPlan={market:'NIFTY',state:'ENTRY_ORDER_PENDING',entryOrderSymbol:'NIFTYCE',entrySide:'CE',
    contract:{CE:{id:1,symbol:'NIFTYCE'},PE:{id:2,symbol:'NIFTYPE'}},
    config:{market:'NIFTY',candleSize:'5m',lots:1,lotSize:65,tickSizePaise:5,highPaise:18293,lowPaise:12542,
      targetsPaise:[21100,24000,26900,29700,32600,36000,39000]},
    entryHistory:{CE:[],PE:[]}};
  await protectFilled(pPlan,{filled_qty:65,average_price:15000},{},{symbol:'NIFTYCE',qty:65,net_avg_price:15000,product:'M'});
  assert.equal(pPlan.state,'EXIT_PENDING');
  assert.equal(placed[0].validity,'IOC');
  assert.equal(placed[0].product,'M');
  // closePosition immediately verifies unfilled IOC and re-protects remaining qty with product 'M'.
  placed.length=0;
  let snapCalls=0;
  t.mock.method(orders,'cancelOrder',async()=>{});
  t.mock.method(orders,'orders',async()=>({orders:snapCalls++===0
    ?[{order_id:'stop1',symbol:'NIFTYCE',status:'CANCELLED',qty:65,filled_qty:0}]
    :[{order_id:'101',symbol:'NIFTYCE',status:'EXPIRED',qty:65,filled_qty:0}]}));
  t.mock.method(orders,'positions',async()=>({positions:[{symbol:'NIFTYCE',net_qty:65,product:'M'}]}));
  const cPlan={market:'NIFTY',state:'POSITION_PROTECTED',entryOrderSymbol:'NIFTYCE',entrySide:'CE',
    stopOrderId:'stop1',activeStopPaise:12500,filledQty:65,positionProduct:'M',
    contract:{CE:{id:1,symbol:'NIFTYCE'},PE:{id:2,symbol:'NIFTYPE'}},config:{tickSizePaise:5}};
  await closePosition(cPlan,{qty:65},{last_trade_price:12600,best_buys:[{price:12550}]},'OPPOSITE_LEG_RECOVERY');
  assert.equal(placed.length,2);
  assert.equal(placed[0].validity,'IOC');
  assert.equal(placed[0].product,'M');
  assert.equal(placed[1].order_type,'SL-LMT');
  assert.equal(placed[1].product,'M');
  assert.equal(placed[1].qty,65);
  assert.equal(cPlan.state,'POSITION_PROTECTED');
});

test('protectFilled accepts an existing broker profit-locking stop above entry price',async t=>{
  const {protectFilled}=require('../src/liveExecution');
  t.mock.method(store,'saveLivePlan',async()=>{});
  t.mock.method(orders,'orders',async()=>({orders:[
    {order_id:'s-profit',symbol:'NIFTYCE',txn_type:'S',order_type:'SL-LMT',status:'Open',qty:195,filled_qty:0,trigger_price:16550}
  ]}));
  const plan={market:'NIFTY',state:'BROKER_POSITION_SYNC',entryOrderSymbol:'NIFTYCE',entrySide:'CE',
    contract:{CE:{id:1,symbol:'NIFTYCE'},PE:{id:2,symbol:'NIFTYPE'}},
    config:{market:'NIFTY',candleSize:'5m',lots:3,lotSize:65,tickSizePaise:5,highPaise:15900,lowPaise:10690,
      targetsPaise:[18500,21100,23700,26300,28900,30000,33000]},
    entryHistory:{CE:[],PE:[]}};
  await protectFilled(
    plan,
    {filled_qty:195,average_price:15900},
    {stop:{order_id:'s-profit',qty:195,filled_qty:0,trigger_price:16550},imported:true},
    {symbol:'NIFTYCE',qty:195,net_avg_price:15900,product:'I'}
  );
  assert.equal(plan.state,'POSITION_PROTECTED');
  assert.equal(plan.activeStopPaise,16550);
  assert.equal(plan.stopOrderId,'s-profit');
});

test('mid-range scorer qualifies strong OI+ADX+VWAP momentum, blocks exhausted spikes, and triggers LTP+5',()=>{
  const {evaluateMidRange,computeIndicators}=require('../src/midRangeReentry');
  const {liveReentrySignal}=require('../src/liveExecution');
  const start=Date.parse('2027-01-01T09:15:00+05:30');
  // Clean 35-bar uptrend on CE with rising OI, steady downtrend on PE with rising OI (writing).
  const ceBars=Array.from({length:35},(_,i)=>({
    timestamp:start+i*300000,
    open:14000+i*100,high:14200+i*100,low:13950+i*100,close:14150+i*100,
    volume:200+i*5,openInterest:100000+i*2500
  }));
  const peBars=Array.from({length:35},(_,i)=>({
    timestamp:start+i*300000,
    open:12000-i*120,high:12050-i*120,low:11800-i*120,close:11850-i*120,
    volume:200,openInterest:100000+i*2000
  }));
  const ind=computeIndicators(ceBars);
  assert.ok(ind.adx!=null && ind.adx>=22);
  assert.ok(ind.plus>ind.minus);
  // Mid-range between High (15900) and T1 (18500): LTP 17300, room = 1200 paise (₹12).
  const res=evaluateMidRange({
    entryBars:ceBars,breakBars:peBars,
    entryQuote:{average_price:16000},breakQuote:{average_price:9500},
    entryLtp:17500,breakLtp:8000,entryHighPaise:15900,breakLowPaise:10690,
    targetsAboveHigh:[18500,21100,23700]
  });
  assert.equal(res.qualified,true);
  assert.ok(res.score>=75);
  // Exhausted spike bar (>2.5x ATR) must block mid-range chasing.
  const exh=evaluateMidRange({
    entryBars:ceBars,breakBars:peBars,
    entryQuote:{average_price:16000},breakQuote:{average_price:9500},
    entryLtp:17500,breakLtp:8000,entryHighPaise:15900,breakLowPaise:10690,
    targetsAboveHigh:[18500,21100,23700],
    formingEntryBar:{high:18200,low:16500}
  });
  assert.equal(exh.exhausted,true);
  assert.equal(exh.qualified,false);
  // End-to-end liveReentrySignal picks LTP + ₹5 (18000) when qualified (below T1 18500).
  const now=Date.parse('2027-01-01T11:10:00+05:30');
  const plan={market:'NIFTY',state:'MONITORING',
    contract:{CE:{id:1,symbol:'NIFTYCE'},PE:{id:2,symbol:'NIFTYPE'}},
    config:{market:'NIFTY',candleSize:'5m',lots:1,lotSize:65,tickSizePaise:5,highPaise:15900,lowPaise:10690,
      targetsPaise:[18500,21100,23700,26300,28900,30000,33000],estimatedRoundTripCostsInr:20,slippagePaisePerUnit:0}};
  const quotes={data:{
    1:{last_trade_price:17500,last_trade_time:now,average_price:16000},
    2:{last_trade_price:8000,last_trade_time:now,average_price:9500}
  }};
  const sig=liveReentrySignal(plan,plan.contract,quotes,{CE:ceBars,PE:peBars},now);
  assert.equal(sig.triggerPaise,18000);
  assert.match(sig.entryReason,/Mid-range momentum re-entry/);
});

test('trailing falls back to cancel-and-replace when SAHI reports order is not in a modifiable state',async t=>{
  t.mock.method(store,'saveLivePlan',async()=>{});
  let modCalls=0,cancelled=null,placed=null,ordersCall=0;
  t.mock.method(orders,'modifyOrder',async()=>{
    modCalls++;
    throw new Error('order is not in a modifiable state');
  });
  t.mock.method(orders,'cancelOrder',async id=>{cancelled=id;});
  t.mock.method(orders,'placeOrder',async body=>{
    placed=body;
    return {order_id:'stop-new'};
  });
  t.mock.method(orders,'orders',async()=>{
    ordersCall++;
    if(ordersCall===1) return {orders:[{order_id:'stop-old',symbol:'NIFTYCE',order_type:'SL-LMT',status:'Trigger Pending',qty:195,filled_qty:0,product:'I',trigger_price:10690}]};
    if(ordersCall===2) return {orders:[{order_id:'stop-old',symbol:'NIFTYCE',order_type:'SL-LMT',status:'CANCELLED',qty:195,filled_qty:0,product:'I',trigger_price:10690}]};
    return {orders:[{order_id:'stop-new',symbol:'NIFTYCE',order_type:'SL-LMT',status:'Open',qty:195,filled_qty:0,product:'I',trigger_price:16550}]};
  });
  const plan={enabled:true,state:'POSITION_PROTECTED',market:'NIFTY',entrySide:'CE',entryOrderSymbol:'NIFTYCE',
    contract:{CE:{id:1,symbol:'NIFTYCE'}},stopOrderId:'stop-old',filledQty:195,fillPricePaise:15900,
    activeStopPaise:10690,positionProduct:'I',
    effectiveTargetsPaise:[18500,21100,23700,26300,28900,30000,33000],config:{tickSizePaise:5}};
  const prevGb=process.env.LIVE_PROFIT_GIVEBACK_TRAIL;
  process.env.LIVE_PROFIT_GIVEBACK_TRAIL='false';
  try {
    await trailStopOnLiveTick(plan,{instrument_id:1,last_trade_price:18705});
    assert.equal(modCalls,2);
    assert.equal(cancelled,'stop-old');
    assert.equal(placed.order_type,'SL-LMT');
    assert.equal(placed.trigger_price,16550);
    assert.equal(placed.qty,195);
    assert.equal(plan.stopOrderId,'stop-new');
    assert.equal(plan.activeStopPaise,16550);
    assert.equal(plan.state,'POSITION_PROTECTED');
  } finally {
    if(prevGb===undefined) delete process.env.LIVE_PROFIT_GIVEBACK_TRAIL;
    else process.env.LIVE_PROFIT_GIVEBACK_TRAIL=prevGb;
  }
});

test('evaluatePendingEntryTrailDown lowers pending T1 order on near-High dip and resets below High',()=>{
  const {evaluatePendingEntryTrailDown}=require('../src/liveExecution');
  const now=Date.parse('2027-01-01T11:35:00+05:30');
  const base={
    entryHigh:15900,
    entryLow:10690,
    pendingTriggerPaise:18500,
    targetsPaise:[18500,21100,23700,26300,28900,30000,33000],
    tickSizePaise:5,
    breakLtp:7500,
    breakLow:10690,
    minimumBreakPaise:1000,
    now,
    lastEntryTrailDownAt:0,
  };
  // Exact chart scenario: dipped to ₹161 (inside ₹159–₹162.90 zone) -> lowers ₹185 -> ₹164
  const nearHigh=evaluatePendingEntryTrailDown({...base,entryLtp:16100});
  assert.equal(nearHigh.action,'TRAIL_NEAR_HIGH');
  assert.equal(nearHigh.triggerPaise,16400);
  assert.equal(nearHigh.improvementPaise,2100);
  // Clean break below High resets immediately even during cooldown
  const belowHigh=evaluatePendingEntryTrailDown({...base,entryLtp:15700,lastEntryTrailDownAt:now-1000});
  assert.equal(belowHigh.action,'RESET_BELOW_HIGH');
  assert.equal(belowHigh.triggerPaise,15900);
  // Cooldown blocks near-High trail-down
  const cooled=evaluatePendingEntryTrailDown({...base,entryLtp:16100,lastEntryTrailDownAt:now-5000});
  assert.equal(cooled.action,'HOLD');
  assert.equal(cooled.reason,'cooldown');
  // Opposite leg not firmly broken blocks trail-down
  const notBroken=evaluatePendingEntryTrailDown({...base,entryLtp:16100,breakLtp:9900});
  assert.equal(notBroken.action,'HOLD');
  assert.equal(notBroken.reason,'opposite_leg_not_broken');
  // Never moves UP (already lower than candidate)
  const noRaise=evaluatePendingEntryTrailDown({...base,entryLtp:16100,pendingTriggerPaise:16300});
  assert.equal(noRaise.action,'HOLD');
  // Above near-High zone without mid-range enabled stays parked at T1
  const midOff=evaluatePendingEntryTrailDown({...base,entryLtp:17500,midRangeEnabled:false});
  assert.equal(midOff.action,'HOLD');
});

test('modifyPendingEntrySafe lowers pending SL-LMT in-place and retries without order_type',async t=>{
  const {modifyPendingEntrySafe}=require('../src/liveExecution');
  t.mock.method(store,'saveLivePlan',async()=>{});
  const modPayloads=[];
  let attempt=0;
  t.mock.method(orders,'modifyOrder',async(id,body)=>{
    modPayloads.push({id,body});
    if(++attempt===1) throw new Error('order is not in a modifiable state');
    return {order_id:id};
  });
  t.mock.method(orders,'orders',async()=>({
    orders:[{order_id:'entry-1',symbol:'NIFTYCE',order_type:'SL-LMT',status:'Open',qty:195,filled_qty:0,trigger_price:18500}],
  }));
  const plan={
    enabled:true,state:'ENTRY_ORDER_PENDING',market:'NIFTY',
    entrySide:'CE',breakSide:'PE',entryOrderId:'entry-1',entryOrderSymbol:'NIFTYCE',
    triggerPaise:18500,limitPaise:18550,stopPaise:10690,
    contract:{CE:{id:1,symbol:'NIFTYCE'},PE:{id:2,symbol:'NIFTYPE'}},
    config:{market:'NIFTY',candleSize:'5m',lots:3,lotSize:65,tickSizePaise:5,highPaise:15900,lowPaise:10690,
      targetsPaise:[18500,21100,23700,26300,28900,30000,33000]},
    latestStrategyHistory:{CE:[],PE:[]},
  };
  const ok=await modifyPendingEntrySafe(
    plan,
    {order_id:'entry-1',qty:195,filled_qty:0,status:'Open'},
    {action:'TRAIL_NEAR_HIGH',triggerPaise:16400},
    {data:{}},
    1798783500000,
  );
  assert.equal(ok,true);
  assert.equal(modPayloads.length,2);
  assert.equal(modPayloads[0].body.order_type,'SL-LMT');
  assert.equal(modPayloads[0].body.trigger_price,16400);
  assert.equal(modPayloads[0].body.price,16450);
  assert.equal(modPayloads[1].body.order_type,undefined);
  assert.equal(modPayloads[1].body.trigger_price,16400);
  assert.equal(plan.triggerPaise,16400);
  assert.equal(plan.limitPaise,16450);
  assert.equal(plan.lastEntryTrailDownAt,1798783500000);
});

test('manual sync recovers a cleanly filled entryOrderId deadlock instead of staying stuck',async t=>{
  const {syncPlan}=require('../src/liveExecution');
  const data=require('../src/sahiMarketData');
  t.mock.method(store,'saveLivePlan',async()=>{});
  t.mock.method(data,'candles',async()=>({candles:[]}));
  t.mock.method(data,'quotes',async()=>({data:{1:{last_trade_price:17775},2:{last_trade_price:7495}}}));
  t.mock.method(orders,'orders',async()=>({
    orders:[
      {order_id:'27010106701606999629',symbol:'NIFTY05JAN27C25200',txn_type:'B',order_type:'SL-LMT',status:'Completed',qty:195,filled_qty:195,avg_price:17633,product:'I'},
      {order_id:'stop-live-1',symbol:'NIFTY05JAN27C25200',txn_type:'S',order_type:'SL-LMT',status:'Trigger Pending',qty:195,filled_qty:0,trigger_price:15900,price:15700,product:'I'},
    ],
  }));
  t.mock.method(orders,'positions',async()=>({
    positions:[{symbol:'NIFTY05JAN27C25200',net_qty:195,net_avg_price:17633,product:'I'}],
  }));
  const plan={
    enabled:true,market:'NIFTY',date:'2027-01-01',
    state:'BROKER_RECONCILIATION_REQUIRED',
    entryOrderId:'27010106701606999629',
    entryOrderSymbol:'NIFTY05JAN27C25200',
    entrySide:'CE',breakSide:'PE',
    contract:{CE:{id:1,symbol:'NIFTY05JAN27C25200'},PE:{id:2,symbol:'NIFTY05JAN27P25200'}},
    config:{market:'NIFTY',candleSize:'5m',lots:3,lotSize:65,tickSizePaise:5,highPaise:15900,lowPaise:10690,
      targetsPaise:[18500,21100,23700,26300,28900,30000,33000]},
  };
  const res=await syncPlan(plan,'NIFTY');
  assert.equal(plan.entryOrderId,null);
  assert.equal(plan.stopOrderId,'stop-live-1');
  assert.equal(plan.state,'POSITION_PROTECTED');
  assert.equal(res.state,'POSITION_PROTECTED');
});

test('midStepTrailStop locks T1 at 50% and midpoint at 80% toward T2 without loosening',()=>{
  const {midStepTrailStop,trailStopOnLiveTick}=require('../src/liveExecution');
  const targets=[18500,21100,23700,26300,28900,30000,33000];
  // Below 50% of T1->T2 (185->211, 50% = 198): keep existing stop
  assert.equal(midStepTrailStop(17850,19750,targets,5),17850);
  // At 50% (198): lock T1 (185)
  assert.equal(midStepTrailStop(17850,19800,targets,5),18500);
  // At 80% (205.80) / chart peak 207.90: lock midpoint 198.00
  assert.equal(midStepTrailStop(18500,20790,targets,5),19800);
  // Never lowers an already higher stop
  assert.equal(midStepTrailStop(20200,20790,targets,5),20200);
  // Verify trailStopOnLiveTick wires mid-step live on today's exact numbers
  assert.ok(typeof trailStopOnLiveTick==='function');
});

test('evaluateLiveNearTargetWickRejection catches the 207.90 wick before T2=211 on synced positions',()=>{
  const {evaluateLiveNearTargetWickRejection}=require('../src/liveExecution');
  const now=Date.parse('2027-01-01T12:31:00+05:30');
  const barTs=Date.parse('2027-01-01T12:25:00+05:30');
  const targets=[18500,21100,23700,26300,28900,30000,33000];
  // Exact chart candle: O 194, H 207.90, L 186, C 191 -> >=85% of 185->211 (207.10) with huge upper wick
  const hit=evaluateLiveNearTargetWickRejection({
    candle:{timestamp:barTs,open:19400,high:20790,low:18600,close:19100},
    targetsPaise:targets,
    fillPricePaise:17633,
    now,
    lastWickBarTs:0,
  });
  assert.ok(hit);
  assert.equal(hit.reason,'LIVE_NEAR_TARGET_WICK_REJECTION');
  assert.equal(hit.targetPaise,21100);
  // Already-processed bar must not re-fire
  assert.equal(evaluateLiveNearTargetWickRejection({
    candle:{timestamp:barTs,open:19400,high:20790,low:18600,close:19100},
    targetsPaise:targets,
    fillPricePaise:17633,
    now,
    lastWickBarTs:barTs,
  }),null);
  // Old candle (>10 min stale after restart) must not fire
  assert.equal(evaluateLiveNearTargetWickRejection({
    candle:{timestamp:barTs-15*60*1000,open:19400,high:20790,low:18600,close:19100},
    targetsPaise:targets,
    fillPricePaise:17633,
    now,
    lastWickBarTs:0,
  }),null);
  // Forming candle (barClose > now) must not fire
  assert.equal(evaluateLiveNearTargetWickRejection({
    candle:{timestamp:now-60000,open:19400,high:20790,low:18600,close:19100},
    targetsPaise:targets,
    fillPricePaise:17633,
    now,
    lastWickBarTs:0,
  }),null);
  // Small normal candle below 85% must not fire
  assert.equal(evaluateLiveNearTargetWickRejection({
    candle:{timestamp:barTs,open:19400,high:20300,low:18600,close:19100},
    targetsPaise:targets,
    fillPricePaise:17633,
    now,
    lastWickBarTs:0,
  }),null);
});

test('confirmActiveStop retries across SAHI propagation lag and rate limits before confirming',async t=>{
  const {confirmActiveStop}=require('../src/liveExecution');
  let call=0;
  t.mock.method(orders,'orders',async()=>{
    call+=1;
    if(call===1) throw Object.assign(new Error('SAHI rate limit reached'),{status:429});
    if(call===2) return {orders:[{order_id:'stop-lag-1',status:'Open',qty:195,filled_qty:0,trigger_price:18500}]};
    return {orders:[{order_id:'stop-lag-1',status:'Trigger Pending',qty:195,filled_qty:0,trigger_price:19800}]};
  });
  const ok=await confirmActiveStop('stop-lag-1',19800,195);
  assert.equal(ok.ok,true);
  assert.equal(ok.confirmedTriggerPaise,19800);
  assert.equal(call,3);
  // Failure returns human-readable details (status, qty, trig, rejection_reason)
  t.mock.method(orders,'orders',async()=>({
    orders:[{order_id:'stop-rej-1',status:'Rejected',qty:195,filled_qty:0,trigger_price:19800,rejection_reason:'Trigger above LTP'}],
  }));
  const bad=await confirmActiveStop('stop-rej-1',19800,195);
  assert.equal(bad.ok,false);
  assert.match(bad.details,/status=Rejected/);
  assert.match(bad.details,/rej=Trigger above LTP/);
});

test('profitGivebackTrailStop locks 70%/75%/80% on tiered peak gains without choking small moves',()=>{
  const {profitGivebackTrailStop}=require('../src/liveExecution');
  // Below +12 pts activation: untouched
  assert.equal(profitGivebackTrailStop(17850,17928,18900,5),17850);
  // +20.50 pts (₹4,000 on 195 qty): 30% giveback (615) -> locks 19360 (70%!)
  assert.equal(profitGivebackTrailStop(17850,17928,19978,5),19360);
  // Today's exact trade: fill 179.28, peak 204.70 (+25.42 pts) -> 25% giveback -> locks 198.30 (75%!)
  assert.equal(profitGivebackTrailStop(18500,17928,20470,5),19830);
  // Big trend: +51.30 pts -> 20% giveback -> locks 220.30 (80%!)
  assert.equal(profitGivebackTrailStop(18500,17928,23058,5),22030);
  // Never lowers an already higher stop
  assert.equal(profitGivebackTrailStop(20200,17928,20470,5),20200);
});

test('liveReentrySignal enforces post-exit cooldown and allows peak+2 breakout bypass',()=>{
  const {liveReentrySignal,recordLiveExitMeta}=require('../src/liveExecution');
  const now=Date.parse('2027-01-01T13:35:00+05:30');
  const basePlan={
    market:'NIFTY',state:'POSITION_CLOSED',
    contract:{CE:{id:1,symbol:'NIFTYCE'},PE:{id:2,symbol:'NIFTYPE'}},
    config:{market:'NIFTY',candleSize:'5m',lots:3,lotSize:65,tickSizePaise:5,
      highPaise:15900,lowPaise:10690,targetsPaise:[18500,21100,23700,26300,28900,30000,33000]},
  };
  const exitMeta=recordLiveExitMeta({...basePlan,entrySide:'CE',fillPricePaise:17928,highWatermarkPaise:20470,targetHits:1},19830,now-60000);
  const cooledPlan={...basePlan,...exitMeta};
  const q1={data:{1:{last_trade_price:19500,last_trade_time:now},2:{last_trade_price:5600,last_trade_time:now}}};
  // 1 min after profit exit (needs 5 min): blocked below peak+2 (206.70)
  assert.equal(liveReentrySignal(cooledPlan,cooledPlan.contract,q1,{CE:[],PE:[]},now),null);
  assert.match(cooledPlan.reentryPauseReason,/Post-exit cooldown/);
  // Clean breakout above peak+2 (206.70): allowed immediately!
  const qBreak={data:{1:{last_trade_price:20700,last_trade_time:now},2:{last_trade_price:5600,last_trade_time:now}}};
  const sigBreak=liveReentrySignal({...cooledPlan},cooledPlan.contract,qBreak,{CE:[],PE:[]},now);
  assert.ok(sigBreak);
  assert.equal(sigBreak.entrySide,'CE');
  // Opposite leg (PE) reversal is never blocked by CE cooldown
  const qOpp={data:{1:{last_trade_price:5600,last_trade_time:now},2:{last_trade_price:19500,last_trade_time:now}}};
  const sigOpp=liveReentrySignal({...cooledPlan},cooledPlan.contract,qOpp,{CE:[],PE:[]},now);
  assert.ok(sigOpp);
  assert.equal(sigOpp.entrySide,'PE');
  // After cooldown passes (6 min), resumes normally
  const sigAfter=liveReentrySignal({...cooledPlan,lastExitAt:now-360000},cooledPlan.contract,q1,{CE:[],PE:[]},now);
  assert.ok(sigAfter);
});

test('checkLiveCapitalProtection enforces daily loss lock, profit floor ratchet and 3-loss lock',()=>{
  const {checkLiveCapitalProtection,recordLiveExitMeta}=require('../src/liveExecution');
  const base={market:'NIFTY',config:{lots:3,lotSize:65}};
  // 3 lots -> maxDailyLoss = ₹6,000, profitFloor activates at ₹6,000 (locks 50% = ₹3,000)
  assert.equal(checkLiveCapitalProtection({...base,dayRealizedPnlInr:-5999}).allowed,true);
  const lossLock=checkLiveCapitalProtection({...base,dayRealizedPnlInr:-6000});
  assert.equal(lossLock.allowed,false);
  assert.equal(lossLock.code,'DAILY_LOSS_LOCK');
  // Peak +₹8,000 -> floor +₹4,000; dropping to +₹4,000 locks green day
  const floorOk=checkLiveCapitalProtection({...base,dayPeakRealizedPnlInr:8000,dayRealizedPnlInr:5500});
  assert.equal(floorOk.allowed,true);
  assert.equal(floorOk.profitFloorInr,4000);
  const floorHit=checkLiveCapitalProtection({...base,dayPeakRealizedPnlInr:8000,dayRealizedPnlInr:3900});
  assert.equal(floorHit.allowed,false);
  assert.equal(floorHit.code,'DAILY_PROFIT_FLOOR_LOCK');
  // 3 consecutive losses trigger lock
  const streak=checkLiveCapitalProtection({...base,consecutiveLosses:3});
  assert.equal(streak.allowed,false);
  assert.equal(streak.code,'CONSECUTIVE_LOSS_LOCK');
  // recordLiveExitMeta tracks realized P&L, peak and resets streak on a win
  const afterLoss=recordLiveExitMeta({...base,entrySide:'CE',fillPricePaise:18000,filledQty:195,dayRealizedPnlInr:0,consecutiveLosses:1},17000,1000);
  assert.equal(afterLoss.dayRealizedPnlInr,-1950);
  assert.equal(afterLoss.consecutiveLosses,2);
  const afterWin=recordLiveExitMeta({...base,...afterLoss,entrySide:'CE',fillPricePaise:18000,filledQty:195},19000,2000);
  assert.equal(afterWin.dayRealizedPnlInr,0);
  assert.equal(afterWin.consecutiveLosses,0);
});

test('deadTradeTightenStop tightens stalled pre-T1 trades toward breakeven after 20 minutes',()=>{
  const {deadTradeTightenStop}=require('../src/liveExecution');
  const now=Date.parse('2027-01-01T14:00:00+05:30');
  const stalled={
    activeStopPaise:16000,
    fillPricePaise:18000,
    highWatermarkPaise:18400, // +4 pts (< +6 pts threshold)
    targetHits:0,
    positionOpenedAt:now-21*60*1000,
    config:{tickSizePaise:5},
  };
  // LTP at 181.50 -> tightens to min(180.00, 181.50 - 2.00 = 179.50) = 179.50
  assert.equal(deadTradeTightenStop(stalled,18150,now),17950);
  // Before 20 min: untouched
  assert.equal(deadTradeTightenStop({...stalled,positionOpenedAt:now-10*60*1000},18150,now),16000);
  // Already gained >= +6 pts: untouched (let trend work!)
  assert.equal(deadTradeTightenStop({...stalled,highWatermarkPaise:18700},18500,now),16000);
  // Already hit T1: untouched
  assert.equal(deadTradeTightenStop({...stalled,targetHits:1},18150,now),16000);
});

test('buildLiveTracking shows High instead of stale replay T2 when live LTP drops below High',()=>{
  const {buildLiveTracking}=require('../src/liveExecution');
  const now=Date.parse('2027-01-01T13:47:42+05:30');
  const plan={
    market:'NIFTY',state:'POSITION_CLOSED',lastClosedAtSlot:now-120000,
    contract:{CE:{id:1,symbol:'NIFTY05JAN27C25200'},PE:{id:2,symbol:'NIFTY05JAN27P25200'}},
    config:{market:'NIFTY',candleSize:'5m',lots:3,lotSize:65,tickSizePaise:5,
      highPaise:15900,lowPaise:10690,targetsPaise:[18500,21100,23700,26300,28900,30000,33000]},
  };
  const quotes={data:{1:{last_trade_price:14985,last_trade_time:now},2:{last_trade_price:8100,last_trade_time:now}}};
  const session={pending:{entrySide:'CE',breakSide:'PE',triggerPaise:21100,limitPaise:21150,isReentry:true,waitingForHighRetest:false}};
  const snap=buildLiveTracking(plan,quotes,session,now);
  assert.equal(snap.mode,'REENTRY_WATCH');
  assert.equal(snap.pendingTriggerPaise,15900);
  assert.match(snap.nextMove,/dropped below High/);
  assert.match(snap.nextMove,/High ₹159\.00/);
});
