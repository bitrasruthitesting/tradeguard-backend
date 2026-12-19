'use strict';

const crypto = require('node:crypto');
const COOKIE = 'tg_owner_session';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

function secret() {
  return String(process.env.APP_SESSION_SECRET || process.env.DATABASE_ACCESS_KEY || process.env.APP_DATA_KEY || '');
}
function sign(value) {
  return crypto.createHmac('sha256', secret()).update(value).digest('base64url');
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}
function readCookie(req) {
  const raw = String(req.headers.cookie || '');
  const item = raw.split(';').map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`));
  if (!item) return '';
  try { return decodeURIComponent(item.slice(COOKIE.length + 1)); } catch { return ''; }
}
function sessionFromRequest(req) {
  if (!secret()) return null;
  const token = readCookie(req);
  const split = token.lastIndexOf('.');
  if (split < 1) return null;
  const payload = token.slice(0, split);
  if (!safeEqual(sign(payload), token.slice(split + 1))) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!Number.isFinite(session.exp) || session.exp <= Date.now() || typeof session.csrf !== 'string') return null;
    return session;
  } catch { return null; }
}
function issueSession() {
  if (!secret()) throw new Error('Set APP_SESSION_SECRET or DATABASE_ACCESS_KEY on the backend before signing in.');
  const session = { exp: Date.now() + SESSION_TTL_SECONDS * 1000, csrf: crypto.randomBytes(32).toString('base64url') };
  const payload = Buffer.from(JSON.stringify(session)).toString('base64url');
  return { token: `${payload}.${sign(payload)}`, csrf: session.csrf, maxAge: SESSION_TTL_SECONDS };
}
function setCookie(res, token, maxAge = SESSION_TTL_SECONDS) {
  const secure = process.env.NODE_ENV !== 'development';
  const flags = [`${COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', `Max-Age=${maxAge}`, secure ? 'SameSite=None' : 'SameSite=Lax'];
  if (secure) flags.push('Secure', 'Partitioned');
  res.setHeader('Set-Cookie', flags.join('; '));
}
function clearCookie(res) {
  const secure = process.env.NODE_ENV !== 'development';
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; Max-Age=0; ${secure ? 'SameSite=None; Secure; Partitioned' : 'SameSite=Lax'}`);
}
function isOwnerSession(req, requireCsrf = true) {
  const session = sessionFromRequest(req);
  if (!session) return false;
  return !requireCsrf || safeEqual(session.csrf, req.get('X-App-CSRF'));
}
function requireOwnerSession(req, res, next) {
  const configured = Boolean(process.env.APP_OWNER_PASSWORD && secret());
  if (!configured) return res.status(503).json({ error: 'Private owner sign-in is not configured. Set APP_OWNER_PASSWORD and APP_SESSION_SECRET on the backend.' });
  const method = String(req.method || 'GET').toUpperCase();
  const requiresCsrf = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  if (isOwnerSession(req, requiresCsrf)) { req.ownerAuthenticated = true; return next(); }
  const legacyKeys = [process.env.DATABASE_ACCESS_KEY, process.env.APP_DATA_KEY].filter(Boolean);
  const supplied = req.get('X-App-Data-Key');
  // Legacy API key support is retained for older scripts during rollout.
  if (supplied && legacyKeys.some(key => safeEqual(key, supplied))) return next();
  return res.status(401).json({ error: 'Sign in to the private owner account to access saved workspace data.' });
}

module.exports = { COOKIE, SESSION_TTL_SECONDS, safeEqual, sessionFromRequest, issueSession, setCookie, clearCookie, isOwnerSession, requireOwnerSession };
