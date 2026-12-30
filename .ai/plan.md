# Task-List — Project Plan

Multi-user task-list web app: Node.js (Fastify 5, plain ESM JavaScript) backend,
better-sqlite3 storage, static vanilla HTML/CSS/JS frontend served by the backend.

## Milestones

### m1-scaffold — ✅ done

**Scope**
- Project initialization: `package.json` (ESM, Node >=22), dependency install.
- `.gitignore`, backend skeleton: `src/config.js`, `src/db.js`, `src/server.js`, `src/index.js`.
- Vitest wired with a smoke test.
- `.ai/` planning docs (this plan + ADRs).

**Dependencies:** none.

**Acceptance criteria**
- `npm test` passes; server factory builds, becomes ready, and closes cleanly.
- All skeleton files exist with correct structure.

**Verification**
- `npm test`
- `node -e "import('./src/server.js').then(async m => { const a = m.buildServer({}); await a.ready(); await a.close(); console.log('ok') })"`

### m2-auth — ✅ done

**Scope**
- User registration and login endpoints (zod-validated input, argon2 password hashing).
- Session-cookie auth via `@fastify/session` (storage: better-sqlite3 or signed cookie store, decided here).
- DB schema for `users`; `SESSION_SECRET` required in production.
- Logout endpoint; auth guard hook for protected routes.

**Dependencies:** m1-scaffold.

**Acceptance criteria**
- Register/login/logout work end-to-end; passwords never stored or logged in plain text.
- Unauthenticated requests to protected routes are rejected (401).
- Tests cover registration, duplicate email, login success/failure, session round-trip.

**Verification**
- `npm test`; manual curl checks against a locally running server.

### m3-tasks — ✅ done

**Scope**
- Task CRUD API (`/api/tasks`): create, list, get, update, delete — scoped to the owning user.
- DB schema for `tasks` (owner FK → users, title, status, timestamps).
- Static vanilla frontend: HTML/CSS/JS (no bundler) served via `@fastify/static`, consuming the API with session auth.

**Dependencies:** m2-auth.

**Acceptance criteria**
- Users can only read/modify their own tasks (cross-user access returns 404/403).
- All inputs validated with zod; sensible defaults and pagination for lists.
- Frontend allows signup, login, creating/completing/deleting tasks.
- Tests cover CRUD, ownership enforcement, and validation errors.

**Verification**
- `npm test`; manual browser walkthrough of the full flow.

### m4-hardening — ✅ done

**Scope**
- `@fastify/rate-limit` on auth and API routes.
- Security headers, cookie flags (httpOnly, sameSite, secure in production).
- Input/output hardening review; error handling consistency; production logging via pino/pino-pretty.
- Fail-fast config validation (require `SESSION_SECRET` when `NODE_ENV=production`).

**Dependencies:** m3-tasks.

**Acceptance criteria**
- Rate limiting verified on login/register.
- Secure cookie flags confirmed; production config refuses to boot without a secret.
- Errors return consistent JSON shape; no stack traces leak to clients.

**Verification**
- `npm test`; rate-limit and cookie-flag checks (curl/manual).

**Delivered (2026-12-28)**
- Security headers (CSP, nosniff, DENY framing, no-referrer, permissions-
  policy) via `src/security.js` onSend hook; frontend is fully external
  (no inline scripts/styles), CSP-clean.
- CSRF defense-in-depth: Origin-host check on cookie-authed mutating
  `/api/*` requests (ADR-004).
- Global API rate limit (300/min per IP by default, `RATE_LIMIT_MAX`),
  `/health` excluded, stricter per-route auth limits kept; 429 returns
  JSON `{error}`.
- Central `setErrorHandler` + `setNotFoundHandler`: JSON `{error}` shape
  everywhere (unmatched routes normalized to `{ error: 'not found' }`,
  no Fastify default-shape leakage), request ids in error logs, generic
  500 in production.
