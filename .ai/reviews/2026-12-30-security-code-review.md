# Security + Code Review — 2026-12-30

Repository: task-list (Node.js 22, Fastify 5, better-sqlite3, argon2, zod,
@fastify/session with custom SQLite store, vanilla frontend in `public/`).
Review performed at HEAD `2587337` with a clean working tree.

**Headline: no critical or high vulnerabilities were found.** Twelve findings
(six security S1–S6, six code C1–C6) at MEDIUM/LOW severity, plus verified-OK
summaries and a consolidated fix order. Implementation tasks derived from these
findings live in milestone `m7-review-fixes` in `.ai/plan.md`.

Severity scale: MEDIUM (fix in a near-term pass), LOW (cleanup / policy
decision).

---

## 1. Security review (task `security-review-tasklist`, status: completed)

### Findings

#### S1 — MEDIUM: Session store `get()` never checks `expires`

- **Location:** `src/sessionStore.js` `get()` (~line 100); GC sweep ~line 68.
- **Description:** `get()` returns a session row without comparing its
  `expires` column against the current time. Expired sessions are accepted
  until the hourly GC sweep deletes them. Because the rolling TTL re-stamps a
  7-day expiry on every save, an actively used session has no idle cap, and a
  stolen session persists past its intended window (up to one GC interval past
  expiry).
- **Remediation:** Treat `expires <= Date.now()` as missing in `get()`.
  Optionally split absolute vs. idle timeouts (a hard max-age independent of
  rolling re-stamps).

#### S2 — MEDIUM: `.env.example` placeholder `SESSION_SECRET` boots in production

- **Location:** `src/config.js` `validateSessionSecret` (~line 31).
- **Description:** The production fail-fast only rejects the exact
  `DEV_SESSION_SECRET` constant. Copying `.env.example` verbatim ships the
  placeholder `change-me-to-a-real-secret-at-least-32-chars` into production
  unchanged — a publicly documented "secret" that would sign/encrypt session
  data.
- **Remediation:** Denylist known placeholders (including the `.env.example`
  value) and enforce a minimum length (>= 32 chars) in `validateSessionSecret`.

#### S3 — MEDIUM: CSRF Origin check degenerates to self-comparison under proxy/DNS-rebinding

- **Location:** `src/security.js` `requestHostPort` + `onRequest` hook
  (~lines 87–119).
- **Description:** The Origin check compares the `Origin` header against the
  request's `Host` header and trusts `x-forwarded-proto`. The `Host` header is
  attacker-influenced (DNS rebinding) and no `trustProxy` is configured, so
  under a misconfigured proxy or a rebinding attack `Origin` and `Host` can be
  made to match, degenerating the check to a self-comparison. `SameSite=Lax`
  remains the primary defense.
- **Remediation:** Fixed allowlist of accepted Host/Origin values, Fastify
  `trustProxy` configuration matched to the deployment, or a per-session CSRF
  token. At minimum, document the deployment assumptions in
  `docs/security.md` / an ADR.

#### S4 — MEDIUM: Registration is an email-enumeration oracle

- **Location:** `src/routes/auth.js` (~lines 66–69).
- **Description:** `POST /api/auth/register` returns a distinct 409 for
  existing emails. This partially undoes the login-side timing mitigation
  (dummy-hash verify + generic 401), allowing account enumeration via
  registration.
- **Remediation:** Product decision — accept and document the trade-off, or
  move to a generic response flow or step-up verification.

#### S5 — MEDIUM: No explicit `bodyLimit`; default 1 MiB buffered before validation

- **Location:** `src/server.js` (~line 46).
- **Description:** Fastify's default 1 MiB body limit is buffered in full
  before zod validation runs. The rate limit bounds but does not eliminate the
  resulting DoS pressure (memory/CPU from buffering + parsing oversized
  bodies).
- **Remediation:** Set `bodyLimit` explicitly (e.g. 64 KiB); consider a
  stricter limit specifically on `/api/auth/*`.

#### S6 — LOW: `secure` cookie flag tied to `NODE_ENV` while `HOST` defaults to `0.0.0.0`

- **Location:** `src/server.js` (~line 73), `src/config.js`.
- **Description:** The `secure` cookie flag is only set when
  `NODE_ENV=production`, but `HOST` defaults to `0.0.0.0`. An HTTP deployment
  on a public interface ships session cookies in cleartext.
- **Remediation:** Document the pairing requirement (public bind ⇒ HTTPS +
  `secure` cookies). Optionally refuse a non-loopback bind with `secure:false`
  without an explicit opt-in env var.

### Additional notes (non-blocking)

- Session-store GC timer `close()` is never wired into app shutdown (overlaps
  C3 below).
- Zod error details echo input paths/messages — low reflection risk given the
  JSON content-type and CSP.
- The in-memory rate-limit store resets on restart — acceptable for the
  documented single-process deployment (ADR-001).
- `npm audit` was not run during this review.

### Verified OK (security)

- Parameterized SQL throughout; sort column whitelisted (`SORT_COLUMNS`);
  LIKE wildcards escaped.
- Per-user scoping with 404 for foreign tasks (no existence leak).
- Session regeneration on register/login.
- argon2id with library defaults; cookie flags (httpOnly, sameSite, secure in
  production).
- Strict CSP and security headers.
- Frontend uses only `textContent`/DOM APIs (zero `innerHTML`/`eval`).
- `password_hash` stripped from all responses.
- Rate limits: 30/min on auth routes, 300/min global; `/health` exempt.
- 5xx responses masked in production.
- DB CHECK constraints + FK cascade.
- No committed secrets; `.env` gitignored.

---

## 2. Code review (task `code-review-tasklist`, status: completed)

Reviewer note: `npm test` was not run by the reviewer; coverage was assessed by
reading the 105 `it()` cases across the 8 vitest suites.

