// Opt-in real HTTP/Atlas smoke test; intentionally separate from mocked npm test.
// Run from bazzar: node --require ts-node/register tests/member-security.http.cjs --env-test <absolute .env.test path>
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const dotenv = require('dotenv');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { spawn } = require('node:child_process');

// Application logs can contain documents or driver errors. Emit only controlled summaries.
for (const method of ['log', 'error', 'warn', 'debug', 'info']) console[method] = () => {};
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const DATABASE = 'bazzar_test';
const USER = 'bazzar_test_user';
const run = crypto.randomUUID();
const prefix = `bazzar-smoke-${run}`;
const password = crypto.randomBytes(24).toString('hex');
const replacementPassword = crypto.randomBytes(24).toString('hex');
const names = new Set(['normal', 'protected', 'multipart'].map(name => `${prefix}-${name}`));
const phones = new Set([...names].map(name => `${name}-phone`));
const owned = new Map();
const outcomes = [];
const sharp = require('sharp');
let png;
const injectedId = new mongoose.Types.ObjectId();
let stage = 'configuration';
let authVerified = false;
let tempRoot;
let server;
let Member;
let Revoked;
let revocationBaseline = 0;
let envTestFile;
const ownedTokenHashes = new Set();
let faultHash;
let realRevocationWriteFaults = 0;
let base;
let baselineCount;
let writeCount = 0;
let safetyBlocks = 0;
let orphanUploadsObserved = 0;
let cleanup;
let concurrentMemberWriteAttempts = 0;
let sessionStore;
let fixtureSessionId;
let cleanupStage = 'not_started';
const fixtureKey = crypto.randomBytes(32).toString('hex');

function databaseGuard() {
  assert.equal(authVerified, true);
  assert.equal(mongoose.connection.readyState, 1);
  assert.equal(mongoose.connection.name, DATABASE);
  assert.equal(mongoose.connection.db.databaseName, DATABASE);
}

function installWriteGuards() {
  // Forward actual driver operations, never fabricate results. A blocked write fails the test.
  const collection = Member.collection;
  const insert = collection.insertOne.bind(collection);
  collection.insertOne = (document, ...args) => {
    try {
      databaseGuard();
      assert.equal(names.has(document.memberNick), true);
      assert.equal(phones.has(document.memberPhone), true);
      assert.equal(document.memberType, 'USER');
      assert.equal(document.memberStatus, 'ACTIVE');
      assert.equal(document.memberPoints, 0);
      assert.equal(document.authVersion, 0);
      assert.notEqual(String(document._id), String(injectedId));
    } catch (error) { safetyBlocks++; throw error; }
    owned.set(String(document._id), document.memberPhone);
    writeCount++;
    return insert(document, ...args);
  };
  const update = collection.findOneAndUpdate.bind(collection);
  collection.findOneAndUpdate = (filter, changes, options, ...args) => {
    try {
      databaseGuard();
      assert.equal(owned.has(String(filter._id)), true);
      assert.notEqual(options.upsert, true);
      const versionChange = changes.$inc?.authVersion === 1 && Object.keys(changes.$inc).length === 1 && Array.isArray(filter.$or);
      if (versionChange) {
        assert.equal(options.writeConcern.w, 'majority');
        for (const key of Object.keys(changes.$set || {})) assert.ok(['memberStatus','updatedAt'].includes(key));
        if (changes.$set?.memberStatus) assert.ok(['ACTIVE','BLOCK','DELETE'].includes(changes.$set.memberStatus));
        for (const key of Object.keys(changes)) assert.ok(['$inc','$set','$setOnInsert'].includes(key));
        writeCount++; return update(filter, changes, options, ...args);
      }
      const protectedKeys = new Set(['memberType', 'memberStatus', 'memberPoints', 'memberPassword', 'authVersion', '_id']);
      for (const [operator, fields] of Object.entries(changes)) {
        assert.equal(['$set', '$setOnInsert'].includes(operator), true);
        for (const key of Object.keys(fields)) assert.equal(protectedKeys.has(key), false);
      }
    } catch (error) { safetyBlocks++; throw error; }
    writeCount++;
    return update(filter, changes, options, ...args);
  };
  const revoke = Revoked.collection.updateOne.bind(Revoked.collection);
  Revoked.collection.updateOne = (filter, changes, options, ...args) => {
    databaseGuard(); const record = changes.$setOnInsert;
    assert.ok(ownedTokenHashes.has(filter.jtiHash)); assert.equal(record.jtiHash, filter.jtiHash);
    assert.ok(owned.has(String(record.memberId))); assert.ok(record.expiresAt instanceof Date);
    assert.equal(options.upsert, true); assert.equal(options.writeConcern.w, 'majority');
    assert.deepEqual(Object.keys(changes), ['$setOnInsert']);
    for (const key of Object.keys(record)) assert.ok(['jtiHash','memberId','expiresAt','__v','_id'].includes(key));
    if (filter.jtiHash === faultHash) {
      // Real server error, not a fabricated DB result. Only this run's owned token is affected.
      realRevocationWriteFaults++;
      return revoke(filter, changes, { ...options, writeConcern: { w: `bazzar_test_unknown_${run}`, wtimeout: 5000 } }, ...args);
    }
    return revoke(filter, changes, options, ...args);
  };
}

async function check(name, action) {
  stage = name;
  await action();
  outcomes.push(name);
  emit({ test: name, result: 'PASS' });
}

