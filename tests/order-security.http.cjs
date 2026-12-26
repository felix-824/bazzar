// Opt-in HTTP + real MongoDB transactions; never import app/server or load .env.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const dotenv = require('dotenv');
const diagnostics = [];
for (const method of ['log','error','warn','info','debug']) console[method] = (...args) => {
  if (args[0] === 'Error, createOrder:' && args[1]) {
    const error = args[1];
    diagnostics.push({ type: error.name, code: Number.isInteger(error.code) ? error.code : undefined,
      labels: (error.errorLabels || []).filter(value => ['TransientTransactionError','UnknownTransactionCommitResult'].includes(value)) });
  }
};
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const run = `bazzar-order-${crypto.randomUUID()}`;
const members = new Set(), products = new Set(), orders = new Set(), keys = new Set();
const results = [];
let server, temp, store, Member, Product, Order, Item, verified = false, stage = 'configuration', safetyBlocks = 0;
let itemFault = false, restoreFault;
let baseline, summary = false;
const key = () => { const value = crypto.randomUUID(); keys.add(value); return value; };
function guard() {
  assert.equal(verified, true);
  assert.equal(mongoose.connection.readyState, 1);
  assert.equal(mongoose.connection.name, 'bazzar_test');
  assert.equal(mongoose.connection.db.databaseName, 'bazzar_test');
}
function own(set, value) { guard(); assert.ok(set.has(String(value))); }
function wrap(collection, method, check) {
  const native = collection[method].bind(collection);
  collection[method] = (...args) => { try { guard(); check(...args); } catch (error) { safetyBlocks++; throw error; } return native(...args); };
}
async function counts() {
  return Promise.all([Member.countDocuments({}), Product.countDocuments({}), Order.countDocuments({}), Item.countDocuments({})]);
}
async function check(name, action) { stage = name; await action(); results.push(name); emit({ test: name, result: 'PASS' }); }
async function main() {
  const at = process.argv.indexOf('--env-test');
  assert.ok(at >= 0 && process.argv[at + 1]);
  const file = path.resolve(process.argv[at + 1]); assert.equal(path.basename(file), '.env.test');
  const config = dotenv.parse(await fs.readFile(file)); assert.ok(config.MONGO_TEST);
  const uri = new URL(config.MONGO_TEST);
  assert.ok(['mongodb:', 'mongodb+srv:'].includes(uri.protocol));
  assert.equal(decodeURIComponent(uri.pathname.slice(1)), 'bazzar_test');
  assert.equal(decodeURIComponent(uri.username), 'bazzar_test_user'); assert.ok(uri.password);
  assert.equal(uri.searchParams.has('dbName'), false);
  delete process.env.MONGO_URL;
  process.env.NODE_ENV = 'test'; process.env.SECRET_TOKEN = crypto.randomBytes(32).toString('hex');
  process.env.PUBLIC_ORIGIN = 'http://localhost:3001'; process.env.FRONTEND_ORIGIN = 'http://localhost:5173'; delete process.env.TRUST_PROXY;
  mongoose.set('autoCreate', false); mongoose.set('autoIndex', false); mongoose.set('bufferCommands', false);
  stage = 'database_identity';
  await mongoose.connect(config.MONGO_TEST, { ...require('../src/libs/auth-deadline').DATABASE_TIMEOUTS, autoCreate: false, autoIndex: false, bufferCommands: false });
  assert.equal(mongoose.connection.name, 'bazzar_test'); assert.equal(mongoose.connection.db.databaseName, 'bazzar_test');
  const auth = (await mongoose.connection.db.command({ connectionStatus: 1 })).authInfo;
  assert.ok(auth.authenticatedUsers.some(value => value.user === 'bazzar_test_user'));
  assert.ok(auth.authenticatedUserRoles.length);
  assert.ok(auth.authenticatedUserRoles.every(value => value.db === 'bazzar_test' && value.role === 'readWrite'));
  verified = true; guard();
  emit({ isolation: 'PASS', database: 'bazzar_test', restricted_readWrite: true, credentials_source: '.env.test' });
  Member = require('../src/schema/Member.model').default; Product = require('../src/schema/Product.model').default;
  Order = require('../src/schema/Order.model').default; Item = require('../src/schema/OrderItem.model').default;
  baseline = await counts();
  wrap(Member.collection, 'insertOne', row => {
    assert.ok(row.memberNick.startsWith(run)); assert.ok(row.memberPhone.startsWith(run));
    assert.equal(row.memberType, 'USER'); assert.equal(row.memberStatus, 'ACTIVE'); assert.equal(row.memberPoints, 0);
    members.add(String(row._id));
  });
  wrap(Product.collection, 'insertOne', row => { own(products, row._id); assert.ok(row.productName.startsWith(run)); assert.deepEqual(row.productImages, []); });
  wrap(Product.collection, 'updateOne', filter => own(products, filter._id));
  wrap(Order.collection, 'insertOne', row => { own(members, row.memberId); assert.ok(keys.has(row.checkoutKey)); orders.add(String(row._id)); });
  wrap(Order.collection, 'updateOne', filter => own(orders, filter._id));
  wrap(Order.collection, 'findOneAndUpdate', filter => own(orders, filter._id));
  wrap(Item.collection, 'insertMany', rows => rows.forEach(row => { own(orders, row.orderId); own(products, row.productId); }));
  const nativeItems = Item.insertMany.bind(Item);
  Item.insertMany = async (...args) => { const result = await nativeItems(...args); if (itemFault) { itemFault = false; throw new Error('Isolated post-write fault'); } return result; };
  const nativeProductUpdate = Product.updateOne.bind(Product);
  Product.updateOne = (...args) => {
    const query = nativeProductUpdate(...args), exec = query.exec.bind(query);
    query.exec = async () => { const result = await exec(); if (restoreFault === String(args[0]._id)) { restoreFault = undefined; throw new Error('Isolated restoration fault'); } return result; };
    return query;
  };
  guard(); await require('../src/models/TokenRevocation.service').initializeRevocationStore();
  const OrderService = require('../src/models/Order.service');
  guard(); await OrderService.initializeOrderStore();
  const service = new OrderService.default();
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'bazzar-order-http-')); process.env.UPLOAD_ROOT = path.join(temp, 'uploads');
  const express = require('express'), session = require('express-session'), security = require('../src/libs/security');
  const app = express(); security.installRequestSecurity(app);
  app.use(express.json()); app.use(express.urlencoded({ extended: true })); app.use(require('cookie-parser')());
  store = new session.MemoryStore(); app.use(security.secureSession(store, crypto.randomBytes(32).toString('hex')));
  app.use(require('../src/router').default);
  server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(route, { jar, body, method = 'POST', checkoutKey, origin = 'http://localhost:5173' } = {}) {
    guard(); const headers = { Origin: origin };
    if (jar?.cookie) headers.Cookie = jar.cookie;
    if (checkoutKey) headers['Idempotency-Key'] = checkoutKey;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(base + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60000) });
    if (jar) for (const cookie of response.headers.getSetCookie()) if (cookie.startsWith('accessToken=')) jar.cookie = cookie.split(';')[0];
    return { status: response.status, body: await response.json() };
  }
  const customer = [{}, {}];
  for (let i = 0; i < 2; i++) {
    const response = await request('/member/signup', { jar: customer[i], body: { memberNick: `${run}-${i}`, memberPhone: `${run}-${i}-phone`, memberPassword: crypto.randomBytes(24).toString('hex') } });
    assert.equal(response.status, 201); customer[i].id = response.body._id || response.body.member?._id; assert.ok(customer[i].cookie); assert.ok(members.has(customer[i].id));
  }
  async function product(stock = 5, status = 'PROCESS') {
    guard(); const id = new mongoose.Types.ObjectId(); products.add(String(id));
    return Product.create({ _id: id, productName: `${run}-${products.size}`, productStatus: status, productCollection: 'OTHER',
      productUnit: 'PIECE', productVolume: 1, productPrice: 100, productLeftCount: stock, productImages: [] });
  }
  const cart = (product, quantity = 1) => ({ orderItems: [{ productId: String(product._id), itemQuantity: quantity, itemPrice: 0 }], orderTotal: 0, orderDelivery: 0 });
  const create = (body, checkoutKey = key(), user = customer[0]) => request('/order/create', { jar: user, body, checkoutKey });
  const stock = async id => (await Product.findById(id).lean()).productLeftCount;
  const cancel = (id, user = customer[0]) => request(`/order/cancel/${id}`, { jar: user });
  await check('unique_partial_idempotency_index_and_item_index_verified', async () => {
    const indexes = await Order.collection.indexes();
    const unique = indexes.find(value => value.name === 'member_checkout_unique'); assert.equal(unique.unique, true);
    assert.deepEqual(unique.key, { memberId: 1, checkoutKey: 1 }); assert.deepEqual(unique.partialFilterExpression, { checkoutKey: { $type: 'string' } });
    assert.ok((await Item.collection.indexes()).some(value => value.name === 'order_items_order'));
  });
  await check('concurrent_stock_5_two_orders_of_4_only_one_succeeds_stock_1', async () => {
    const p = await product();
    const responses = await Promise.all([create(cart(p, 4)), create(cart(p, 4), key(), customer[1])]);
    assert.equal(responses.filter(value => value.status === 201).length, 1);
    assert.equal(responses.filter(value => value.status === 400).length, 1);
    assert.equal(await stock(p._id), 1); assert.equal(await Item.countDocuments({ productId: p._id }), 1);
  });
  await check('insufficient_and_unavailable_product_rejected_without_order', async () => {
    for (const [count, status] of [[1, 'PROCESS'], [5, 'PAUSE'], [5, 'DELETE']]) {
      const p = await product(count, status), checkoutKey = key();
      assert.equal((await create(cart(p, 2), checkoutKey)).status, status === 'PROCESS' ? 400 : 404);
      assert.equal(await stock(p._id), count); assert.equal(await Order.countDocuments({ checkoutKey }), 0);
    }
  });
  await check('multi_product_insufficient_checkout_has_no_partial_writes', async () => {
    const a = await product(), b = await product(0), checkoutKey = key();
    assert.equal((await create({ orderItems: [...cart(a, 2).orderItems, ...cart(b).orderItems] }, checkoutKey)).status, 400);
    assert.equal(await stock(a._id), 5); assert.equal(await stock(b._id), 0); assert.equal(await Order.countDocuments({ checkoutKey }), 0);
    assert.equal(await Item.countDocuments({ productId: { $in: [a._id, b._id] } }), 0);
  });
  await check('real_insert_then_injected_error_rolls_back_order_items_and_all_stock', async () => {
    const a = await product(), b = await product(), checkoutKey = key(); itemFault = true;
    assert.equal((await create({ orderItems: [...cart(a, 2).orderItems, ...cart(b, 3).orderItems] }, checkoutKey)).status, 500);
    assert.equal(itemFault, false); assert.equal(await stock(a._id), 5); assert.equal(await stock(b._id), 5);
    assert.equal(await Order.countDocuments({ checkoutKey }), 0); assert.equal(await Item.countDocuments({ productId: { $in: [a._id, b._id] } }), 0);
    assert.equal((await create(cart(a), checkoutKey)).status, 201); // An aborted key reservation is reusable.
  });
  await check('duplicate_lines_aggregate_and_prices_delivery_are_server_calculated', async () => {
    const p = await product(), body = { orderItems: [...cart(p, 2).orderItems, ...cart(p).orderItems], orderTotal: 0 };
    const result = await create(body); assert.equal(result.status, 201); assert.equal(result.body.orderTotal, 3300); assert.equal(result.body.orderDelivery, 3000);
    assert.equal(await stock(p._id), 2); const rows = await Item.find({ orderId: result.body._id }).lean();
    assert.equal(rows.length, 1); assert.equal(rows[0].itemQuantity, 3); assert.equal(rows[0].itemPrice, 100);
    assert.equal(Object.hasOwn(result.body, 'checkoutKey'), false); assert.equal(Object.hasOwn(result.body, 'checkoutFingerprint'), false);
  });
  await check('parallel_and_sequential_duplicate_checkout_returns_one_order', async () => {
    const p = await product(), checkoutKey = key();
    const responses = await Promise.all([create(cart(p, 2), checkoutKey), create(cart(p, 2), checkoutKey)]);
    if (!responses.every(value => value.status === 201)) emit({ duplicate_statuses: responses.map(value => value.status), diagnostics: diagnostics.slice(-3) });
    assert.ok(responses.every(value => value.status === 201)); assert.equal(responses[0].body._id, responses[1].body._id);
    assert.equal((await create(cart(p, 2), checkoutKey)).body._id, responses[0].body._id);
    assert.equal(await stock(p._id), 3); assert.equal(await Order.countDocuments({ checkoutKey }), 1); assert.equal(await Item.countDocuments({ productId: p._id }), 1);
    assert.equal((await create(cart(p, 3), checkoutKey)).status, 400); assert.equal(await stock(p._id), 3);
  });
  await check('same_key_is_scoped_to_member_and_new_key_allows_deliberate_repeat_order', async () => {
    const p = await product(10), checkoutKey = key();
    const a = await create(cart(p), checkoutKey), b = await create(cart(p), checkoutKey, customer[1]);
    assert.equal(a.status, 201); assert.equal(b.status, 201); assert.notEqual(a.body._id, b.body._id);
    assert.equal((await create(cart(p))).status, 201); assert.equal(await stock(p._id), 7);
  });
  await check('concurrent_and_repeated_cancel_restore_stock_exactly_once', async () => {
    const p = await product(), checkoutKey = key(), created = await create(cart(p, 3), checkoutKey); assert.equal(created.status, 201);
    const responses = await Promise.all([cancel(created.body._id), cancel(created.body._id)]);
    assert.equal(responses.filter(value => value.status === 200).length, 1); assert.equal(responses.filter(value => value.status === 400).length, 1);
    assert.equal((await cancel(created.body._id)).status, 400); assert.equal(await stock(p._id), 5);
    assert.equal((await Order.findById(created.body._id)).orderStatus, 'DELETE');
    await assert.rejects(service.updateOrderByAdmin(created.body._id, { orderStatus: 'PROCESS' }), { code: 400 });
    const replay = await create(cart(p, 3), checkoutKey);
    assert.equal(replay.status, 201); assert.equal(replay.body._id, created.body._id); assert.equal(replay.body.orderStatus, 'DELETE');
    assert.equal(await stock(p._id), 5);
  });
  await check('cancellation_restore_failure_rolls_back_status_and_all_stock', async () => {
    const a = await product(), b = await product();
    const created = await create({ orderItems: [...cart(a, 2).orderItems, ...cart(b, 2).orderItems] }); assert.equal(created.status, 201);
    restoreFault = String(b._id);
    assert.equal((await cancel(created.body._id)).status, 500); assert.equal(restoreFault, undefined);
    assert.equal((await Order.findById(created.body._id)).orderStatus, 'PAUSE'); assert.equal(await stock(a._id), 3); assert.equal(await stock(b._id), 3);
    assert.equal((await cancel(created.body._id)).status, 200); assert.equal(await stock(a._id), 5); assert.equal(await stock(b._id), 5);
  });
  await check('non_owner_cannot_cancel_and_approved_order_cannot_be_cancelled', async () => {
    const p = await product(), created = await create(cart(p, 2));
    assert.equal((await cancel(created.body._id, customer[1])).status, 400); assert.equal(await stock(p._id), 3);
    // Trusted service operation on own test order, not a positive ADMIN HTTP workflow/account.
    assert.equal((await service.updateOrderByAdmin(created.body._id, { orderStatus: 'PROCESS' })).orderStatus, 'PROCESS');
    assert.equal((await cancel(created.body._id)).status, 400); assert.equal(await stock(p._id), 3);
    assert.equal((await service.updateOrderByAdmin(created.body._id, { orderStatus: 'FINISH' })).orderStatus, 'FINISH');
    await assert.rejects(service.updateOrderByAdmin(created.body._id, { orderStatus: 'PROCESS' }), { code: 400 });
  });
  await check('concurrent_approval_cancellation_only_one_valid_outcome', async () => {
    for (let i = 0; i < 4; i++) {
      const p = await product(), created = await create(cart(p, 2));
      const [approval, cancellation] = await Promise.allSettled([service.updateOrderByAdmin(created.body._id, { orderStatus: 'PROCESS' }), cancel(created.body._id)]);
      const accepted = approval.status === 'fulfilled'; assert.equal(cancellation.status, 'fulfilled');
      assert.equal(Number(accepted) + Number(cancellation.value.status === 200), 1);
      const saved = await Order.findById(created.body._id).lean();
      assert.equal(saved.orderStatus, accepted ? 'PROCESS' : 'DELETE'); assert.equal(await stock(p._id), accepted ? 3 : 5);
      if (!accepted) assert.equal(approval.reason.code, 400);
    }
  });
  await check('malformed_quantities_ids_missing_keys_and_csrf_fail_without_writes', async () => {
    const p = await product(), before = await counts();
    for (const quantity of [0, -1, 1.5, '2', null]) assert.equal((await create(cart(p, quantity))).status, 400);
    assert.equal((await create({ orderItems: [{ productId: { $ne: null }, itemQuantity: 1 }] })).status, 400);
    assert.equal((await create(cart(p), null)).status, 400);
    assert.equal((await request('/order/create', { jar: customer[0], body: cart(p), checkoutKey: key(), origin: 'https://evil.example' })).status, 403);
    assert.equal((await request('/order/create', { body: cart(p), checkoutKey: key() })).status, 401);
    assert.deepEqual(await counts(), before); assert.equal(await stock(p._id), 5);
  });
  await check('order_listing_preserves_customer_contract_and_hides_internal_metadata', async () => {
    const response = await request('/order/all', { jar: customer[0], method: 'GET' }); assert.equal(response.status, 200); assert.ok(response.body.length);
    for (const row of response.body) { assert.equal(row.memberId, customer[0].id); assert.ok(Array.isArray(row.orderItems)); assert.ok(Array.isArray(row.productData)); assert.equal(Object.hasOwn(row, 'checkoutKey'), false); assert.equal(Object.hasOwn(row, 'checkoutFingerprint'), false); }
  });
}
async function cleanup() {
  if (server) { server.closeIdleConnections(); await new Promise(resolve => server.close(resolve)); }
  if (store) await new Promise((resolve, reject) => store.clear(error => error ? reject(error) : resolve()));
  const deleted = {};
  if (verified && Member) {
    guard(); const ids = [...orders].map(id => new mongoose.Types.ObjectId(id));
    deleted.items = (await Item.collection.deleteMany({ orderId: { $in: ids }, productId: { $in: [...products].map(id => new mongoose.Types.ObjectId(id)) } })).deletedCount;
    guard(); deleted.orders = (await Order.collection.deleteMany({ _id: { $in: ids }, memberId: { $in: [...members].map(id => new mongoose.Types.ObjectId(id)) }, checkoutKey: { $in: [...keys] } })).deletedCount;
    guard(); deleted.products = (await Product.collection.deleteMany({ _id: { $in: [...products].map(id => new mongoose.Types.ObjectId(id)) }, productName: { $regex: '^' + run } })).deletedCount;
    guard(); deleted.members = (await Member.collection.deleteMany({ _id: { $in: [...members].map(id => new mongoose.Types.ObjectId(id)) }, memberNick: { $regex: '^' + run }, memberType: 'USER' })).deletedCount;
    assert.deepEqual(await counts(), baseline); deleted.baseline_counts_restored = true;
  }
  await mongoose.connection.close(true);
  if (temp) { assert.equal(path.dirname(temp), path.resolve(os.tmpdir())); assert.ok(path.basename(temp).startsWith('bazzar-order-http-')); await fs.rm(temp, { recursive: true, force: false }); }
  deleted.temporary_storage_removed = true; return deleted;
}
process.once('beforeExit', () => { if (!summary) { emit({ result: 'FAIL', reason: 'Missing cleanup summary' }); process.exitCode = 1; } });
(async () => {
  let passed = false, cleaned;
  try { await main(); passed = true; } catch { process.exitCode = 1; }
  const keepAlive = setInterval(() => {}, 1000);
  const watchdog = setTimeout(() => { emit({ result: 'FAIL', stage: 'cleanup_deadline' }); process.exitCode = 1; clearInterval(keepAlive); }, 45000);
  try { cleaned = await cleanup(); } catch { cleaned = { result: 'FAILED_REQUIRES_REVIEW' }; process.exitCode = 1; }
  finally { clearTimeout(watchdog); clearInterval(keepAlive); }
  summary = true; emit({ result: passed && process.exitCode !== 1 ? 'PASS' : 'FAIL', passed: results.length, failed_stage: passed ? undefined : stage, safety_blocks: safetyBlocks, real_http: true, real_transactions: true, injected_faults: 'after real DB writes', positive_admin_http: false, cleanup: cleaned });
})();
