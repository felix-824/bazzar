# JWT revocation (Phase 03.5)

## Identity and migration

New JWTs contain only _id, jti, av, iat and exp. jti is 32 random bytes encoded as lowercase hex;
av is the member's nonnegative safe-integer authVersion. HS256 is explicit and lifetime remains 24 hours.
Verification rejects missing/malformed identity, jti, version or expiration, wrong signatures/algorithms,
expired tokens and tokens not yet valid. No password/profile/status/role claims authorize requests.

All earlier tokens without jti/av require reauthentication. Existing member documents without authVersion
are compatible as version zero; new public signups always assign zero. No member backfill is required.
Deploy all JWT-serving workers with this implementation before considering revocation effective;
do not leave pre-03.5 workers serving traffic during a mixed-version rollout. No deployment is performed here.

## Persistent denylist and initialization

The jwt_revocations collection stores jtiHash (SHA-256 of jti), memberId, and expiresAt (the actual JWT exp * 1000).
Neither the raw JWT nor raw jti is stored. The schema disables automatic collection/index creation and buffering.
Required indexes:

- revoked_jti_unique: { jtiHash: 1 }, unique: true; no sparse/partial/collation/TTL options.
- revoked_expiry_ttl: { expiresAt: 1 }, expireAfterSeconds: 0; non-unique, no sparse/partial/collation options.

After connection and before listening, initializeRevocationStore creates only those indexes, then verifies them.
It does not sync/drop indexes or repair conflicting definitions. Initialization failure terminates startup
with a generic message. The deployment database user needs index-creation privileges for this collection.
The per-process readiness marker is scoped to the model and database handle; it never caches revocation results.
Reconnect/new-process startup must initialize or verify the required indexes before authentication.

Every protected JWT request checks signature/expiration, then the denylist, then fresh member status and version.
Denylist and current-member reads use the primary, linearizable read concern and maxTimeMS=5000.
Revocation writes use majority acknowledgement and an idempotent upsert. Duplicate-key races require
a matching persisted memberId/expiration confirmed by a linearizable read before success is reported.
Reads/write failures fail closed with the existing generic 500 contract, never an authentication success.

TTL cleanup is asynchronous and is not an authentication decision. Expiration is checked cryptographically
even if an expired row remains or has been removed. Maintain synchronized UTC/NTP clocks across workers/database.
Do not manually drop the denylist, delete active revocations, or restore stale auth versions without a reviewed key/token migration.

## Logout contract

POST /member/logout remains CSRF protected. It validates credentials, current ACTIVE member and version itself;
it deliberately does not reject an already-revoked token before the idempotent revocation operation.

- Valid current token, including an already-revoked one: 200 { logout: true } after persistence is confirmed.
- Missing, malformed, expired, legacy or old-version credentials: existing safe 401 response.
- Blocked/deleted accounts retain the existing 403/401 behavior.
- Storage/member lookup or revocation write failure: generic 500, never a false successful server-side logout.

The cookie is cleared with matching HttpOnly/Secure/SameSite/path attributes on success and failure.
Local cookie clearing alone is not confirmation of server-side revocation; a write-concern error may already
have applied the write. Do not claim rollback. Requests authorized before revocation can finish; no in-flight cancellation is promised.
Other independently issued JWTs are unaffected by current-token logout. Frontend request/response shapes are unchanged.

## Account-wide JWT invalidation

Trusted MemberService.invalidateJwtTokens(id) atomically increments authVersion with majority acknowledgement.
MemberService.setMemberStatus(id, status) atomically changes status and increments the version on every transition,
including reactivation. Old versions stay invalid after reactivation; version values must never decrease/reset.
These server-side methods have no public routes. No password-change or logout-all API is introduced.

All authorized status-changing tools/operators must use the trusted method or an equivalent atomic $set + $inc.
An out-of-band Compass update bypasses application code: the application cannot detect a BLOCK -> ACTIVE cycle
that occurs entirely between requests. A status-only update without version increment does not provide permanent invalidation.
External database writers must preserve this invariant. Public signup/profile allowlists cannot assign authVersion or operators.
authVersion is excluded from public DTOs. Existing database-backed role/status checks are preserved.
This invalidates JWTs, not EJS admin sessions; admin sessions continue their current database role/status checks.

## Verification and deployment limits

Regression tests block database connections. They separately model store persistence/failures, metadata/index errors,
idempotent/concurrent logout and account versions; mocked results are not real database integration.
The opt-in HTTP suite uses only explicit .env.test/MONGO_TEST, verifies bazzar_test and restricted readWrite roles before writes,
and guards writes/cleanup to its own member IDs and issued token hashes. Required test indexes remain in place;
unrelated collections/indexes are never dropped. Raw tokens/ephemeral signing keys use IPC only, never argv/logs/files.
Fresh Node workers verify existing indexes read-only and check persisted revocations without application/server imports.
One owned-token write-concern fault is injected into a real MongoDB command to test a server write error; results are not fabricated.

Normal protected JWT traffic adds a denylist point lookup; current-member linearizable reads provide current version/status.
Linearizable consistency costs replica-set round trips and availability; no stale-cache fallback is used.
Measure target latency/throughput before production. Existing dependency audit risks remain outside this task.
Positive ADMIN Atlas workflows, browser UI, actual PM2/Nginx/Ubuntu/TLS deployment remain unverified.

## Timeout remediation

