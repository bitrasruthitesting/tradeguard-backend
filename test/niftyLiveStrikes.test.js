'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {rank}=require('../src/niftyLiveStrikes');
const date='2026-03-16', expiry='2026-03-17';
const now=Date.parse(date+'T09:41:00+05:30');
const config={market:'NIFTY',candleSize:'5m',lots:1,lotSize:65,tickSizePaise:5,priceMultiplier:1,
  lowPaise:10000,highPaise:15000,targetsPaise:[16000,17000,18000,19000,20000,21000]};
function fixture(side='CE'){
  const pairs=[],chain={expiry,last_price:2500000,strikes:[]};
  for(let k=-2;k<=2;k++){
    const strike=25000+k*50;
    const pair={expiry,strike},row={strike:strike*100};
    for(const option of ['CE','PE']){
      const id=10+2*k+Number(option==='PE');
      pair[option]={id,expiry,strike,symbol:'NIFTY'+strike+option,underlying:'NIFTY',lotSize:65,tickSizePaise:5,priceMultiplier:1};
      const price=option===side?13000:8000;
      row[option.toLowerCase()]={instrument_id:id,last_trade_time:now,last_trade_price:price,
        top_bid_price:price-5,top_ask_price:price+5,volume_today:1000,average_price:price,
        top_bid_qty:100,top_ask_qty:100,greeks:{delta:(option==='CE'?1:-1)*(0.5+0.1*Math.abs(k)),gamma:.001,theta:-6,vega:20}};
    }
    pairs.push(pair);chain.strikes.push(row);
  }
  return {chain,pairs};
}
const signal=side=>({entrySide:side,breakSide:side==='CE'?'PE':'CE',quantity:65});
test('live ATM and ITM directions, stale data, Greeks, contract and V1 break checks',()=>{
  for(const side of ['CE','PE']){
    const f=fixture(side),pick=()=>rank(f,config,signal(side),now);
    assert.deepEqual(pick().map(c=>c.pair.strike),side==='CE'?[24900,24950,25000]:[25100,25050,25000]);
    pick()[0].leg.greeks=null;
    assert.equal(pick()[0].depth,1);
    pick()[0].opposite.last_trade_time=now-11000;
    assert.equal(pick()[0].depth,0);
    pick()[0].opposite.last_trade_price=10000;
    assert.equal(pick().length,0);
    assert.equal(rank(fixture(side),{...config,lotSize:75},signal(side),now).length,0);
  }
});
for(const scenario of ['entry','reentry','missing Greeks','broker conflict','disarmed during selection',
  'opening','tick','exact threshold','stale','recovered','fixed']){
test('V1 live routing with mocked SAHI: '+scenario,async t=>{
  const data=require('../src/sahiMarketData'),orders=require('../src/sahiOrders'),store=require('../src/mongoStore');
  const arm=require('../src/liveArm'),streams=require('../src/sahiLiveStreams');
  const live=require('../src/liveExecution');
  const f=fixture(),sent=[],subscriptions=[];
  if(scenario==='fixed')f.chain.strikes[2].ce.last_trade_price=23070;
  let armed=true,reads=0,saved,onTick;
  const intrabar=['opening','tick','exact threshold','stale','recovered','fixed'].includes(scenario);
  if(intrabar)f.chain.strikes[0].pe.last_trade_price=9500;
  if(scenario==='missing Greeks')for(const row of f.chain.strikes)row.ce.greeks=null;
  const mock=(obj,key,fn)=>t.mock.method(obj,key,fn);
  mock(Date,'now',()=>now);
  mock(store,'todayIST',()=>date);
  mock(store,'saveLivePlan',async plan=>{saved=plan;});
  mock(store,'activeLivePlans',async()=>[]);
  mock(store,'disableLivePlans',async()=>{});
  mock(arm,'status',()=>({armed}));
  mock(orders,'status',()=>({writeEnabled:true}));
  mock(orders,'positions',async()=>[]);
  mock(orders,'orders',async()=>scenario==='broker conflict'?[{status:'OPEN',symbol:'NIFTY24950CE'}]:[]);
  mock(orders,'placeOrder',async body=>{sent.push(body);return {order_id:'mock-1'};});
  mock(streams,'subscribeTicks',(ids,cb)=>{subscriptions.push(ids);onTick=cb;return ()=>{};});
  mock(streams,'subscribeOrderUpdates',()=>()=>{});
  mock(data,'niftyOptionChain',async()=>{
    if(++reads===2&&scenario==='disarmed during selection')armed=false;
    if(reads===2&&scenario==='recovered')for(const row of f.chain.strikes)row.pe.last_trade_price=9500;
    return f;
  });
  mock(data,'quotes',async()=>({data:{10:f.chain.strikes[2].ce,11:{...f.chain.strikes[2].pe,
    last_trade_price:scenario==='fixed'?9920:['tick','exact threshold'].includes(scenario)?9000:8000,
    last_trade_time:scenario==='stale'?now-20000:now}}}));
  mock(data,'candles',async({instrumentId})=>{
    if(scenario==='fixed')return {candles:instrumentId===10?
      [[now-660000,12700,19000,12100,18700,250],[now-360000,18700,22000,18500,21500,250]]:
      [[now-660000,19000,19000,11500,11800,250],[now-360000,11800,11850,10300,10400,250]]};
    if(intrabar)return {candles:scenario==='opening'?[]:[[now-360000,11500,12000,10700,11000,100]]};
    // Best-ranked 2 ITM has no V1 break. Only 1 ITM and ATM qualify.
    const p=instrumentId%2===0?13000:instrumentId===7?10500:8000;
    if(scenario==='reentry'){
      const prices=instrumentId%2===0?[13000,15000,16100,15200,13000]:Array(5).fill(p);
      return {candles:prices.map((v,i)=>[now-360000-(4-i)*300000,v,v+50,v-50,v,250])};
    }
    return {candles:[[now-360000,p,p+50,p-50,p,250]]};
  });
  try{
    const settings=scenario==='fixed'?{...config,lowPaise:12542,highPaise:18293,
      targetsPaise:[21100,24000,26900,29700,32600,36000,39000]}:config;
    await live.armMarket({market:'NIFTY',dynamicStrikes:scenario!=='fixed',config:settings,contract:f.pairs[2]});
    await new Promise(resolve=>setImmediate(resolve));
    if(scenario==='tick'){
      assert.equal(sent.length,0);
      onTick({instrument_id:11,last_trade_price:8995,last_trade_time:now,receivedAt:now});
      await new Promise(resolve=>setImmediate(resolve));
    }
    if(!['entry','reentry','tick','opening','fixed'].includes(scenario)){
      assert.equal(sent.length,0);
      assert.deepEqual(subscriptions,[[10,11]]);
      if(scenario==='missing Greeks')assert.equal(saved.state,'STRIKE_WAIT');
      if(scenario==='broker conflict')assert.equal(saved.state,'BROKER_RECONCILIATION_REQUIRED');
      return;
    }
    assert.equal(sent.length,1,JSON.stringify(live.status()));
    assert.equal(saved.entryIsReentry,scenario==='reentry');
    assert.equal(sent[0].symbol,scenario==='fixed'?'NIFTY25000CE':'NIFTY24950CE');
    assert.equal(sent[0].trigger_price,scenario==='fixed'?23570:15000);
    assert.equal(sent[0].price,scenario==='fixed'?23620:15050);
    assert.equal(sent[0].qty,65);
    if(scenario==='fixed')return;
    assert.deepEqual(subscriptions,[[10,11],[8,9]]);
    assert.equal(live.status()[0].strikeSelection.label,'1 ITM');
    assert.equal(live.status()[0].state,'ENTRY_ORDER_PENDING');
  } finally {await live.disarm();}
});
}
test('live history and sync recognize the same order book shapes',()=>{
  const {extractOrders}=require('../src/liveExecution');
  const orders=[{order_id:'26123006703132439473',status:'Open'}];
  for(const body of [orders,{orders},{data:{orders}}]) assert.deepEqual(extractOrders(body),orders);
  assert.equal(extractOrders({data:{}}),null);
  assert.deepEqual(extractOrders({orders:[]}),[]);
});
test('resume trailing only for the exact broker-confirmed bracket',()=>{
  const {confirmedBracket}=require('../src/liveExecution');
  const symbol='NIFTY05JAN27C25400';
  const plan={entryOrderSymbol:symbol,filledQty:65,stopOrderId:'s',targetOrderId:'t',activeStopPaise:9345,fillPricePaise:22000,effectiveTargetsPaise:[24000,39000],config:{tickSizePaise:5}};
  const sell={symbol,product:'I',txn_type:'S',qty:65,filled_qty:0,status:'Open'};
  const stop={...sell,order_id:'s',order_type:'SL-LMT',trigger_price:9345};
  const target={...sell,order_id:'t',order_type:'LMT',price:39000};
  const market={...sell,order_id:'m',order_type:'MKT'};
  const check=(orders,net_qty=65)=>confirmedBracket(plan,{orders,positions:[{symbol,product:'I',net_qty}]});
  assert.equal(check([stop,market,{...market,order_id:'m2'}]),false);
  assert.equal(check([stop]),false);
  assert.equal(check([stop,target,market]),false);
  assert.equal(check([stop,target],0),false);
  assert.equal(check([stop,{...target,price:26795}]),false);
  assert.equal(check([stop,target]),true);
});
test('sync distinguishes flat positions, other strikes and outstanding orders',()=>{
  const {missingPositionError}=require('../src/liveExecution');
  const symbol='NIFTY05JAN27C25400';
  const plan={contract:{CE:{symbol},PE:{symbol:'NIFTY05JAN27P25400'}}};
  const snapshot={positions:[{symbol,net_qty:0}],orders:[]};
  const error=()=>missingPositionError(plan,snapshot);
  assert.match(error().message,/zero net quantity/);
  assert.equal(error().code,'SAHI_NO_OPEN_POSITION');
  snapshot.positions.push({symbol:'NIFTY05JAN27C25500',net_qty:65});
  assert.equal(error().code,'SAHI_POSITION_MISMATCH');
  snapshot.orders.push({symbol,order_id:'123',status:'Open'});
  assert.equal(error().code,'SAHI_POSITION_MISSING_WITH_ORDERS');
  assert.deepEqual(error().details.activeOrderIds,['123']);
});
