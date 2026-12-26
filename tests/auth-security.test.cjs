const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const crypto = require('node:crypto');
const net = require('node:net');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

// Unit tests never load .env or connect, including during application imports.
const denyConnection = () => assert.fail('Database connections forbidden in auth regression tests');
mongoose.connect = denyConnection;
mongoose.createConnection = denyConnection;
mongoose.Connection.prototype.openUri = denyConnection;
net.Socket.prototype.connect = denyConnection;
mongoose.set('bufferCommands', false);
const secret = crypto.randomBytes(32).toString('hex');
process.env.SECRET_TOKEN = secret;
const Member = require('../src/schema/Member.model').default;
const MemberService = require('../src/models/Member.service').default;
const AuthService = require('../src/models/Auth.service').default;
const Revocations = require('../src/models/TokenRevocation.service').default;
const memberController = require('../src/controllers/member.controller').default;
const adminController = require('../src/controllers/admin.controller').default;
const router = require('../src/router').default;
const routerAdmin = require('../src/router-admin').default;
beforeEach(t => {
  t.mock.method(Revocations.prototype, 'isRevoked', async () => false);
  t.mock.method(Revocations.prototype, 'revoke', async () => {});
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
});

const id = '640000000000000000000001';
const fixture = (changes = {}) => ({
  _id: id, memberNick: 'current-member', memberPhone: 'isolated-phone',
  memberStatus: 'ACTIVE', memberType: 'USER', memberPoints: 0, ...changes,
});
function response() {
  return {
    locals: {},
    cookies: [],
    cookie(...args) { this.cookies.push(args); return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = JSON.parse(JSON.stringify(body)); return this; },
    redirect(location) { this.location = location; return this; },
  };
}
function currentMember(t, value, error) {
  return t.mock.method(Member, 'findById', (memberId, projection) => {
    assert.equal(String(memberId), id);
    assert.equal(projection, undefined);
    return { select() { return this; }, read() { return this; }, readConcern() { return this; }, maxTimeMS() { return this; }, lean: () => ({ exec: async () => { if (error) throw error; return value; } }) };
  });
}
const token = (claims = { _id: id }, options = {}) => jwt.sign(typeof claims === 'object' ? { jti: crypto.randomBytes(32).toString('hex'), av: 0, ...claims } : claims, secret, {
  algorithm: 'HS256', ...(typeof claims === 'object' ? { expiresIn: 3600 } : {}), ...options,
});
const unexpectedQuery = () => assert.fail('Unexpected database query');

for (const role of ['ADMIN', 'USER']) {
  test(`Mongoose ObjectId identity uses the current database role ${role} for admin authorization`, async t => {
    const objectId = new mongoose.Types.ObjectId(id);
    const lookup = currentMember(t, fixture({ _id: objectId, memberType: role }));
    const req = { member: fixture({ _id: objectId, memberType: 'ADMIN' }) };
    const res = response();
    let nextCalls = 0;
    await memberController.verifyAdmin(req, res, () => { nextCalls++; });
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(lookup.mock.calls[0].arguments[0], id);
    assert.equal(nextCalls, role === 'ADMIN' ? 1 : 0);
    if (role === 'USER') assert.equal(res.statusCode, 403);
    else assert.equal(req.member.memberType, 'ADMIN');
  });
}

async function expectDenied(middleware, req, res) {
  let nextCalls = 0;
  await middleware(req, res, () => { nextCalls++; });
  // This assertion is outside the middleware's try/catch.
  assert.equal(nextCalls, 0, 'Unauthorized middleware continuation');
}

for (const result of ['error', 'redirect']) {
  test(`negative assertion detects a bypass even when middleware catches errors and returns ${result}`, async () => {
    const bypass = async (req, res, next) => {
      try { next(); throw new Error('Swallowed error'); }
      catch { result === 'error' ? res.status(500).json({ code: 500 }) : res.redirect('/admin/login'); }
    };
    await assert.rejects(expectDenied(bypass, {}, response()), { code: 'ERR_ASSERTION' });
  });
}

test('new JWT contains identity and expiry only, even if the input contains sensitive fields', async () => {
  const signed = await new AuthService().createToken(fixture({ memberPassword: 'sensitive-test-hash', memberAddress: 'private-test-address' }));
  const claims = jwt.verify(signed, secret, { algorithms: ['HS256'] });
  assert.deepEqual(Object.keys(claims).sort(), ['_id', 'av', 'exp', 'iat', 'jti']);
  assert.match(claims.jti, /^[a-f0-9]{64}$/); assert.equal(claims.av, 0);
  assert.equal(claims._id, id);
  assert.equal(claims.exp - claims.iat, 86400);
});

test('legacy JWT without revocable identity requires reauthentication despite cached authorization claims', async () => {
  const legacy = jwt.sign(fixture({ memberType: 'ADMIN', memberPoints: 999 }), secret, { expiresIn: 3600 });
  await assert.rejects(new AuthService().checkAuth(legacy), { code: 401 });
});