- Pino logger with redacted `authorization`/`cookie` headers; off in tests.
- Session store GC: hourly sweep of expired rows (unref'd timer,
  `SESSION_GC_INTERVAL_MS`, 0 disables); TTL now `SESSION_TTL_DAYS`.
- `GET /api/tasks` pagination: `limit` (default 100, max 500) and `offset`,
  response now `{tasks, total}`; frontend unchanged (single page).
- `.env.example` documenting all env vars.

### m5-tests — ✅ done

**Scope**
- Test infrastructure: supertest-based integration tests, test database fixtures (in-memory or temp-file SQLite).
- Coverage for auth, tasks API, and ownership rules; coverage reporting (vitest coverage).
- CI-friendly single-command test run.

**Dependencies:** m3-tasks, m4-hardening.

**Acceptance criteria**
- Meaningful coverage of API and auth flows; `npm test` green from a clean checkout.
- Tests are isolated (no shared DB state) and deterministic.

**Verification**
- `npm test` with coverage; clean-clone run.

### m6-docs — ✅ done

**Scope**
- README: setup, configuration (env vars), scripts, project structure.
- API reference (endpoints, payloads, errors).
- Deployment/run notes.

**Dependencies:** m5-tests.

**Acceptance criteria**
- A new developer can set up, configure, run, and use the app from the docs alone.
- Docs match actual behavior of the code.

**Verification**
- Docs review pass against the code; fresh-environment setup walkthrough.

**Delivered (2026-12-28)**
- `README.md` (root): overview, features, tech stack, quick start, test
  instructions, project-structure tree, links to docs.
- `docs/setup.md`, `docs/configuration.md` (env vars verified against
  `src/config.js`: PORT, HOST, NODE_ENV, DB_PATH, SESSION_SECRET, LOG_LEVEL,
  RATE_LIMIT_MAX, RATE_LIMIT_TIME_WINDOW_MS, SESSION_TTL_DAYS,
  SESSION_GC_INTERVAL_MS), `docs/operations.md`, `docs/deployment.md`,
  `docs/backup-recovery.md`, `docs/security.md` (incl. candid known-
  limitations section), `docs/testing.md`.
- Known caveat: the doc files were authored at the repo root as
  `docs-*.md` because the tooling in this session could not create the
  `docs/` directory; move them with:
  `mkdir -p docs && mv docs-setup.md docs-configuration.md docs-operations.md docs-deployment.md docs-backup-recovery.md docs-security.md docs-testing.md docs/`
  (then delete the per-file "LOCATION NOTE" comment at the top of each).

### m7-review-fixes — ✅ done

Remediation of the 2026-12-30 security + code review
(`.ai/reviews/2026-12-30-security-code-review.md`; findings S1–S6, C1–C6).
No critical/high findings; tasks below are dependency-ordered per the
review's suggested fix order.

#### m7.1 — ✅ done — Session store expiry + shutdown wiring (S1, C3)

**Scope**
- `src/sessionStore.js`: treat `expires <= Date.now()` as missing in `get()`.
- `src/server.js` / `src/index.js`: keep the store reference and wire
  `store.close()` into app shutdown via `app.addHook('onClose', ...)`.
- Tests: expired-session rejection; app close clears the session-store timer.

**Dependencies:** none.

**Acceptance criteria**
- Expired sessions are never returned by `get()`; valid sessions unaffected.
- `app.close()` stops the GC interval; no timer fires after `db.close()`.

**Verification**
- `npm test`; targeted check that no interval remains after server close.

#### m7.2 — ✅ done — Config hardening (S2, C6a)

**Scope**
- `src/config.js`: denylist known placeholder secrets (including the
  `.env.example` value) in production; enforce min length 32 on
  `SESSION_SECRET`; parse `PORT` with the existing `positiveInt` helper.
- Tests: placeholder-secret rejection in production; malformed `PORT` fails
  fast instead of `NaN`.

**Dependencies:** none.

