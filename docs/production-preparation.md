# Phase 05: production preparation, no deployment

Target: a **new dedicated Hostinger Ubuntu VPS**, Node.js, PM2, Nginx and HTTPS. No Docker.
Backend binds **127.0.0.1:3001**. Do not connect to or change the existing GymFlow VPS.
The new IP/domain are not known. Remote port availability, Ubuntu/PM2/Nginx operation and TLS remain unverified.

## Build and process

Tested locally with Node 22.13.0. Use a maintained compatible Node 22 release on the new VPS and repeat the smoke checks.
No dependencies were upgraded. Install from the existing lockfile in a fresh release, with build dependencies available.

```sh
# Backend working directory
npm run build
NODE_ENV=production node --env-file=/etc/bazzar/backend.env dist/server.js
# Or, with the production environment already loaded securely:
npm run start:prod

# Example after a separately approved VPS setup; do not run against another deployment:
BAZZAR_ENV_FILE=/etc/bazzar/backend.env pm2 start ecosystem.config.js --env production
```

The build compiles JS, copies EJS includes and public CSS/JS into dist, and excludes seeds, env files and uploads.
Only the verified dist directory is cleaned. Build refuses a symlinked dist or a dist/uploads directory.
PM2 uses compiled JS, one fork, ready notification and bounded shutdown; no ts-node or secrets in ecosystem.config.js.
The production server does not load a checkout .env. Keep the external environment file readable only by its service owner.

Backend environment variable names:

- Required: NODE_ENV, MONGO_URL, SECRET_TOKEN, SESSION_SECRET, PUBLIC_ORIGIN, TRUST_PROXY, UPLOAD_ROOT.
- PORT: 3001 for this deployment; PM2 supplies it. No externally reachable backend bind.
- Optional: FRONTEND_ORIGIN (defaults to PUBLIC_ORIGIN), SESSION_COLLECTION (defaults to session).
- Launcher: BAZZAR_ENV_FILE, an absolute path to the external env file, not secret values in the ecosystem file.

PUBLIC_ORIGIN is the actual HTTPS origin without /api or other paths; FRONTEND_ORIGIN normally equals it.
TRUST_PROXY must be loopback. Cookies retain HttpOnly, Secure, SameSite=Lax, matching clear attributes and expirations.
Use independent random secrets of at least 32 characters. No secrets belong in frontend VITE_ variables.

## Same-origin routing and frontend

The approved public /api/ mount is removed by Nginx before forwarding. Backend routes stay unchanged:

| Public URL | Destination |
| --- | --- |
| /products, /products/:id, /profile, /cart, /orders, /login | Vite SPA/index.html fallback |
| /api/member/*, /api/order/*, /api/products, /api/product/:id | Backend /member/*, /order/*, /products, /product/:id |
| /admin and /admin/* | Backend EJS/admin routes, prefix preserved |
| /css/* and /js/* | Compiled EJS public assets |
| /uploads/* | Backend restricted image serving, CSP and nosniff preserved |
| /health, /ready | Backend generic liveness/readiness |

Frontend build-time names: VITE_API_BASE_URL (default /api), VITE_IMAGE_BASE_URL (default empty/same-origin).
VITE_DEV_PROXY_TARGET is development-only (default loopback port 3001). Development Vite proxies /api and /uploads.
Axios keeps withCredentials. Idempotency-Key is forwarded unchanged. JSON, multipart field names and response shapes
are unchanged. Existing relative image paths remain valid; legacy loopback upload URLs use the public image base.

```sh
# Frontend working directory; default same-origin configuration needs no secrets or domain baked into JS.
npm run build
npm run lint
```

Serve only frontend dist. deploy/nginx.conf.example contains placeholders for the actual domain, frontend dist and
ACME webroot/certificates; no invented domain or IP. Use a separate Bazzar site, verify with nginx -t on the new VPS,
and enable the HTTPS block only after actual certificates exist. The example has SPA fallback, 32 MiB total request
limit (six 5 MiB product images plus overhead), overwritten proxy headers and no automatic upstream retry of checkout.
Do not directly alias private upload staging storage. Actual Nginx/TLS/browser behavior is not claimed verified.

## Persistent images

UPLOAD_ROOT must be an existing writable absolute directory outside the replaceable backend application directory,
for example a separately provisioned shared uploads directory. Upload-root symlinks/junctions are rejected.
Database paths remain uploads/products/... and uploads/members/.... No images are copied, moved or converted by build.
Before an approved initial rollout, preserve/copy the original uploads tree to persistent storage with checksum and
collision checks. This task does not perform that migration. Readiness does not certify completeness of the image copy.

## MongoDB and indexes

Production requires a standard mongodb:// host-list URI, explicit database, replicaSet and TLS. Certificate and hostname
verification must remain enabled; directConnection and secondary reads are rejected. Both Mongoose and the existing
MongoDB session store consume the same MONGO_URL and finite timeout/retry configuration.
Get the actual host/port list, replica-set name and authSource from the Atlas control plane for a separately approved
production URI change; merely replacing the SRV scheme is invalid. Do not print credentials or put them into this file.
The isolated test helper derives a standard URI only for bazzar_test; it never rewrites production settings.

This mitigates the SRV lookup path of GHSA-qmhq-mh7j-xr7c; the old driver/advisory remains in dependency audit:
https://github.com/mongodb/node-mongodb-native/security/advisories/GHSA-qmhq-mh7j-xr7c

Automatic model index/collection creation is disabled at startup. Before writes, a read-only preflight checks existing
index definitions and duplicate keys. Startup then initializes only the member nickname index, JWT unique/TTL indexes,
member/checkout unique partial index, order-items lookup index and session expiry index; no sync/drop/repair/backfill.
The checkout partial index excludes legacy documents without a string checkoutKey. Conflicts/duplicates fail startup.
Replica-set/mongos transaction support and session-store initialization are required before the listener/PM2 ready signal.
Large production indexes and legacy records still need an approved read-only compatibility review and rollout window;
the existing production database was not accessed or modified here.

GET /health returns only status:ok. GET /ready returns status:ready only after startup/index/session initialization and
successful database pings; otherwise it returns generic 503. Both remain subject to production HTTPS enforcement.

## Isolated verification

```text
node scripts/check-indexes.cjs --env-test <absolute .env.test path>
node tests/production-startup.http.cjs --env-test <absolute .env.test path>
```

These commands require .env.test/MONGO_TEST, exactly bazzar_test, and bazzar_test_user with only readWrite on that DB.
The first command is read-only. The compiled smoke guards BOTH clients before startup/index writes, verifies non-SRV
TLS/replica support, EJS/static files, secure customer cookies, CSRF and real session get/save/destroy. It creates one
owned USER and a random session namespace verified absent beforehand; only those records/namespace/temp files are
cleaned. It never clears a shared session collection. No ADMIN account or positive ADMIN HTTP workflow is claimed.
The test-only plain-JS preloader is a DB isolation guard, not a TypeScript loader or production dependency.

Remaining gates: new VPS IP/domain/access, actual Nginx/PM2/TLS checks, approved production URI/index review, persistent
image migration verification, positive ADMIN/browser workflows, production load/failover and remaining dependency risks.
