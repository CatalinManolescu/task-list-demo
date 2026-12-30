
# Security

This document describes what the code actually implements (with source
references) and, just as importantly, what it does **not** implement.

## Authentication model

- **Password hashing**: argon2 (`argon2id`, library defaults — m=64 MiB,
  t=3, p=4 per the stored hashes) in `src/routes/auth.js`. Passwords are
  never stored, returned, or logged in plain text; the user repo never
  selects `password_hash` except in the internal login lookup, and
  `toPublicUser()` strips it defensively.
- **Sessions**: server-side sessions in the `sessions` table
  (`src/sessionStore.js`, SQLite-backed store for `@fastify/session`). The
  session stores only `userId`; identity is bound server-side, so a stolen
  or forged cookie without a matching store row gets 401 (covered by tests).
- **Cookie flags**: `sessionId` cookie is `httpOnly`, `sameSite: 'lax'`,
  `path: '/'`, `secure: true` only when `NODE_ENV=production`, with
  `maxAge`/`expires` matching the rolling TTL (`src/server.js`).
- **Session fixation defense**: both register and login call
  `request.session.regenerate()` before storing the new identity
  (`src/routes/auth.js`).
- **Rolling expiry**: `SESSION_TTL_DAYS` (default 7), re-stamped on every
  save; expired rows swept hourly (`SESSION_GC_INTERVAL_MS`).
- **User enumeration**: login returns the same generic
  `invalid email or password` 401 for unknown emails and wrong passwords,
  and verifies the password against a dummy argon2 hash when the email is
  unknown so timing does not reveal account existence. Registration does
  reveal duplicates (409 `email already registered`) — a deliberate
  trade-off for usability, bounded by rate limiting (ADR-006); email case is
  normalized by `COLLATE NOCASE`.

## Ownership / isolation model

Enforced in the **repository layer**, not (only) in routes
(`src/tasks/repo.js`): every function takes `userId` first and every SQL
statement filters `WHERE user_id = ?`. Routes never trust client-supplied
ownership — the owner id always comes from the authenticated session
(`request.user.id` in `src/routes/tasks.js`).

**404-not-403**: another user's task reads, patches, and deletes return
`404 task not found`, never 403, so resource existence is not leaked. The
list endpoint and search are scoped the same way — other users' tasks can
never appear in results. Covered extensively by `tests/isolation.test.js`
(full endpoint matrix, forged cookies, cross-user logout) and
`tests/tasks.test.js`.

## CSRF defense

Two layers (ADR-004):

1. **`SameSite=Lax` cookie** — blocks classic cross-site form POSTs; the
   primary defense.
2. **Origin check** (`src/security.js`, `onRequest` hook) — for mutating
   methods (POST/PATCH/DELETE) on `/api/*` requests that carry a session
   cookie **and** an `Origin` header, the normalized `hostname:port` of the
   Origin must equal the request's Host `hostname:port` (empty ports
   resolved to 80/443). Mismatch or unparseable Origin → `403` JSON.
   Requests without an Origin header (non-browser clients) are unaffected.
   `x-forwarded-proto: https` counts as secure for the comparison — but note
   Fastify `trustProxy` is not enabled, so no other forwarded header is
   consulted (see [deployment.md](deployment.md)).

There are no CSRF tokens; the frontend is same-origin, so none are needed.

**Trust assumptions** (ADR-005, review finding S3): the check assumes direct
exposure or a properly configured deployment. Behind a reverse proxy, the
proxy **must overwrite** the `Host` and `X-Forwarded-Proto` headers (or
Fastify `trustProxy` must be configured to match the deployment) — otherwise
a rebinding/misconfigured-proxy attacker can make `Origin` and `Host` match,
degenerating the check to a self-comparison. **DNS rebinding is out of scope**
for this token-less design; `SameSite=Lax` remains the primary defense. If
stronger guarantees are ever needed, the escalation path is a per-session
CSRF token or a fixed Origin allowlist (not implemented).

## Rate limiting

`@fastify/rate-limit` with `global: false` plus an `onRoute` hook
(`src/server.js`) that stamps the global default onto every route:

- Global: `RATE_LIMIT_MAX` per `RATE_LIMIT_TIME_WINDOW_MS` (default 300/min)
  per IP.
- Auth routes (`/api/auth/register`, `/api/auth/login`): hardcoded stricter
  **30/minute** per IP.
- `/health`: exempt (unmetered).
- Static assets: unmetered (routes without the stamp only cover registered
  API/route handlers; static file serving is not rate-limited).
- Exceeding a limit returns a JSON `429` body in the app-wide `{ error }`
  shape.

Caveat: without `trustProxy` behind a reverse proxy, limits key on the
proxy's IP (see [deployment.md](deployment.md)).

## CSP and security headers

Set on every response via an `onSend` hook (`src/security.js`):

