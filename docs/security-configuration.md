# Cookie, session and CSRF configuration

- Local development defaults: backend `http://localhost:3001`, frontend `http://localhost:5173`.
- `PUBLIC_ORIGIN` sets the exact backend origin. `FRONTEND_ORIGIN` sets the exact storefront origin.
- Production requires `NODE_ENV=production` and an explicit HTTPS `PUBLIC_ORIGIN`. The frontend origin also must use HTTPS.
- Cookies are host-only, HttpOnly, SameSite=Lax, path `/`. Production sets Secure; local HTTP does not.
- JWT cookie lifetime remains 24 hours. Admin session cookie lifetime remains 6 hours.
- A nonempty `SESSION_SECRET` is required; production requires at least 32 characters. Do not commit its value.

## Request protection

Every unsafe method requires a trusted exact `Origin`, or a trusted `Referer` when Origin is absent.
Missing source headers, `Origin: null`, untrusted origins and `Sec-Fetch-Site: cross-site` are rejected.
An untrusted Origin is never replaced by a trusted Referer. Validation runs before parsers, sessions and uploads.
GET, HEAD and OPTIONS remain safe methods. Admin logout is now POST; GET `/admin/logout` returns 405.

The existing browser storefront automatically supplies source headers; no frontend source change or CSRF token bootstrap is required.
EJS POST forms use the same checks. Non-browser clients must explicitly send a trusted source header.
Clients stripping both source headers are rejected. A future token fallback requires a separate review; do not bypass this check.
Frontend and API must be served in a same-site configuration, as planned for Nginx. Independent cross-site hosting requires a separate policy review.

## Nginx / PM2 assumptions

Proxy trust defaults to false. `TRUST_PROXY=loopback` is the only supported opt-in.
Production Node listens on `127.0.0.1`. Nginx must be on the same host and must overwrite client-supplied forwarded headers.
In particular, set X-Forwarded-Proto from the actual Nginx connection scheme, and control Host / X-Forwarded-Host / X-Forwarded-For.
Do not expose the backend port externally or trust arbitrary proxies/hop counts.
Production requests that Express cannot identify as HTTPS are rejected. Verify every ingress path before deploying.
No Nginx, PM2 or GymFlow deployment is modified by these code changes.

## Session persistence and logout

Admin login regenerates the session ID before storing the authenticated member, then awaits save.
Logout awaits destruction and clears matching cookie attributes. Store errors return a generic failure.
Stores implementing touch use resave=false. The existing connect-mongodb-session implementation has no touch;
it retains resave=true so store expiry behavior is preserved. Session collection/URI behavior is unchanged.
Phase 03.5 applies explicit finite connection/selection/pool/socket limits and disables automatic driver retries
on both the Mongoose connection and the separate session-store client. See jwt-revocation.md for values and tradeoffs.

Phase 03.5 adds persistent current-token JWT revocation before successful logout, plus trusted server-side
authVersion invalidation. Legacy JWTs require reauthentication. See jwt-revocation.md for indexes, failure
behavior, account-status/version invariants and deployment requirements. Cookie clearing alone does not prove revocation.

## Validation

`npm test` runs database-blocked regressions and local HTTP tests with isolated MemoryStore and mocked member data.
Those local positive ADMIN tests do not create or verify an Atlas ADMIN account.
The opt-in HTTP/Atlas suite uses only an explicit `.env.test` path and MONGO_TEST, verifies bazzar_test and its
restricted readWrite role before writes, and cleans up only its own records, memory sessions and temporary files.
