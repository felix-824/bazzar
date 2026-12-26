// Read-only isolated preflight. Never loads .env or accepts production credentials.
const mongoose = require('mongoose');
const { testConnection } = require('../tests/production.helpers.cjs');
(async () => {
  mongoose.set('autoCreate', false); mongoose.set('autoIndex', false); mongoose.set('bufferCommands', false);
  const { uri, verify, options } = await testConnection();
  try {
    await mongoose.connect(uri, { ...options, autoCreate: false, autoIndex: false, bufferCommands: false });
    await verify(mongoose.connection.getClient());
    await require('../dist/libs/index-preflight').checkIndexCompatibility();
    console.log(JSON.stringify({ result: 'PASS', read_only: true, database: 'bazzar_test', non_srv: true, indexes_compatible: true }));
  } finally { await mongoose.connection.close(true); }
})().catch(() => { console.error('Isolated index preflight failed; details withheld'); process.exitCode = 1; });
