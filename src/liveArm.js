'use strict';

const appAuth = require('./appAuth');
let armedUntil = 0;
let armedDate = '';

function status(date) {
  const armed = Boolean(armedUntil > Date.now() && armedDate === date);
  if (!armed) { armedUntil = 0; armedDate = ''; }
  return { armed, date: armed ? armedDate : null, expiresAt: armed ? armedUntil : null, configured: Boolean(String(process.env.LIVE_ORDER_ARM_KEY || '')) };
}
function arm(date, suppliedKey) {
  const expected = String(process.env.LIVE_ORDER_ARM_KEY || '');
  if (!expected) throw Object.assign(new Error('LIVE_ORDER_ARM_KEY is not configured on the backend.'), { status: 503 });
  if (!appAuth.safeEqual(expected, suppliedKey)) throw Object.assign(new Error('Arm key is incorrect.'), { status: 401 });
  armedDate = String(date || '');
  armedUntil = Date.now() + 12 * 60 * 60 * 1000;
  return status(armedDate);
}
function disarm() { armedUntil = 0; armedDate = ''; return { armed: false, date: null, expiresAt: null, configured: Boolean(String(process.env.LIVE_ORDER_ARM_KEY || '')) }; }

module.exports = { status, arm, disarm };