Installed runtime: Node 22.13.0, Mongoose 6.13.15 and MongoDB driver 4.17.2 (also used by connect-mongodb-session).
Mongoose 6.13.15 is a temporary same-major update, not a supported-major migration or production security approval.
The driver remains affected by GHSA-qmhq-mh7j-xr7c when using SRV discovery:
https://github.com/mongodb/node-mongodb-native/security/advisories/GHSA-qmhq-mh7j-xr7c
The documented temporary mitigation is an Atlas-provided standard `mongodb://` seed-list URI instead of SRV.
Before a separately approved production configuration change, obtain the full host/port list and replica-set name
from the Atlas control plane; do not merely replace the scheme on the SRV hostname. Keep TLS and certificate/hostname
verification enabled, the correct database and authSource, primary reads, and the existing timeout/retry policy.
Both server.ts and the MongoDB session store use MONGO_URL, so every process/store client must use the same reviewed
non-SRV configuration. No production connection setting is changed by this dependency update. Re-test failover and
session persistence with isolated data before rollout; the mitigation does not remove the vulnerable driver from audit.
This driver has no supported CSOT timeoutMS/per-query AbortSignal API. Do not add those options or mistake a timer
for cancellation. The application and session store connections explicitly use:

- connectTimeoutMS=5000: TCP/TLS/handshake establishment.
- serverSelectionTimeoutMS=5000: primary/server selection.
- socketTimeoutMS=10000: established socket inactivity; the driver destroys a nonresponding connection.
- waitQueueTimeoutMS=5000: connection-pool checkout waiting.
- retryReads=false and retryWrites=false, overriding URI defaults.

Authentication reads, login lookup, revocation writes, version changes and index commands use maxTimeMS=5000.
Revocation/version writes retain majority acknowledgement and wtimeout=5000. The socket timeout is longer than
the server execution budget, allowing the server to report an execution/write-concern error where possible.
Index initialization fails startup on timeout; large initial index builds may need a separately reviewed rollout.

One monotonic 15000ms deadline covers each protected JWT verification chain, customer login plus token issuance,
logout plus revocation confirmation, standalone current-member lookup, revocation, version update and index initialization.
Signup's member create is bounded separately; image decoding, filesystem cleanup and password hashing are not cancellable
database commands. Admin member/password verification uses the same login deadline; subsequent EJS session callbacks
have their store transport limits, not a new JWT session-invalidation policy.

The deadline scope returns data only. HTTP responses, cookie setting and middleware continuation happen after its awaited
result; timed-out work cannot subsequently authorize, issue a cookie or start the next database step. Late fulfillment
and rejection are observed, so neither duplicate responses nor unhandled rejections are expected.

The 15000ms timer bounds the caller, not the underlying driver command. Driver selection/pool/socket limits drain
outstanding commands; they may finish after the response deadline. A per-process cap of 64 outstanding auth database
operations rejects excess work immediately. Capacity is released only on actual native-promise settlement, including
late failures, not when a caller's timer fires. Members disable Mongoose command buffering, as does the denylist.
No shared connection is forcibly closed on one request's deadline, which would interrupt unrelated requests.
Socket timeout is an inactivity limit, not an absolute lifetime against an endlessly trickling/malicious endpoint;
admission still bounds the number of outstanding auth commands. Event-loop stalls can delay timers.

Driver 4.x normally retries eligible reads/writes once when enabled, using server selection again; retryWrites at
the operation level does not disable its topology-wide retry decision. Both connection-level retry settings are therefore
explicitly false. The application does not retry a timeout/unknown write outcome. A timeout may occur after MongoDB has
applied the write: return safe 500 and clear the cookie, never claim rollback or successful server-side revocation.
An explicit subsequent logout remains idempotent and must obtain sufficient confirmation before returning 200.

These connection-wide limits also affect order/product/upload and session operations. Long commands now fail rather
than wait indefinitely; no extra order/stock compensation is introduced. Existing ambiguous image writes retain files;
CAS majority settings and cleanup ordering are unchanged. Disable automatic driver retries may increase transient
errors, so callers should not blindly retry non-idempotent operations. Session transport failures retain generic error
handling; actual production session-store behavior is not claimed verified.

Permanent tests distinguish mocked deadline clocks/callbacks from a loopback MongoDB wire fixture (no real database)
and the opt-in real HTTP/Atlas suite. Wire tests exercise actual installed driver socket destruction, pool/selection
timeouts, recovery and late command completion. Short test-only runner budgets accelerate late-response checks;
production's 15000ms default and shared-budget arithmetic are separately asserted. No new dependency is required.

Earlier Atlas testing exposed a driver 4.3.1 graceful shutdown callback that could remain pending in pool close after idle
sockets had timed out. Test cleanup first stops HTTP work, verifies zero outstanding auth commands and deletes only
owned records, then uses the public Mongoose connection.close(true) API for its own client. The read-only worker does
the same on exit. The wire regression now waits for a nonresponsive operation to time out and its socket's real close
event before verifying this shutdown path. Driver 4.17.2 does not apply the operation socket timeout to a healthy idle
connection; the regression no longer assumes that an idle connection must expire after 10 seconds.
Reusable wire fixtures call the public close(false) API while already disconnected to reset Mongoose 6.2's persistent
force-close marker before opening the next isolated client; no private driver state is changed.
No per-request production timeout forcibly closes a shared client. A cleanup watchdog and missing-summary guard make
incomplete smoke-test shutdown a failure, never an implicit PASS. Production graceful shutdown remains a deployment check.

Before deployment, load-test normal and saturated pools, measure p95/p99 latency, timeout/error rates and outstanding
auth operations across PM2 workers; account for two sequential linearizable point reads. Verify actual Atlas/network
latency fits the budgets, session-store startup/failure behavior, Nginx timeouts and worker recovery. Keep NTP synchronized.

References: https://www.mongodb.com/docs/manual/core/index-ttl/ and
https://www.mongodb.com/docs/manual/reference/read-concern-linearizable/
