# AGENTS.md

Instructions for AI coding agents working in this repository.

## Project overview

Multi-user task-list web application: a single Node.js process serves a JSON
API and a static vanilla HTML/CSS/JS frontend, backed by embedded SQLite.

- Node.js >= 22, plain ESM JavaScript. No TypeScript, no bundler, no build
  step — `node src/index.js` is the whole deployment.
- Fastify 5 with @fastify/cookie, @fastify/session, @fastify/rate-limit,
  @fastify/static; better-sqlite3 storage; argon2 password hashing; zod input
  validation; pino logging; vitest tests.
- The original brief lives in `README.md` (section "## Prompt").

## Autonomy policy (standing instructions)

- You have full autonomy over application design, UX, functionality,
  technology choices, architecture, tests, documentation, improvements, and
  milestones. Do not ask the user for input or approval on design decisions.
- Make reasonable, safe decisions independently. Document assumptions and
  tradeoffs (in `.ai/` or `docs/`) as you make them.
- If an external dependency or permission blocks progress, pursue a safe
  alternative where possible and document the limitation instead of
  requesting user input.
- Continue through implementation and verification; do not stop after
  planning. Inspect the existing workspace first and reuse suitable work
  without overwriting unrelated examples.

## Non-negotiable invariants

Never break these, regardless of scope or milestone pressure:

1. Per-user data isolation. Every task query is scoped to the owning user.
   Another user's task must read as 404, never 403, so existence is not
   leaked.
2. Tasks persist across restarts. Storage goes through better-sqlite3 with
   append-only migrations (`src/schema.js`).
3. Standalone operation. The app must run with no external service
   dependencies (no hosted databases, caches, or third-party APIs).
4. Security: secure defaults, validated inputs (zod on every route), safe
   credential and secret handling. Never invent cryptographic or
   authentication mechanisms — use established libraries (argon2 for
   passwords, @fastify/session for sessions).
5. Production-grade error handling and logging: consistent JSON
   `{ error }` error shape, production error masking, pino logs with
   credential redaction. `SESSION_SECRET` is required in production and the
   process fails fast without it.

## Planning and coordination (`.ai/`)

- Persist milestones and actionable tasks in `.ai/plan.md` with scope,
  dependencies, acceptance criteria, verification steps, and status.
- Record consequential design decisions and their rationale as ADRs in
  `.ai/decisions.md`.
- Keep these files accurate as scope or sequencing changes; update status
  when work completes. Do not treat planning as a substitute for finishing
  implementation and verification.

## Version control

- Work in small, coherent increments; create clear, focused commits at
  useful review points such as completed milestones.
- Commit only changes related to the current work. Preserve unrelated
  existing changes; never commit secrets (`.env`, database files, keys).
- Never add `Co-Authored-By` or similar attribution lines to commit
  messages or pull request descriptions.

## Development workflow

Run the app:

```bash
npm install
cp .env.example .env   # set SESSION_SECRET (required in production)
npm start              # node src/index.js, serves on port 3000 by default
```

Run tests:

```bash
npm test               # vitest run (CI-friendly, single pass)
```

Where things live:

- HTTP routing: `src/routes/` (`auth.js`, `tasks.js`); app wiring and
  hooks: `src/server.js`; entrypoint and graceful shutdown: `src/index.js`.
- Configuration and env parsing: `src/config.js`; DB open/pragmas: `src/db.js`.
- Database migrations: `src/schema.js`. Migrations are append-only —
  never rewrite or edit history entries that already exist.
- Queries: task SQL lives in `src/tasks/repo.js`, user SQL in `src/users.js`.
  Keep all task queries user-scoped; use parameterized statements.
- Security headers and CSRF Origin check: `src/security.js`. Sessions:
  `src/sessionStore.js`.
- Frontend: `public/` is a vanilla ES module SPA. Constraints: no framework,
  no build step, and CSP-clean code — no inline scripts or inline styles.
- Documentation: `docs/` (setup, configuration, operations, deployment,
  backup-recovery, security, testing).

## Testing expectations

- Integration tests use vitest with `app.inject()` against in-memory or
  temp-file SQLite databases; see `tests/` and `docs/testing.md`.
- For any new feature, add authorization / user-isolation cases and
  failure-scenario coverage (malformed input, unauthenticated access,
  cross-user access), not just happy paths.
- Persistence-affecting changes should include a restart-style test (fresh
  app/db instance reading the same file).
- Always run `npm test` and fix regressions before declaring work done.

## Honesty rule

Do not claim production readiness without evidence. When reporting
completed work, summarize what was delivered, the checks performed and their
results, and explicitly document any remaining risks, limitations, or
deployment steps that could not be verified.