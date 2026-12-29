
# Testing

## How to run

```bash
npm test
```

This runs `vitest run` — a single, CI-friendly pass over all suites in
`tests/`. The expected result on a clean checkout is **105 passing tests**.

Notes:

- Tests use `app.inject()` (in-process request injection, no network socket
  and no separate supertest dependency wiring) against apps built by
  `buildServer()` from `src/server.js`.
- There is no `vitest.config.*` file; vitest's defaults discover
  `tests/*.test.js`.
- The logger is disabled under vitest (`NODE_ENV=test` handling in
  `src/server.js`, plus `disableLogger` in the test helpers), so output stays
  clean.
- Suites are isolated: each builds its own app with either an in-memory
  SQLite db or a fresh temp directory under `os.tmpdir()`; no shared state,
  deterministic and parallel-safe.

## What each suite covers

| Suite | Covers |
|---|---|
| `smoke.test.js` (2) | Server builds, `/health` responds, app closes cleanly. |
| `auth.test.js` (16) | Registration (201 without `password_hash`, zod 400s, case-insensitive duplicate 409, argon2 hashing at rest), login (cookie set, generic 401 for wrong password and unknown email), logout (session destroyed, `/me` then 401), `/me` unauthenticated, users/sessions surviving file-DB close/reopen, and the `loadConfig` production `SESSION_SECRET` checks (missing, placeholder, real, dev-mode). |
| `tasks.test.js` (34) | Static frontend served at `/`; all task endpoints 401 unauthenticated; create (defaults, title trimming, length/enum/`due_at` validation); get (200/404/400); patch (partial update bumps `updated_at`, validation); delete (204, 404); list filters (status, priority, `includeDone=false`), literal LIKE search, whitelisted sorts (created_at, semantic priority ranking, due_at with NULLs last, safe fallback), and per-route user isolation (404-not-403, no cross-user search leakage). |
| `isolation.test.js` (13) | Full cross-user endpoint matrix (B cannot GET/PATCH/DELETE/list/POST-as A, no data leakage), registration/login email case-insensitivity, `/me` session requirements, and tampered/forged/mismatched session cookies (garbage, unknown sid, wrong-secret forgery, cross-user cookie reuse, logout isolation). |
| `persistence.test.js` (4) | File-based DB under `os.tmpdir()`: users/sessions/tasks survive full close/reopen, migration runner idempotency across repeated opens, `ON DELETE CASCADE` from users to tasks, and FK enforcement rejecting invalid task inserts. |
| `workflows.test.js` (10) | End-to-end single-user lifecycle (register → create → update statuses → search/filter → delete → logout) and validation-failure scenarios across the API. |
| `failure.test.js` (7) | Malformed input handling: non-JSON content-type bodies, unparseable JSON bodies, malformed cookie headers, nonsensical pagination params, non-integer/unsafe path ids, concurrent PATCH last-write-wins, and server liveness after an invalid-request burst. |
| `hardening.test.js` (19) | m4 hardening behaviors: cookie flags (HttpOnly/SameSite/Secure-in-production), security headers on HTML/API/error responses, CSP-clean frontend, CSRF Origin allow/deny/unparseable cases, rate limiting (global 429 JSON shape, `/health` exemption, stricter auth limits), uniform JSON error shape (404/400/production-masked 500), pagination (`{tasks,total}`, bounds), and session GC (`gc()` deletes expired rows; default interval wired from config). |

## How to add tests

Conventions live in `tests/helpers.js` — mirror it:

1. Create `tests/<topic>.test.js` (vitest default discovery picks it up).
2. Use `buildTestApp()` from `tests/helpers.js` for an app + db + cleanup
   triple; pass `dbPath` for file-backed "restart" scenarios, leave it
   `':memory:'` otherwise. Always `await ctx.cleanup()` in `afterEach`.
3. Use `registerUser(app, { email, password, name })` to get a session
   cookie and `createTask(app, cookie, payload)` for fixtures; pass cookies
   as `headers: { cookie }` on `app.inject()` calls.
4. Inject config overrides via `makeConfig({...})` when you need
   non-default behavior (e.g. lowered rate limits) — note the app tolerates
   partial configs (`src/server.js` fills newer fields).
5. Assert on both status codes and the JSON `{ error }` / `{ ... }` shapes;
   keep suites isolated (no shared DB, no fixed ports, no reliance on test
   order).

## Running against a live instance

The suites intentionally exercise the app in-process, but you can also
smoke-test a real deployment:

```bash
npm start &                       # or your process manager
curl -s http://localhost:3000/health
curl -si -X POST http://localhost:3000/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"smoke@example.com","password":"password123","name":"Smoke"}'
```

The helpers do not target a remote base URL — if you want automated tests
against a live server, write them with `fetch()` against the base URL
rather than reusing `app.inject()` helpers. For production-mode checks
(Secure cookies, masked 500s, secret fail-fast), run locally with
`NODE_ENV=production SESSION_SECRET=... npm start` in a throwaway
`DB_PATH` — see [deployment.md](deployment.md).