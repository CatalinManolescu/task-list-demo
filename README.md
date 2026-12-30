# Task List

Demo project for autonomous software development using an agent-based LLM workflow, powered by **Qwen4-35B-A3B (Q4)** and the [VS Code GitHub Copilot agent configuration](https://github.com/CatalinManolescu/llm-play/tree/main/docs/reference/vscode-github-copilot).

## Prompt

```markdown
Design and implement a production-ready, multi-user task-list web application in this workspace.

You have full autonomy over application design, UX, functionality, technology choices, architecture, tests, documentation, improvements, and milestones. Do not ask the user for input or approval on design decisions. Make reasonable, safe decisions independently and document assumptions and tradeoffs.

Inspect the existing workspace first. Reuse suitable work where appropriate without overwriting unrelated examples.

Requirements:
- Tasks must persist across restarts and be accessible to authenticated users across sessions and devices.
- Support multiple users with clearly defined ownership, access control, and any collaboration features you choose. Users must not access another user's data without authorization.
- The application must run standalone without any external external dependencies.
- Deliver an intuitive, accessible, responsive interface and a complete task-management workflow.
- Design for production: secure defaults, validated inputs, safe handling of credentials and secrets, reliable data storage and migrations, appropriate error handling, logging, configuration, and operational guidance.
- Use established, maintained security libraries and frameworks rather than inventing cryptographic or authentication mechanisms.
- Add appropriate automated tests, including authorization and user-isolation cases, persistence, critical workflows, and relevant failure scenarios. Run the tests and other applicable checks; fix regressions.
- Document setup, configuration, operation, deployment, backup and recovery, security considerations, and testing. Provide a clear local development path.
- Do not claim production readiness without evidence. Explicitly document any remaining risks, limitations, or deployment steps that could not be verified.

Planning and coordination:
- Persist milestones and actionable tasks in `.ai/` for human review before implementation. Include scope, dependencies, acceptance criteria, verification steps, and status; update them as work progresses.
- Record consequential design decisions and their rationale in `.ai/`.
- Continue through implementation and verification rather than stopping after planning. Keep the persisted plan accurate when scope or sequencing changes.

Version control:
- Initialize a local repository if needed.
- Create clear, focused commits at useful review points, such as completed milestones.
- Commit only changes related to this work; preserve unrelated existing changes and never commit secrets.

Work in small, coherent increments. Preserve existing unrelated work. If an external dependency or permission blocks progress, pursue a safe alternative where possible and document the limitation rather than requesting user input.

At completion, summarize what was delivered, the checks performed and their results, and any unresolved issues or manual steps.
```

## Result

![alt text](demo.png)

---

## Description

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
- **Soft delete, undo & trash**: deleting a task moves it to a per-user
  trash (`deleted_at`) with a ~5s undo toast in the UI, a trash view with
  restore and permanent-delete, and a lazy 30-day retention sweep. Trashed
  tasks are invisible to every list/count/get path.
- **Account management**: change password (re-hashed with argon2; all
  other sessions are revoked) and full account deletion with password
  confirmation (FK cascade removes tasks, tags and sessions).
- **Tags**: per-user tags with case-insensitive dedupe, chip input with
  autocomplete on the create/edit forms, read-only chips on task items,
  toggle-chip filtering with AND semantics (`GET /api/tasks?tags=a,b`),
  and full-replace tag assignment via `PATCH`.
- **CSV/JSON export**: `GET /api/tasks/export` buffers the caller's active
  tasks as RFC 4180 CSV (with formula-injection escaping) or JSON; the UI
  exports exactly the current view's filters.
- **Static SPA frontend**: vanilla ES module, same-origin, CSP-clean (no
  inline scripts or styles), login/register, task creation, inline editing,
  status toggling, deletion with undo, sort/filter/pagination controls with
  persisted view preferences, tag chips and filters, export buttons, and
  account management.
- **Hardening**: security response headers (CSP, nosniff, DENY framing,
  no-referrer, permissions-policy), CSRF Origin check on cookie-authed API
  mutations, per-IP rate limiting (stricter on auth routes), zod input
  validation everywhere, consistent JSON `{ error }` error shape, production
  error masking and session-secret fail-fast, pino logging with credential
  redaction.
- **Tests**: 180 vitest integration tests (injected apps, in-memory or
  temp-file SQLite) covering auth, tasks, isolation, persistence, workflows,
  soft delete/trash, account management, tags, export, malformed-input
  handling, hardening, and a smoke test.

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