async function request(route, { json, form, jar, method = 'POST', origin = 'http://localhost:5173', headers: suppliedHeaders = {} } = {}) {
  databaseGuard(); // Check the selected database before every request that could write.
  const headers = {};
  if (origin !== null) headers.Origin = origin;
  Object.assign(headers, suppliedHeaders);
  const cookiesSent = [jar?.value, jar?.session].filter(Boolean);
  if (cookiesSent.length) headers.Cookie = cookiesSent.join('; ');
  if (route.startsWith('/_smoke/')) headers['X-Smoke-Key'] = fixtureKey;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}${route}`, {
    method, headers, body: json !== undefined ? JSON.stringify(json) : form,
    redirect: 'manual', signal: AbortSignal.timeout(20000),
  });
  const cookies = response.headers.getSetCookie();
  if (jar) for (const cookie of cookies) {
    if (cookie.startsWith('connect.sid=')) jar.session = /Max-Age=0(?:;|$)/i.test(cookie) ? '' : cookie.split(';')[0];
    if (!cookie.startsWith('accessToken=')) continue;
    jar.value = /Max-Age=0(?:;|$)/i.test(cookie) ? '' : cookie.split(';')[0];
    if (jar.value) {
      const claims = jwt.verify(decodeURIComponent(jar.value.slice('accessToken='.length)), process.env.SECRET_TOKEN, { algorithms: ['HS256'] });
      assert.ok(owned.has(String(claims._id))); assert.match(claims.jti, /^[a-f0-9]{64}$/);
      ownedTokenHashes.add(crypto.createHash('sha256').update(claims.jti).digest('hex'));
    }
  }
  const text = await response.text();
  const body = text && response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : undefined;
  return { status: response.status, body, cookies, location: response.headers.get('location') };
}

async function connectTestDatabase(uri) {
  authVerified = false;
  await mongoose.connect(uri, {
    ...require('../src/libs/auth-deadline').DATABASE_TIMEOUTS,
    autoCreate: false, autoIndex: false, bufferCommands: false,
  });
  assert.equal(mongoose.connection.name, DATABASE);
  assert.equal(mongoose.connection.db.databaseName, DATABASE);
  const auth = (await mongoose.connection.db.command({ connectionStatus: 1 })).authInfo;
  assert.equal(auth.authenticatedUsers.some(user => user.user === USER), true);
  assert.ok(auth.authenticatedUserRoles.length);
  assert.equal(auth.authenticatedUserRoles.every(role => role.db === DATABASE && role.role === 'readWrite'), true);
  authVerified = true;
  databaseGuard();
  if (Revoked) await require('../src/models/TokenRevocation.service').initializeRevocationStore(Revoked);
}

async function setTestStatus(id, status) {
  databaseGuard();
  assert.equal(owned.has(String(id)), true);
  assert.equal(['ACTIVE','BLOCK','DELETE'].includes(status), true);
  // Trusted test setup changes only this run's account status, never a database role.
  await new (require('../src/models/Member.service').default)().setMemberStatus(String(id), status);
  assert.equal((await document(id)).memberStatus, status);
}

async function cachedAdminSession(id, jar) {
  assert.equal((await request('/_smoke/admin-session', { jar, json: { id: String(id) } })).status, 204);
  assert.ok(jar.session);
}

async function verifySessionCleared() {
  const value = await new Promise((resolve, reject) => sessionStore.get(fixtureSessionId, (err, value) => err ? reject(err) : resolve(value)));
  assert.equal(value?.member, undefined);
}

const snapshot = (value) => JSON.parse(JSON.stringify(value));
async function document(id) {
  databaseGuard();
  const value = await Member.findById(id).select('+authVersion').lean().exec();
  assert.ok(value);
  return value;
}

function protectedValues(value) {
  return snapshot({
    _id: value._id, memberType: value.memberType, memberStatus: value.memberStatus,
    memberPoints: value.memberPoints, memberPassword: value.memberPassword, createdAt: value.createdAt,
    authVersion: value.authVersion,
  });
}

function safeError(response, message) {
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { code: 400, message });
}

async function verifySignup(response, nick) {
  assert.equal(response.status, 201);
  assert.equal(response.body.member.memberNick, nick);
  assert.equal(Object.hasOwn(response.body.member, 'memberPassword'), false);
  const saved = await document(response.body.member._id);
  assert.equal(saved.memberNick, nick);
  assert.equal(saved.memberType, 'USER');
  assert.equal(saved.memberStatus, 'ACTIVE');
  assert.equal(saved.memberPoints, 0);
  assert.notEqual(String(saved._id), String(injectedId));
  assert.equal(await bcrypt.compare(password, saved.memberPassword), true);
  assert.notEqual(new Date(saved.createdAt).getUTCFullYear(), 2000);
  return saved;
}

async function imageFiles() {
  const root = path.join(tempRoot, 'uploads', 'members');
  return (await fs.readdir(root, { recursive: true, withFileTypes: true })).filter(item => item.isFile())
    .map(item => path.relative(root, path.join(item.parentPath || item.path, item.name))).sort();
}

async function verifyImage(saved) {
  assert.match(saved.memberImage, /^uploads\/members\/managed\/[a-f0-9-]+\.png$/);
  const file = path.resolve(tempRoot, saved.memberImage);
  assert.equal(path.dirname(file), path.join(tempRoot, 'uploads', 'members', 'managed'));
  const stored = await fs.readFile(file);
  assert.deepEqual(await sharp(stored).raw().toBuffer(), await sharp(png).raw().toBuffer());
  const response = await fetch(`${base}/${saved.memberImage}`, { signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), stored);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
}

async function main() {
  const option = process.argv.indexOf('--env-test');
  assert.ok(option >= 0 && process.argv[option + 1]);
  const configFile = path.resolve(process.argv[option + 1]);
  envTestFile = configFile;
  assert.equal(path.basename(configFile), '.env.test');
  const config = dotenv.parse(await fs.readFile(configFile)); // No dotenv.config(), .env, or environment fallback.
  assert.ok(config.MONGO_TEST);
  const uri = new URL(config.MONGO_TEST);
  assert.equal(['mongodb:', 'mongodb+srv:'].includes(uri.protocol), true);
  assert.equal(decodeURIComponent(uri.pathname.slice(1)), DATABASE);
  assert.equal(decodeURIComponent(uri.username), USER);
  assert.ok(uri.password);
  assert.equal(uri.searchParams.has('dbName'), false);
  delete process.env.MONGO_URL;
  process.env.NODE_ENV = 'test';
  process.env.PUBLIC_ORIGIN = 'http://localhost:3001';
  process.env.FRONTEND_ORIGIN = 'http://localhost:5173';
  delete process.env.TRUST_PROXY;
  process.env.SECRET_TOKEN = crypto.randomBytes(32).toString('hex');
  mongoose.set('autoCreate', false);
  mongoose.set('autoIndex', false);
  mongoose.set('debug', false);
  mongoose.set('bufferCommands', false);
  png = await sharp({ create: { width: 8, height: 6, channels: 4, background: '#127744' } }).png().toBuffer();
  stage = 'database_connection';
  await connectTestDatabase(config.MONGO_TEST);
  emit({ isolation: 'PASS', database: DATABASE, restricted_readWrite: true, credentials_source: '.env.test', production_env_loaded: false });

  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'bazzar-http-smoke-'));
  await fs.mkdir(path.join(tempRoot, 'uploads', 'members'), { recursive: true });
  process.env.UPLOAD_ROOT = path.join(tempRoot, 'uploads');
  process.chdir(tempRoot); // Real diskStorage's relative destination now points only into this run's directory.
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const session = require('express-session');
  const security = require('../src/libs/security');
  Member = require('../src/schema/Member.model').default;
  Revoked = require('../src/schema/RevokedToken.model').default;
  databaseGuard();
  const exists = await mongoose.connection.db.listCollections({ name: 'jwt_revocations' }, { nameOnly: true }).hasNext();
  if (exists) {
    const indexes = await Revoked.collection.indexes();
    try { require('../src/models/TokenRevocation.service').verifyRevocationIndexes(indexes); }
    catch { assert.equal(await Revoked.countDocuments({}), 0, 'Refuse TTL/index changes on a nonempty existing test collection'); }
  }
  databaseGuard(); await require('../src/models/TokenRevocation.service').initializeRevocationStore(Revoked);
  revocationBaseline = await Revoked.countDocuments({});
  const router = require('../src/router').default;
  const routerAdmin = require('../src/router-admin').default;
  const adminController = require('../src/controllers/admin.controller').default;
  const memberController = require('../src/controllers/member.controller').default;
  installWriteGuards();
  baselineCount = await Member.countDocuments({});
  const app = express();
  security.installRequestSecurity(app);
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  sessionStore = new session.MemoryStore();
  app.use(security.secureSession(sessionStore, crypto.randomBytes(32).toString('hex')));
  app.use((req, res, next) => { res.locals.member = req.session.member; next(); });
  app.set('view engine', 'ejs');
  app.set('views', path.resolve(__dirname, '../src/views'));
  // Loopback-only test fixtures. These endpoints are never mounted in the application.
  app.use('/_smoke', (req, res, next) => req.get('X-Smoke-Key') === fixtureKey ? next() : res.sendStatus(404));
  app.post('/_smoke/admin-session', (req, res) => {
    if (!owned.has(req.body.id)) return res.sendStatus(400);
    req.session.member = { _id: req.body.id, memberType: 'ADMIN', memberStatus: 'ACTIVE', memberNick: 'stale-admin-cache' };
    fixtureSessionId = req.sessionID;
    req.session.save(err => err ? res.sendStatus(500) : res.sendStatus(204));
  });
  app.get('/_smoke/admin-authorized', adminController.verifyAdminSession, (req, res) => res.json({ authorized: true }));
  app.get('/_smoke/customer-authorized', memberController.verifyAuth, (req, res) => res.json(req.member));
  app.post('/_smoke/invalidate-jwt', async (req, res) => {
    if (!owned.has(req.body.id)) return res.sendStatus(400);
    try { databaseGuard(); await new (require('../src/models/Member.service').default)().invalidateJwtTokens(req.body.id); res.sendStatus(204); }
    catch { res.status(500).json({ code: 500, Message: 'Something went wrong!' }); }
  });
  app.use('/uploads', require('../src/libs/utils/uploader').serveUploadedImages());
  app.use('/admin', routerAdmin);
  app.use('/', router);
  app.use((error, req, res, next) => res.status(400).json({ message: 'Smoke request rejected' }));
  server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  base = `http://127.0.0.1:${server.address().port}`;
  const normalNick = `${prefix}-normal`;
  const normalPhone = `${normalNick}-phone`;
  const jar = { value: '' };
  let normal;
  let protectedMember;
  let multipartMember;
  let currentNick = normalNick;

  await check('normal_signup_and_persisted_password_hash', async () => {
    const response = await request('/member/signup', { json: { memberNick: normalNick, memberPhone: normalPhone, memberPassword: password }, jar });
    normal = await verifySignup(response, normalNick);
    assert.equal(response.cookies.some(cookie => cookie.startsWith('accessToken=') && /HttpOnly/i.test(cookie) && /Max-Age=86400/i.test(cookie)), true);
  });
  await check('signup_cookie_authenticates_member_detail', async () => {
    const response = await request('/member/detail', { method: 'GET', jar });
    assert.equal(response.status, 200);
    assert.equal(response.body._id, String(normal._id));
    assert.equal(Object.hasOwn(response.body, 'memberPassword'), false);
  });
  await check('normal_login_sets_working_authentication_cookie', async () => {
    jar.value = '';
    const response = await request('/member/login', { json: { memberNick: currentNick, memberPassword: password }, jar });
    assert.equal(response.status, 200);
    assert.equal(Object.hasOwn(response.body.member, 'memberPassword'), false);
    assert.ok(jar.value);
    assert.equal(response.cookies.some(cookie => /HttpOnly/i.test(cookie)), true);
    assert.equal((await request('/member/detail', { method: 'GET', jar })).status, 200);
    assert.deepEqual(snapshot(await document(normal._id)), snapshot(normal));
  });
  await check('unauthenticated_multipart_update_stops_before_upload', async () => {
    const before = await imageFiles();
    const form = new FormData();
    form.append('memberImage', new Blob([png], { type: 'image/png' }), 'blocked.png');
    const response = await request('/member/update', { form });
    assert.equal(response.status, 401);
    assert.deepEqual(await imageFiles(), before);
    assert.deepEqual(snapshot(await document(normal._id)), snapshot(normal));
  });
  await check('signup_ignores_role_status_points_ids_timestamps_and_operators', async () => {
    const nick = `${prefix}-protected`;
    const response = await request('/member/signup', { json: {
      memberNick: nick, memberPhone: `${nick}-phone`, memberPassword: password,
      memberType: 'ADMIN', memberStatus: 'BLOCK', memberPoints: 100, authVersion: 999, _id: String(injectedId),
      createdAt: '2000-01-01', updatedAt: '2000-01-01', $set: { memberType: 'ADMIN' }, $inc: { memberPoints: 100 },
    } });
    protectedMember = await verifySignup(response, nick);
  });
  await check('multipart_signup_upload_uses_actual_disk_storage', async () => {
    const nick = `${prefix}-multipart`;
    const form = new FormData();
    for (const [key, value] of Object.entries({ memberNick: nick, memberPhone: `${nick}-phone`, memberPassword: password, memberType: 'ADMIN', memberStatus: 'BLOCK', memberPoints: '100', authVersion: '999' })) form.append(key, value);
    form.append('memberImage', new Blob([png], { type: 'image/png' }), 'signup.png');
    multipartMember = await verifySignup(await request('/member/signup', { form }), nick);
    await verifyImage(multipartMember);
  });
  await check('authenticated_profile_update_persists_allowlisted_fields', async () => {
    currentNick = `${prefix}-normal-updated`;
    const response = await request('/member/update', { jar, json: {
      memberNick: currentNick, memberPhone: normalPhone, memberAddress: 'Isolated address', memberDesc: 'Allowed profile edit',
    } });
    assert.equal(response.status, 200);
    assert.equal(Object.hasOwn(response.body, 'memberPassword'), false);
    const saved = await document(normal._id);
    assert.equal(saved.memberNick, currentNick);
    assert.equal(saved.memberAddress, 'Isolated address');
    assert.equal(saved.memberDesc, 'Allowed profile edit');
    assert.deepEqual(protectedValues(saved), protectedValues(normal));
  });
  await check('profile_cannot_change_role_status_points_password_ids_or_createdAt', async () => {
    const before = await document(normal._id);
    const response = await request('/member/update', { jar, json: {
      memberDesc: 'Allowed mixed edit', memberType: 'ADMIN', memberStatus: 'DELETE', memberPoints: 100,
      memberPassword: replacementPassword, _id: String(protectedMember._id), id: String(protectedMember._id),
      memberId: String(protectedMember._id), __v: 100, createdAt: '2000-01-01', updatedAt: '2000-01-01',
    } });
    assert.equal(response.status, 200);
    const saved = await document(normal._id);
    assert.deepEqual(protectedValues(saved), protectedValues(before));
    assert.equal(saved.memberDesc, 'Allowed mixed edit');
    assert.notEqual(new Date(saved.updatedAt).getUTCFullYear(), 2000);
    assert.equal(saved.__v, before.__v);
    assert.deepEqual(snapshot(await document(protectedMember._id)), snapshot(protectedMember));
  });
  for (const [label, payload] of [
    ['protected_fields_only', { memberPoints: 100, memberType: 'ADMIN', memberStatus: 'BLOCK', memberPassword: replacementPassword }],
    ['set_operator', { $set: { memberType: 'ADMIN', memberPoints: 100 } }],
    ['inc_operator', { $inc: { memberPoints: 100 } }],
    ['unset_operator', { $unset: { memberPassword: 1 } }],
    ['rename_operator', { $rename: { memberDesc: 'memberType' } }],
    ['dotted_keys', { 'memberType.value': 'ADMIN', 'memberAddress.$set': { memberPoints: 100 } }],
    ['nested_allowlisted_value', { memberDesc: { $set: 'nested' } }],
    ['empty_required_nickname', { memberNick: '' }],
    ['empty_required_phone', { memberPhone: '' }],
  ]) {
    await check(`profile_rejects_${label}_with_400_and_no_persisted_change`, async () => {
      const before = snapshot(await document(normal._id));
      safeError(await request('/member/update', { jar, json: payload }), 'Update is failed!');
      assert.deepEqual(snapshot(await document(normal._id)), before);
    });
  }
  await check('mixed_mongodb_operators_cannot_override_legitimate_edit', async () => {
    const before = await document(normal._id);
    const response = await request('/member/update', { jar, json: {
      memberDesc: 'Safe operator edit', $set: { memberType: 'ADMIN' }, $inc: { memberPoints: 100 }, $unset: { memberPassword: 1 },
    } });
    assert.equal(response.status, 200);
    const saved = await document(normal._id);
    assert.equal(saved.memberDesc, 'Safe operator edit');
    assert.deepEqual(protectedValues(saved), protectedValues(before));
  });
  for (const field of ['memberNick', 'memberPhone', 'memberPassword']) {
    await check(`signup_rejects_empty_${field}_with_400_and_no_insert`, async () => {
      const count = await Member.countDocuments({});
      safeError(await request('/member/signup', { json: { memberNick: normalNick, memberPhone: normalPhone, memberPassword: password, [field]: '' } }), 'Create is failed!');
      assert.equal(await Member.countDocuments({}), count);
    });
  }
  await check('multipart_profile_image_upload_persists_and_is_served', async () => {
    const before = await document(normal._id);
    const form = new FormData();
    form.append('memberType', 'ADMIN');
    form.append('memberPoints', '100');
    form.append('memberImage', new Blob([png], { type: 'image/png' }), 'profile.png');
    assert.equal((await request('/member/update', { jar, form })).status, 200);
    const saved = await document(normal._id);
    assert.deepEqual(protectedValues(saved), protectedValues(before));
    await verifyImage(saved);
  });
  await check('multipart_profile_without_new_file_preserves_existing_image', async () => {
    const before = await document(normal._id);
    const files = await imageFiles();
    const form = new FormData();
    for (const [key, value] of Object.entries({ memberNick: currentNick, memberPhone: normalPhone, memberAddress: 'Updated isolated address', memberDesc: '' })) form.append(key, value);
    assert.equal((await request('/member/update', { jar, form })).status, 200);
    const saved = await document(normal._id);
    assert.equal(saved.memberImage, before.memberImage);
    assert.equal(saved.memberAddress, 'Updated isolated address');
    assert.equal(saved.memberDesc, '');
    assert.deepEqual(await imageFiles(), files);
    assert.deepEqual(protectedValues(saved), protectedValues(before));
    await verifyImage(saved);
  });
  await check('text_image_path_cannot_replace_uploaded_image', async () => {
    const before = await document(normal._id);
    assert.equal((await request('/member/update', { jar, json: { memberDesc: 'Image preserved', memberImage: 'uploads/products/forged.png' } })).status, 200);
    const saved = await document(normal._id);
    assert.equal(saved.memberImage, before.memberImage);
    await verifyImage(saved);
  });
  await check('duplicate_multipart_field_is_rejected_without_database_change', async () => {
    const before = snapshot(await document(normal._id));
    const form = new FormData();
    form.append('memberNick', currentNick);
    form.append('memberNick', 'another-value');
    safeError(await request('/member/update', { jar, form }), 'Update is failed!');
    assert.deepEqual(snapshot(await document(normal._id)), before);
  });
  await check('failed_multipart_validation_preserves_old_image_and_cleans_new_upload', async () => {
    const before = snapshot(await document(normal._id));
    const files = await imageFiles();
    const form = new FormData();
    form.append('memberNick', '');
    form.append('memberImage', new Blob([png], { type: 'image/png' }), 'rejected.png');
    safeError(await request('/member/update', { jar, form }), 'Update is failed!');
    assert.deepEqual(snapshot(await document(normal._id)), before);
    orphanUploadsObserved = (await imageFiles()).filter(file => !files.includes(file)).length;
    assert.equal(orphanUploadsObserved, 0);
  });
  await check('original_password_still_logs_in_and_injected_password_is_rejected', async () => {
    const before = snapshot(await document(normal._id));
    assert.equal((await request('/member/login', { jar, json: { memberNick: currentNick, memberPassword: password } })).status, 200);
    assert.equal((await request('/member/login', { json: { memberNick: currentNick, memberPassword: replacementPassword } })).status, 401);
    assert.deepEqual(snapshot(await document(normal._id)), before);
  });
  await check('logout_clears_cookie_and_followup_request_is_unauthenticated', async () => {
    const response = await request('/member/logout', { jar });
    assert.equal(response.status, 200);
    assert.equal(response.body.logout, true);
    assert.equal(response.cookies.some(cookie => cookie.startsWith('accessToken=') && /Max-Age=0(?:;|$)/i.test(cookie)), true);
    assert.equal(jar.value, '');
    assert.equal((await request('/member/detail', { method: 'GET', jar })).status, 401);
  });
  await authenticationCases({ normal, currentNick, jar, uri: config.MONGO_TEST });
  await cookieAndCsrfCases({ normal, currentNick, jar });
  await uploadCases({ normal, protectedMember, currentNick, jar });
  await revocationCases({ normal, protectedMember, currentNick });
  assert.equal(safetyBlocks, 0);
}

