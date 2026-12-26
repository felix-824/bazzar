// Credentials are read exclusively from the explicitly supplied .env.test/MONGO_TEST.
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { parse } = require('dotenv');
const options = require('../dist/libs/auth-deadline').DATABASE_TIMEOUTS;
async function verify(client) {
  assert.equal(client.db().databaseName, 'bazzar_test');
  const auth = (await client.db().command({ connectionStatus: 1 })).authInfo;
  assert.ok(auth.authenticatedUsers.some(user => user.user === 'bazzar_test_user'));
  assert.ok(auth.authenticatedUserRoles.length);
  assert.ok(auth.authenticatedUserRoles.every(role => role.db === 'bazzar_test' && role.role === 'readWrite'));
}
async function testConnection() {
  const at = process.argv.indexOf('--env-test');
  assert.ok(at >= 0 && process.argv[at + 1]);
  const file = path.resolve(process.argv[at + 1]); assert.equal(path.basename(file), '.env.test');
  const config = parse(await fs.readFile(file)); assert.ok(config.MONGO_TEST);
  const source = new mongoose.mongo.MongoClient(config.MONGO_TEST, { ...options });
  assert.equal(source.options.dbName, 'bazzar_test');
  assert.equal(source.options.credentials?.username, 'bazzar_test_user');
  assert.ok(source.options.credentials?.password);
  assert.equal(source.options.tls, true);
  assert.notEqual(source.options.tlsInsecure, true); assert.notEqual(source.options.rejectUnauthorized, false); assert.equal(source.options.checkServerIdentity, undefined);
  try {
    await source.connect(); await verify(source);
    const hello = await source.db().command({ hello: 1, maxTimeMS: 5000 });
    assert.ok(hello.setName); assert.ok(hello.logicalSessionTimeoutMinutes); assert.ok(hello.hosts?.length);
    // Test-only conversion from trusted test topology, never a production URI rewrite.
    assert.ok(hello.hosts.every(host => /^[a-zA-Z0-9.-]+:\d+$/.test(host)));
    const credentials = source.options.credentials;
    const query = new URLSearchParams({ tls: 'true', replicaSet: hello.setName, authSource: credentials.source,
      readPreference: 'primary', retryReads: 'false', retryWrites: 'false', w: 'majority' });
    const uri = 'mongodb://' + encodeURIComponent(credentials.username) + ':' + encodeURIComponent(credentials.password) + '@' + hello.hosts.join(',') + '/bazzar_test?' + query;
    return { uri, verify, options };
  } finally { await source.close(true); }
}
module.exports = { testConnection, verify };
