# Essential order and stock correctness

- Checkout requires an authenticated customer, existing CSRF source checks, and an `Idempotency-Key` header
  containing 16–128 ASCII letters, digits, `_` or `-`. The storefront generates a UUID per checkout intent.
  Request body (`orderItems`) and successful 201 Order response remain unchanged. Older API clients must add the header.
- Product IDs must be 24 hex characters; quantities are positive safe integers. At most 100 input lines are accepted.
  Duplicates aggregate and sort before work. Prices are nonnegative safe integer KRW values from the database;
  delivery remains 3000. Client prices, totals, ownership and status fields are ignored.
- A snapshot transaction reserves the unique member/key, validates products, conditionally decrements available PROCESS
  stock with `$inc`, creates the Order and OrderItems, and commits with majority acknowledgement. All operations use
  one session, sequentially. Failure aborts the entire transaction; there is no nontransactional fallback.
- Startup checks replica-set/mongos and session support, creates/verifies `orders.member_checkout_unique`
  (`memberId`, `checkoutKey`, unique, partial string checkoutKey), and creates `orderItems.order_items_order`.
  Startup fails if initialization fails. No existing order receives a backfilled key and no unrelated index is dropped.
  Index creation on a large existing production collection needs an explicitly approved rollout.
- Same member/key and normalized items replay the same order without reserving stock again, including after restart
  or cancellation. Reusing a committed key for different items is a 400. A deliberate new purchase needs a new key.
  Keys are scoped to the member and retained with the order; key/fingerprint metadata is excluded from API/EJS results.
- Cancellation conditionally changes the owner's PAUSE order to DELETE and restores recorded item quantities in one
  transaction. Repeated cancellation remains a 400. Missing/corrupt items or missing products abort restoration/status.
  Admin transitions use atomic predicates: PAUSE→PROCESS and PROCESS→FINISH only. Approval and cancellation contend
  on the same order document, so both cannot succeed.
- Aborted transient transactions retry at most three times. Unknown commit results retry only that same commit at most
  three times, never the transaction body. An unresolved outcome returns generic 500; it does not claim rollback.
  Retrying checkout with the same key safely reconciles a possibly committed order. Re-read order state after an
  uncertain cancellation/admin update; do not infer that a 500 means nothing changed.
- Storefront retries and reloads retain the attempt in sessionStorage; successful responses clear it. With disabled
  storage, only in-memory retries retain the key. Changed member/cart starts a new intent; ambiguous errors should be
  retried with the same cart/key or reconciled in order history before starting another intent.
- Legacy already-cancelled orders/stocks are not backfilled or repaired. Original product images are untouched.
  Payment remains a demo. Positive ADMIN HTTP/browser workflows, production failover/load, and production index rollout
  require separate verification. Existing dependency/SRV deployment risks remain; this patch is not deployment approval.

Verification: `npm test`, backend build, frontend test/build/lint, and opt-in real transactions:

```text
node --require ts-node/register tests/order-security.http.cjs --env-test <absolute .env.test path>
```

The HTTP harness requires MONGO_TEST targeting exactly bazzar_test and bazzar_test_user with only readWrite on that DB.
It uses unique owned USER/product/order/item records and private temporary storage, removes only its own data, and
retains required indexes/collections. Admin status tests call the trusted service on owned orders; no ADMIN account is
created and positive ADMIN HTTP is not claimed. Injected failure cases execute real writes inside transactions first.
