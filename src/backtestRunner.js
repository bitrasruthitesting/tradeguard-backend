'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');

const MAX_CANDLES_PER_LEG = 500;
const WORKER_TIMEOUT_MS = 60_000;
const WORKER_MEMORY_LIMITS = {
  maxOldGenerationSizeMb: 256,
  maxYoungGenerationSizeMb: 32,
  stackSizeMb: 4
};

let active = false;

function failure(message, statusCode = 503, code = 'BACKTEST_WORKER_FAILED') {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function validateCandleSeries(candles, leg) {
  if (!Array.isArray(candles)) throw failure(`SAHI returned invalid ${leg} candle data.`, 502, 'INVALID_CANDLES');
  if (candles.length > MAX_CANDLES_PER_LEG) {
    throw failure(`SAHI returned ${candles.length} ${leg} candles; the safe backtest limit is ${MAX_CANDLES_PER_LEG}. The replay was stopped before simulation.`, 413, 'CANDLE_LIMIT_EXCEEDED');
  }
  for (const candle of candles) {
    if (!Array.isArray(candle) || candle.length < 6 || !Number.isFinite(Number(candle[0]))
      || !candle.slice(1, 6).every(value => Number.isFinite(Number(value)))) {
      throw failure(`SAHI returned a malformed ${leg} candle. The replay was stopped before simulation.`, 502, 'INVALID_CANDLES');
    }
  }
}

function simulateIsolated(payload) {
  if (active) return Promise.reject(failure('A paper backtest is already running. Wait for it to finish before starting another.', 429, 'BACKTEST_ALREADY_RUNNING'));
  validateCandleSeries(payload.ceCandles, 'CE');
  validateCandleSeries(payload.peCandles, 'PE');
  for (const [market, candles] of Object.entries(payload.marketCandles || {})) validateCandleSeries(candles, `${market} index`);

  active = true;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      active = false;
      if (error) reject(error);
      else resolve(result);
    };

    let worker;
    try {
      worker = new Worker(path.join(__dirname, 'backtestWorker.js'), {
        workerData: payload,
        resourceLimits: WORKER_MEMORY_LIMITS
      });
    } catch (error) {
      finish(failure(`Could not start the isolated backtest worker: ${error.message}`));
      return;
    }

    timer = setTimeout(() => {
      finish(failure('The isolated replay exceeded 60 seconds and was stopped. The backend API remains available.', 504, 'BACKTEST_TIMEOUT'));
      worker.terminate().catch(() => {});
    }, WORKER_TIMEOUT_MS);
    timer.unref?.();

    worker.once('message', message => {
      if (message?.ok && message.run) return finish(null, message.run);
      finish(failure(message?.error || 'The isolated replay returned no result.'));
    });
    worker.once('error', error => {
      const outOfMemory = error?.code === 'ERR_WORKER_OUT_OF_MEMORY' || /out of memory|heap limit|memory limit/i.test(error?.message || '');
      finish(failure(
        outOfMemory
          ? 'This backtest exceeded the isolated 256 MB replay memory budget and was stopped. The API stayed online; no result was saved.'
          : `The isolated backtest worker failed: ${error?.message || 'unknown worker error'}`,
        outOfMemory ? 413 : 503,
        outOfMemory ? 'BACKTEST_MEMORY_LIMIT' : 'BACKTEST_WORKER_FAILED'
      ));
    });
    worker.once('exit', code => {
      if (!settled) finish(failure(code === 0
        ? 'The isolated backtest worker exited before returning a result.'
        : `The isolated backtest worker exited unexpectedly (code ${code}). The backend API remains available.`));
    });
  });
}

module.exports = { simulateIsolated };
