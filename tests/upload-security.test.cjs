const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const mongoose = require('mongoose');
const sharp = require('sharp');
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const deny = () => assert.fail('Database connections forbidden in upload regression tests');
mongoose.connect = deny;
mongoose.createConnection = deny;
mongoose.Connection.prototype.openUri = deny;
mongoose.set('bufferCommands', false);
process.env.SECRET_TOKEN = crypto.randomBytes(32).toString('hex');
const uploads = require('../src/libs/utils/uploader');
const lifecycle = require('../src/libs/utils/upload-lifecycle');
const security = require('../src/libs/security');
const Member = require('../src/schema/Member.model').default;
const Product = require('../src/schema/Product.model').default;
const MemberService = require('../src/models/Member.service').default;
const router = require('../src/router').default;
const routerAdmin = require('../src/router-admin').default;
const png = () => sharp({ create: { width: 8, height: 6, channels: 4, background: '#127744' } }).png().toBuffer();
const managedPath = (kind = 'members') => `uploads/${kind}/managed/${crypto.randomUUID()}.png`;
const files = async root => (await fs.readdir(root, { recursive: true, withFileTypes: true })).filter(f => f.isFile()).map(f => path.relative(root, path.join(f.parentPath || f.path, f.name))).sort();
beforeEach(t => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
});
async function temporary(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bazzar-upload-regression-'));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('bazzar-upload-regression-'));
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}
async function app(t) {
  const root = await temporary(t);
  const oldEnv = process.env.UPLOAD_ROOT;
  process.env.UPLOAD_ROOT = root;
  t.after(() => oldEnv === undefined ? delete process.env.UPLOAD_ROOT : process.env.UPLOAD_ROOT = oldEnv);
  const rows = new Map();
  let user = { _id: '640000000000000000000001', memberType: 'USER', memberStatus: 'ACTIVE', memberNick: 'mock-user' };
  let updateError;
  let synchronize;
  const counters = { memberWrites: 0, memberConflicts: 0, productWrites: 0, productConflicts: 0 };
  const matches = (value, expected) => expected?.$exists === false ? value === undefined : JSON.stringify(value) === JSON.stringify(expected);
  const candidate = value => {
    const snapshot = JSON.parse(JSON.stringify(value));
    return { lean() { return this; }, exec: async () => { if (synchronize) await synchronize(); return snapshot; } };
  };
  const chain = value => ({ read() { return this; }, readConcern() { return this; }, maxTimeMS() { return this; }, exec: async () => value() });
  const descriptor = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
  t.after(() => descriptor ? Object.defineProperty(mongoose.connection, 'readyState', descriptor) : delete mongoose.connection.readyState);
  t.mock.method(Member, 'exists', filter => chain(() => Boolean(user.memberImage && filter.memberImage.test(user.memberImage))));
  t.mock.method(Product, 'exists', filter => chain(() => [...rows.values()].some(row => row.productImages?.some(image => filter.productImages.test(image)))));
  t.mock.method(MemberService.prototype, 'getActiveMember', async () => ({ ...user, memberType: 'ADMIN' })); // Mocked ADMIN, no DB account.
  t.mock.method(Member, 'findOne', () => candidate(user));
  t.mock.method(Member, 'findOneAndUpdate', (filter, update) => ({ select() { return this; }, exec: async () => {
    counters.memberWrites++;
    if (Object.hasOwn(filter, 'memberImage') && !matches(user.memberImage, filter.memberImage)) { counters.memberConflicts++; return null; }
    if (updateError?.committed) { user = { ...user, ...update.$set }; throw updateError; }
    if (updateError) throw updateError;
    user = { ...user, ...update.$set }; return user;
  } }));
  t.mock.method(Product, 'create', async input => {
    const row = { _id: crypto.randomUUID(), ...input }; rows.set(row._id, row); return row;
  });
  t.mock.method(Product, 'findById', id => ({ lean() { return this; }, exec: async () => rows.get(id) }));
  t.mock.method(Product, 'findOne', filter => candidate(rows.get(filter._id) || null));
  t.mock.method(Product, 'findOneAndUpdate', (filter, update) => ({ select() { return this; }, exec: async () => {
    counters.productWrites++;
    const row = rows.get(filter._id); if (!row) return null;
    if (!matches(row.productImages, filter.productImages)) { counters.productConflicts++; return null; }
    if (updateError?.committed) { const value = { ...row, ...update.$set }; rows.set(filter._id, value); throw updateError; }
    if (updateError) throw updateError;
    const value = { ...row, ...update.$set }; rows.set(filter._id, value); return value;
  } }));
  t.mock.method(Product, 'findByIdAndUpdate', async (id, input) => {
    if (updateError) throw updateError;
    const row = rows.get(id); if (!row) return null;
    const value = { ...row, ...input }; rows.set(id, value); return value;
  });
  const instance = express();
  security.installRequestSecurity(instance, security.getSecurityConfig({ NODE_ENV: 'test' }));
  instance.use(express.json()); instance.use(express.urlencoded({ extended: true })); instance.use(cookieParser());
  instance.use(security.secureSession(new session.MemoryStore(), crypto.randomBytes(32).toString('hex'), security.getSecurityConfig({ NODE_ENV: 'test' })));
  instance.use('/uploads', uploads.serveUploadedImages());
  instance.post('/fixture', (req, res) => { req.session.member = { _id: user._id }; res.sendStatus(204); });
  instance.use((req, res, next) => { req.member = { ...user }; next(); });
  instance.post('/profile', uploads.default('members').single('memberImage'), require('../src/controllers/member.controller').default.updateMember);
  instance.use('/admin', routerAdmin);
  instance.use('/', router);
  const server = await new Promise(resolve => { const server = instance.listen(0, '127.0.0.1', () => resolve(server)); });
  t.after(async () => { server.closeIdleConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = {};
  const request = async (route, { form, origin = 'http://localhost:5173', method = 'POST', body, headers = {} } = {}) => {
    if (jar.cookie) headers.Cookie = jar.cookie;
    if (origin !== null) headers.Origin = origin;
    const response = await fetch(base + route, { method, headers, body: form || body, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    const cookie = response.headers.getSetCookie().find(c => c.startsWith('connect.sid='));
    if (cookie) jar.cookie = cookie.split(';')[0];
    return { status: response.status, headers: response.headers, text: await response.text() };
  };
  await request('/fixture');
  return { root, base, rows, request, counters, user: () => user, fail: error => { updateError = error; },
    synchronizeReads() {
      let arrivals = 0, release;
      const gate = new Promise(resolve => { release = resolve; });
      synchronize = async () => { if (++arrivals === 2) { synchronize = undefined; release(); } await gate; };
    },
  };
}
async function form(data = {}, images = [], field = 'memberImage') {
  const body = new FormData();
  for (const [key, value] of Object.entries(data)) body.append(key, value);
  for (const image of images) body.append(field, new Blob([image.data || await png()], { type: image.mime || 'image/png' }), image.name || 'image.png');
  return body;
}

for (const format of ['png', 'jpeg', 'webp', 'avif']) test(`strict ${format} decode/re-encode strips source metadata`, async () => {
  const input = await sharp({ create: { width: 8, height: 6, channels: 3, background: 'red' } }).toFormat(format).withMetadata().toBuffer();
  const encoded = await uploads.encodeImage(input, `photo.${format}`, `image/${format}`);
  const metadata = await sharp(encoded.buffer).metadata();
  assert.equal(metadata.width, 8); assert.equal(metadata.height, 6);
  assert.equal(metadata.exif, undefined); assert.equal(metadata.icc, undefined); assert.equal(metadata.xmp, undefined);
  assert.equal(metadata.format, format === 'avif' ? 'webp' : format);
});
for (const [name, mime, data] of [
  ['evil.svg', 'image/svg+xml', Buffer.from('<svg onload="alert(1)"/>')],
  ['evil.html', 'text/html', Buffer.from('<script>alert(1)</script>')],
  ['evil.png', 'image/png', Buffer.from('<script>alert(1)</script>')],
  ['photo.jpg', 'image/jpeg', null], ['photo.png', 'text/plain', null],
  ['../photo.png', 'image/png', null], ['C:\\photo.png', 'image/png', null],
]) test(`reject unsupported/spoofed/unsafe image: ${name}/${mime}`, async () => {
  await assert.rejects(uploads.encodeImage(data || await png(), name, mime));
});
test('reject truncated PNG and oversized bytes', async () => {
  const image = await png();
  await assert.rejects(uploads.encodeImage(image.subarray(0, image.length - 20), 'image.png', 'image/png'));
  await assert.rejects(uploads.encodeImage(Buffer.alloc(uploads.IMAGE_BYTES + 1), 'image.png', 'image/png'));
});
test('reject images exceeding 25 megapixels', async () => {
  const data = await sharp({ create: { width: 5001, height: 5000, channels: 3, background: 'red' } }).png().toBuffer();
  await assert.rejects(uploads.encodeImage(data, 'large.png', 'image/png'));
});
test('reject animated WebP rather than silently taking the first frame', async () => {
  const data = await sharp(Buffer.concat([Buffer.alloc(12, 30), Buffer.alloc(12, 220)]),
    { raw: { width: 2, height: 4, channels: 3, pageHeight: 2 } }).webp({ loop: 0 }).toBuffer();
  assert.equal((await sharp(data).metadata()).pages, 2);
  await assert.rejects(uploads.encodeImage(data, 'animated.webp', 'image/webp'));
});
test('uploader rejects arbitrary destination names', () => assert.throws(() => uploads.default('../outside')));

test('real multipart profile upload preserves image on no replacement and removes old managed image after replacement', async t => {
  const target = await app(t);
  assert.equal((await target.request('/profile', { form: await form({}, [{}]) })).status, 200);
  const old = target.user().memberImage;
  assert.match(old, /^uploads\/members\/managed\/[a-f0-9-]+\.png$/);
  const image = await target.request('/' + old, { method: 'GET', origin: null });
  assert.equal(image.status, 200); assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await target.request('/profile', { form: await form({ memberDesc: 'no replacement' }) })).status, 200);
  assert.equal(target.user().memberImage, old);
  assert.equal((await target.request('/profile', { form: await form({}, [{}]) })).status, 200);
  assert.notEqual(target.user().memberImage, old);
  await assert.rejects(fs.stat(path.join(target.root, old.slice(8))), { code: 'ENOENT' });
  assert.equal((await files(target.root)).length, 1);
});
for (const failure of ['validation', 'ambiguous']) test(`${failure} database failure preserves prior reference with correct new-file policy`, async t => {
  const target = await app(t);
  await target.request('/profile', { form: await form({}, [{}]) });
  const old = target.user().memberImage;
  target.fail(failure === 'validation' ? new mongoose.Error.ValidationError() : new Error('Sensitive driver failure'));
  const result = await target.request('/profile', { form: await form({}, [{}]) });
  assert.equal(result.status, failure === 'validation' ? 400 : 500);
  assert.equal(result.text.includes('Sensitive'), false);
  assert.equal(target.user().memberImage, old);
  assert.equal((await files(target.root)).length, failure === 'validation' ? 1 : 2);
});
for (const kind of ['unsupported', 'spoof', 'traversal', 'oversized', 'too-many-files', 'too-many-fields', 'large-field', 'wrong-field']) {
  test(`multipart rejects ${kind} without database/disk changes`, async t => {
    const target = await app(t);
    let images = [{}], fields = {}, field = 'memberImage';
    if (kind === 'unsupported') images = [{ name: 'evil.svg', mime: 'image/svg+xml', data: Buffer.from('<svg/>') }];
    if (kind === 'spoof') images = [{ name: 'photo.jpg', mime: 'image/jpeg' }];
    if (kind === 'traversal') images = [{ name: '../image.png' }];
    if (kind === 'oversized') images = [{ data: Buffer.alloc(uploads.IMAGE_BYTES + 1) }];
    if (kind === 'too-many-files') images = [{}, {}];
    if (kind === 'too-many-fields') fields = Object.fromEntries(Array.from({ length: 21 }, (_, i) => ['field'+i, 'value']));
    if (kind === 'large-field') fields = { memberDesc: 'x'.repeat(16*1024+1) };
    if (kind === 'wrong-field') field = 'untrustedImage';
    const result = await target.request('/profile', { form: await form(fields, images, field) });
    assert.equal(result.status, 400); assert.equal(target.user().memberImage, undefined);
    assert.deepEqual(await files(target.root), []);
  });
}
test('partially accepted product multipart is cleaned if a later file is rejected', async t => {
  const target = await app(t);
  const result = await target.request('/admin/product/create', { form: await form({ productName: 'mock-product' }, [{}, { name: 'evil.svg', mime: 'image/svg+xml', data: Buffer.from('<svg/>') }], 'productImages') });
  assert.equal(result.status, 400); assert.equal(target.rows.size, 0); assert.deepEqual(await files(target.root), []);
});
test('excessive product file count is rejected and cleaned', async t => {
  const target = await app(t);
  const result = await target.request('/admin/product/create', { form: await form({}, Array.from({ length: 7 }, () => ({})), 'productImages') });
  assert.equal(result.status, 400); assert.equal(target.rows.size, 0); assert.deepEqual(await files(target.root), []);
});
test('ambiguous committed database write never deletes the newly referenced image or the prior image', async t => {
  const target = await app(t); await target.request('/profile', { form: await form({}, [{}]) });
  const old = target.user().memberImage; const error = new Error('Simulated acknowledgement loss'); error.committed = true; target.fail(error);
  assert.equal((await target.request('/profile', { form: await form({}, [{}]) })).status, 500);
  const current = target.user().memberImage; assert.notEqual(current, old);
  assert.ok(await fs.stat(path.join(target.root, current.slice(8))));
  assert.ok(await fs.stat(path.join(target.root, old.slice(8))));
  assert.equal((await files(target.root)).length, 2);
});
test('absolute URL references from another document protect the previous managed image', async t => {
  const target = await app(t); await target.request('/profile', { form: await form({}, [{}]) });
  const old = target.user().memberImage;
  target.rows.set('shared', { productImages: ['https://cdn.example/'+old+'?version=1'] });
  assert.equal((await target.request('/profile', { form: await form({}, [{}]) })).status, 200);
  assert.ok(await fs.stat(path.join(target.root, old.slice(8))));
});
test('mocked ADMIN product create/replacement/no-file edit preserve redirects and never trust client image paths/operators', async t => {
  const target = await app(t);
  const create = await target.request('/admin/product/create', { form: await form({ productName: 'mock-product', productImages: 'https://evil.example/a.png', $set: 'untrusted' }, [{}, {}], 'productImages') });
  assert.equal(create.status, 302); assert.equal(create.headers.get('location'), '/admin/product/all');
  const row = [...target.rows.values()][0]; const old = [...row.productImages]; assert.equal(old.length, 2); assert.equal(row.$set, undefined);
  const edit = await target.request('/admin/product/update/'+row._id, { form: await form({ productName: 'edited', productImages: 'https://evil.example/b.png' }) });
  assert.equal(edit.status, 302); assert.deepEqual(target.rows.get(row._id).productImages, old);
  assert.equal((await target.request('/admin/product/update/'+row._id, { form: await form({}, [{}], 'productImages') })).status, 302);
  assert.equal(target.rows.get(row._id).productImages.length, 1); assert.equal((await files(target.root)).length, 1);
});
test('CSRF and authentication reject before multipart disk writes', async t => {
  const target = await app(t);
  assert.equal((await target.request('/profile', { form: await form({}, [{}]), origin: 'https://evil.example' })).status, 403);
  assert.equal((await target.request('/member/update', { form: await form({}, [{}]) })).status, 401);
  assert.deepEqual(await files(target.root), []);
});
test('malformed multipart rejects and cleans private storage', async t => {
  const target = await app(t);
  const result = await target.request('/profile', { body: '--broken\r\nContent-Disposition: form-data; name="memberImage"; filename="test.png"\r\nContent-Type: image/png\r\n\r\nbroken', headers: { 'Content-Type': 'multipart/form-data; boundary=broken' } });
  assert.equal(result.status, 400); assert.deepEqual(await files(target.root), []);
});
test('two active multipart requests bound admission and excess requests fail with 503', async t => {
  const target = await app(t);
  const before = (await fs.readdir(os.tmpdir())).filter(n => n.startsWith('bazzar-image-private-')).sort();
  const requests = [];
  try {
    for (let index = 0; index < 2; index++) {
      const req = http.request(target.base+'/profile', { method: 'POST', headers: { Origin: 'http://localhost:5173', 'Content-Type': 'multipart/form-data; boundary=hold' } });
      req.on('error', () => {}); req.write('--hold\r\nContent-Disposition: form-data; name="memberDesc"\r\n\r\nincomplete'); requests.push(req);
    }
    let count = 0;
    for (let index = 0; index < 20; index++) {
      count = (await fs.readdir(os.tmpdir())).filter(n => n.startsWith('bazzar-image-private-') && !before.includes(n)).length;
      if (count === 2) break; await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(count, 2);
    const result = await target.request('/profile', { form: await form({}, [{}]) });
    assert.equal(result.status, 503); assert.equal(JSON.parse(result.text).code, 503);
  } finally { for (const request of requests) request.destroy(); }
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual((await fs.readdir(os.tmpdir())).filter(n => n.startsWith('bazzar-image-private-')).sort(), before);
  assert.deepEqual(await files(target.root), []);
});
for (const bodyType of ['file', 'field']) test(`aborted multipart ${bodyType} cleans private storage and never publishes`, async t => {
  const target = await app(t);
  const before = (await fs.readdir(os.tmpdir())).filter(n => n.startsWith('bazzar-image-private-')).sort();
  await new Promise(resolve => {
    const req = http.request(target.base+'/profile', { method: 'POST', headers: { Origin: 'http://localhost:5173', 'Content-Type': 'multipart/form-data; boundary=abort' } });
    req.on('error', () => resolve());
    req.write(bodyType === 'file' ? '--abort\r\nContent-Disposition: form-data; name="memberImage"; filename="image.png"\r\nContent-Type: image/png\r\n\r\n' : '--abort\r\nContent-Disposition: form-data; name="memberDesc"\r\n\r\n');
    req.write(Buffer.alloc(1024)); setTimeout(() => req.destroy(), 50);
  });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(await files(target.root), []);
  assert.deepEqual((await fs.readdir(os.tmpdir())).filter(n => n.startsWith('bazzar-image-private-')).sort(), before);
});

test('cleanup never deletes legacy, seeded, default, external, traversal or referenced images', async t => {
  const root = await temporary(t); const image = managedPath(); const write = new lifecycle.ImageWrite(root); await write.publish(image, await png());
  for (const candidate of ['uploads/products/banana.png', 'uploads/members/default.png', 'https://example.test/'+image, '../outside.png', image]) {
    assert.equal(await lifecycle.removeManagedImage(root, candidate, async () => true), false);
  }
  assert.equal((await files(root)).length, 1);
  assert.equal(await lifecycle.removeManagedImage(root, image, async () => false), true);
});
test('reference lookup and filesystem failures retain images without exposing details or claiming rollback', async t => {
  const root = await temporary(t); const image = managedPath(); await new lifecycle.ImageWrite(root).publish(image, await png());
  assert.equal(await lifecycle.removeManagedImage(root, image, async () => { throw new Error('sensitive lookup'); }), false);
  const unlink = t.mock.method(fs, 'unlink', async () => { throw new Error('sensitive filesystem path'); });
  assert.equal(await lifecycle.removeManagedImage(root, image, async () => false), false);
  assert.equal(unlink.mock.callCount(), 1); assert.equal((await files(root)).length, 1);
});
test('cleanup of a cancelled upload prevents a later service write from starting', async t => {
  const root = await temporary(t); const write = new lifecycle.ImageWrite(root);
  await write.publish(managedPath(), await png()); await write.finish();
  assert.throws(() => write.start()); assert.deepEqual(await files(root), []);
});
test('a confirmed commit cannot be downgraded to rejected cleanup', async t => {
  const root = await temporary(t); const write = new lifecycle.ImageWrite(root); const image = managedPath();
  await write.publish(image, await png()); write.start(); write.commit(); write.reject(); await write.finish();
  assert.ok(await fs.stat(path.join(root, image.slice(8))));
});
test('staging collision cannot overwrite or delete an existing staging file', async t => {
  const root = await temporary(t); const image = managedPath();
  await lifecycle.managedTarget(root, image, true);
  const pending = path.join(root, 'members', 'managed', '.'+path.basename(image)+'.pending');
  await fs.writeFile(pending, 'existing private file');
  await assert.rejects(new lifecycle.ImageWrite(root).publish(image, await png()), { code: 'EEXIST' });
  assert.equal(await fs.readFile(pending, 'utf8'), 'existing private file');
});
test('symlink containment and unsafe overwrite attempts fail closed', async t => {
  const root = await temporary(t); const outside = await temporary(t);
  await fs.symlink(outside, path.join(root, 'members'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(new lifecycle.ImageWrite(root).publish(managedPath(), await png()));
  assert.deepEqual(await files(outside), []);
  await fs.unlink(path.join(root, 'members'));
  const image = managedPath(); const data = await png(); await new lifecycle.ImageWrite(root).publish(image, data);
  await assert.rejects(new lifecycle.ImageWrite(root).publish(image, Buffer.from('overwrite')));
  assert.deepEqual(await fs.readFile(path.join(root, image.slice(8))), data);
});

for (const kind of ['member', 'product']) test(`parallel ${kind} replacements retry a stale CAS candidate and leave only the referenced winner on disk`, async t => {
  const target = await app(t);
  let route, field;
  if (kind === 'member') {
    route = '/profile'; field = 'memberImage';
    assert.equal((await target.request(route, { form: await form({}, [{}], field) })).status, 200);
  } else {
    field = 'productImages';
    await target.request('/admin/product/create', { form: await form({ productName: 'concurrent product' }, [{}, {}], field) });
    route = '/admin/product/update/'+[...target.rows.keys()][0];
  }
  target.synchronizeReads(); // Both reads capture the same old value before either atomic write.
  const responses = await Promise.all([target.request(route, { form: await form({}, [{}], field) }), target.request(route, { form: await form({}, [{}], field) })]);
  for (const response of responses) assert.equal(response.status, kind === 'member' ? 200 : 302);
  assert.ok(target.counters[kind+'Conflicts'] >= 1, 'The test must exercise a real conditional-update conflict');
  const winner = kind === 'member' ? target.user().memberImage : [...target.rows.values()][0].productImages[0];
  assert.deepEqual(await files(target.root), [path.normalize(winner.slice(8))]);
  assert.ok(await fs.stat(path.join(target.root, winner.slice(8))));
});
test('bounded CAS exhaustion rejects and cleans only the new image without changing the existing reference', async t => {
  const target = await app(t);
  await target.request('/profile', { form: await form({}, [{}]) });
  const old = target.user().memberImage;
  const update = t.mock.method(Member, 'findOneAndUpdate', () => ({ select() { return this; }, exec: async () => null }));
  assert.equal((await target.request('/profile', { form: await form({}, [{}]) })).status, 400);
  assert.equal(update.mock.callCount(), 5); assert.equal(target.user().memberImage, old);
  assert.deepEqual(await files(target.root), [path.normalize(old.slice(8))]);
});

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function waitFor(predicate) {
  for (let index = 0; index < 200; index++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail('Timed out waiting for the tested lifecycle');
}
function fakeMultipart(body) {
  const req = new PassThrough();
  req.headers = { 'content-type': 'multipart/form-data; boundary=hold', 'transfer-encoding': 'chunked' };
  req.is = () => true; req.path = '/member/signup'; req.on('error', () => {});
  const res = new EventEmitter(); res.destroyed = false; res.headersSent = false; res.writableFinished = false;
  res.status = function (code) { this.statusCode = code; return this; };
  res.json = function (value) { this.body = value; return this; };
  let next = 0;
  const handler = uploads.default('members').single('memberImage');
  const start = () => { handler(req, res, () => { next++; res.writableFinished = true; res.emit('finish'); }); if (body) req.end(body); };
  return { req, res, start, calls: () => next };
}
async function assertCapacityReusable() {
  const held = [fakeMultipart(), fakeMultipart()];
  for (const item of held) item.start();
  const excess = fakeMultipart(); excess.start();
  assert.equal(excess.res.statusCode, 503, 'Capacity must be two, never inflated by double release');
  for (const item of held) item.req.end('--hold--\r\n');
  await waitFor(() => held.every(item => item.calls() === 1));
  for (const item of held) assert.equal(item.calls(), 1);
}

for (const signal of ['abort', 'deadline', 'close', 'error', 'repeated']) test(`${signal} during delayed mkdtemp cleans late directories and releases each slot exactly once`, async t => {
  const gate = deferred(), created = [], removed = [];
  const originalMkdtemp = fs.mkdtemp, originalRm = fs.rm;
  let delayed = true;
  t.mock.method(fs, 'mkdtemp', async prefix => {
    const directory = await originalMkdtemp(prefix); created.push(directory);
    if (delayed) await gate.promise;
    return directory;
  });
  t.mock.method(fs, 'rm', async (...args) => { removed.push(args[0]); return originalRm(...args); });
  const timers = [];
  const realTimeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (callback, milliseconds, ...args) => {
    if (milliseconds === 120000) { timers.push(callback); return { unref() {} }; }
    return realTimeout(callback, milliseconds, ...args);
  });
  t.mock.method(global, 'clearTimeout', timer => { if (timer && typeof timer.unref === 'function' && !Object.hasOwn(timer, '_idleTimeout')) return; require('node:timers').clearTimeout(timer); });
  t.after(async () => {
    gate.resolve();
    for (const directory of created) {
      assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
      assert.ok(path.basename(directory).startsWith('bazzar-image-private-'));
      await originalRm(directory, { recursive: true, force: true });
    }
  });
  const items = [fakeMultipart(), fakeMultipart()];
  for (const item of items) item.start();
  await waitFor(() => created.length === 2);
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (signal === 'deadline') timers[index]();
    else if (signal === 'close') item.res.emit('close');
    else if (signal === 'error') item.req.emit('error', new Error('simulated request error'));
    else { item.req.emit('aborted'); item.req.destroy(); }
    if (signal === 'repeated') { item.req.emit('aborted'); item.res.emit('close'); item.req.emit('error', new Error('late error')); timers[index](); timers[index](); }
  }
  const busy = fakeMultipart(); busy.start(); assert.equal(busy.res.statusCode, 503, 'Pending filesystem work must still hold its capacity');
  delayed = false; gate.resolve();
  await waitFor(() => removed.length === 2);
  await waitFor(async () => (await Promise.all(created.slice(0, 2).map(dir => fs.stat(dir).then(() => true, () => false)))).every(exists => !exists));
  for (const item of items) assert.equal(item.calls(), 0, 'Cancelled middleware must never continue');
  assert.equal(new Set(removed).size, 2); assert.equal(removed.length, 2);
  await assertCapacityReusable();
});

test('already aborted request never creates private storage or initializes Multer', async t => {
  const mkdir = t.mock.method(fs, 'mkdtemp', async () => assert.fail('Cancelled request created storage'));
  const item = fakeMultipart(); item.req.destroy(); item.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(mkdir.mock.callCount(), 0); assert.equal(item.calls(), 0);
  mkdir.mock.restore(); await assertCapacityReusable();
});

test('mkdtemp failure and private cleanup failure release slots without exposing filesystem details', async t => {
  const make = t.mock.method(fs, 'mkdtemp', async () => { throw new Error('sensitive filesystem location'); });
  const items = [fakeMultipart(), fakeMultipart()]; for (const item of items) item.start();
  await waitFor(() => items.every(item => item.res.statusCode === 400));
  for (const item of items) { assert.equal(item.calls(), 0); assert.equal(JSON.stringify(item.res.body).includes('sensitive'), false); }
  make.mock.restore();
  const originalRm = fs.rm, pending = [];
  const remove = t.mock.method(fs, 'rm', async directory => { pending.push(directory); throw new Error('cleanup filesystem failure'); });
  const request = fakeMultipart('--hold--\r\n'); request.start(); await waitFor(() => request.calls() === 1);
  assert.equal(pending.length, 1); remove.mock.restore();
  for (const directory of pending) { assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); await originalRm(directory, { recursive: true, force: true }); }
  await assertCapacityReusable();
});

test('original two-request reproducer: 80ms mkdtemp / 20ms deadline leaves zero directories and accepts subsequent uploads', async t => {
  const realMake = fs.mkdtemp, realTimeout = global.setTimeout;
  const created = []; let delay = true;
  t.mock.method(fs, 'mkdtemp', async prefix => {
    const directory = await realMake(prefix); created.push(directory);
    if (delay) await new Promise(resolve => realTimeout(resolve, 80));
    return directory;
  });
  t.mock.method(global, 'setTimeout', (callback, milliseconds, ...args) => realTimeout(callback, milliseconds === 120000 ? 20 : milliseconds, ...args));
  const items = [fakeMultipart(), fakeMultipart()];
  for (const item of items) { item.start(); item.req.emit('aborted'); item.req.destroy(); }
  await new Promise(resolve => realTimeout(resolve, 200));
  assert.deepEqual(items.map(item => item.calls()), [0, 0]);
  assert.equal(created.length, 2);
  for (const directory of created) await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  delay = false;
  const healthy = fakeMultipart('--hold--\r\n'); healthy.start();
  await waitFor(() => healthy.calls() === 1);
  assert.equal(healthy.res.statusCode, undefined);
  await assertCapacityReusable();
});

test('real HTTP socket abort while mkdtemp is delayed never reaches the controller and cleans late directories', async t => {
  const target = await app(t), gate = deferred(), created = [], clients = [];
  const realMake = fs.mkdtemp; let delayed = true;
  t.mock.method(fs, 'mkdtemp', async prefix => {
    const directory = await realMake(prefix); created.push(directory);
    if (delayed) await gate.promise;
    return directory;
  });
  try {
    for (let index = 0; index < 2; index++) {
      const client = http.request(target.base+'/profile', { method: 'POST', headers: { Origin: 'http://localhost:5173', 'Content-Type': 'multipart/form-data; boundary=hold' } });
      client.on('error', () => {}); clients.push(client);
      client.write('--hold\r\nContent-Disposition: form-data; name="memberDesc"\r\n\r\nincomplete');
    }
    await waitFor(() => created.length === 2);
    for (const client of clients) client.destroy();
    await new Promise(resolve => setTimeout(resolve, 30));
    delayed = false; gate.resolve();
    await waitFor(async () => (await Promise.all(created.slice(0, 2).map(dir => fs.stat(dir).then(() => true, () => false)))).every(exists => !exists));
    assert.equal(target.counters.memberWrites, 0);
    await waitFor(async () => (await target.request('/profile', { form: await form({ memberDesc: 'capacity recovered' }) })).status === 200);
    assert.equal(target.counters.memberWrites, 1);
    assert.deepEqual(await files(target.root), []);
  } finally { delayed = false; gate.resolve(); for (const client of clients) client.destroy(); }
});

test('socket abort during native image processing holds capacity until both late jobs settle', async t => {
  const target = await app(t), input = await png(), jobs = [], clients = [];
  const original = sharp.prototype.toBuffer;
  const process = t.mock.method(sharp.prototype, 'toBuffer', function (...args) {
    const native = Reflect.apply(original, this, args), gate = deferred(); jobs.push(gate);
    return Promise.all([native, gate.promise]).then(([buffer]) => buffer);
  });
  try {
    const data = Buffer.concat([Buffer.from('--native\r\nContent-Disposition: form-data; name="memberImage"; filename="image.png"\r\nContent-Type: image/png\r\n\r\n'), input, Buffer.from('\r\n--native--\r\n')]);
    for (let index = 0; index < 2; index++) {
      const client = http.request(target.base+'/profile', { method: 'POST', headers: { Origin: 'http://localhost:5173', 'Content-Type': 'multipart/form-data; boundary=native', 'Content-Length': data.length } });
      client.on('error', () => {}); clients.push(client); client.end(data);
    }
    await waitFor(() => jobs.length === 2);
    for (const client of clients) client.destroy();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal((await target.request('/profile', { form: await form({ memberDesc: 'must stay busy' }) })).status, 503);
    assert.equal(target.counters.memberWrites, 0); assert.deepEqual(await files(target.root), []);
  } finally { for (const job of jobs) job.resolve(); process.mock.restore(); for (const client of clients) client.destroy(); }
  await waitFor(async () => (await target.request('/profile', { form: await form({ memberDesc: 'work settled' }) })).status === 200);
  assert.equal((await target.request('/profile', { form: await form({}, [{ data: input }]) })).status, 200);
  assert.equal((await files(target.root)).length, 1);
});
