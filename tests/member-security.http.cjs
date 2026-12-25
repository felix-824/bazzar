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
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const injectedId = new mongoose.Types.ObjectId();
let stage = 'configuration';
let authVerified = false;
let tempRoot;
let server;
let Member;
let base;
let baselineCount;
let writeCount = 0;
let safetyBlocks = 0;
let orphanUploadsObserved = 0;
let cleanup;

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
      const protectedKeys = new Set(['memberType', 'memberStatus', 'memberPoints', 'memberPassword', '_id']);
      for (const [operator, fields] of Object.entries(changes)) {
        assert.equal(['$set', '$setOnInsert'].includes(operator), true);
        for (const key of Object.keys(fields)) assert.equal(protectedKeys.has(key), false);
      }
    } catch (error) { safetyBlocks++; throw error; }
    writeCount++;
    return update(filter, changes, options, ...args);
  };
}

async function check(name, action) {
  stage = name;
  await action();
  outcomes.push(name);
  emit({ test: name, result: 'PASS' });
}

async function request(route, { json, form, jar, method = 'POST' } = {}) {
  databaseGuard(); // Check the selected database before every request that could write.
  const headers = {};
  if (jar?.value) headers.Cookie = jar.value;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}${route}`, {
    method, headers, body: json !== undefined ? JSON.stringify(json) : form,
    redirect: 'manual', signal: AbortSignal.timeout(20000),
  });
  const cookies = response.headers.getSetCookie();
  if (jar) for (const cookie of cookies) {
    if (!cookie.startsWith('accessToken=')) continue;
    jar.value = /Max-Age=0(?:;|$)/i.test(cookie) ? '' : cookie.split(';')[0];
  }
  const text = await response.text();
  const body = text && response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : undefined;
  return { status: response.status, body, cookies };
}

const snapshot = (value) => JSON.parse(JSON.stringify(value));
async function document(id) {
  databaseGuard();
  const value = await Member.findById(id).lean().exec();
  assert.ok(value);
  return value;
}

function protectedValues(value) {
  return snapshot({
    _id: value._id, memberType: value.memberType, memberStatus: value.memberStatus,
    memberPoints: value.memberPoints, memberPassword: value.memberPassword, createdAt: value.createdAt,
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
  return fs.readdir(path.join(tempRoot, 'uploads', 'members'));
}

async function verifyImage(saved) {
  assert.match(saved.memberImage, /^uploads\/members\/[a-f0-9-]+\.png$/);
  const file = path.resolve(tempRoot, saved.memberImage);
  assert.equal(path.dirname(file), path.join(tempRoot, 'uploads', 'members'));
  assert.deepEqual(await fs.readFile(file), png);
  const response = await fetch(`${base}/${saved.memberImage}`, { signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
}

async function main() {
  const option = process.argv.indexOf('--env-test');
  assert.ok(option >= 0 && process.argv[option + 1]);
  const configFile = path.resolve(process.argv[option + 1]);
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
  process.env.SECRET_TOKEN = crypto.randomBytes(32).toString('hex');
  mongoose.set('autoCreate', false);
  mongoose.set('autoIndex', false);
  mongoose.set('debug', false);
  stage = 'database_connection';
  await mongoose.connect(config.MONGO_TEST, {
    autoCreate: false, autoIndex: false, serverSelectionTimeoutMS:15000, connectTimeoutMS:10000,
  });
  assert.equal(mongoose.connection.name, DATABASE);
  assert.equal(mongoose.connection.db.databaseName, DATABASE);
  stage = 'database_permissions';
  const auth = (await mongoose.connection.db.command({ connectionStatus: 1 })).authInfo;
  assert.equal(auth.authenticatedUsers.some(user => user.user === USER), true);
  assert.ok(auth.authenticatedUserRoles.length);
  assert.equal(auth.authenticatedUserRoles.every(role => role.db === DATABASE && role.role === 'readWrite'), true);
  authVerified = true;
  databaseGuard();
  emit({ isolation: 'PASS', database: DATABASE, restricted_readWrite: true, credentials_source: '.env.test', production_env_loaded: false });

  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'bazzar-http-smoke-'));
  await fs.mkdir(path.join(tempRoot, 'uploads', 'members'), { recursive: true });
  process.chdir(tempRoot); // Real diskStorage's relative destination now points only into this run's directory.
  const express = require('express');
  const cookieParser = require('cookie-parser');
  Member = require('../src/schema/Member.model').default;
  const router = require('../src/router').default;
  installWriteGuards();
  baselineCount = await Member.countDocuments({});
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());
  app.use('/uploads', express.static(path.join(tempRoot, 'uploads')));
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
      memberType: 'ADMIN', memberStatus: 'BLOCK', memberPoints: 100, _id: String(injectedId),
      createdAt: '2000-01-01', updatedAt: '2000-01-01', $set: { memberType: 'ADMIN' }, $inc: { memberPoints: 100 },
    } });
    protectedMember = await verifySignup(response, nick);
  });
  await check('multipart_signup_upload_uses_actual_disk_storage', async () => {
    const nick = `${prefix}-multipart`;
    const form = new FormData();
    for (const [key, value] of Object.entries({ memberNick: nick, memberPhone: `${nick}-phone`, memberPassword: password, memberType: 'ADMIN', memberStatus: 'BLOCK', memberPoints: '100' })) form.append(key, value);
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
  await check('failed_multipart_validation_keeps_database_image_and_records_orphan_risk', async () => {
    const before = snapshot(await document(normal._id));
    const files = await imageFiles();
    const form = new FormData();
    form.append('memberNick', '');
    form.append('memberImage', new Blob([png], { type: 'image/png' }), 'rejected.png');
    safeError(await request('/member/update', { jar, form }), 'Update is failed!');
    assert.deepEqual(snapshot(await document(normal._id)), before);
    orphanUploadsObserved = (await imageFiles()).filter(file => !files.includes(file)).length;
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
  assert.equal(safetyBlocks, 0);
}

async function clean() {
  const result = { database_records_deleted: 0, own_records_remaining: 0, temporary_files_deleted: 0, temporary_directory_removed: true };
  if (server) {
    server.closeIdleConnections();
    await new Promise(resolve => server.close(resolve));
  }
  if (Member && owned.size) {
    databaseGuard();
    const ids = [...owned.keys()].map(id => new mongoose.Types.ObjectId(id));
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
  await mongoose.disconnect();
  if (tempRoot) {
    const resolved = path.resolve(tempRoot);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.equal(path.basename(resolved).startsWith('bazzar-http-smoke-'), true);
    result.temporary_files_deleted = (await imageFiles()).length;
    process.chdir(__dirname);
    await fs.rm(resolved, { recursive: true, force: false });
    result.temporary_directory_removed = !(await fs.stat(resolved).then(() => true, () => false));
    assert.equal(result.temporary_directory_removed, true);
  }
  return result;
}

(async () => {
  let passed = false;
  let failedStage;
  try { await main(); passed = true; }
  catch { failedStage = stage; process.exitCode = 1; }
  try { cleanup = await clean(); }
  catch { cleanup = { result: 'FAILED_REQUIRES_REVIEW' }; process.exitCode = 1; }
  emit({
    result: passed && process.exitCode !== 1 ? 'PASS' : 'FAIL',
    passed: outcomes.length, failed: passed ? 0 : 1, failed_stage: failedStage,
    safety_blocks: safetyBlocks, database_write_attempts: writeCount, orphan_uploads_observed: orphanUploadsObserved,
    real_http: true, real_database: true, application_operations_mocked: false, cleanup,
  });
})();