async function authenticationCases({ normal, currentNick, jar, uri }) {
  await check('new_login_jwt_has_identity_and_expiry_without_profile_or_authorization_claims', async () => {
    assert.equal((await request('/member/login', { jar, json: { memberNick: currentNick, memberPassword: password } })).status, 200);
    const claims = jwt.decode(decodeURIComponent(jar.value.slice('accessToken='.length)));
    assert.deepEqual(Object.keys(claims).sort(), ['_id','av','exp','iat','jti']);
    assert.equal(claims._id, String(normal._id));
  });
  const legacy = jwt.sign({ _id: String(normal._id), memberType: 'ADMIN', memberStatus: 'ACTIVE', memberPoints: 999 }, process.env.SECRET_TOKEN, { expiresIn: 3600 });
  await check('legacy_jwt_without_jti_requires_reauthentication', async () => {
    const response = await request('/_smoke/customer-authorized', { method: 'GET', jar: { value: `accessToken=${legacy}` } });
    assert.equal(response.status, 401);
  });
  await check('new_revocable_jwt_ignores_cached_authorization_and_profile_claims', async () => {
    const token = jwt.sign({ _id: String(normal._id), jti: crypto.randomBytes(32).toString('hex'), av: 0, memberType: 'ADMIN', memberPoints: 999 }, process.env.SECRET_TOKEN, { expiresIn: 3600 });
    const response = await request('/_smoke/customer-authorized', { method: 'GET', jar: { value: `accessToken=${token}` } });
    assert.equal(response.status, 200);
    assert.equal(response.body.memberType, 'USER');
    assert.equal(response.body.memberPoints, 0);
    assert.equal(response.body.memberNick, currentNick);
    assert.equal(Object.hasOwn(response.body, 'memberPassword'), false);
  });
  for (const [label, value] of [
    ['missing', ''], ['malformed', 'accessToken=invalid-token'],
    ['expired', `accessToken=${jwt.sign({ _id: String(normal._id), jti: crypto.randomBytes(32).toString('hex'), av: 0 }, process.env.SECRET_TOKEN, { expiresIn: -1 })}`],
    ['wrong_signature', `accessToken=${jwt.sign({ _id: String(normal._id) }, crypto.randomBytes(32).toString('hex'), { expiresIn: 3600 })}`],
    ['missing_account', `accessToken=${jwt.sign({ _id: String(new mongoose.Types.ObjectId()), jti: crypto.randomBytes(32).toString('hex'), av: 0 }, process.env.SECRET_TOKEN, { expiresIn: 3600 })}`],
  ]) {
    await check(`http_${label}_credentials_are_safe_401`, async () => {
      const before = snapshot(await document(normal._id));
      const response = await request('/member/detail', { method: 'GET', jar: { value } });
      assert.equal(response.status, 401);
      assert.deepEqual(response.body, { code: 401, message: 'You are not authenticated, Please login first!' });
      assert.deepEqual(snapshot(await document(normal._id)), before);
    });
  }
  await check('previously_issued_jwt_is_denied_on_every_protected_customer_route_after_block', async () => {
    await setTestStatus(normal._id, 'BLOCK');
    try {
      const before = snapshot(await document(normal._id));
      const files = await imageFiles();
      const blockedCookie = jar.value;
      for (const [route, method] of [
        ['/member/detail','GET'], ['/member/update','POST'], ['/member/logout','POST'],
        ['/order/all','GET'], ['/order/create','POST'], [`/order/cancel/${injectedId}`,'POST'],
      ]) {
        const response = await request(route, { method, jar: { value: blockedCookie }, ...(method === 'POST' ? { json: { memberDesc: 'Denied edit', orderItems: [] } } : {}) });
        assert.equal(response.status, 403);
        assert.deepEqual(response.body, { code: 403, message: 'You have been blocked, contact the restaurant!' });
      }
      assert.equal((await request('/member/login', { json: { memberNick: currentNick, memberPassword: password } })).status, 403);
      assert.deepEqual(snapshot(await document(normal._id)), before);
      assert.deepEqual(await imageFiles(), files);
    } finally { await setTestStatus(normal._id, 'ACTIVE'); }
  });
  await check('previously_issued_jwt_is_denied_after_soft_delete_and_login_stays_rejected', async () => {
    await setTestStatus(normal._id, 'DELETE');
    try {
      assert.equal((await request('/member/detail', { method: 'GET', jar })).status, 401);
      assert.equal((await request('/member/update', { jar, json: { memberDesc: 'Denied' } })).status, 401);
      assert.equal((await request('/member/login', { json: { memberNick: currentNick, memberPassword: password } })).status, 404);
      assert.equal((await document(normal._id)).memberStatus, 'DELETE');
    } finally { await setTestStatus(normal._id, 'ACTIVE'); }
  });
  await check('restored_active_customer_requires_new_login_and_old_version_stays_invalid', async () => {
    stage = 'reactivation_rejects_old_token';
    assert.equal((await request('/member/detail', { method: 'GET', jar })).status, 401);
    stage = 'reactivation_allows_new_login';
    assert.equal((await request('/member/login', { jar, json: { memberNick: currentNick, memberPassword: password } })).status, 200);
    stage = 'reactivation_accepts_new_token';
    assert.equal((await request('/member/detail', { method: 'GET', jar })).status, 200);
  });
  await check('ordinary_customer_cannot_create_an_admin_session_via_admin_login', async () => {
    const response = await request('/admin/login', { json: { memberNick: currentNick, memberPassword: password }, jar: {} });
    assert.equal(response.status, 302);
    assert.equal(response.location, '/admin/login');
  });
  await check('cached_admin_role_cannot_authorize_current_database_USER_on_admin_routes', async () => {
    const adminJar = {};
    const before = snapshot(await document(normal._id));
    const files = await imageFiles();
    for (const [route, method] of [
      ['/_smoke/admin-authorized','GET'], ['/admin/','GET'], ['/admin/product/all','GET'], ['/admin/order/all','GET'],
      ['/admin/product/create','POST'], [`/admin/product/update/${injectedId}`,'POST'],
      [`/admin/product/delete/${injectedId}`,'POST'], [`/admin/order/update/${injectedId}`,'POST'],
    ]) {
      await cachedAdminSession(normal._id, adminJar);
      const response = await request(route, { method, jar: adminJar, ...(method === 'POST' ? { json: { orderStatus: 'PROCESS' } } : {}) });
      assert.equal(response.status, 302);
      assert.equal(response.location, '/admin/login');
      await verifySessionCleared();
    }
    assert.deepEqual(snapshot(await document(normal._id)), before);
    assert.deepEqual(await imageFiles(), files);
  });
  for (const status of ['BLOCK','DELETE']) {
    await check(`cached_admin_session_is_cleared_for_current_${status}_account`, async () => {
      const adminJar = {};
      await cachedAdminSession(normal._id, adminJar);
      await setTestStatus(normal._id, status);
      try {
        const response = await request('/_smoke/admin-authorized', { method: 'GET', jar: adminJar });
        assert.equal(response.status, 302);
        assert.equal(response.location, '/admin/login');
        await verifySessionCleared();
      } finally { await setTestStatus(normal._id, 'ACTIVE'); }
    });
  }
  for (const state of ['missing','invalid_cookie','expired','destroyed']) {
    await check(`http_${state}_admin_session_is_rejected`, async () => {
      const adminJar = {};
      if (state !== 'missing') await cachedAdminSession(normal._id, adminJar);
      if (state === 'invalid_cookie') adminJar.session = 'connect.sid=invalid';
      if (state === 'destroyed') await new Promise((resolve, reject) => sessionStore.destroy(fixtureSessionId, err => err ? reject(err) : resolve()));
      if (state === 'expired') {
        const session = await new Promise((resolve, reject) => sessionStore.get(fixtureSessionId, (err, value) => err ? reject(err) : resolve(value)));
        session.cookie.expires = new Date(Date.now() - 1000);
        await new Promise((resolve, reject) => sessionStore.set(fixtureSessionId, session, err => err ? reject(err) : resolve()));
      }
      const response = await request('/_smoke/admin-authorized', { method: 'GET', jar: adminJar });
      assert.equal(response.status, 302);
      assert.equal(response.location, '/admin/login');
    });
  }
  await check('real_database_disconnect_fails_closed_for_customer_and_admin_requests', async () => {
    const adminJar = {};
    await cachedAdminSession(normal._id, adminJar);
    const before = snapshot(await document(normal._id));
    const files = await imageFiles();
    authVerified = false;
    await mongoose.disconnect();
    try {
      // Intentionally bypass the harness pre-request guard: test read-only authorization failure with no connection.
      const customer = await fetch(`${base}/member/detail`, { headers: { Cookie: jar.value }, signal: AbortSignal.timeout(10000) });
      assert.equal(customer.status, 500);
      assert.deepEqual(await customer.json(), { code: 500, Message: 'Something went wrong!' });
      const admin = await fetch(`${base}/_smoke/admin-authorized`, {
        headers: { Cookie: adminJar.session, 'X-Smoke-Key': fixtureKey }, redirect: 'manual', signal: AbortSignal.timeout(10000),
      });
      assert.equal(admin.status, 302);
      assert.equal(admin.headers.get('location'), '/admin/login');
      await verifySessionCleared();
      assert.deepEqual(await imageFiles(), files);
    } finally { await connectTestDatabase(uri); }
    assert.deepEqual(snapshot(await document(normal._id)), before);
  });
}

