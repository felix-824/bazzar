const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');

// These local HTTP tests use MemoryStore and mocked member/product/order services, never a database.
const denyDatabase = () => assert.fail('Database access forbidden in cookie/session regression tests');
mongoose.connect = denyDatabase;
mongoose.createConnection = denyDatabase;
mongoose.Connection.prototype.openUri = denyDatabase;
mongoose.set('bufferCommands', false);
process.env.SECRET_TOKEN = crypto.randomBytes(32).toString('hex');
const security = require('../src/libs/security');
const MemberService = require('../src/models/Member.service').default;
const Revocations = require('../src/models/TokenRevocation.service').default;
const ProductService = require('../src/models/Product.service').default;
const OrderService = require('../src/models/Order.service').default;
const memberController = require('../src/controllers/member.controller').default;
const adminController = require('../src/controllers/admin.controller').default;
const router = require('../src/router').default;
const routerAdmin = require('../src/router-admin').default;
const dev = () => security.getSecurityConfig({ NODE_ENV: 'test' });
const prod = proxy => security.getSecurityConfig({ NODE_ENV: 'production', PUBLIC_ORIGIN: 'https://market.example', TRUST_PROXY: proxy });
const secret = crypto.randomBytes(32).toString('hex');
const fixture = { _id: '640000000000000000000001', memberType: 'ADMIN', memberStatus: 'ACTIVE', memberNick: 'mock-admin', memberPoints: 0 };

beforeEach(t => {
  t.mock.method(Revocations.prototype, 'isRevoked', async () => false);
  t.mock.method(Revocations.prototype, 'revoke', async () => {});
  const keys = ['NODE_ENV','PUBLIC_ORIGIN','FRONTEND_ORIGIN','TRUST_PROXY'];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.NODE_ENV = 'test';
  t.after(() => { for (const key of keys) original[key] === undefined ? delete process.env[key] : process.env[key] = original[key]; });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
});

function useProductionEnvironment() {
  process.env.NODE_ENV = 'production';
  process.env.PUBLIC_ORIGIN = 'https://market.example';
  process.env.TRUST_PROXY = 'loopback';
}

async function localApp(t, config = dev()) {
  const app = express();
  const store = new session.MemoryStore();
  const state = { accepted: 0, lastSessionId: undefined };
  security.installRequestSecurity(app, config);
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  app.use(security.secureSession(store, secret, config));
  app.use((req, res, next) => {
    res.locals.member = req.session.member;
    res.on('finish', () => { state.lastSessionId = req.sessionID; });
    next();
  });
  app.set('view engine', 'ejs');
  app.set('views', path.resolve(__dirname, '../src/views'));
  app.post('/_fixture/session', (req, res) => {
    req.session.marker = 'must-disappear-on-login';
    req.session.save(err => err ? res.sendStatus(500) : res.sendStatus(204));
  });
  app.post('/accepted', (req, res) => { state.accepted++; res.json({ accepted: true }); });
  app.post('/_fixture/parser', (req, res) => {
    state.accepted++;
    res.json({ body: req.body, query: req.query });
  });
  app.get('/safe', (req, res) => res.json({ safe: true }));
  app.use('/admin', routerAdmin);
  app.use('/', router);
  const server = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
  t.after(async () => { server.closeIdleConnections(); await new Promise(resolve => server.close(resolve)); await new Promise(resolve => store.clear(resolve)); });
  return { app, store, state, base: `http://127.0.0.1:${server.address().port}` };
}

async function request(target, route, { origin = 'http://localhost:5173', headers = {}, method = 'POST', body = '{}', jar } = {}) {
  const requestHeaders = { ...headers };
  if (origin !== null) requestHeaders.Origin = origin;
  if (jar?.value) requestHeaders.Cookie = jar.value;
  if (typeof body === 'string' && !requestHeaders['Content-Type']) requestHeaders['Content-Type'] = 'application/json';
  const response = await fetch(`${target.base}${route}`, {
    method, headers: requestHeaders, ...(method === 'GET' ? {} : { body }), redirect: 'manual', signal: AbortSignal.timeout(10000),
  });
  const cookies = response.headers.getSetCookie();
  if (jar) for (const cookie of cookies) if (cookie.startsWith('connect.sid=')) jar.value = /Max-Age=0(?:;|$)/i.test(cookie) ? '' : cookie.split(';')[0];
  const text = await response.text();
  return { status: response.status, cookies, text, location: response.headers.get('location'), headers: response.headers };
}
const stored = (store, id) => new Promise((resolve, reject) => store.get(id, (err, value) => err ? reject(err) : resolve(value)));

