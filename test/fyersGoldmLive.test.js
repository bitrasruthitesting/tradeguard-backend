'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('GOLDM FYERS plan validates, submits once and reconciles protection using mocked broker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-fyers-test-'));
  const originalDate = global.Date;
  const fixed = originalDate.parse('2026-12-15T10:01:00+05:30');
  global.Date = class extends originalDate {
    constructor(...args) { super(...(args.length ? args : [fixed])); }
    static now() { return fixed; }
  };
  process.env.FYERS_GOLDM_STATE_FILE = path.join(dir, 'plan.json');
  process.env.FYERS_GOLDM_PRICE_MULTIPLIER = '1';
  process.env.FYERS_LIVE_ARM_KEY = 'test-key';
  const api = require('../src/fyersApi');
  const ce = { symbol: 'MCX:GOLDMTESTCE', underlying: 'GOLDM', expiry: '2026-12-29', strike: 125000, optionType: 'CE', lotSize: 1, tickSize: 0.5 };
  const pe = { ...ce, symbol: 'MCX:GOLDMTESTPE', optionType: 'PE' };
  let positions = [], orders = [], writes = [];
  api.status = () => ({ liveOrdersEnabled: true });
  api.goldmContracts = async () => [ce, pe];
  api.read = async endpoint => endpoint === '/positions' ? { netPositions: positions } : { orderBook: orders };
  api.dataRead = async (endpoint, params) => endpoint === '/quotes'
    ? { d: [{ n: ce.symbol, s: 'ok', v: { lp: 3000, tt: fixed / 1000 } }, { n: pe.symbol, s: 'ok', v: { lp: 2400, tt: fixed / 1000 } }] }
    : { candles: [[fixed / 1000 - 360, 2900, 3000, 2800, 2950, 10, 20]] };
  api.write = async (endpoint, method, body) => { writes.push({ endpoint, method, body }); return { s: 'ok', id: '123' }; };
  const live = require('../src/fyersGoldmLive');
  const input = { expiry: ce.expiry, strike: ce.strike, lots: 1, lotSize: 1, high: 3000, low: 2600, targets: [3200, 3400, 3600, 3800, 4000, 4200], takeProfit: 4500 };
  try {
    assert.equal(live.sessionOpen(originalDate.parse('2026-12-15T08:59:00+05:30')), false);
    await assert.rejects(live.arm(input, 'wrong', true));
    await assert.rejects(live.arm(input, 'test-key', false));
    await live.arm(input, 'test-key', true);
    await live.tick();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].endpoint, '/orders/sync');
    assert.equal(writes[0].body.symbol, ce.symbol);
    assert.equal(writes[0].body.stopLoss, 400);
    assert.equal(writes[0].body.takeProfit, 1500);
    orders = [{ id: '123', symbol: ce.symbol, side: 1, status: 2, filledQty: 1, tradedPrice: 3000, stopLoss: 400, takeProfit: 1500 }];
    positions = [{ id: ce.symbol + '-INTRADAY', symbol: ce.symbol, productType: 'INTRADAY', netQty: 1, netAvg: 3000, qtyMulti_com: 1 }];
    await live.tick();
    assert.equal(writes[1].endpoint, '/positions');
    assert.equal(writes[1].method, 'PATCH');
    await live.tick();
    assert.equal(writes.filter(w => w.endpoint === '/orders/sync').length, 1);
    await assert.rejects(live.disarm('test-key'));
  } finally {
    global.Date = originalDate;
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.FYERS_GOLDM_STATE_FILE;
  }
});
