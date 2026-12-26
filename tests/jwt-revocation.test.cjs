const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const net = require('node:net');
const jwt = require('jsonwebtoken');
const deny = () => assert.fail('Database access forbidden in JWT revocation regression tests');
mongoose.connect = deny; mongoose.createConnection = deny; mongoose.Connection.prototype.openUri = deny;
net.Socket.prototype.connect = deny; mongoose.set('bufferCommands', false);
const secret = crypto.randomBytes(32).toString('hex'); process.env.SECRET_TOKEN = secret;
const Auth = require('../src/models/Auth.service').default;
const storeModule = require('../src/models/TokenRevocation.service');
const Store = storeModule.default;
const Revoked = require('../src/schema/RevokedToken.model').default;
const Member = require('../src/schema/Member.model').default;
const MemberService = require('../src/models/Member.service').default;
const controller = require('../src/controllers/member.controller').default;
const id = '640000000000000000000001';
const member = (authVersion = 0) => ({ _id: id, memberType: 'USER', memberStatus: 'ACTIVE', authVersion });
const signed = (claims = {}, options = {}) => jwt.sign({ _id: id, jti: crypto.randomBytes(32).toString('hex'), av: 0, ...claims }, secret, { algorithm: 'HS256', expiresIn: 3600, ...options });
const response = () => ({ cookies: [], cookie(...args) { this.cookies.push(args); }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
beforeEach(t => { t.mock.method(console, 'log', () => {}); t.mock.method(console, 'error', () => {}); });

function fakeModel() {
  const rows = new Map(), indexes = [{ name: '_id_', key: { _id: 1 }, unique: true }];
  const state = { reads: 0, writes: 0, readError: false, writeError: false, duplicate: false, acknowledged: true };
  const query = action => ({
    read(value) { assert.equal(value, 'primary'); return this; },
    readConcern(value) { assert.equal(value, 'linearizable'); return this; },
    maxTimeMS(value) { assert.equal(value, 5000); return this; }, lean() { return this; },
    exec: async () => action(),
  });
  const model = {
    db: { readyState: 1, db: {} },
    collection: {
      async createIndex(key, options) {
        assert.equal(options.maxTimeMS,5000);
        const { maxTimeMS: _limit, ...indexOptions } = options;
        const old = indexes.find(i => i.name === options.name);
        if (old) assert.deepEqual(old, { key, ...indexOptions }); else indexes.push({ key, ...indexOptions });
      }, listIndexes(options) { assert.equal(options.maxTimeMS,5000); return { toArray: async () => indexes }; },
    },
    exists(filter) { return query(() => { state.reads++; if (state.readError) throw new Error('private database detail'); return rows.has(filter.jtiHash) ? { _id: 'record' } : null; }); },
    findOne(filter) { return query(() => { state.reads++; if (state.readError) throw new Error('private database detail'); return rows.get(filter.jtiHash); }); },
    updateOne(filter, update, options) { return query(() => {
      state.writes++; assert.equal(options.upsert, true); assert.equal(options.writeConcern.w, 'majority');
      if (state.writeError) throw new Error('private write detail');
      const data = update.$setOnInsert; assert.match(data.jtiHash, /^[a-f0-9]{64}$/);
      assert.deepEqual(Object.keys(data).sort(), ['expiresAt','jtiHash','memberId']);
      if (!rows.has(filter.jtiHash)) rows.set(filter.jtiHash, { ...data });
      if (state.duplicate) throw Object.assign(new Error('private index detail'), { code: 11000 });
      return { acknowledged: state.acknowledged };
    }); },
  };
  return { model, rows, indexes, state };
}
async function setup() { const fake = fakeModel(); await storeModule.initializeRevocationStore(fake.model); return { ...fake, store: new Store(fake.model) }; }

test('new tokens have unique secure jti, minimal claims, explicit HS256 and matching lifetime', async () => {
  const values = await Promise.all(Array.from({ length: 100 }, () => new Auth().createToken(member())));
  const claims = values.map(value => jwt.verify(value, secret, { algorithms: ['HS256'] }));
  assert.equal(new Set(claims.map(c => c.jti)).size, 100);
  for (const claim of claims) {
    assert.deepEqual(Object.keys(claim).sort(), ['_id','av','exp','iat','jti']);
    assert.match(claim.jti, /^[a-f0-9]{64}$/); assert.equal(claim.exp - claim.iat, 86400); assert.equal(claim.av, 0);
  }
});
for (const changes of [{ jti: undefined }, { jti: 'short' }, { jti: { $ne: null } }, { av: undefined }, { av: -1 }, { av: 1.5 }, { av: '0' }, { exp: 'invalid' }]) {
  test('malformed revocation claims require reauthentication before any denylist access: '+JSON.stringify(changes), async t => {
    const lookup = t.mock.method(Store.prototype, 'isRevoked', async () => false);
    let token; try { token = signed(changes); } catch {
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ _id: id, jti: crypto.randomBytes(32).toString('hex'), av: 0, iat: Math.floor(Date.now()/1000), ...changes })).toString('base64url');
      const input = header+'.'+payload; token = input+'.'+crypto.createHmac('sha256', secret).update(input).digest('base64url');
    }
    await assert.rejects(new Auth().checkAuth(token), { code: 401 }); assert.equal(lookup.mock.callCount(), 0);
  });
}
test('schema and initialized index definitions require unique hashed identity and absolute-date TTL', async () => {
  assert.equal(Revoked.schema.options.autoCreate, false); assert.equal(Revoked.schema.options.autoIndex, false);
  assert.equal(Revoked.schema.path('jti'), undefined); assert.equal(Revoked.schema.path('token'), undefined);
  const fake = await setup(); storeModule.verifyRevocationIndexes(fake.indexes);
  const definitions = Revoked.schema.indexes();
  assert.ok(definitions.some(([key, options]) => key.jtiHash === 1 && options.unique === true));
  assert.ok(definitions.some(([key, options]) => key.expiresAt === 1 && options.expireAfterSeconds === 0));
});
for (const failure of ['missing', 'not-unique', 'wrong-TTL', 'partial', 'unique-TTL']) test('index verification fails closed: '+failure, async () => {
  const fake = await setup();
  if (failure === 'missing') fake.indexes.splice(1, 1);
  if (failure === 'not-unique') fake.indexes[1].unique = false;
  if (failure === 'wrong-TTL') fake.indexes[2].expireAfterSeconds = 60;
  if (failure === 'partial') fake.indexes[1].partialFilterExpression = { memberId: id };
  if (failure === 'unique-TTL') fake.indexes[2].unique = true;
  assert.throws(() => storeModule.verifyRevocationIndexes(fake.indexes));
});
test('index verification failure clears readiness and another model cannot inherit readiness', async () => {
  const first = await setup(), second = fakeModel(); second.model.db.db = first.model.db.db;
  const identity = new Auth().readIdentity(signed());
  await assert.rejects(new Store(second.model).isRevoked(identity));
  first.indexes[1].unique = false;
  await assert.rejects(storeModule.initializeRevocationStore(first.model,false));
  await assert.rejects(first.store.isRevoked(identity));
});
test('store requires initialization and fails closed after disconnection or a new database handle', async () => {
  const fake = fakeModel(); const store = new Store(fake.model); const identity = new Auth().readIdentity(signed());
  await assert.rejects(store.isRevoked(identity)); await storeModule.initializeRevocationStore(fake.model);
  assert.equal(await store.isRevoked(identity), false); fake.model.db.readyState = 0; await assert.rejects(store.isRevoked(identity));
  fake.model.db.readyState = 1; fake.model.db.db = {}; await assert.rejects(store.isRevoked(identity));
});
test('revocation stores a hash and exact expiration, survives new instances, and is idempotent concurrently', async () => {
  const fake = await setup(), token = signed(), identity = new Auth().readIdentity(token);
  await Promise.all([fake.store.revoke(identity), fake.store.revoke(identity), fake.store.revoke(identity)]);
  assert.equal(fake.rows.size, 1); const record = [...fake.rows.values()][0];
  assert.equal(record.jtiHash, storeModule.hashJti(identity.jti)); assert.notEqual(record.jtiHash, identity.jti);
  assert.equal(record.expiresAt.getTime(), identity.exp*1000); assert.equal(JSON.stringify(record).includes(token), false);
  assert.equal(await new Store(fake.model).isRevoked(identity), true);
  assert.equal(await new Store(fake.model).isRevoked(new Auth().readIdentity(signed())), false);
});
test('duplicate-key races require a durable matching record and do not swallow other failures', async () => {
  const fake = await setup(), identity = new Auth().readIdentity(signed());
  fake.state.duplicate = true; await fake.store.revoke(identity); assert.equal(fake.rows.size, 1);
  fake.rows.get(storeModule.hashJti(identity.jti)).expiresAt = new Date(0);
  await assert.rejects(fake.store.revoke(identity));
});
for (const failure of ['readError','writeError','acknowledged']) test('store fails closed without false success: '+failure, async () => {
  const fake = await setup(), identity = new Auth().readIdentity(signed());
  if (failure === 'readError') { fake.state.readError = true; await assert.rejects(fake.store.isRevoked(identity)); }
  else { fake.state[failure] = failure === 'acknowledged' ? false : true; await assert.rejects(fake.store.revoke(identity)); }
});
test('expired tokens are rejected independently of TTL record presence or deletion timing', async t => {
  const lookup = t.mock.method(Store.prototype, 'isRevoked', async () => true);
  await assert.rejects(new Auth().checkAuth(signed({}, { expiresIn: -1 })), { code: 401 });
  assert.equal(lookup.mock.callCount(), 0);
});
for (const condition of ['revoked','database-failure','old-version']) test('protected middleware never continues for '+condition, async t => {
  t.mock.method(Store.prototype, 'isRevoked', async () => { if (condition === 'database-failure') throw new Error('private storage detail'); return condition === 'revoked'; });
  t.mock.method(MemberService.prototype, 'getActiveMember', async () => member(condition === 'old-version' ? 1 : 0));
  let calls = 0; const res = response(); const req = { cookies: { accessToken: signed() } };
  await controller.verifyAuth(req, res, () => { calls++; });
  assert.equal(calls, 0); assert.equal(req.member, undefined); assert.equal(res.code, condition === 'database-failure' ? 500 : 401);
  assert.equal(JSON.stringify(res.body).includes('private'), false);
});
test('normal protected request uses current version while hiding internal authVersion', async t => {
  t.mock.method(Store.prototype, 'isRevoked', async () => false); t.mock.method(MemberService.prototype, 'getActiveMember', async () => member(3));
  const req = { cookies: { accessToken: signed({ av: 3 }) } }; let calls = 0;
  await controller.verifyAuth(req, response(), () => { calls++; }); assert.equal(calls, 1); assert.equal(req.member.authVersion, undefined);
});
test('real Mongoose projection includes the hidden current authVersion while excluding the password', async t => {
  let projection;
  t.mock.method(Member.collection, 'findOne', (_filter, options, callback) => {
    projection = options.projection; callback(null, member(4));
  });
  const current = await new MemberService().getActiveMember(id);
  assert.equal(current.authVersion,4);
  assert.equal(projection.memberPassword,0);
  assert.notEqual(projection.authVersion,0, 'Hidden version must not disappear from an exclusion projection');
});
test('concurrent/repeated logout persists before success and keeps only the current token revoked', async t => {
  const fake = await setup(), implementation = Store.prototype.revoke;
  t.mock.method(Store.prototype, 'revoke', identity => implementation.call(fake.store, identity));
  t.mock.method(MemberService.prototype, 'getActiveMember', async () => member());
  const token = signed(), results = [response(), response(), response()];
  await Promise.all(results.map(res => controller.logout({ cookies: { accessToken: token } }, res)));
  for (const res of results) { assert.equal(res.code, 200); assert.deepEqual(res.body, { logout: true }); assert.equal(res.cookies[0][2].maxAge, 0); }
  assert.equal(fake.rows.size, 1);
  assert.equal(await fake.store.isRevoked(new Auth().readIdentity(token)), true);
  assert.equal(await fake.store.isRevoked(new Auth().readIdentity(signed())), false);
});
test('logout write failure clears matching cookie but reports generic 500, never successful server logout', async t => {
  t.mock.method(MemberService.prototype, 'getActiveMember', async () => member());
  t.mock.method(Store.prototype, 'revoke', async () => { throw new Error('private write detail'); });
  const res = response(); await controller.logout({ cookies: { accessToken: signed() } }, res);
  assert.equal(res.code, 500); assert.deepEqual(res.body, { code: 500, Message: 'Something went wrong!' }); assert.equal(res.cookies[0][2].maxAge, 0);
});
for (const token of [undefined, '', 'malformed', signed({}, { expiresIn: -1 }), jwt.sign({ _id: id }, secret, { expiresIn: 3600 })]) test('logout rejects invalid/expired/legacy credentials without a revocation write', async t => {
  const write = t.mock.method(Store.prototype, 'revoke', async () => {});
  const res = response(); await controller.logout({ cookies: { accessToken: token } }, res);
  assert.equal(res.code, 401); assert.equal(write.mock.callCount(), 0); assert.equal(res.cookies[0][2].maxAge, 0);
});
test('trusted account/status invalidation atomically increments a compatible missing version without public routes', async t => {
  let version; const writes = [];
  t.mock.method(Member, 'findOneAndUpdate', (filter, update, options) => ({ select() { return this; }, exec: async () => {
    writes.push({ filter, update, options }); version = (version ?? 0)+update.$inc.authVersion; return { authVersion: version };
  } }));
  const service = new MemberService(); assert.equal(await service.invalidateJwtTokens(id), 1);
  assert.equal(await service.setMemberStatus(id, 'BLOCK'), 2); assert.equal(await service.setMemberStatus(id, 'ACTIVE'), 3);
  for (const write of writes) { assert.equal(write.update.$inc.authVersion, 1); assert.equal(write.options.writeConcern.w, 'majority'); assert.equal(write.filter._id, id); }
  assert.throws(() => new Auth().assertCurrentVersion(new Auth().readIdentity(signed()), member(version)), { code: 401 });
  assert.equal(Member.schema.path('authVersion').options.select, false);
});
