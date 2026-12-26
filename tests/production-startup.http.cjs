const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { fork } = require('node:child_process');
const mongoose = require('mongoose');
const { testConnection } = require('./production.helpers.cjs');
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const run = crypto.randomUUID(), nick = `bazzar-production-${run}`;
const collection = `session_production_${run.replace(/-/g, '')}`;
let client, child, temp, ownedMember, cookie, started = false, stage = 'configuration', finished = false;
const outcomes = [];
let baseline, ownsNamespace = false;
const secret = crypto.randomBytes(32).toString('hex'), sessionSecret = crypto.randomBytes(32).toString('hex');
async function check(name, work) { stage = name; await work(); outcomes.push(name); emit({ test: name, result: 'PASS' }); }
async function main() {
  const config = await testConnection();
  client = new mongoose.mongo.MongoClient(config.uri, { ...config.options });
  await client.connect(); await config.verify(client);
  assert.equal(await client.db().listCollections({ name: collection }, { nameOnly: true }).hasNext(), false);
  ownsNamespace = true;
  baseline = await client.db().collection('members').countDocuments({});
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'bazzar-production-'));
  await fs.mkdir(path.join(temp, 'uploads'));
  const port = await new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    NODE_ENV: 'production', MONGO_URL: config.uri, PUBLIC_ORIGIN: 'https://market.example', TRUST_PROXY: 'loopback',
    SECRET_TOKEN: secret, SESSION_SECRET: sessionSecret, SESSION_COLLECTION: collection, UPLOAD_ROOT: path.join(temp, 'uploads'), PORT: String(port), NODE_OPTIONS: '' };
  stage = 'compiled_startup';
  child = fork(path.resolve(__dirname, '../dist/server.js'), [], { cwd: temp, env,
    execArgv: ['--require', path.resolve(__dirname, 'production.guard.cjs')], silent: true, windowsHide: true });
  // Application logs may contain account data; consume without printing or keeping them.
  child.stdout.resume(); child.stderr.resume();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Startup deadline')), 40000);
    child.once('exit', () => { clearTimeout(timer); reject(new Error('Compiled server exited')); });
    child.on('message', message => { if (message === 'ready') { clearTimeout(timer); started = true; resolve(); } });
  });
  const base = `http://127.0.0.1:${port}`;
  async function request(route, { body, secure = true, origin = 'https://market.example', sessionCookie } = {}) {
    const headers = { Host: 'market.example', Origin: origin };
    if (secure) headers['X-Forwarded-Proto'] = 'https';
    if (cookie || sessionCookie) headers.Cookie = [cookie, sessionCookie].filter(Boolean).join('; ');
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000), redirect: 'manual' });
    return { status: res.status, headers: res.headers, text: await res.text() };
  }
  await check('compiled_js_non_srv_application_and_session_store_ready', async () => {
    const response = await request('/ready'); assert.equal(response.status, 200); assert.deepEqual(JSON.parse(response.text), { status: 'ready' });
    assert.equal(response.headers.getSetCookie().length, 0);
    await config.verify(client); assert.ok(await client.db().collection(collection).indexes());
  });
  await check('production_https_enforcement_and_secret_free_health', async () => {
    assert.equal((await request('/health', { secure: false })).status, 403);
    const response = await request('/health'); assert.deepEqual(JSON.parse(response.text), { status: 'ok' });
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });
  await check('compiled_ejs_css_and_js_assets_are_executable', async () => {
    assert.equal((await request('/admin/login')).status, 200);
    assert.match((await request('/admin/login')).text, /action="\/admin\/login"/);
    for (const file of ['/css/admin.css', '/js/products.js']) assert.equal((await request(file)).status, 200);
  });
  await check('real_signup_secure_cookie_and_profile_contract_from_compiled_server', async () => {
    const response = await request('/member/signup', { body: { memberNick: nick, memberPhone: nick, memberPassword: crypto.randomBytes(24).toString('hex') } });
    assert.equal(response.status, 201); const member = JSON.parse(response.text).member; ownedMember = member._id;
    assert.equal(member.memberType, 'USER'); assert.equal(member.memberStatus, 'ACTIVE'); assert.equal(member.memberPoints, 0);
    assert.equal(member.memberPassword, undefined); assert.equal(member.authVersion, undefined);
    const auth = response.headers.getSetCookie().find(value => value.startsWith('accessToken='));
    assert.match(auth, /HttpOnly/); assert.match(auth, /Secure/); assert.match(auth, /SameSite=Lax/); cookie = auth.split(';')[0];
    assert.equal((await request('/member/detail')).status, 200);
    assert.equal((await request('/member/update', { body: { memberDesc: 'isolated production smoke' } })).status, 200);
    assert.equal((await client.db().collection('members').findOne({ _id: new mongoose.Types.ObjectId(ownedMember) })).memberDesc, 'isolated production smoke');
  });
  await check('actual_mongodb_session_get_save_and_destroy_without_admin_account', async () => {
    await config.verify(client);
    const id = crypto.randomUUID();
    await client.db().collection(collection).insertOne({ _id: id, expires: new Date(Date.now() + 60000), session: {
      cookie: { originalMaxAge: 60000, expires: new Date(Date.now() + 60000).toISOString(), secure: true, httpOnly: true, sameSite: 'lax', path: '/' }, marker: run,
    } });
    const signature = require('cookie-signature').sign(id, sessionSecret);
    const sessionCookie = 'connect.sid=' + encodeURIComponent('s:' + signature);
    assert.equal((await request('/admin/login', { sessionCookie })).status, 200);
    const saved = await client.db().collection(collection).findOne({ _id: id }); assert.equal(saved.session.marker, run);
    assert.ok(saved.expires.getTime() > Date.now());
    const logout = await request('/admin/logout', { body: {}, sessionCookie }); assert.equal(logout.status, 302);
    assert.equal(await client.db().collection(collection).findOne({ _id: id }), null);
  });
  await check('production_csrf_and_customer_authorization_fail_closed', async () => {
    assert.equal((await request('/member/update', { body: { memberDesc: 'must not apply' }, origin: 'https://evil.example' })).status, 403);
    assert.equal((await request('/admin/order/all')).status, 302);
    assert.equal((await client.db().collection('members').findOne({ _id: new mongoose.Types.ObjectId(ownedMember) })).memberDesc, 'isolated production smoke');
  });
}
async function cleanup() {
  if (child && child.exitCode === null && child.signalCode === null) { const stopped = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await stopped; }
  let deleted = 0;
  if (client) {
    await require('./production.helpers.cjs').verify(client);
    // Positive identity filters also cover a failed response after successful signup.
    const rows = await client.db().collection('members').find({ memberNick: nick, memberPhone: nick, memberType: 'USER' }).toArray();
    assert.ok(rows.length <= 1);
    if (rows.length) deleted = (await client.db().collection('members').deleteOne({ _id: rows[0]._id, memberNick: nick, memberPhone: nick, memberType: 'USER' })).deletedCount;
    if (baseline !== undefined) assert.equal(await client.db().collection('members').countDocuments({}), baseline);
    // The random namespace was verified absent before startup; never clear/drop a shared session collection.
    if (ownsNamespace && await client.db().listCollections({ name: collection }, { nameOnly: true }).hasNext()) await client.db().collection(collection).drop();
    await client.close(true);
  }
  if (temp) { assert.equal(path.dirname(temp), path.resolve(os.tmpdir())); assert.ok(path.basename(temp).startsWith('bazzar-production-')); await fs.rm(temp, { recursive: true, force: false }); }
  return { owned_members_deleted: deleted, member_count_restored: true, isolated_session_namespace_removed: true, temporary_storage_removed: true };
}
process.once('beforeExit', () => { if (!finished) { emit({ result: 'FAIL', reason: 'Missing cleanup summary' }); process.exitCode = 1; } });
(async () => {
  let passed = false, clean;
  try { await main(); passed = true; } catch { process.exitCode = 1; }
  const keepAlive = setInterval(() => {}, 1000);
  const watchdog = setTimeout(() => { process.exitCode = 1; emit({ result: 'FAIL', stage: 'cleanup_timeout' }); clearInterval(keepAlive); }, 45000);
  try { clean = await cleanup(); } catch { clean = { result: 'FAILED_REQUIRES_REVIEW' }; process.exitCode = 1; }
  finally { clearInterval(keepAlive); clearTimeout(watchdog); }
  finished = true; emit({ result: passed && process.exitCode !== 1 ? 'PASS' : 'FAIL', passed: outcomes.length, failed_stage: passed ? undefined : stage, non_srv: true, real_compiled_startup: true, positive_admin_http: false, cleanup: clean });
})();
