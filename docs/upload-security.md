# Image uploads and cleanup

## Accepted inputs and limits

- JPEG (.jpg/.jpeg), PNG, WebP and AVIF only; extension, declared MIME and decoded format must agree.
- Full strict Sharp decoding and safe re-encoding; metadata() or signatures alone are not accepted as validation.
- 5 MiB per input/output image; 25,000,000 input pixels; single-page, non-animated inputs only.
- JPEG/PNG/WebP are re-encoded into their format; AVIF is normalized to WebP. Source metadata is stripped.
- Member upload: one file. Product upload: up to six files. Twenty fields, 16 KiB per field, 100-byte field names.
- Multipart parts are capped at file count + twenty; the parser also bounds multipart headers.
- Two concurrent multipart parsing/processing requests per Node process, no unbounded queue. Additional requests receive 503.
- Sharp uses one native processing thread per image, a 16 MiB cache, and a 15-second processing timeout.
- Multipart parsing/processing has a 120-second request deadline. PM2 worker count multiplies these process-local limits.

Cancellation is checked before/after asynchronous directory creation, before parsing, after file reads,
after native processing and after publishing. Abort/close/error/deadline settles the parsing wait independently
of Multer's callback. One finalizer waits for late directory creation and active storage/native work, removes
private storage, and releases its slot exactly once. Cancellation never releases capacity while a native job is pending.
Filesystem cleanup errors are logged without exposing paths; they do not prevent slot release or imply database rollback.

The inspected local library contains 58 product and 8 member files. All 66 strictly decode, fit under 5 MiB,
and have at most 14,745,600 pixels. All 56 unique seed paths exist. Existing files are never bulk-converted.
The product file picker remains image/*; unsupported formats receive 400. Customer JPEG/PNG selection remains compatible.

## Storage and request flow

CSRF and protected-route authentication run before upload processing. Public signup remains unauthenticated but CSRF-checked.
Raw multipart files use a unique private OS-temp directory, never the public upload root. Decode all files before publishing any.
Validated output is staged in a dotfile, then exclusively linked into a server-generated UUIDv4 filename; overwrites are refused.
The public static handler blocks unsupported extensions and dotfiles, disables directory indexes/redirects,
and sets nosniff plus a restrictive sandbox CSP. Raw staging files have no public route.
UPLOADED paths remain logical uploads/members/managed/... or uploads/products/managed/... strings.
UPLOAD_ROOT optionally sets the physical root; its default is ./uploads relative to the backend working directory.
The root and its directories must be owned exclusively by the application, with no untrusted local filesystem writers.
Symlink/junction parents and cleanup paths escaping the root are rejected; hardlinked cleanup targets are retained.
EJS/customer form fields cannot set image paths or MongoDB update operators.

## Persistence and deletion

Services explicitly mark image writes as started, definitively rejected, or committed.
Validation/duplicate-key rejection and pre-write failures clean only this request's new managed files.
A timeout, disconnection or unknown database failure after submission is ambiguous: retain both old and new files.
Never claim a database rollback based on an HTTP error. A later response/token error cannot downgrade a confirmed commit.
Cancellation before database submission prevents a later service write from using already-cleaned files.

After a confirmed replacement, only managed UUID paths are eligible for old-file cleanup. All legacy, seed, default
and external paths are protected. Primary/majority reference checks cover member and product documents, including URL aliases.
Reference-query or filesystem failure retains the image and logs a generic deferred-cleanup message without internal paths.
Application image writers must never reattach an arbitrary old managed path; HTTP form fields cannot do this.
Member and product replacements use bounded conditional updates: an image candidate must still match in the atomic
write filter. A conflict refreshes the candidate (maximum five attempts). Successful cleanup receives the image value
confirmed by that matching write, not the authentication snapshot or an unchecked earlier query. Replacement writes
use majority acknowledgement; unknown write errors are not retried and retain both old and new images.
Reference-check/delete remains non-atomic across MongoDB and the filesystem. Safety depends on fresh, non-reused managed
UUID paths and application-owned directories. New trusted writers must preserve this invariant. Query/IO failures defer cleanup.
Soft product deletion retains its images. No bulk/historical orphan cleanup is performed.
Process termination, filesystem failures and ambiguous writes can leave files requiring a separately reviewed reconciliation.

## Runtime and dependencies

Sharp 0.35.6 is a pinned production dependency (Node >=20.9.0). Windows x64/Node 22.13 native tests passed.
The lockfile includes Windows x64 and Linux x64/ARM64 native Sharp/libvips packages.
Linux x64 prebuilt support requires glibc >=2.28 and SSE4.2; ARM64 requires glibc >=2.28.
Install dependencies on the target Ubuntu host with optional packages enabled; never copy Windows node_modules to Linux.
Actual Ubuntu runtime/CPU/native loading remains a deployment verification step. No deployment was performed here.
See https://sharp.pixelplumbing.com/install/ for platform requirements and the cross-platform npm lockfile caveat.

Multer was upgraded from 1.4.5-lts.1 to pinned 2.5.0 after a malformed multipart regression exposed an uncaught parser error.
The only other existing version update is semver 7.8.5 -> 7.8.6, required by Sharp's production dependency range.
No audit fix was applied. npm audit reports no findings for Sharp/Multer or their newly installed runtime subtree;
20 findings remain in the existing dependency graph (4 critical, 5 high, 6 moderate, 5 low), including legacy JWT semver.

## Test separation

npm test blocks database connections and uses mocked operations plus isolated local HTTP/filesystem tests.
Positive ADMIN product tests use mocked database operations; no ADMIN database account is created.
The opt-in member-security.http.cjs suite uses only .env.test/MONGO_TEST, verifies bazzar_test and restricted permissions,
and checks actual database paths and disk contents. It cleans only its own records, memory sessions and temporary files.
Positive ADMIN Atlas, browser UI, production session store, Nginx and TLS remain unverified.
Remediation tests include the delayed-mkdtemp reproducer, repeated cancellation, late native completion,
real local socket aborts, deterministic member/product CAS conflicts, and real HTTP/Atlas parallel member replacements.
The positive concurrent product HTTP tests use mocked database operations; positive ADMIN Atlas coverage remains a gap.
