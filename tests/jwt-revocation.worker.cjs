// Read-only, fresh-process verification for the isolated HTTP/Atlas suite. No application/server/seed imports.
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const dotenv = require('dotenv');
const mongoose = require('mongoose');
for (const method of ['log','error','warn','debug','info']) console[method] = () => {};
(async () => {
  try {
    const file = path.resolve(process.argv[2]); assert.equal(path.basename(file), '.env.test');
    const config = dotenv.parse(await fs.readFile(file)); assert.ok(config.MONGO_TEST);
    const uri = new URL(config.MONGO_TEST);
    assert.equal(decodeURIComponent(uri.pathname.slice(1)), 'bazzar_test');
    assert.equal(decodeURIComponent(uri.username), 'bazzar_test_user'); assert.ok(uri.password);
    assert.equal(uri.searchParams.has('dbName'), false); assert.ok(['mongodb:','mongodb+srv:'].includes(uri.protocol));
    let text = ''; for await (const chunk of process.stdin) text += chunk;
    const input = JSON.parse(text); assert.equal(typeof input.secret, 'string'); assert.equal(typeof input.token, 'string');
    delete process.env.MONGO_URL; process.env.SECRET_TOKEN = input.secret;
    mongoose.set('autoCreate', false); mongoose.set('autoIndex', false); mongoose.set('bufferCommands', false);
    await mongoose.connect(config.MONGO_TEST, { ...require('../src/libs/auth-deadline').DATABASE_TIMEOUTS, autoCreate: false, autoIndex: false, bufferCommands: false });
    assert.equal(mongoose.connection.name, 'bazzar_test');
    const auth = (await mongoose.connection.db.command({ connectionStatus: 1 })).authInfo;
    assert.ok(auth.authenticatedUsers.some(u => u.user === 'bazzar_test_user'));
    assert.ok(auth.authenticatedUserRoles.length && auth.authenticatedUserRoles.every(r => r.db === 'bazzar_test' && r.role === 'readWrite'));
    const Auth = require('../src/models/Auth.service').default;
    const { initializeRevocationStore } = require('../src/models/TokenRevocation.service');
    await initializeRevocationStore(undefined, false); // Existing definitions only; never create indexes or write records.
    let status = 200;
    try {
      const service = new Auth(); const identity = await service.checkAuth(input.token);
      const member = await new (require('../src/models/Member.service').default)().getActiveMember(identity._id);
      service.assertCurrentVersion(identity, member);
    } catch (error) { status = error?.code === 401 ? 401 : 500; }
    process.stdout.write(JSON.stringify({ status, isolated: true, writes: 0 }));
  } catch { process.stdout.write(JSON.stringify({ status: 500, isolated: false, writes: 0 })); process.exitCode = 1; }
  finally { await mongoose.connection.close(true).catch(() => {}); }
})();
