# Task List

A multi-user task-list web app: a single Node.js process serves both a JSON
API and a static vanilla HTML/CSS/JS frontend, backed by an embedded SQLite
database. No external services, no build step, no bundler — `node src/index.js`
is the whole deployment.

## Features

- **Accounts & sessions**: registration and login with argon2 password
  hashing, SQLite-backed server-side sessions delivered as httpOnly
  `SameSite=Lax` cookies (`Secure` in production).
- **Task CRUD**: create, list, get, patch and delete tasks with title,
  description, status (`todo` / `in_progress` / `done`), priority
  (`low` / `medium` / `high`), optional due date, and timestamps.
- **Per-user isolation**: every task query is scoped to the owning user;
  another user's task reads as 404 (never 403), so existence is not leaked.
- **List ergonomics**: filter by status/priority, literal-text search on
  title/description, whitelisted sorting (created_at, due_at with NULLs
  last, priority ranked semantically), pagination via `limit`/`offset`
  with a `total` count.
- **Static SPA frontend**: vanilla ES module, same-origin, CSP-clean (no
  inline scripts or styles), login/register, task creation, inline editing,
  status toggling, deletion, status filter and debounced search.
- **Hardening**: security response headers (CSP, nosniff, DENY framing,
  no-referrer, permissions-policy), CSRF Origin check on cookie-authed API
  mutations, per-IP rate limiting (stricter on auth routes), zod input
  validation everywhere, consistent JSON `{ error }` error shape, production
  error masking and session-secret fail-fast, pino logging with credential
  redaction.
- **Tests**: 105 vitest integration tests (injected apps, in-memory or
  temp-file SQLite) covering auth, tasks, isolation, persistence, workflows,
  malformed-input handling, hardening, and a smoke test.

## Tech stack

- Node.js >= 22 (plain ESM JavaScript, no TypeScript)
- [Fastify 5](https://fastify.dev) with `@fastify/cookie`, `@fastify/session`,
  `@fastify/rate-limit`, `@fastify/static`
- [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) (file DB, WAL
  mode, foreign keys on)
- [argon2](https://github.com/ranisalt/node-argon2) password hashing
- [zod](https://zod.dev) input validation
- [pino](https://getpino.io) logging
- [vitest](https://vitest.dev) + supertest-style `app.inject()` tests

See `.ai/decisions.md` for the architecture decision records.

## Quick start

```bash
npm install
cp .env.example .env
# Generate a real session secret and put it in .env as SESSION_SECRET:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npm start
```

Then open <http://localhost:3000>, register an account, and start adding
tasks. On first boot the SQLite database (`data/tasks.db` by default) is
created and schema migrations run automatically.

Environment variables are optional in development (see
[`docs/configuration.md`](docs/configuration.md) for every variable and its
default). In production `SESSION_SECRET` is **required** — the process
refuses to boot without a real secret.

## Running tests

```bash
npm test
```

Runs all vitest suites once (CI-friendly). See
[`docs/testing.md`](docs/testing.md) for what each suite covers.

## Project structure

```
task-list/
├── public/                 # static frontend (no build step)
│   ├── index.html
│   ├── app.js              # vanilla ES module SPA
│   └── styles.css
├── src/
│   ├── index.js            # entrypoint: config, db, listen, graceful shutdown
│   ├── server.js           # Fastify app factory (plugins, hooks, routes wiring)
│   ├── config.js           # env parsing + production SESSION_SECRET fail-fast
│   ├── db.js               # better-sqlite3 open + pragmas (WAL, FK)
│   ├── schema.js           # append-only migration runner (users, sessions, tasks)
│   ├── security.js         # CSP/security headers + CSRF Origin check
│   ├── sessionStore.js     # SQLite-backed @fastify/session store + GC sweep
│   ├── users.js            # user repository (parameterized queries)
│   ├── routes/
│   │   ├── auth.js         # register / login / logout / me (argon2, zod)
│   │   └── tasks.js        # task CRUD routes (zod validation, auth guard)
│   └── tasks/
│       └── repo.js         # task repository (user-scoped queries, filters)
├── tests/                  # vitest integration suites + shared helpers
├── docs/                   # setup, configuration, operations, deployment,
│                           # backup-recovery, security, testing
├── .ai/                    # plan.md and decisions.md (ADRs)
└── .env.example            # documented environment variables
```

## Documentation

- [docs/setup.md](docs/setup.md) — prerequisites, first run, accounts
- [docs/configuration.md](docs/configuration.md) — every environment variable
- [docs/operations.md](docs/operations.md) — logging, health, shutdown, monitoring
- [docs/deployment.md](docs/deployment.md) — process manager, reverse proxy, firewall
- [docs/backup-recovery.md](docs/backup-recovery.md) — SQLite backup and restore
- [docs/security.md](docs/security.md) — auth model, threat model, known limitations
- [docs/testing.md](docs/testing.md) — suites, running, adding tests