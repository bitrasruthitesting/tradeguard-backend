'use strict';

// All Dhan REST traffic in this process shares one paced queue. Writes take
// priority over queued reads and are never retried by this gate.
const spacingMs = Math.max(1200, Number(process.env.DHAN_REST_SPACING_MS) || 1300);
const maxWaitMs = 20000;
const queue = [];
const inFlight = new Map();
const cache = new Map();
let running = false;
let nextStart = 0;
let blockedUntil = 0;
let strikes = 0;
let lastLimitAt = 0;

function limitedError() {
  const error = new Error('Dhan rate limit is cooling down. Read polling will resume automatically.');
  error.statusCode = 429;
  error.code = 'DHAN_RATE_LIMITED';
  error.retryAfterMs = Math.max(1000, blockedUntil - Date.now());
  return error;
}

function recordLimit(retryAfter) {
  const now = Date.now();
  strikes = now - lastLimitAt > 15 * 60_000 ? 1 : strikes + 1;
  lastLimitAt = now;
  const seconds = Number(retryAfter);
  const dateDelay = Date.parse(String(retryAfter || '')) - now;
  const requested = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : Number.isFinite(dateDelay) && dateDelay > 0 ? dateDelay : 0;
  blockedUntil = Math.max(blockedUntil, now + Math.max(requested, Math.min(15 * 60_000, 60_000 * 2 ** Math.min(strikes - 1, 4))));
  cache.clear();
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      if (blockedUntil > Date.now()) {
        for (const job of queue.splice(0)) job.reject(limitedError());
        break;
      }
      const wait = nextStart - Date.now();
      if (wait > 0) await delay(wait);
      const job = queue.shift();
      if (!job) continue;
      if (blockedUntil > Date.now()) { job.reject(limitedError()); continue; }
      if (Date.now() - job.queuedAt > maxWaitMs) {
        const error = new Error('Dhan request queue is busy; the request was not sent.');
        error.statusCode = 503;
        error.code = 'DHAN_QUEUE_BUSY';
        job.reject(error);
        continue;
      }
      nextStart = Date.now() + spacingMs;
      try {
        const result = await job.execute();
        if (job.key && job.ttl > 0) {
          if (cache.size >= 256) cache.delete(cache.keys().next().value);
          cache.set(job.key, { value: result, expires: Date.now() + job.ttl });
        }
        if (job.write) cache.clear();
        job.resolve(result);
      } catch (error) {
        if (job.write) cache.clear();
        job.reject(error);
      }
    }
  } finally { running = false; if (queue.length) pump(); }
}

function run({ key, ttl = 0, write = false, execute }) {
  if (blockedUntil > Date.now()) return Promise.reject(limitedError());
  const hit = key && cache.get(key);
  if (hit && hit.expires > Date.now()) return Promise.resolve(hit.value);
  if (key && inFlight.has(key)) return inFlight.get(key);
  if (queue.length >= 32) {
    const error = new Error('Dhan request queue is full; the request was not sent.');
    error.statusCode = 503; error.code = 'DHAN_QUEUE_BUSY';
    return Promise.reject(error);
  }
  const promise = new Promise((resolve, reject) => {
    const job = { key, ttl, write, execute, resolve, reject, queuedAt: Date.now() };
    if (write) {
      const firstRead = queue.findIndex(item => !item.write);
      if (firstRead < 0) queue.push(job); else queue.splice(firstRead, 0, job);
    } else queue.push(job);
    pump();
  });
  if (key) {
    inFlight.set(key, promise);
    promise.then(() => inFlight.delete(key), () => inFlight.delete(key));
  }
  return promise;
}

function status() { return { cooldownActive: blockedUntil > Date.now(), retryAfterSeconds: Math.max(0, Math.ceil((blockedUntil - Date.now()) / 1000)), queued: queue.length }; }

module.exports = { run, recordLimit, status };