### Findings

#### C1 — MEDIUM: Frontend has no request sequencing; inconsistent `includeDone` semantics

- **Location:** `public/app.js` `loadTasks` (~lines 159–193).
- **Description:** Overlapping `loadTasks` calls (search debounce + status
  change) can resolve out of order, rendering a stale page. Separately, the
  'All' view sends no `includeDone` flag, so the server defaults it to `true`
  while other views send it explicitly — inconsistent filter semantics.
- **Remediation:** Add a generation counter or `AbortController` so only the
  latest response renders; decide and document `includeDone` semantics for the
  'All' filter.

#### C2 — MEDIUM: `toPublicUser` rest-spread strips only the exact `password_hash` key; dead decorator

- **Location:** `src/users.js` `toPublicUser` (~lines 55–58);
  `src/server.js` `app.decorate('toPublicUser', ...)` (~line 128).
- **Description:** The rest-spread projection strips only the exact
  `'password_hash'` key. Aliased or future sensitive columns would leak
  silently, despite the "defensive" docblock. The Fastify decorator version is
  dead code (never used).
- **Remediation:** Replace with an explicit projection
  (`{id, email, name, created_at}`); remove the unused decorator or start using
  it.

#### C3 — MEDIUM: Session-store GC timer never wired into app lifecycle

- **Location:** `src/sessionStore.js` (`createSessionStore`); `src/server.js`
  (`buildServer`).
- **Description:** `createSessionStore` starts an hourly unref'd `setInterval`
  and exposes `close()`, but `buildServer` never wires `close()` into the app
  lifecycle. A GC tick firing after `db.close()` would throw inside the timer;
  embedded/test reuse retains the interval.
- **Remediation:** Keep the store reference and
  `app.addHook('onClose', () => store.close())`.

#### C4 — MEDIUM: Rate-limit hook meters `@fastify/static` routes, contradicting the comment

- **Location:** `src/server.js` rate-limit hook (~lines 96–110).
- **Description:** The comment claims static routes are unmetered, but the
  hook stamps the global 300/min limit onto `@fastify/static`'s `/*` route
  (registered via `fastify.route()`), so asset requests consume quota and can
  429. Today's test only covers the `/health` exemption.
- **Remediation:** Exclude static routes in the hook, or correct the comment to
  match the behavior; add a test for the chosen behavior.

#### C5 — LOW: Empty `PATCH {}` returns 200 despite the comment claiming otherwise

- **Location:** `src/tasks/repo.js` (~lines 210–214);
  `src/routes/tasks.js` (~lines 135–139).
- **Description:** An empty PATCH body returns 200 without touching
  `updated_at` — `update()` short-circuits on empty fields — but the route
  comment claims "at least one field expected" and nothing enforces it.
- **Remediation:** Return 400 on an empty patch, or amend the comment.

#### C6 — LOW bundle: config/error-handling/dependency cleanups

- **(a) PORT parsing** — `src/config.js`: `Number(env.PORT ?? 3000)` yields
  `NaN` for malformed values. Use the existing `positiveInt` helper.
- **(b) Fragile constraint sniffing** — `src/routes/auth.js` register
  (~lines 80–86): `String(err.message).includes('UNIQUE')` is brittle; use
  `err.code === 'SQLITE_CONSTRAINT_UNIQUE'`.
- **(c) Missing busy_timeout** — `src/db.js`: no `busy_timeout` pragma (fine
  for single-process, fragile for the documented ops scenarios); add
  `db.pragma('busy_timeout = 5000')`.
- **(d) Unused devDependency** — `package.json` declares `supertest`, but
  tests use `app.inject`; remove it.

### Observations (OK)

- `due_at` NULLS-last sort correct; LIKE escaping correct; sort whitelisting
  sound.
- `compareAndSet` matches the @fastify/session v11 contract;
  `regenerate()` re-stamps generation correctly.
- Migration runner is idempotent and transactional; FK cascade tested.
- Frontend is CSP-clean; the CSRF origin check is well tested.

### Test gaps

- No DOM/rendering tests (the C1 race is uncaught by the suite).
- No total-consistency test under concurrent inserts between `list()` and
  `count()`.
- No test that app close clears the session-store timer.

---

## 3. Consolidated suggested fix order

1. **Session store + lifecycle** — S1 (expiry check in `get()`) + C3
   (`store.close()` via `onClose` hook). Files: `src/sessionStore.js`,
   `src/server.js`, `src/index.js`.
2. **Config hardening** — S2 (reject `.env.example` placeholder + min length
   32) and C6a (`positiveInt` for PORT). File: `src/config.js`.
3. **Frontend** — C1 (request sequencing in `loadTasks`; clarify `includeDone`
   semantics for 'All'). File: `public/app.js`.
4. **Server hardening** — S5 (explicit `bodyLimit`, e.g. 64 KiB) and C4
   (static-route rate-limit behavior or comment). File: `src/server.js`.
5. **Cleanup pass** — C2 (explicit `toPublicUser` projection; remove dead
   decorator), C5 (empty-PATCH 400 or comment fix), C6b (`err.code` constraint
   check), C6c (`busy_timeout` pragma), C6d (remove unused `supertest`).
6. **Policy/documentation decisions** (no code necessarily) — S3 (CSRF trust
   assumptions under proxy/DNS-rebinding), S4 (registration email-enumeration
   trade-off), S6 (secure-cookie vs `0.0.0.0` bind policy). Document in
   `.ai/decisions.md` or `docs/security.md`.

Each task in milestone `m7-review-fixes` (`.ai/plan.md`) follows this order
and carries targeted vitest coverage: expired-session rejection,
placeholder-secret rejection, empty PATCH behavior, and static-route
rate-limit behavior.
