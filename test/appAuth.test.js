'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const appAuth = require('../src/appAuth');

function withOwnerConfig(run) {
  const previous = {
    password: process.env.APP_OWNER_PASSWORD,
    secret: process.env.APP_SESSION_SECRET
  };
  process.env.APP_OWNER_PASSWORD = 'test-owner-password';
  process.env.APP_SESSION_SECRET = 'test-session-secret-with-enough-entropy';
  try { return run(); }
  finally {
    if (previous.password == null) delete process.env.APP_OWNER_PASSWORD;
    else process.env.APP_OWNER_PASSWORD = previous.password;
    if (previous.secret == null) delete process.env.APP_SESSION_SECRET;
    else process.env.APP_SESSION_SECRET = previous.secret;
  }
}

function mockRequest(method, token, csrfToken) {
  const headers = { cookie: `${appAuth.COOKIE}=${encodeURIComponent(token)}` };
  if (csrfToken) headers['x-app-csrf'] = csrfToken;
  return { method, headers, get(name) { return headers[String(name).toLowerCase()]; } };
}

function mockResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('owner session permits protected GET requests without a CSRF header', () => withOwnerConfig(() => {
  const session = appAuth.issueSession();
  const req = mockRequest('GET', session.token);
  const res = mockResponse();
  let continued = false;

  appAuth.requireOwnerSession(req, res, () => { continued = true; });

  assert.equal(continued, true);
  assert.equal(req.ownerAuthenticated, true);
}));

test('owner session still requires the CSRF header for write requests', () => withOwnerConfig(() => {
  const session = appAuth.issueSession();
  const req = mockRequest('POST', session.token);
  const res = mockResponse();
  let continued = false;

  appAuth.requireOwnerSession(req, res, () => { continued = true; });

  assert.equal(continued, false);
  assert.equal(res.statusCode, 401);
  assert.match(res.body.error, /Sign in to the private owner account/);
}));

test('owner session accepts write requests with the matching CSRF header', () => withOwnerConfig(() => {
  const session = appAuth.issueSession();
  const req = mockRequest('PUT', session.token, session.csrf);
  const res = mockResponse();
  let continued = false;

  appAuth.requireOwnerSession(req, res, () => { continued = true; });

  assert.equal(continued, true);
  assert.equal(req.ownerAuthenticated, true);
}));
