const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');
const deny = () => assert.fail('Database connections forbidden in order unit tests');
mongoose.connect = deny; mongoose.createConnection = deny; mongoose.Connection.prototype.openUri = deny;
mongoose.set('bufferCommands', false);
const { normalizeOrderItems } = require('../src/models/Order.service');
const OrderService = require('../src/models/Order.service').default;
const { orderTransaction } = require('../src/libs/order-transaction');
const first = '640000000000000000000001', second = '640000000000000000000002';
const input = (quantity = 1, productId = first) => ({ orderItems: [{ productId, itemQuantity: quantity }] });

test('checkout fails closed without initialized database/indexes', async () => {
  await assert.rejects(new OrderService().createOrder(first, input(), 'isolated-checkout-key'), { message: 'Checkout index not initialized' });
});
for (const key of [undefined, '', 'short', { $ne: null }, 'x'.repeat(129)]) {
  test('missing or malformed idempotency key is rejected before database work', async () => {
    await assert.rejects(new OrderService().createOrder(first, input(), key), { code: 400 });
  });
}

for (const [name, value] of [
  ['missing', undefined], ['null', null], ['empty cart', { orderItems: [] }], ['non-array', { orderItems: {} }],
  ['null item', { orderItems: [null] }], ['invalid ID', input(1, 'short')], ['object ID operator', input(1, { $ne: null })],
  ['zero', input(0)], ['negative', input(-1)], ['fraction', input(1.5)], ['string quantity', input('1')],
  ['NaN', input(NaN)], ['infinite', input(Infinity)], ['unsafe integer', input(Number.MAX_SAFE_INTEGER + 1)],
  ['too many lines', { orderItems: Array.from({ length: 101 }, () => input().orderItems[0]) }],
  ['aggregate overflow', { orderItems: [input(Number.MAX_SAFE_INTEGER).orderItems[0], input().orderItems[0]] }],
]) test(`checkout rejects ${name} before database work`, () => assert.throws(() => normalizeOrderItems(value), { code: 400 }));

test('duplicate IDs aggregate, sort and ignore client prices and order identifiers', () => {
  const result = normalizeOrderItems({ orderItems: [{ productId: second, itemQuantity: 3 },
    { productId: first.toUpperCase(), itemQuantity: 2, itemPrice: 0, orderId: first },
    { productId: first, itemQuantity: 4 }] });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [{ productId: first, itemQuantity: 6 }, { productId: second, itemQuantity: 3 }]);
});

function fixture(commitErrors = []) {
  const counts = { sessions: 0, commits: 0, aborts: 0, ends: 0 };
  const connection = { async startSession() {
    counts.sessions++; let active = false;
    return { startTransaction(options) { active = true; assert.equal(options.readConcern.level, 'snapshot'); assert.equal(options.writeConcern.w, 'majority'); },
      inTransaction: () => active,
      async commitTransaction() { counts.commits++; active = false; const error = commitErrors.shift(); if (error) throw error; },
      async abortTransaction() { counts.aborts++; active = false; }, async endSession() { counts.ends++; } };
  } };
  return { counts, connection };
}
const labelled = label => Object.assign(new Error('Isolated transaction fault'), { hasErrorLabel: value => value === label });

test('transient aborted work retries with a new session and ends each session once', async () => {
  const { counts, connection } = fixture(); let calls = 0;
  assert.equal(await orderTransaction(connection, async () => { if (++calls === 1) throw labelled('TransientTransactionError'); return 7; }), 7);
  assert.deepEqual(counts, { sessions: 2, commits: 1, aborts: 1, ends: 2 });
});
test('unknown commit result retries only commit, never stock/order work', async () => {
  const { counts, connection } = fixture([labelled('UnknownTransactionCommitResult')]); let writes = 0;
  assert.equal(await orderTransaction(connection, async () => ++writes), 1);
  assert.equal(writes, 1); assert.equal(counts.commits, 2); assert.equal(counts.ends, 1);
});
test('unknown commit exhaustion rejects without replaying transaction writes', async () => {
  const { counts, connection } = fixture(Array.from({ length: 3 }, () => labelled('UnknownTransactionCommitResult'))); let writes = 0;
  await assert.rejects(orderTransaction(connection, async () => ++writes));
  assert.equal(writes, 1); assert.equal(counts.commits, 3); assert.equal(counts.sessions, 1); assert.equal(counts.ends, 1);
});
test('ordinary database failure aborts once without a retry', async () => {
  const { counts, connection } = fixture();
  await assert.rejects(orderTransaction(connection, async () => { throw new Error('Write failed'); }));
  assert.deepEqual(counts, { sessions: 1, commits: 0, aborts: 1, ends: 1 });
});
test('transient retry exhaustion is bounded to three aborted transactions', async () => {
  const { counts, connection } = fixture();
  await assert.rejects(orderTransaction(connection, async () => { throw labelled('TransientTransactionError'); }));
  assert.deepEqual(counts, { sessions: 3, commits: 0, aborts: 3, ends: 3 });
});
test('a commit-stage error never restarts the transaction even if labelled transient', async () => {
  const { counts, connection } = fixture([labelled('TransientTransactionError')]); let writes = 0;
  await assert.rejects(orderTransaction(connection, async () => ++writes));
  assert.equal(writes, 1); assert.equal(counts.sessions, 1); assert.equal(counts.ends, 1);
});