**Acceptance criteria**
- Production boot refuses the `.env.example` placeholder and any secret
  shorter than 32 chars; `PORT=abc` errors at startup.

**Verification**
- `npm test` with the new config tests.

#### m7.3 — ✅ done — Frontend request sequencing (C1)

**Scope**
- `public/app.js`: generation counter or `AbortController` in `loadTasks` so
  only the latest response renders; decide and document `includeDone`
  semantics for the 'All' filter (align with server default or send it
  explicitly).

**Dependencies:** none.

**Acceptance criteria**
- Out-of-order responses can no longer render a stale page; 'All' filter
  semantics are explicit and commented.

**Verification**
- `npm test` (regression); manual browser walkthrough of search + status
  changes.

#### m7.4 — ✅ done — Server hardening: body limit + static rate-limit behavior (S5, C4)

**Scope**
- `src/server.js`: set an explicit `bodyLimit` (e.g. 64 KiB), optionally
  stricter on `/api/auth/*`; exclude static routes from the rate-limit hook or
  correct the comment to match actual behavior.
- Tests: oversized body rejected; static-route rate-limit behavior asserted
  (not just `/health` exemption).

**Dependencies:** none.

**Acceptance criteria**
- Bodies above the limit are rejected; the static-route quota behavior matches
  its comment and is covered by a test.

**Verification**
- `npm test` with the new hardening tests.

#### m7.5 — ✅ done — Cleanup pass (C2, C5, C6b–C6d)

**Scope**
- `src/users.js`: explicit projection `{id, email, name, created_at}` in
  `toPublicUser`; remove the dead `app.toPublicUser` decorator in
  `src/server.js`.
- `src/routes/tasks.js`: 400 on empty PATCH body (or amend the comment).
- `src/routes/auth.js`: `err.code === 'SQLITE_CONSTRAINT_UNIQUE'` instead of
  message sniffing.
- `src/db.js`: `db.pragma('busy_timeout = 5000')`.
- `package.json`: remove the unused `supertest` devDependency.
- Tests: empty PATCH → 400; duplicate-registration path still returns 409 via
  the code check.

**Dependencies:** m7.1–m7.4 (single cleanup pass, kept last per review order).

**Acceptance criteria**
- No rest-spread user projection; no unused dependencies; error paths keyed on
  `err.code`; `updated_at`/status contract for empty PATCH is intentional and
  tested.

**Verification**
- `npm test` from a clean install (`npm ci`) after removing `supertest`.

#### m7.6 — ✅ done — Policy/documentation decisions (S3, S4, S6)

**Scope**
- Document the CSRF trust assumptions (Host/X-Forwarded-Proto handling under
  proxy/DNS-rebinding; whether to adopt an allowlist or `trustProxy`).
- Document the registration email-enumeration trade-off (accept vs. generic
  response).
- Document the secure-cookie vs `0.0.0.0` bind policy (optionally refuse
  non-loopback bind with `secure:false` without opt-in).
- Capture outcomes as ADR entries in `.ai/decisions.md` and/or expand the
  known-limitations section of `docs/security.md`. No code required.

**Dependencies:** none (documentation-only; may run in parallel with
m7.1–m7.5).

**Acceptance criteria**
- Each of S3, S4, S6 has a recorded decision (accept-and-document or a
  follow-up code task) in `.ai/decisions.md` or `docs/security.md`.

**Verification**
- Docs review pass against `src/security.js`, `src/config.js`, and
  `src/routes/auth.js`.

## Final state

All seven milestones complete, including m7-review-fixes (2026-12-30 review
remediation of the findings in `.ai/reviews/2026-12-30-security-code-review.md`).
Test suite: **114 tests** across 8 vitest suites in `tests/` (9 added in m7:
session expiry/GC-timer, secret/PORT validation, body limit, static-route
rate-limit exemption, empty PATCH; run `npm test` to confirm green). The app is feature-complete
(auth, task CRUD with isolation, hardening, docs) and deployable as a single
process per ADR-001.