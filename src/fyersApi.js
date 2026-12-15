'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const BASE = 'https://api-t1.fyers.in/api/v3';
const MASTER = 'https://public.fyers.in/sym_details/MCX_COM.csv';
const tokenFile = path.join(__dirname, '..', 'data', 'fyers-session.json');
let session = null;
try { session = JSON.parse(fs.readFileSync(tokenFile, 'utf8')); } catch {}
let masterCache, masterRequest, goldmFutures = [];
function config() {
  return { appId: String(process.env.FYERS_APP_ID || '').trim(), secret: String(process.env.FYERS_SECRET_KEY || '').trim(), redirect: String(process.env.FYERS_REDIRECT_URI || '').trim() };
}
function token() {
  const c = config();
  return (session?.appId === c.appId && session?.token) || String(process.env.FYERS_ACCESS_TOKEN || '').trim();
}
function status() {
  const c = config();
  const multiplier = Number(process.env.FYERS_GOLDM_PRICE_MULTIPLIER);
  const liveGates = {
    ordersFlag: process.env.FYERS_LIVE_ORDERS_ENABLED === 'true',
    confirmationFlag: process.env.FYERS_LIVE_CONFIRMATION === 'true',
    armKeyConfigured: Boolean(process.env.FYERS_LIVE_ARM_KEY?.trim()),
    multiplierConfigured: Number.isFinite(multiplier) && multiplier > 0,
    appIdConfigured: Boolean(c.appId),
    tokenConfigured: Boolean(token())
  };
  const liveOrdersEnabled = Object.values(liveGates).every(Boolean);
  return { configured: Boolean(c.appId && c.secret && c.redirect), tokenConfigured: liveGates.tokenConfigured,
    liveOrdersEnabled, liveGates, message: liveOrdersEnabled ? 'GOLDM live gates are enabled. Arm a validated plan to authorize trading.' : 'GOLDM live execution is locked. Review the missing VPS settings.' };
}
async function request(url, options = {}) {
  let response;
  try { response = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) }); }
  catch { throw new Error('FYERS request failed or timed out.'); }
  let body;
  try { body = await response.json(); } catch { throw new Error('FYERS returned an unreadable response.'); }
  if (!response.ok || body.s === 'error') throw new Error(String(body.message || `FYERS returned HTTP ${response.status}.`).slice(0, 250));
  return body;
}
async function read(endpoint, params = {}) {
  const c = config(), access = token();
  if (!c.appId || !access) throw new Error('Configure FYERS_APP_ID and sign in to FYERS first.');
  const url = new URL(BASE + endpoint);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return request(url, { headers: { Authorization: `${c.appId}:${access}`, Accept: 'application/json' } });
}
async function authenticated(url, options = {}) {
  const c = config(), access = token();
  if (!c.appId || !access) throw new Error('Sign in to FYERS first.');
  return request(url, { ...options, headers: { Authorization: `${c.appId}:${access}`, Accept: 'application/json', 'Content-Type': 'application/json' } });
}
async function dataRead(endpoint, params) {
  const url = new URL('https://api-t1.fyers.in/data' + endpoint);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return authenticated(url);
}
async function write(endpoint, method, body) {
  if (!status().liveOrdersEnabled) throw new Error('FYERS live order gates are locked.');
  const result = await authenticated(BASE + endpoint, { method, body: JSON.stringify(body) });
  if (Number(result.code) === 201) throw new Error('FYERS did not acknowledge the request. Reconcile the order book before retrying.');
  return result;
}
function loginUrl(state) {
  const c = config();
  if (!status().configured) throw new Error('Set FYERS_APP_ID, FYERS_SECRET_KEY and FYERS_REDIRECT_URI on the backend.');
  const uri = new URL(c.redirect);
  if (uri.protocol !== 'https:' && !(uri.protocol === 'http:' && uri.hostname === 'localhost')) throw new Error('Use an HTTPS redirect URI.');
  const url = new URL(BASE + '/generate-authcode');
  for (const [key, value] of Object.entries({ client_id: c.appId, redirect_uri: c.redirect, response_type: 'code', state, nonce: crypto.randomBytes(16).toString('hex') })) url.searchParams.set(key, value);
  return url.toString();
}
async function exchange(code) {
  const c = config();
  const appIdHash = crypto.createHash('sha256').update(`${c.appId}:${c.secret}`).digest('hex');
  const result = await request(BASE + '/validate-authcode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', appIdHash, code }) });
  if (!result.access_token) throw new Error('FYERS did not return an access token.');
  const next = { appId: c.appId, token: result.access_token };
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenFile + '.tmp', JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(tokenFile + '.tmp', tokenFile);
  session = next;
}
function csvFields(line) {
  return (line.match(/("(?:[^"]|"")*"|[^,]*)(,|$)/g) || []).map(s => s.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
}
async function goldmContracts() {
  if (masterCache && masterCache.until > Date.now()) return masterCache.rows;
  if (!masterRequest) masterRequest = (async () => {
    const response = await fetch(MASTER, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('Could not download FYERS MCX symbol master.');
    const masterRows = (await response.text()).split(/\r?\n/).filter(Boolean).map(csvFields);
    goldmFutures = masterRows.filter(row => row[13]?.toUpperCase() === 'GOLDM' && /^MCX:.*FUT$/.test(row[9] || '') && Number(row[8]) > 0)
      .map(row => ({ symbol: row[9], expiry: new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata' }).format(new Date(Number(row[8]) * 1000)) }));
    const rows = masterRows
      .filter(row => row[13]?.toUpperCase() === 'GOLDM' && ['CE', 'PE'].includes(row[16]) && /^MCX:/.test(row[9] || '') && Number(row[8]) > 0)
      .map(row => ({ symbol: row[9], underlying: 'GOLDM', expiry: new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata' }).format(new Date(Number(row[8]) * 1000)), strike: Number(row[15]), optionType: row[16], lotSize: Number(row[3]), tickSize: Number(row[4]) }));
    masterCache = { rows, until: Date.now() + 3600000 };
    return rows;
  })().finally(() => { masterRequest = null; });
  return masterRequest;
}
async function goldmFuture(date) {
  await goldmContracts();
  return goldmFutures.filter(row => row.expiry >= date).sort((a, b) => a.expiry.localeCompare(b.expiry))[0] || null;
}
module.exports = { status, loginUrl, exchange, read, dataRead, write, goldmContracts, goldmFuture };