test('missing signing secret fails closed without exposing a library error', async () => {
  delete process.env.SECRET_TOKEN;
  const auth = new AuthService();
  process.env.SECRET_TOKEN = secret;
  await assert.rejects(auth.checkAuth(token()), { code: 401, message: 'You are not authenticated, Please login first!' });
  await assert.rejects(auth.createToken(fixture()), { code: 401, message: 'Token creation error!' });
});

for (const [name, credential] of [
  ['missing', undefined], ['null', null], ['empty', ''], ['malformed', 'invalid-token'],
  ['object cookie', { _id: id }], ['array cookie', ['invalid']],
  ['expired', token({ _id: id }, { expiresIn: -1 })],
  ['not yet valid', token({ _id: id }, { notBefore: 3600 })],
  ['wrong signature', jwt.sign({ _id: id }, crypto.randomBytes(32).toString('hex'))],
  ['missing expiry', jwt.sign({ _id: id, jti: crypto.randomBytes(32).toString('hex'), av: 0 }, secret)],
  ['wrong algorithm', token({ _id: id }, { algorithm: 'HS512' })],
  ['missing identity', token({ memberType: 'ADMIN' })],
  ['invalid identity', token({ _id: { $ne: null } })],
  ['invalid ObjectId', token({ _id: 'bad-id' })],
  ['string payload', token('invalid-payload')],
]) {
  test(`${name} credentials return safe 401 before any database query`, async t => {
    const query = t.mock.method(Member, 'findById', unexpectedQuery);
    const res = response();
    await expectDenied(memberController.verifyAuth, { cookies: { accessToken: credential } }, res);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { code: 401, message: 'You are not authenticated, Please login first!' });
    assert.equal(query.mock.callCount(), 0);
  });
}

test('protected customer request uses fresh database profile and role rather than JWT claims', async t => {
  const fresh = fixture();
  const query = currentMember(t, fresh);
  const req = { cookies: { accessToken: token(fixture({ memberType: 'ADMIN', memberPoints: 999 })) } };
  let next = 0;
  await memberController.verifyAuth(req, response(), () => { next++; });
  assert.equal(next, 1);
  assert.deepEqual(req.member, fresh);
  assert.equal(query.mock.callCount(), 1);
  assert.equal(Object.hasOwn(req.member, 'memberPassword'), false);
});

for (const [name, value, status] of [
  ['blocked', fixture({ memberStatus: 'BLOCK' }), 403],
  ['deleted', fixture({ memberStatus: 'DELETE' }), 401],
  ['missing', null, 401],
  ['unrecognized status', fixture({ memberStatus: 'UNKNOWN' }), 401],
]) {
  test(`valid JWT cannot authorize a ${name} account`, async t => {
    currentMember(t, value);
    const req = { cookies: { accessToken: token() } };
    const res = response();
    await expectDenied(memberController.verifyAuth, req, res);
    assert.equal(res.statusCode, status);
    assert.equal(req.member, undefined);
  });
}

test('database lookup failure returns generic 500 and never authorizes', async t => {
  const query = currentMember(t, undefined, new Error('Internal authentication database detail'));
  const res = response();
  await expectDenied(memberController.verifyAuth, { cookies: { accessToken: token() } }, res);
  assert.equal(query.mock.callCount(), 1);
  assert.deepEqual(res.body, { code: 500, Message: 'Something went wrong!' });
  assert.equal(res.statusCode, 500);
});

for (const [name, value, status] of [
  ['demoted', fixture(), 403],
  ['blocked', fixture({ memberType: 'ADMIN', memberStatus: 'BLOCK' }), 403],
  ['deleted', fixture({ memberType: 'ADMIN', memberStatus: 'DELETE' }), 401],
]) {
  test(`JWT admin guard rejects ${name} database account despite cached ADMIN role`, async t => {
    currentMember(t, value);
    const res = response();
    await expectDenied(memberController.verifyAdmin, { member: fixture({ memberType: 'ADMIN' }) }, res);
    assert.equal(res.statusCode, status);
  });
}

test('JWT admin guard permits the current active administrator', async t => {
  const admin = fixture({ memberType: 'ADMIN' });
  currentMember(t, admin);
  const req = { member: fixture() };
  let next = 0;
  await memberController.verifyAdmin(req, response(), () => { next++; });
  assert.equal(next, 1);
  assert.deepEqual(req.member, admin);
});

for (const [name, value, error] of [
  ['demoted', fixture()], ['blocked', fixture({ memberType: 'ADMIN', memberStatus: 'BLOCK' })],
  ['deleted', fixture({ memberType: 'ADMIN', memberStatus: 'DELETE' })], ['missing', null],
  ['database unavailable', undefined, new Error('Internal database detail')],
]) {
  test(`admin session rejects ${name} account and clears cached authorization`, async t => {
    currentMember(t, value, error);
    const req = { session: { member: fixture({ memberType: 'ADMIN' }) } };
    const res = response();
    res.locals.member = req.session.member;
    await expectDenied(adminController.verifyAdminSession, req, res);
    assert.equal(res.location, '/admin/login');
    assert.equal(req.session.member, undefined);
    assert.equal(res.locals.member, undefined);
  });
}

