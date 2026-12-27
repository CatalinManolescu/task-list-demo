# Architecture Decisions

## ADR-001 — Fastify + better-sqlite3 standalone stack

**Status:** accepted
**Date:** 2026-12-27

**Context**
The app needs a small multi-user backend with persistent storage. Options
spanned external-service stacks (e.g. hosted Postgres/Redis + ORM) versus a
single-process standalone stack.

**Decision**
Use Fastify 5 with better-sqlite3 for storage, plain ESM JavaScript (no
TypeScript), and no ORM. Supporting libraries: @fastify/cookie,
@fastify/session, @fastify/rate-limit, @fastify/static, zod, argon2, pino.

**Rationale**
- Zero external services: everything runs in one process; no database server
  or cache to provision, operate, or secure.
- Single-process deployable: `node src/index.js` is the whole deployment.
- better-sqlite3 is synchronous and fast, which keeps route handlers simple;
  WAL mode supports concurrent readers.
- Fastify and the @fastify/* plugins, zod, and argon2 are actively maintained
  and widely used.
- Plain ESM JavaScript keeps the toolchain minimal (no build step, no
  type-checking requirement) — appropriate for an app of this size.

**Consequences**
- SQLite file is the operational backup unit; `data/` is gitignored.
- Writes serialize per connection; acceptable at this app's scale.
- Scaling beyond one process would require moving off embedded SQLite
  (revisit at that point, not before).

## ADR-002 — Session-cookie auth + static vanilla frontend, no bundler

**Status:** accepted
**Date:** 2026-12-27

**Context**
The frontend could be a SPA framework (React/Vue/Svelte) with a bundler and a
token-based API, or plain static assets. Auth could be JWT bearer tokens or
server-side sessions.

**Decision**
Auth via session cookies issued by @fastify/session. Frontend is static
vanilla HTML/CSS/JS served by @fastify/static from the same origin — no
framework, no bundler, no build step.

**Rationale**
- Simplicity: one server process serves API and frontend; no CORS, no token
  storage concerns, no build pipeline to maintain.
- No external frontend dependencies: nothing to patch, bundle, or audit on
  the client side.
- Same-origin cookies with httpOnly + sameSite flags give solid session
  security with built-in browser protections.
- The app's UI scope (auth + task list) is small enough that framework
  overhead would not pay off.

**Consequences**
- Session store must be chosen and wired in the auth milestone (SQLite-backed
  store keeps the zero-external-services property).
- Frontend interactivity is hand-rolled; if UI complexity grows, revisit with
  a new ADR.
- CSRF requires sameSite cookie policy (plus origin checks if needed) rather
  than the token-based default; addressed in the hardening milestone.