test('local and production cookie attributes preserve TTLs, host-only scope and matching clear attributes', () => {
  for (const config of [dev(), prod('loopback')]) {
    const cookie = security.authCookieOptions(config);
    assert.deepEqual(cookie, { httpOnly: true, secure: config.production, sameSite: 'lax', path: '/', maxAge: 86400000 });
    const options = security.sessionOptions(new session.MemoryStore(), secret, config);
    assert.deepEqual(options.cookie, { httpOnly: true, secure: config.production, sameSite: 'lax', path: '/', maxAge: 21600000 });
    assert.equal(options.name, 'connect.sid');
    assert.equal(options.saveUninitialized, false);
    assert.equal(options.resave, false);
  }
});

test('session store without touch retains resave for expiry compatibility', () => {
  const options = security.sessionOptions(new session.Store(), secret, dev());
  assert.equal(options.resave, true);
  const source = fs.readFileSync(require.resolve('connect-mongodb-session'), 'utf8');
  assert.equal(/prototype\.touch\s*=/.test(source), false);
});

for (const [name, env] of [
  ['missing production origin', { NODE_ENV: 'production' }],
  ['HTTP production origin', { NODE_ENV: 'production', PUBLIC_ORIGIN: 'http://market.example' }],
  ['unsafe proxy trust', { TRUST_PROXY: 'true' }],
  ['numeric proxy trust', { TRUST_PROXY: '1' }],
  ['origin with credentials', { PUBLIC_ORIGIN: 'https://user:placeholder@market.example' }],
  ['origin with path', { PUBLIC_ORIGIN: 'http://localhost:3001/path' }],
]) {
  test(`invalid security configuration fails closed: ${name}`, () => assert.throws(() => security.getSecurityConfig(env)));
}

test('missing session secret and short production secret fail startup validation', () => {
  assert.throws(() => security.sessionOptions(new session.MemoryStore(), undefined, dev()));
  assert.throws(() => security.sessionOptions(new session.MemoryStore(), 'short', prod('loopback')));
});

for (const [name, origin, headers] of [
  ['missing source', null, {}], ['null origin', 'null', { Referer: 'http://localhost:5173/profile' }],
  ['untrusted origin', 'https://evil.example', {}], ['suffix origin', 'http://localhost:5173.evil.example', {}],
  ['valid hostname suffix spoof', 'http://localhost.evil.example:5173', {}],
  ['same-site untrusted origin', 'http://evil.localhost:5173', { 'Sec-Fetch-Site': 'same-site' }],
  ['cross-site metadata', 'http://localhost:5173', { 'Sec-Fetch-Site': 'cross-site' }],
  ['untrusted origin with trusted referer', 'https://evil.example', { Referer: 'http://localhost:5173/profile' }],
  ['untrusted referer', null, { Referer: 'https://evil.example/profile' }],
]) {
  test(`CSRF rejects ${name} before state changes`, async t => {
    const target = await localApp(t);
    const response = await request(target, '/accepted', { origin, headers });
    assert.equal(response.status, 403);
    assert.equal(target.state.accepted, 0);
    assert.equal(response.cookies.length, 0);
  });
}

test('trusted frontend origin and trusted Referer fallback work, safe GET needs no source headers', async t => {
  const target = await localApp(t);
  const allowed = await request(target, '/accepted');
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
  assert.equal((await request(target, '/accepted', { origin: null, headers: { Referer: 'http://localhost:3001/admin' } })).status, 200);
  assert.equal((await request(target, '/safe', { origin: null, method: 'GET' })).status, 200);
  assert.equal(target.state.accepted, 2);
});