for (const session of [undefined, {}, { member: {} }, { member: { _id: 'bad-id', memberType: 'ADMIN' } }]) {
  test('missing or invalid admin session identity redirects without a database query', async t => {
    const query = t.mock.method(Member, 'findById', unexpectedQuery);
    const res = response();
    await expectDenied(adminController.verifyAdminSession, { session }, res);
    assert.equal(res.location, '/admin/login');
    assert.equal(query.mock.callCount(), 0);
  });
}

test('admin session refreshes current role, status and EJS locals without a password', async t => {
  const admin = fixture({ memberType: 'ADMIN', memberNick: 'fresh-admin' });
  currentMember(t, admin);
  const req = { session: { member: fixture({ memberType: 'USER', memberNick: 'cached-name' }) } };
  const res = response();
  let next = 0;
  await adminController.verifyAdminSession(req, res, () => { next++; });
  assert.equal(next, 1);
  assert.deepEqual(req.session.member, admin);
  assert.deepEqual(res.locals.member, admin);
  assert.equal(Object.hasOwn(res.locals.member, 'memberPassword'), false);
});

test('administrator demotion takes effect on the next request with the same session', async t => {
  let current = fixture({ memberType: 'ADMIN' });
  t.mock.method(Member, 'findById', () => ({ select() { return this; }, read() { return this; }, readConcern() { return this; }, maxTimeMS() { return this; }, lean: () => ({ exec: async () => current }) }));
  const req = { session: { member: fixture({ memberType: 'ADMIN' }) } };
  let next = 0;
  await adminController.verifyAdminSession(req, response(), () => { next++; });
  assert.equal(next, 1);
  current = fixture({ memberType: 'USER' });
  const res = response();
  await expectDenied(adminController.verifyAdminSession, req, res);
  assert.equal(res.location, '/admin/login');
  assert.equal(req.session.member, undefined);
});

for (const body of [{}, { memberNick: { $ne: null }, memberPassword: 'test' }, { memberNick: 'test', memberPassword: ['test'] }]) {
  test('login rejects malformed credentials without querying the database', async t => {
    const query = t.mock.method(Member, 'findOne', unexpectedQuery);
    await assert.rejects(new MemberService().login(body), { code: 401 });
    assert.equal(query.mock.callCount(), 0);
  });
}

test('login rechecks status after bcrypt comparison before issuing credentials', async t => {
  const hash = await bcrypt.hash('isolated-password', 4);
  t.mock.method(Member, 'findOne', () => ({ exec: async () => fixture({ memberPassword: hash }) }));
  currentMember(t, fixture({ memberStatus: 'BLOCK' }));
  await assert.rejects(new MemberService().login({ memberNick: 'current-member', memberPassword: 'isolated-password' }), { code: 403 });
});

test('admin login fails closed when session persistence fails', async t => {
  t.mock.method(MemberService.prototype, 'login', async () => fixture({ memberType: 'ADMIN' }));
  let saves = 0;
  const req = { body: {}, session: {
    regenerate(callback) { callback(); },
    save(callback) { saves++; callback(new Error('Store unavailable')); },
    destroy(callback) { callback(); },
  } };
  const res = response();
  await adminController.processLogin(req, res);
  assert.equal(res.location, '/admin/login');
  assert.equal(req.session.member, undefined);
  assert.equal(saves, 1);
});

test('failed admin login clears previously cached member data', async t => {
  t.mock.method(MemberService.prototype, 'login', async () => { throw new Error('Internal login failure'); });
  const req = { body: {}, session: { member: fixture({ memberType: 'ADMIN' }), destroy(callback) { callback(); } } };
  const res = response();
  await adminController.processLogin(req, res);
  assert.equal(res.location, '/admin/login');
  assert.equal(req.session.member, undefined);
});

test('all existing protected customer and admin routes retain their authorization middleware first', () => {
  for (const routePath of ['/member/detail','/member/update','/order/create','/order/all','/order/cancel/:id']) {
    const route = router.stack.find(layer => layer.route?.path === routePath).route;
    assert.equal(route.stack[0].handle, memberController.verifyAuth);
  }
  const logout = router.stack.find(layer => layer.route?.path === '/member/logout').route;
  assert.equal(logout.stack.length, 1);
  assert.equal(logout.stack[0].handle, memberController.logout); // Validates credentials/status/version and persists idempotent revocation itself.
  for (const routePath of ['/','/product/create','/product/update/:id','/product/delete/:id','/product/all','/order/all','/order/update/:id']) {
    const route = routerAdmin.stack.find(layer => layer.route?.path === routePath).route;
    assert.equal(route.stack[0].handle, adminController.verifyAdminSession);
  }
});
