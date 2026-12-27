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

### m2-auth — pending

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

### m3-tasks — pending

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

### m4-hardening — pending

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

### m5-tests — pending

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

### m6-docs — pending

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