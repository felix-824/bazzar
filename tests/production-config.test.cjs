const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');
const deny = () => assert.fail('Database access forbidden in production configuration unit tests');
mongoose.connect = deny; mongoose.createConnection = deny; mongoose.Connection.prototype.openUri = deny;
mongoose.set('autoCreate', false); mongoose.set('autoIndex', false); mongoose.set('bufferCommands', false);
const { runtimeConfig } = require('../src/libs/production');
const { installHealth } = require('../src/libs/health');
const { checkIndexCompatibility } = require('../src/libs/index-preflight');
const env = root => ({ NODE_ENV: 'production', PUBLIC_ORIGIN: 'https://market.example', TRUST_PROXY: 'loopback',
  SECRET_TOKEN: 'isolated-fixture-secret-token-32-chars', SESSION_SECRET: 'isolated-fixture-session-key-32-chars', UPLOAD_ROOT: root,
  MONGO_URL: 'mongodb://' + 'fixture:fixture@db.example:27017/bazzar_test?tls=true&replicaSet=fixture&authSource=admin' });
test('production binds loopback, defaults to 3001 and supports external persistent uploads', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bazzar-runtime-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = runtimeConfig(env(root)); assert.equal(config.host, '127.0.0.1'); assert.equal(config.port, 3001);
  assert.equal(runtimeConfig({ ...env(root), PORT: '4099' }).port, 4099);
});
for (const [name, change] of [
  ['SRV URI', value => ({ ...value, MONGO_URL: value.MONGO_URL.replace('mongodb:', 'mongodb+srv:') })],
  ['TLS disabled', value => ({ ...value, MONGO_URL: value.MONGO_URL.replace('tls=true', 'tls=false') })],
  ['invalid certificates permitted', value => ({ ...value, MONGO_URL: value.MONGO_URL + '&tlsAllowInvalidCertificates=true' })],
  ['invalid hostnames permitted', value => ({ ...value, MONGO_URL: value.MONGO_URL + '&tlsAllowInvalidHostnames=true' })],
  ['insecure TLS', value => ({ ...value, MONGO_URL: value.MONGO_URL + '&tlsInsecure=true' })],
  ['missing replica-set', value => ({ ...value, MONGO_URL: value.MONGO_URL.replace('&replicaSet=fixture', '') })],
  ['direct connection', value => ({ ...value, MONGO_URL: value.MONGO_URL + '&directConnection=true' })],
  ['secondary read preference', value => ({ ...value, MONGO_URL: value.MONGO_URL + '&readPreference=secondary' })],
  ['implicit database', value => ({ ...value, MONGO_URL: value.MONGO_URL.replace('/bazzar_test?', '/?') })],
  ['missing origin', value => ({ ...value, PUBLIC_ORIGIN: undefined })],
  ['untrusted proxy policy', value => ({ ...value, TRUST_PROXY: 'true' })],
  ['missing secret', value => ({ ...value, SECRET_TOKEN: undefined })],
  ['relative upload storage', value => ({ ...value, UPLOAD_ROOT: './uploads' })],
  ['invalid session namespace', value => ({ ...value, SESSION_COLLECTION: '../session' })],
  ['invalid port', value => ({ ...value, PORT: '0' })],
]) test(`production configuration rejects ${name}`, () => assert.throws(() => runtimeConfig(change(env(os.tmpdir())))));
test('uploads inside replaceable application directory are rejected', () => assert.throws(() => runtimeConfig(env(path.resolve('.')))));
test('development retains HTTP defaults without requiring production credentials', () => {
  const config = runtimeConfig({ NODE_ENV: 'test', MONGO_URL: 'mongodb://fixture/db' });
  assert.equal(config.port, 3001); assert.equal(config.host, '0.0.0.0');
});
for (const [name, ready] of [['ready', async () => true], ['not ready', async () => false], ['database failure', async () => { throw new Error('Private internal detail'); }]]) {
  test(`readiness reports ${name} without sensitive details`, async () => {
    const routes = new Map(); installHealth({ get: (route, fn) => routes.set(route, fn) }, ready);
    const response = { statusCode: 200, status(value) { this.statusCode = value; return this; }, set() { return this; }, json(value) { this.body = value; return this; } };
    await routes.get('/ready')({}, response);
    assert.equal(response.statusCode, name === 'ready' ? 200 : 503);
    assert.deepEqual(response.body, { status: name === 'ready' ? 'ready' : 'unavailable' });
  });
}
test('index compatibility check is read-only and rejects duplicate legacy nicknames', async t => {
  const oldDb = mongoose.connection.db, descriptor = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
  t.after(() => { mongoose.connection.db = oldDb; descriptor ? Object.defineProperty(mongoose.connection, 'readyState', descriptor) : delete mongoose.connection.readyState; });
  let duplicate = false, conflict = false, reads = 0;
  mongoose.connection.db = {
    listCollections: () => ({ hasNext: async () => true }),
    collection(name) { return {
      listIndexes: () => ({ toArray: async () => conflict && name === 'members' ? [{ name: 'memberNick_1', key: { memberNick: 1 }, unique: false }] : [] }),
      aggregate() { reads++; return { hasNext: async () => duplicate && name === 'members' }; },
      createIndex: deny, insertOne: deny, updateOne: deny, deleteMany: deny,
    }; },
  };
  assert.deepEqual(await checkIndexCompatibility(), { compatible: true }); assert.ok(reads >= 3);
  duplicate = true; await assert.rejects(checkIndexCompatibility(), /incompatible records/);
  duplicate = false; conflict = true; await assert.rejects(checkIndexCompatibility(), /definition conflict/);
});
test('PM2 executes compiled JavaScript without embedded credentials or a TypeScript loader', () => {
  const config = require('../ecosystem.config.js').apps[0];
  assert.equal(config.script, './dist/server.js'); assert.equal(config.instances, 1); assert.equal(config.wait_ready, true);
  assert.equal(config.env_production.TRUST_PROXY, 'loopback'); assert.equal(Object.hasOwn(config.env_production, 'MONGO_URL'), false);
});
