// Loopback protocol fixture, not a MongoDB database. No credentials or disk storage.
const net = require('node:net');
const { EventEmitter } = require('node:events');
const bson = require('bson');

async function wireFixture(handler) {
  const events = new EventEmitter(), sockets = new Set(), commands = [];
  const fixture = { commands, hello: true, handler };
  function respond(socket, request, legacy, document) {
    if (socket.destroyed) return false;
    const data = bson.serialize(document), offset = legacy ? 36 : 21;
    const message = Buffer.alloc(offset + data.length);
    message.writeInt32LE(message.length, 0); message.writeInt32LE(1, 4);
    message.writeInt32LE(request, 8); message.writeInt32LE(legacy ? 1 : 2013, 12);
    if (legacy) message.writeInt32LE(1, 32);
    data.copy(message, offset); socket.write(message); return true;
  }
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on('error', () => {});
    socket.on('close', () => { sockets.delete(socket); events.emit('closed', socket); });
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= pending.readInt32LE(0)) {
        const message = pending.subarray(0, pending.readInt32LE(0)); pending = pending.subarray(message.length);
        const legacy = message.readInt32LE(12) === 2004;
        const offset = legacy ? message.indexOf(0, 20) + 9 : 21;
        const document = bson.deserialize(message.subarray(offset));
        const reply = value => respond(socket, message.readInt32LE(4), legacy, value);
        if (document.ismaster || document.isMaster || document.hello) {
          events.emit('hello');
          if (fixture.hello) reply({ ok: 1, ismaster: true, isWritablePrimary: true, minWireVersion: 0, maxWireVersion: 13, logicalSessionTimeoutMinutes: 30, connectionId: 1 });
        } else if (document.listIndexes) {
          reply({ ok: 1, cursor: { id: bson.Long.ZERO, ns: document.$db + '.jwt_revocations', firstBatch: [
            { name: '_id_', key: { _id: 1 } }, { name: 'revoked_jti_unique', key: { jtiHash: 1 }, unique: true },
            { name: 'revoked_expiry_ttl', key: { expiresAt: 1 }, expireAfterSeconds: 0 },
          ] } });
        } else if (document.find || document.update) {
          const command = { document, socket, reply,
            rows(values) { reply({ ok: 1, cursor: { id: bson.Long.ZERO, ns: document.$db + '.' + document.find, firstBatch: values } }); },
          };
          commands.push(command); fixture.handler(command); events.emit('command');
        } else reply({ ok: 1 });
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fixture.uri = 'mongodb://127.0.0.1:' + server.address().port + '/loopback_fixture';
  fixture.waitClosed = (socket, timeout = 12000) => new Promise((resolve,reject) => {
    if (socket.destroyed) return resolve();
    const closed = value => { if(value===socket) { clearTimeout(timer);events.off('closed',closed);resolve(); } };
    const timer = setTimeout(() => { events.off('closed',closed);reject(new Error('Socket close synchronization timeout')); },timeout);
    events.on('closed',closed);
  });
  fixture.waitFor = (predicate, timeout = 3000) => new Promise((resolve, reject) => {
    const inspect = () => { const found = commands.find(predicate); if (found) { clearTimeout(timer); events.off('command', inspect); resolve(found); } };
    const timer = setTimeout(() => { events.off('command', inspect); reject(new Error('Wire synchronization timeout')); }, timeout);
    events.on('command', inspect); inspect();
  });
  fixture.close = async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); };
  return fixture;
}
module.exports = { wireFixture };
