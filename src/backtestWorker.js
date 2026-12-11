'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const paperTrading = require('./paperTrading');

try {
  const run = paperTrading.simulate(workerData);
  parentPort.postMessage({ ok: true, run });
} catch (error) {
  parentPort.postMessage({ ok: false, error: error?.message || 'Backtest simulation failed.' });
}
