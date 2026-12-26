// Test-only plain JavaScript preloader: validate EACH real client before startup/index writes.
const assert = require('node:assert/strict');
const { MongoClient } = require('mongodb');
const connect = MongoClient.prototype.connect;
MongoClient.prototype.connect = function(callback) {
  const pending = connect.call(this).then(async client => {
    assert.equal(client.db().databaseName, 'bazzar_test');
    const auth = (await client.db().command({ connectionStatus: 1 })).authInfo;
    assert.ok(auth.authenticatedUsers.some(user => user.user === 'bazzar_test_user'));
    assert.ok(auth.authenticatedUserRoles.length);
    assert.ok(auth.authenticatedUserRoles.every(role => role.db === 'bazzar_test' && role.role === 'readWrite'));
    return client;
  });
  if (typeof callback === 'function') { pending.then(client => callback(null, client), error => callback(error)); return; }
  return pending;
};