async function cookieAndCsrfCases({ normal, currentNick, jar }) {
  await check('local_JWT_cookie_has_HttpOnly_SameSite_path_and_expiration', async () => {
    const response = await request('/member/login', { jar, json: { memberNick: currentNick, memberPassword: password } });
    assert.equal(response.status, 200);
    const cookie = response.cookies.find(cookie => cookie.startsWith('accessToken='));
    assert.equal(/HttpOnly/i.test(cookie) && /SameSite=Lax/i.test(cookie) && /Path=\//i.test(cookie) && /Max-Age=86400/i.test(cookie), true);
    assert.equal(/; Secure(?:;|$)/i.test(cookie), false);
  });
  for (const [name, options] of [
    ['missing_source', { origin: null }],
    ['null_origin', { origin: 'null', headers: { Referer: 'http://localhost:5173/profile' } }],
    ['untrusted_origin', { origin: 'https://evil.example' }],
    ['suffix_origin', { origin: 'http://localhost:5173.evil.example' }],
    ['valid_hostname_suffix_spoof', { origin: 'http://localhost.evil.example:5173' }],
    ['cross_site_metadata', { headers: { 'Sec-Fetch-Site': 'cross-site' } }],
    ['forwarded_host_spoof', { origin: 'https://evil.example', headers: { 'X-Forwarded-Host': 'localhost:3001' } }],
  ]) {
    await check(`CSRF_${name}_is_403_without_a_database_change`, async () => {
      const before = snapshot(await document(normal._id));
      const response = await request('/member/update', { jar, json: { memberDesc: 'Denied CSRF edit' }, ...options });
      assert.equal(response.status, 403);
      assert.deepEqual(response.body, { code: 403, message: 'You are not authenticated, Please login first!' });
      assert.deepEqual(snapshot(await document(normal._id)), before);
    });
  }
  for (const type of ['JSON','form','multipart']) {
    await check(`CSRF_untrusted_${type}_with_valid_JWT_is_blocked_before_database_or_disk_write`, async () => {
      const before = snapshot(await document(normal._id));
      const files = await imageFiles();
      let payload;
      if (type === 'multipart') {
        const form = new FormData();
        form.append('memberDesc', 'Denied multipart');
        form.append('memberImage', new Blob([png], { type: 'image/png' }), 'csrf-denied.png');
        payload = { form };
      } else if (type === 'form') payload = { form: new URLSearchParams({ memberDesc: 'Denied form' }) };
      else payload = { json: { memberDesc: 'Denied JSON' } };
      assert.equal((await request('/member/update', { ...payload, jar, origin: 'https://evil.example' })).status, 403);
      assert.deepEqual(snapshot(await document(normal._id)), before);
      assert.deepEqual(await imageFiles(), files);
    });
  }
  await check('CSRF_trusted_Referer_fallback_preserves_legitimate_profile_update', async () => {
    const response = await request('/member/update', {
      jar, origin: null, headers: { Referer: 'http://localhost:5173/profile' }, json: { memberDesc: 'Allowed Referer edit' },
    });
    assert.equal(response.status, 200);
    assert.equal((await document(normal._id)).memberDesc, 'Allowed Referer edit');
  });
  await check('admin_login_and_multipart_forms_reject_untrusted_origin_before_authentication_or_upload', async () => {
    const count = await Member.countDocuments({});
    const files = await imageFiles();
    assert.equal((await request('/admin/login', { origin: 'https://evil.example', form: new URLSearchParams({ memberNick: currentNick, memberPassword: password }) })).status, 403);
    const form = new FormData();
    form.append('productName', 'Denied upload');
    form.append('productImages', new Blob([png], { type: 'image/png' }), 'csrf-product.png');
    assert.equal((await request('/admin/product/create', { origin: 'https://evil.example', form })).status, 403);
    assert.equal(await Member.countDocuments({}), count);
    assert.deepEqual(await imageFiles(), files);
  });
  await check('GET_admin_logout_is_405_and_POST_logout_clears_only_its_temporary_session', async () => {
    const adminJar = {};
    await cachedAdminSession(normal._id, adminJar); // Cached metadata only; no ADMIN database account.
    const sessionId = fixtureSessionId;
    assert.equal((await request('/admin/logout', { method: 'GET', jar: adminJar, origin: null })).status, 405);
    const getSession = () => new Promise((resolve, reject) => sessionStore.get(sessionId, (err, value) => err ? reject(err) : resolve(value)));
    assert.ok((await getSession()).member);
    assert.equal((await request('/admin/logout', { jar: adminJar, origin: 'https://evil.example' })).status, 403);
    assert.ok((await getSession()).member);
    const logout = await request('/admin/logout', { jar: adminJar });
    assert.equal(logout.status, 302);
    assert.equal(logout.location, '/admin/login');
    assert.equal(adminJar.session, '');
    assert.equal(await getSession(), undefined);
    assert.equal(logout.cookies.some(cookie => cookie.startsWith('connect.sid=') && /Max-Age=0/i.test(cookie) && /SameSite=Lax/i.test(cookie) && /HttpOnly/i.test(cookie)), true);
  });
  await check('JWT_logout_clears_matching_cookie_and_rejects_a_copied_token', async () => {
    const copied = jar.value;
    const logout = await request('/member/logout', { jar });
    assert.equal(logout.status, 200);
    assert.equal(logout.cookies.some(cookie => cookie.startsWith('accessToken=') && /Max-Age=0/i.test(cookie) && /SameSite=Lax/i.test(cookie) && /HttpOnly/i.test(cookie) && /Path=\//i.test(cookie)), true);
    assert.equal(jar.value, '');
    assert.equal((await request('/member/detail', { method: 'GET', jar })).status, 401);
    assert.equal((await request('/member/detail', { method: 'GET', jar: { value: copied } })).status, 401);
  });
}

async function uploadCases({ normal, protectedMember, currentNick, jar }) {
  assert.equal((await request('/member/login', { jar, json: { memberNick: currentNick, memberPassword: password } })).status, 200);
  for (const kind of ['unsupported_svg', 'active_html', 'extension_spoof', 'mime_spoof', 'truncated_png', 'oversized', 'excess_files', 'excess_fields', 'large_field', 'traversal_filename', 'wrong_field']) {
    await check(`upload_${kind}_returns_400_without_database_or_disk_change`, async () => {
      const before = snapshot(await document(normal._id)); const files = await imageFiles();
      const form = new FormData(); let data = png; let name = 'image.png'; let mime = 'image/png'; let field = 'memberImage';
      if (kind === 'unsupported_svg') { data = Buffer.from('<svg onload="alert(1)"/>'); name = 'active.svg'; mime = 'image/svg+xml'; }
      if (kind === 'active_html') { data = Buffer.from('<script>alert(1)</script>'); }
      if (kind === 'extension_spoof') { name = 'photo.jpg'; mime = 'image/jpeg'; }
      if (kind === 'mime_spoof') mime = 'text/plain';
      if (kind === 'truncated_png') data = png.subarray(0, png.length - 20);
      if (kind === 'oversized') data = Buffer.alloc(5*1024*1024+1);
      if (kind === 'traversal_filename') name = '../escape.png';
      if (kind === 'wrong_field') field = 'otherImage';
      form.append(field, new Blob([data], { type: mime }), name);
      if (kind === 'excess_files') form.append('memberImage', new Blob([png], { type: 'image/png' }), 'second.png');
      if (kind === 'excess_fields') for (let index = 0; index < 21; index++) form.append(`field${index}`, 'value');
      if (kind === 'large_field') form.append('memberDesc', 'x'.repeat(16*1024+1));
      safeError(await request('/member/update', { jar, form }), 'Update is failed!');
      assert.deepEqual(snapshot(await document(normal._id)), before); assert.deepEqual(await imageFiles(), files);
    });
  }
  await check('image_replacement_commits_new_path_then_removes_unreferenced_previous_managed_image', async () => {
    const before = await document(normal._id); const oldPath = path.resolve(tempRoot, before.memberImage);
    const form = new FormData(); form.append('memberImage', new Blob([png], { type: 'image/png' }), 'replacement.png');
    assert.equal((await request('/member/update', { jar, form })).status, 200);
    const after = await document(normal._id); assert.notEqual(after.memberImage, before.memberImage); await verifyImage(after);
    assert.equal(await fs.stat(oldPath).then(() => true, () => false), false);
  });
  await check('successful_replacement_preserves_an_image_referenced_by_another_owned_test_account', async () => {
    const before = await document(normal._id); databaseGuard();
    assert.equal(owned.has(String(protectedMember._id)), true);
    const update = await Member.collection.updateOne({ _id: protectedMember._id, memberPhone: owned.get(String(protectedMember._id)) }, { $set: { memberImage: before.memberImage } });
    writeCount++; assert.equal(update.matchedCount, 1);
    const form = new FormData(); form.append('memberImage', new Blob([png], { type: 'image/png' }), 'shared-replacement.png');
    assert.equal((await request('/member/update', { jar, form })).status, 200);
    assert.equal((await document(protectedMember._id)).memberImage, before.memberImage);
    assert.equal(await fs.stat(path.resolve(tempRoot, before.memberImage)).then(() => true, () => false), true);
    await verifyImage(await document(normal._id));
  });
  await check('no_file_profile_edit_preserves_replacement_and_protected_fields', async () => {
    const before = await document(normal._id); const files = await imageFiles();
    const form = new FormData(); form.append('memberDesc', 'Upload security verified');
    assert.equal((await request('/member/update', { jar, form })).status, 200);
    const after = await document(normal._id); assert.equal(after.memberImage, before.memberImage);
    assert.deepEqual(protectedValues(after), protectedValues(before)); assert.deepEqual(await imageFiles(), files);
  });
  await check('parallel_member_image_replacements_keep_final_database_reference_and_remove_superseded_managed_files', async () => {
    const before = await document(normal._id); const attempts = writeCount;
    const forms = [new FormData(), new FormData()];
    for (const form of forms) form.append('memberImage', new Blob([png], { type: 'image/png' }), 'parallel.png');
    const results = await Promise.all(forms.map(form => request('/member/update', { jar, form })));
    for (const response of results) assert.equal(response.status, 200);
    concurrentMemberWriteAttempts = writeCount - attempts;
    const after = await document(normal._id);
    assert.notEqual(after.memberImage, before.memberImage);
    assert.ok(results.some(response => response.body.memberImage === after.memberImage));
    assert.deepEqual(protectedValues(after), protectedValues(before));
    await verifyImage(after);
    const ids = [...owned.keys()].map(id => new mongoose.Types.ObjectId(id));
    const references = await Member.find({ _id: { $in: ids } }, { memberImage: 1 }).lean().exec();
    const root = path.join(tempRoot, 'uploads', 'members');
    const expected = [...new Set(references.filter(row => row.memberImage).map(row => path.relative(root, path.resolve(tempRoot, row.memberImage))))].sort();
    assert.deepEqual(await imageFiles(), expected);
  });
}

async function freshProcess(cookie) {
  databaseGuard();
  const token = decodeURIComponent(cookie.slice('accessToken='.length));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings','--require','ts-node/register', path.join(__dirname,'jwt-revocation.worker.cjs'), envTestFile],
      { cwd: path.resolve(__dirname,'..'), stdio: ['pipe','pipe','pipe'], windowsHide: true });
    let output = ''; child.stdout.on('data', value => { output += value; }); child.stderr.resume();
    const timer = setTimeout(() => { child.kill(); reject(new Error('Isolated worker timeout')); }, 30000);
    child.on('error', () => { clearTimeout(timer); reject(new Error('Isolated worker failed')); });
    child.on('close', code => { clearTimeout(timer); try { assert.equal(code,0); resolve(JSON.parse(output)); } catch { reject(new Error('Isolated worker verification failed')); } });
    child.stdin.end(JSON.stringify({ token, secret: process.env.SECRET_TOKEN })); // IPC only, never argv/logs/files.
  });
}

