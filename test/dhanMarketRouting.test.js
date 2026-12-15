'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('legacy Dhan NIFTY plans are excluded from live status and monitoring', async t => {
  const legacy = { public: { underlying: 'NIFTY' }, pair: {}, paused: false, state: 'EXECUTION_ERROR' };
  const stateFile = path.join(__dirname, '..', 'data', 'dhan-live-plan.json');
  const readFile = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => file === stateFile
    ? JSON.stringify({ plans: { NIFTY: legacy, GOLDM: null } }) : readFile(file, ...args));
  for (const [name, exports] of Object.entries({
    dhanApi: { status: () => ({ configured: true }) }, dhanInstrumentMaster: {}, dhanCandles: {},
    paperTrading: {}, tradeRisk: {}, dhanPlanHistory: { get: market => [{ state: `${market}_OLD` }] }
  })) {
    const filename = require.resolve(`../src/${name}`);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
  }
  const live = require('../src/dhanLive');
  const status = live.status();
  assert.equal(status.armed, false);
  assert.deepEqual(Object.keys(status.livePlans), ['GOLDM']);
  assert.equal(status.history.some(item => item.state === 'NIFTY_OLD'), false);
  await live.tick();
  await assert.rejects(live.arm({ underlying: 'NIFTY' }, ''), /locked|routed through SAHI/);
});