test('Express upgrade preserves JSON customer fields and shallow nested EJS form parsing', async t => {
  const target = await localApp(t);
  const fields = { memberNick: 'compat-user', memberPhone: '01012345678', memberAddress: 'Test address' };
  const json = await request(target, '/_fixture/parser', { body: JSON.stringify(fields) });
  assert.equal(json.status, 200);
  assert.deepEqual(JSON.parse(json.text).body, fields);
  const form = await request(target, '/_fixture/parser', {
    body: 'productName=Apple&productPrice=12&filter[status]=ACTIVE',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(form.status, 200);
  assert.deepEqual(JSON.parse(form.text).body, { productName: 'Apple', productPrice: '12', filter: { status: 'ACTIVE' } });
  assert.equal(target.state.accepted, 2);
});

test('upgraded query parser preserves repeated arrays above 20 and indexed arrays through index 999', async t => {
  const target = await localApp(t);
  const values = Array.from({ length: 25 }, (_, i) => String(i));
  const params = new URLSearchParams(values.map(value => ['tag', value]));
  params.set('indexed[999]', 'last');
  const response = await request(target, `/_fixture/parser?${params}`);
  assert.equal(response.status, 200);
  const { query } = JSON.parse(response.text);
  assert.deepEqual(query.tag, values);
  assert.deepEqual(query.indexed, ['last']);
});

test('upgraded URL-encoded parser rejects nesting beyond depth 32 before route or session writes', async t => {
  const target = await localApp(t);
  const response = await request(target, '/_fixture/parser', {
    body: `field${'[nested]'.repeat(33)}=value`,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(response.status, 400);
  assert.equal(target.state.accepted, 0);
  assert.equal(response.cookies.length, 0);
  const sessions = await new Promise((resolve, reject) => target.store.all((err, sessions) => err ? reject(err) : resolve(sessions)));
  assert.equal(Object.keys(sessions).length, 0);
});

for (const format of ['JSON', 'URL-encoded']) {
  test(`Express upgrade retains default 100 KiB ${format} request limit`, async t => {
    const target = await localApp(t);
    const value = 'x'.repeat(101 * 1024);
    const response = await request(target, '/_fixture/parser', format === 'JSON'
      ? { body: JSON.stringify({ value }) }
      : { body: `value=${value}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    assert.equal(response.status, 413);
    assert.equal(target.state.accepted, 0);
    assert.equal(response.cookies.length, 0);
  });
}

test('malformed JSON and excessive form parameters fail before business handlers', async t => {
  const target = await localApp(t);
  assert.equal((await request(target, '/_fixture/parser', { body: '{' })).status, 400);
  const response = await request(target, '/_fixture/parser', {
    body: Array.from({ length: 1001 }, (_, i) => `p${i}=x`).join('&'),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(response.status, 413);
  assert.equal(target.state.accepted, 0);
});

test('CSRF rejection precedes upgraded body-parser errors', async t => {
  const target = await localApp(t);
  const response = await request(target, '/_fixture/parser', { origin: 'http://localhost.evil.example:5173', body: '{' });
  assert.equal(response.status, 403);
  assert.equal(target.state.accepted, 0);
  assert.equal(response.cookies.length, 0);
});

test('trusted storefront checkout preflight permits the idempotency header with credentials', async t => {
  const target = await localApp(t);
  const response = await request(target, '/order/create', { method: 'OPTIONS', headers: {
    'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,idempotency-key',
  } });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
  assert.match(response.headers.get('access-control-allow-headers'), /idempotency-key/i);
  assert.equal(target.state.accepted, 0);
});

for (const type of ['JSON','form','multipart']) {
  test(`CSRF covers legitimate and unauthorized ${type} requests`, async t => {
    const target = await localApp(t);
    const make = () => {
      if (type === 'multipart') { const body = new FormData(); body.append('value','test'); return { body }; }
      if (type === 'form') return { body: 'value=test', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } };
      return { body: JSON.stringify({ value: 'test' }) };
    };
    assert.equal((await request(target, '/accepted', make())).status, 200);
    assert.equal((await request(target, '/accepted', { ...make(), origin: 'https://evil.example' })).status, 403);
    assert.equal(target.state.accepted, 1);
  });
}

test('forwarded HTTPS is ignored without explicit proxy trust', async t => {
  const target = await localApp(t, prod(undefined));
  const response = await request(target, '/accepted', { origin: 'https://market.example', headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '127.0.0.1' } });
  assert.equal(response.status, 403);
  assert.equal(target.state.accepted, 0);
});

test('only loopback proxy addresses are trusted and trusted HTTPS enables secure session cookies', async t => {
  const target = await localApp(t, prod('loopback'));
  const trust = target.app.get('trust proxy fn');
  assert.equal(trust('127.0.0.1'), true);
  assert.equal(trust('::1'), true);
  assert.equal(trust('198.51.100.9'), false);
  assert.equal((await request(target, '/_fixture/session', { origin: 'https://market.example' })).status, 403);
  const response = await request(target, '/_fixture/session', { origin: 'https://market.example', headers: { 'X-Forwarded-Proto': 'https' } });
  assert.equal(response.status, 204);
  assert.equal(response.cookies.some(cookie => /Secure/i.test(cookie) && /HttpOnly/i.test(cookie) && /SameSite=Lax/i.test(cookie) && /Path=\//i.test(cookie)), true);
});

for (const production of [false, true]) {
  test(`${production ? 'production proxy' : 'local HTTP'} mocked ADMIN login regenerates ID, EJS form uses POST and logout destroys session`, async t => {
    if (production) useProductionEnvironment();
    t.mock.method(MemberService.prototype, 'login', async () => ({ ...fixture }));
    t.mock.method(MemberService.prototype, 'getActiveMember', async () => ({ ...fixture }));
    t.mock.method(ProductService.prototype, 'getAllProductsByAdmin', async () => []);
    t.mock.method(OrderService.prototype, 'getAllOrdersByAdmin', async () => []);
    const target = await localApp(t, production ? prod('loopback') : dev());
    const options = production ? { origin: 'https://market.example', headers: { 'X-Forwarded-Proto': 'https' } } : {};
    const jar = {};
    assert.equal((await request(target, '/_fixture/session', { ...options, jar })).status, 204);
    const oldId = target.state.lastSessionId;
    const oldCookie = jar.value;
    const login = await request(target, '/admin/login', { ...options, jar });
    assert.equal(login.status, 302);
    assert.equal(login.location, '/admin');
    const newId = target.state.lastSessionId;
    assert.equal(newId === oldId, false);
    assert.equal(jar.value === oldCookie, false);
    assert.equal(await stored(target.store, oldId), undefined);
    const saved = await stored(target.store, newId);
    assert.equal(saved.member.memberType, 'ADMIN');
    assert.equal(saved.marker, undefined);
    assert.equal(Object.hasOwn(saved.member, 'memberPassword'), false);
    const page = await request(target, '/admin', { ...options, jar, method: 'GET' });
    assert.equal(page.status, 200);
    assert.match(page.text, /<form action="\/admin\/logout" method="POST">/);
    assert.equal((await request(target, '/admin/logout', { ...options, jar, method: 'GET' })).status, 405);
    assert.ok((await stored(target.store, newId)).member);
    const logout = await request(target, '/admin/logout', { ...options, jar });
    assert.equal(logout.status, 302);
    assert.equal(logout.location, '/admin/login');
    assert.equal(await stored(target.store, newId), undefined);
    assert.equal(jar.value, '');
    assert.equal(logout.cookies.some(cookie => /Max-Age=0/i.test(cookie) && /SameSite=Lax/i.test(cookie) && /HttpOnly/i.test(cookie) && (!production || /Secure/i.test(cookie))), true);
  });
}

for (const production of [false, true]) {
  test(`${production ? 'production proxy' : 'local HTTP'} real JWT response and logout headers have matching cookie flags (mocked member lookup)`, async t => {
    if (production) useProductionEnvironment();
    const user = { ...fixture, memberType: 'USER' };
    t.mock.method(MemberService.prototype, 'login', async () => user);
    t.mock.method(MemberService.prototype, 'getActiveMember', async () => user);
    const target = await localApp(t, production ? prod('loopback') : dev());
    const options = production ? { origin: 'https://market.example', headers: { 'X-Forwarded-Proto': 'https' } } : {};
    const login = await request(target, '/member/login', options);
    assert.equal(login.status, 200);
    const cookie = login.cookies.find(cookie => cookie.startsWith('accessToken='));
    assert.equal(Boolean(cookie), true);
    assert.equal(/HttpOnly/i.test(cookie) && /SameSite=Lax/i.test(cookie) && /Path=\//i.test(cookie) && /Max-Age=86400/i.test(cookie), true);
    assert.equal(/; Secure(?:;|$)/i.test(cookie), production);
    const logout = await request(target, '/member/logout', { ...options, headers: { ...options.headers, Cookie: cookie.split(';')[0] } });
    assert.equal(logout.status, 200);
    const cleared = logout.cookies.find(cookie => cookie.startsWith('accessToken='));
    assert.equal(/Max-Age=0/i.test(cleared) && /HttpOnly/i.test(cleared) && /SameSite=Lax/i.test(cleared) && /Path=\//i.test(cleared), true);
    assert.equal(/; Secure(?:;|$)/i.test(cleared), production);
  });
}

for (const production of [false, true]) {
  test(`${production ? 'production' : 'local'} JWT cookie creation and clearing use identical security attributes`, () => {
    if (production) useProductionEnvironment();
    const cookies = [];
    const res = { cookie(...args) { cookies.push(args); } };
    const created = security.authCookieOptions();
    security.clearAuthCookie(res);
    const { maxAge, ...createAttributes } = created;
    const { maxAge: clearedAge, ...clearAttributes } = cookies[0][2];
    assert.deepEqual(clearAttributes, createAttributes);
    assert.equal(clearedAge, 0);
    assert.equal(maxAge, 86400000);
  });
}

for (const failure of ['regenerate','save']) {
  test(`mocked ADMIN ${failure} error fails closed without successful login`, async t => {
    t.mock.method(MemberService.prototype, 'login', async () => ({ ...fixture }));
    const counts = { regenerate: 0, save: 0, destroy: 0 };
    const req = { body: {}, session: {
      member: { ...fixture },
      regenerate(callback) { counts.regenerate++; callback(failure === 'regenerate' ? new Error('internal regeneration detail') : undefined); },
      save(callback) { counts.save++; callback(failure === 'save' ? new Error('internal save detail') : undefined); },
      destroy(callback) { counts.destroy++; callback(new Error('internal cleanup detail')); },
    } };
    const res = { cookies: [], cookie(...args) { this.cookies.push(args); }, redirect(location) { this.location = location; } };
    await adminController.processLogin(req, res);
    assert.equal(res.location, '/admin/login');
    assert.equal(req.session.member, undefined);
    assert.equal(counts.regenerate, 1);
    assert.equal(counts.save, failure === 'regenerate' ? 0 : 1);
    assert.equal(counts.destroy, 1);
    assert.equal(res.cookies[0][2].maxAge, 0);
  });
}

test('admin logout destruction error returns generic 500 and still clears matching cookie', async () => {
  const res = {
    cookies: [], cookie(...args) { this.cookies.push(args); },
    status(code) { this.code = code; return this; }, json(body) { this.body = body; },
    redirect() { this.redirected = true; },
  };
  await adminController.logout({ session: { destroy(callback) { callback(new Error('internal store detail')); } } }, res);
  assert.equal(res.code, 500);
  assert.deepEqual(res.body, { code: 500, Message: 'Something went wrong!' });
  assert.equal(res.redirected, undefined);
  assert.equal(res.cookies[0][2].maxAge, 0);
});

test('session store lookup error fails closed with a generic response and no route continuation', async t => {
  const target = await localApp(t);
  const jar = {};
  assert.equal((await request(target, '/_fixture/session', { jar })).status, 204);
  t.mock.method(target.store, 'get', (_id, callback) => callback(new Error('Internal session store detail')));
  const response = await request(target, '/accepted', { jar });
  assert.equal(response.status, 500);
  assert.deepEqual(JSON.parse(response.text), { code: 500, Message: 'Something went wrong!' });
  assert.equal(target.state.accepted, 0);
});

test('admin login EJS and all existing EJS mutations use POST forms', async t => {
  const target = await localApp(t);
  const page = await request(target, '/admin/login', { method: 'GET', origin: null });
  assert.equal(page.status, 200);
  assert.match(page.text, /action="\/admin\/login"[\s\S]*?method="POST"/i);
  for (const file of ['products.ejs','orders.ejs','includes/sidebar.ejs']) {
    const source = fs.readFileSync(path.join(__dirname, '../src/views', file), 'utf8').replace(/<%[\s\S]*?%>/g, 'EJS');
    for (const form of source.matchAll(/<form\b[^>]*>/gi)) assert.match(form[0], /method="POST"/i);
  }
});
