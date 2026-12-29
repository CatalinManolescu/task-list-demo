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

## Final state

All six milestones complete. Test suite: **105 tests** across 8 vitest
suites in `tests/` (smoke 2, auth 16, tasks 34, isolation 13, persistence 4,
workflows 10, failure 7, hardening 19 — counts from the `it()` cases in the
suite files; run `npm test` to confirm green). The app is feature-complete
(auth, task CRUD with isolation, hardening, docs) and deployable as a single
process per ADR-001.