'use strict';
const express = require('express');
const crypto = require('node:crypto');
const auth = require('./appAuth');
const fyers = require('./fyersApi');
const goldmLive = require('./fyersGoldmLive');
const router = express.Router();
const pending = new Map();
router.get('/callback', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  const state = String(req.query.state || '');
  const expires = pending.get(state);
  pending.delete(state);
  if (!expires || expires < Date.now() || typeof req.query.auth_code !== 'string') return res.status(400).type('text').send('FYERS login expired or was cancelled. Start again from Trade Guardian.');
  try {
    await fyers.exchange(req.query.auth_code);
    res.type('text').send('FYERS connected. You can close this tab and return to Trade Guardian.');
  } catch {
    res.status(502).type('text').send('FYERS login could not be completed. Return to Trade Guardian and try again.');
  }
});
router.use(auth.requireOwnerSession);
router.get('/status', async (_req, res) => {
  const status = fyers.status();
  if (!status.tokenConfigured) return res.json({ ...status, connected: false });
  try {
    await fyers.read('/profile');
    res.json({ ...status, connected: true });
  } catch (error) {
    res.json({ ...status, connected: false, error: error.message });
  }
});
router.post('/login', (_req, res) => {
  try {
    for (const [key, expires] of pending) if (expires < Date.now()) pending.delete(key);
    const state = crypto.randomBytes(32).toString('base64url');
    const url = fyers.loginUrl(state);
    pending.set(state, Date.now() + 10 * 60000);
    res.json({ url });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
router.get('/goldm/contracts', async (_req, res) => {
  try { res.json({ ...await goldmLive.nearby(), source: 'FYERS MCX symbol master' }); }
  catch (error) { res.status(502).json({ error: error.message }); }
});
router.get('/goldm/live', (_req, res) => res.json(goldmLive.status()));
router.post('/goldm/live/arm', async (req, res) => {
  try { res.json(await goldmLive.arm(req.body?.input || {}, req.get('X-Live-Order-Key'), req.body?.confirmed === true)); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
router.post('/goldm/live/disarm', async (req, res) => {
  try { res.json(await goldmLive.disarm(req.get('X-Live-Order-Key'), req.body?.reconciled === true)); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
router.post('/goldm/live/resume', async (req, res) => {
  try { res.json(await goldmLive.resume(req.get('X-Live-Order-Key'), req.body?.reconciled === true)); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
module.exports = router;
