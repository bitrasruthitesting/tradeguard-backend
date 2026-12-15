'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildPairs } = require('../src/dhanInstrumentMaster');
const { goldmStrategyInputs } = require('../src/dhanCandles');

test('GOLDM live arms, submits one MCX option with TP and risk-limited SL, and reconciles', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guardian-dhan-test-'));
  const previous = { ...process.env };
  Object.assign(process.env, {
    DHAN_LIVE_STATE_FILE: path.join(dir, 'plan.json'),
    DHAN_LIVE_ORDERS_ENABLED: 'true', DHAN_LIVE_CONFIRMATION: 'true',
    DHAN_LIVE_ARM_KEY: 'test-key', DHAN_MAX_LOTS_GOLDM: '1',
    MAX_TRADE_RISK_GOLDM_INR: '1000'
  });
  const now = Date.parse('2026-12-15T10:00:00+05:30');
  t.mock.timers.enable({ apis: ['Date'], now });
  const pair = {
    underlying: 'GOLDM', expiry: '2026-12-29', strike: 125000,
    lotSize: 1, tickSize: 0.5, priceMultiplier: 10, exchangeSegment: 'MCX_COMM',
    CE: { securityId: '123', symbol: 'GOLDM-29Dec2026-125000-CE' },
    PE: { securityId: '124', symbol: 'GOLDM-29Dec2026-125000-PE' }
  };
  const writes = [];
  let filled = false;
  let protectedLegs = true;
  const dhan = {
    status: () => ({ configured: true }), credentials: () => ({ clientId: 'test' }),
    profile: async () => ({ dhanClientId: 'test' }), orders: async () => [],
    positions: async () => filled ? [{ securityId: '123', netQty: 1, buyAvg: 3120 }] : [],
    superOrders: async () => filled ? [{ orderId: '123456', securityId: '123', orderStatus: 'TRADED',
      legDetails: protectedLegs ? [{ legName: 'TARGET_LEG', orderStatus: 'PENDING' }, { legName: 'STOP_LOSS_LEG', orderStatus: 'PENDING' }] : []
    }] : [], quotes: async () => ({ data: { MCX_COMM: {
      '123': { last_price: 3100 }, '124': { last_price: 2500 }
    } } }),
    placeSuperOrder: async order => { writes.push(order); return { orderId: '123456' }; }
  };
  const levels = { expiry: pair.expiry, strike: pair.strike, lots: 1, lotSize: 1,
    high: 3058, low: 2656, targets: [3260, 3461, 3662, 3864, 4065, 4200], takeProfit: 3500 };
  const mocks = {
    dhanApi: dhan, dhanInstrumentMaster: { pairs: async () => [pair] },
    dhanCandles: { goldmStrategyInputs, goldmPair: async () => ({ ce: [[now - 300000, 310000, 310000, 310000, 310000, 1]], pe: [[now - 300000, 250000, 250000, 250000, 250000, 1]] }), completedBoundaryIST: () => '' },
    paperTrading: { validate: () => levels, isEntryCutoffReached: () => false, simulate: () => ({ events: [] }) },
    dhanPlanHistory: { get: () => [], append: () => {} }
  };
  for (const [name, exports] of Object.entries(mocks)) {
    const filename = require.resolve('../src/' + name);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
  }
  try {
    const live = require('../src/dhanLive');
    await assert.rejects(live.arm({ underlying: 'NIFTY' }, 'test-key'), /only for GOLDM/);
    await live.arm({ ...levels, underlying: 'GOLDM' }, 'test-key');
    await live.tick();
    assert.equal(writes.length, 1, JSON.stringify(live.status()));
    assert.equal(writes[0].exchangeSegment, 'MCX_COMM');
    assert.equal(writes[0].securityId, pair.CE.securityId);
    assert.equal(writes[0].transactionType, 'BUY');
    assert.equal(writes[0].quantity, 1);
    assert.equal(writes[0].targetPrice, 3500);
    assert.equal(writes[0].price, 3120);
    assert.ok((writes[0].price - writes[0].stopLossPrice + 0.5) * 10 <= 1000);
    assert.equal(live.status().state, 'ORDER_SUBMITTED');
    filled = true;
    await live.tick();
    assert.equal(writes.length, 1);
    assert.equal(live.status().state, 'POSITION_MONITORING');
    protectedLegs = false;
    await live.tick();
    assert.equal(live.status().state, 'PROTECTION_UNCONFIRMED');
    assert.equal(live.status().plan.paused, true);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    const file = path.join(dir, 'plan.json');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
});

test('GOLDM master pairs use the contract value and reject inconsistent legs', () => {
  const base = { underlying: 'GOLDM', expiry: '2026-12-29', strike: 125000,
    lotSize: 1, tickSize: 0.5, exchangeSegment: 'MCX_COMM' };
  const rows = [{ ...base, optionType: 'CE', securityId: '123' }, { ...base, optionType: 'PE', securityId: '124' }];
  assert.equal(buildPairs(rows, 'GOLDM')[0].priceMultiplier, 10);
  assert.equal(buildPairs([rows[0], { ...rows[1], lotSize: 100 }], 'GOLDM').length, 0);
});