async function revocationCases({ normal, protectedMember, currentNick }) {
  const login = async (nick = currentNick) => {
    const jar = {}; const response = await request('/member/login', { jar, json: { memberNick: nick, memberPassword: password } });
    assert.equal(response.status,200); assert.equal(Object.hasOwn(response.body.member,'authVersion'),false); return jar;
  };
  let first, second, copied;
  await check('independent_logins_issue_unique_jti_and_revocable_minimal_claims', async () => {
    first = await login(); second = await login(); copied = first.value;
    const a = jwt.decode(decodeURIComponent(first.value.slice(12))), b = jwt.decode(decodeURIComponent(second.value.slice(12)));
    assert.notEqual(a.jti,b.jti); assert.deepEqual(Object.keys(a).sort(),['_id','av','exp','iat','jti']);
    assert.equal(a.av,(await document(normal._id)).authVersion);
  });
  await check('logout_persists_hash_and_actual_expiration_and_only_revokes_current_login', async () => {
    const claims = jwt.decode(decodeURIComponent(copied.slice(12)));
    assert.equal((await request('/member/logout',{jar:first})).status,200);
    const hash = crypto.createHash('sha256').update(claims.jti).digest('hex');
    const record = await Revoked.findOne({jtiHash:hash}).lean().exec();
    assert.ok(record); assert.equal(record.expiresAt.getTime(),claims.exp*1000); assert.equal(String(record.memberId),String(normal._id));
    assert.deepEqual(Object.keys(record).sort(),['_id','__v','expiresAt','jtiHash','memberId'].sort());
    assert.equal((await request('/member/detail',{method:'GET',jar:{value:copied}})).status,401);
    assert.equal((await request('/member/detail',{method:'GET',jar:second})).status,200);
  });
  await check('repeated_and_concurrent_logout_are_idempotent_and_unique', async () => {
    const before = await Revoked.countDocuments({});
    const repeated = await Promise.all([request('/member/logout',{jar:{value:copied}}),request('/member/logout',{jar:{value:copied}})]);
    assert.ok(repeated.every(r=>r.status===200)); assert.equal(await Revoked.countDocuments({}),before);
    const cookie = second.value;
    const responses = await Promise.all([request('/member/logout',{jar:{value:cookie}}),request('/member/logout',{jar:{value:cookie}})]);
    assert.ok(responses.every(r=>r.status===200));
    const hash = crypto.createHash('sha256').update(jwt.decode(decodeURIComponent(cookie.slice(12))).jti).digest('hex');
    assert.equal(await Revoked.countDocuments({jtiHash:hash}),1);
  });
  await check('fresh_node_process_after_restart_rejects_persisted_revocation_and_accepts_independent_login', async () => {
    const revoked = await freshProcess(copied); assert.deepEqual(revoked,{status:401,isolated:true,writes:0});
    const current = await login(); const accepted = await freshProcess(current.value); assert.deepEqual(accepted,{status:200,isolated:true,writes:0});
  });
  await check('required_unique_and_TTL_indexes_are_initialized_without_waiting_for_TTL_deletion', async () => {
    require('../src/models/TokenRevocation.service').verifyRevocationIndexes(await Revoked.collection.indexes());
    const expired = jwt.sign({_id:String(normal._id),jti:crypto.randomBytes(32).toString('hex'),av:(await document(normal._id)).authVersion},process.env.SECRET_TOKEN,{expiresIn:-1});
    assert.equal((await request('/member/detail',{method:'GET',jar:{value:'accessToken='+expired}})).status,401);
  });
  await check('real_server_revocation_write_error_returns_safe_500_without_claiming_success', async () => {
    const jar = await login(); const claims = jwt.decode(decodeURIComponent(jar.value.slice(12)));
    faultHash = crypto.createHash('sha256').update(claims.jti).digest('hex');
    try {
      const result = await request('/member/logout',{jar});
      assert.equal(result.status,500); assert.deepEqual(result.body,{code:500,Message:'Something went wrong!'});
      assert.equal(jar.value,''); assert.equal(realRevocationWriteFaults,1);
      // No rollback claim: a write-concern error may occur after application of the write.
    } finally { faultHash = undefined; }
  });
  await check('public_profile_cannot_mass_assign_authVersion_or_version_operators', async () => {
    const jar = await login(), before = await document(normal._id);
    assert.equal((await request('/member/update',{jar,json:{authVersion:999}})).status,400);
    assert.equal((await request('/member/update',{jar,json:{memberDesc:'Allowed edit',authVersion:999,$inc:{authVersion:10}}})).status,200);
    assert.equal((await document(normal._id)).authVersion,before.authVersion);
  });
  await check('atomic_account_wide_invalidation_rejects_all_old_JWTs_and_preserves_fresh_login', async () => {
    const a = await login(), b = await login(), before = await document(normal._id);
    assert.equal((await request('/_smoke/invalidate-jwt',{json:{id:String(normal._id)}})).status,204);
    assert.equal((await document(normal._id)).authVersion,before.authVersion+1);
    for (const jar of [a,b]) assert.equal((await request('/member/detail',{method:'GET',jar})).status,401);
    const next = await login(); assert.equal((await request('/member/detail',{method:'GET',jar:next})).status,200);
  });
  await check('block_delete_and_reactivation_never_revive_previously_invalidated_JWTs', async () => {
    for (const status of ['BLOCK','DELETE']) {
      const jar = await login(); await setTestStatus(normal._id,status);
      assert.equal((await request('/member/detail',{method:'GET',jar})).status,status==='BLOCK'?403:401);
      await setTestStatus(normal._id,'ACTIVE');
      assert.equal((await request('/member/detail',{method:'GET',jar})).status,401);
    }
  });
  await check('legacy_member_document_without_authVersion_is_compatible_then_atomic_increment_invalidates_version_zero', async () => {
    const before = await document(protectedMember._id); assert.equal(before.authVersion,0); databaseGuard();
    assert.ok(owned.has(String(protectedMember._id)));
    const setup = await Member.collection.updateOne({_id:protectedMember._id,authVersion:0},{$unset:{authVersion:1}}); assert.equal(setup.matchedCount,1);
    const jar = await login(before.memberNick); assert.equal((await request('/member/detail',{method:'GET',jar})).status,200);
    assert.equal((await request('/_smoke/invalidate-jwt',{json:{id:String(protectedMember._id)}})).status,204);
    assert.equal((await document(protectedMember._id)).authVersion,1);
    assert.equal((await request('/member/detail',{method:'GET',jar})).status,401);
  });
}

