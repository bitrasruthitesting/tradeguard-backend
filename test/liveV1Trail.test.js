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