- `Content-Security-Policy`: `default-src 'self'; script-src 'self';
  style-src 'self'; img-src 'self' data:; connect-src 'self';
  frame-ancestors 'none'; base-uri 'none'; form-action 'self'` — no inline
  scripts or styles anywhere; the frontend (verified by a test) contains
  none.
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`,
  `Permissions-Policy: camera=(), microphone=(), geolocation=()`.

## Input validation

- All API bodies and query strings are validated with **zod** before use
  (`src/routes/auth.js`, `src/routes/tasks.js`): email format, password
  length bounds, task title trim/length, status/priority enums, ISO-8601
  `due_at`, pagination bounds (limit 1–500, offset ≥ 0). Failures return
  `400 { error: 'validation failed', details: [...] }`.
- Task path ids must be safe non-negative integers or `400`.
- SQL is **parameterized everywhere**; sort columns are whitelisted
  (`SORT_COLUMNS` in `src/tasks/repo.js`), LIMIT/OFFSET are bound
  parameters; LIKE search escapes `%`, `_`, `\` so user text matches
  literally.
- Frontend renders user content via `textContent`/DOM APIs only — no
  `innerHTML` with user data (`public/app.js`), consistent with the strict
  CSP.

## Password policy

Registration requires 8–128 characters (`z.string().min(8).max(128)`). That
is the whole policy: no complexity rules, no breached-password checks, no
expiration. Login accepts 1–128 characters (bounds only, so a future hash
mismatch still fails verification cleanly).

## Error handling as a security property

- Central handlers (`src/server.js`) normalize **all** responses — including
  Fastify default 404s, body-parser errors, and 429s — to JSON
  `{ "error": ... }`. No stack traces are ever sent to clients.
- 5xx messages are masked in production (`internal server error`); details
  go to logs with the request id.

## Logging hygiene

`authorization` and `cookie` request headers are redacted at every log level
(`src/server.js`). Passwords are not logged by any code path.

## Threat model summary

| Threat | Mitigation in this codebase |
|---|---|
| Password theft via DB leak | argon2id hashing; hashes never leave the repo layer |
| Credential leakage via logs | pino redaction of cookie/authorization headers |
| Session hijack (network) | `Secure` cookies in production; `httpOnly` blocks XSS theft |
| Session fixation | session regeneration on login/register |
| Cross-user data access | repo-layer `user_id` scoping; 404-not-403 |
| CSRF | SameSite=Lax + Origin/Host comparison (403 JSON) |
| Brute force / flooding | 30/min auth limits; 300/min global API limit; timing-oracle-safe login |
| SQL injection | parameterized statements; whitelisted sort; escaped LIKE |
| XSS | strict CSP; textContent-only rendering; no inline scripts |
| Clickjacking / MIME confusion | `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff` |
| User enumeration via timing | dummy-hash verification on unknown emails |
| Secret misconfiguration | production fail-fast on missing/placeholder `SESSION_SECRET` |
| Internal error leakage | uniform JSON errors; production 500 masking |

## Known limitations / not implemented

Candid list — these are **not** implemented and should not be assumed:

- **No email verification** — any syntactically valid email can register.
- **No password reset flow** — a lost password is unrecoverable without
  access to the account; there is no admin tooling either. (Changing the
  password from within an authenticated session *is* implemented:
  `POST /api/auth/change-password`, ADR-010.)
- **No account deactivation** — full deletion exists
  (`DELETE /api/account`, ADR-010); soft-disable/suspend does not.
- **No 2FA / MFA**, no passkeys, no OAuth/SSO.
- **No audit log** — no record of logins, task changes, or admin actions
  beyond generic request logs.
- **No per-session revocation UI** — sessions are destroyed individually on
  logout and in bulk on password change (`POST /api/auth/change-password`
  revokes every session except the caller's) and account deletion; there is
  no "list my sessions / revoke this one" surface.
- **Single-node concurrency limits**: embedded SQLite serializes writes per
  process; horizontal scaling would require moving off embedded SQLite
  (ADR-001). Rate-limit and session state are per-process too.
- **`trustProxy` is not configured** — behind a reverse proxy, rate limiting
  keys on the proxy IP and `request.ip` is not the real client (only
  `x-forwarded-proto` is consulted, in the CSRF check). The CSRF Origin
  check further assumes the proxy overwrites `Host`/`X-Forwarded-Proto`;
  DNS rebinding can defeat it either way — accepted and documented in
  ADR-005 (review finding S3).
- **Unauthenticated `/health`** returning `{"status":"ok"}` is **intentional**
  (liveness probe); it exposes no data and is deliberately rate-limit exempt.
- **Registration discloses email existence** (409 on duplicate) — deliberate
  usability trade-off, partially undoing the login-side timing mitigation
  (review finding S4); enumeration is bounded by the 30/min register rate
  limit. Decision and the generic-response alternative: ADR-006.
- **No HTTPS enforcement in the app itself** — TLS is a deployment concern
  (see [deployment.md](deployment.md)); Secure cookies only apply in
  production mode. Since `HOST` defaults to `0.0.0.0`, a **non-loopback bind
  must run with `NODE_ENV=production`** (Secure cookies) **and HTTPS**
  (review finding S6); no boot-time guard refuses an unsafe pairing — the
  policy pairing requirement, with an optional opt-in guard as possible
  future hardening: ADR-007.
- **Session GC cannot be disabled via env** (`0` falls back to the default);
  no max-session-per-user cap; no protection against a single user creating
  unbounded sessions (rate limits only slow this).
- **No dependency-vulnerability scanning or lockfile audit** is wired in;
  run `npm audit` manually.