async function clean() {
  cleanupStage = 'http';
  const result = { database_records_deleted: 0, own_records_remaining: 0, temporary_files_deleted: 0, temporary_directory_removed: true };
  if (server) {
    server.closeIdleConnections();
    await new Promise(resolve => server.close(resolve));
  }
  if (sessionStore) {
    cleanupStage = 'sessions';
    const sessions = await new Promise((resolve, reject) => sessionStore.all((err, values) => err ? reject(err) : resolve(values)));
    result.temporary_sessions_deleted = Object.keys(sessions).length;
    await new Promise((resolve, reject) => sessionStore.clear(err => err ? reject(err) : resolve()));
    result.temporary_sessions_remaining = await new Promise((resolve, reject) => sessionStore.length((err, length) => err ? reject(err) : resolve(length)));
    assert.equal(result.temporary_sessions_remaining, 0);
  }
  if (Member && owned.size) {
    cleanupStage = 'database';
    databaseGuard();
    const ids = [...owned.keys()].map(id => new mongoose.Types.ObjectId(id));
    databaseGuard();
    const revocations = await Revoked.collection.deleteMany({ jtiHash: { $in: [...ownedTokenHashes] }, memberId: { $in: ids } });
    result.revocation_records_deleted = revocations.deletedCount;
    result.own_revocations_remaining = await Revoked.countDocuments({ jtiHash: { $in: [...ownedTokenHashes] } });
    assert.equal(result.own_revocations_remaining,0);
    result.revocation_count_restored = (await Revoked.countDocuments({})) === revocationBaseline;
    assert.equal(result.revocation_count_restored,true);
    const filter = { _id: { $in: ids }, memberPhone: { $in: [...phones] } };
    const ownRows = await Member.find(filter).lean().exec();
    for (const row of ownRows) assert.equal(owned.get(String(row._id)), row.memberPhone);
    databaseGuard(); // Immediately before the only cleanup write; never drop a database/collection.
    const deleted = await Member.collection.deleteMany(filter);
    result.database_records_deleted = deleted.deletedCount;
    result.own_records_remaining = await Member.countDocuments({ _id: { $in: ids } });
    result.total_member_count_restored = (await Member.countDocuments({})) === baselineCount;
    assert.equal(result.own_records_remaining, 0);
    assert.equal(result.total_member_count_restored, true);
  }
  cleanupStage = 'disconnect';
  assert.equal(require('../src/libs/auth-deadline').authDeadline.pending(), 0);
  // All HTTP work and owned DB cleanup have finished. Driver 4.3's graceful
  // socket.end callback can hang on an idle socket already closed by timeout.
  // Force-close only this test process's client, never a shared live request pool.
  await mongoose.connection.close(true);
  if (tempRoot) {
    cleanupStage = 'files';
    const resolved = path.resolve(tempRoot);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.equal(path.basename(resolved).startsWith('bazzar-http-smoke-'), true);
    result.temporary_files_deleted = (await imageFiles()).length;
    process.chdir(__dirname);
    await fs.rm(resolved, { recursive: true, force: false });
    result.temporary_directory_removed = !(await fs.stat(resolved).then(() => true, () => false));
    assert.equal(result.temporary_directory_removed, true);
  }
  cleanupStage = 'complete';
  return result;
}

let summaryReported = false;
process.once('beforeExit', () => {
  if (!summaryReported) { emit({ result: 'FAIL', cleanup_stage: cleanupStage, reason: 'Missing final cleanup summary' }); process.exitCode = 1; }
});
(async () => {
  let passed = false;
  let failedStage;
  try { await main(); passed = true; }
  catch { failedStage = stage; process.exitCode = 1; }
  // Driver 4.x shutdown callbacks must not be silently abandoned when all handles
  // have become unreferenced. Keep the process alive until verified cleanup finishes.
  const keepAlive = setInterval(() => {}, 1000);
  const watchdog = setTimeout(() => { clearInterval(keepAlive); emit({ result: 'FAIL', cleanup_stage: cleanupStage, reason: 'Cleanup deadline exceeded' }); process.exitCode = 1; }, 45000);
  try { cleanup = await clean(); }
  catch { cleanup = { result: 'FAILED_REQUIRES_REVIEW' }; process.exitCode = 1; }
  finally { clearInterval(keepAlive); clearTimeout(watchdog); }
  summaryReported = true;
  emit({
    result: passed && process.exitCode !== 1 ? 'PASS' : 'FAIL',
    passed: outcomes.length, failed: passed ? 0 : 1, failed_stage: failedStage,
    safety_blocks: safetyBlocks, database_write_attempts: writeCount, orphan_uploads_observed: orphanUploadsObserved,
    concurrent_member_write_attempts: concurrentMemberWriteAttempts,
    real_revocation_write_faults: realRevocationWriteFaults,
    real_http: true, real_database: true, application_operations_mocked: false, cleanup,
  });
})();
