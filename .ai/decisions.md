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
## ADR-003 — SQLite-backed session store for @fastify/session

**Status:** accepted
**Date:** 2026-12-27

**Context**
ADR-002 chose @fastify/session with server-side session storage to keep the
zero-external-services property. @fastify/session v11 ships only an
in-memory store (explicitly discouraged for production because it leaks
memory and does not survive restarts). A SQLite store was needed.

**Decision**
Implement a small custom store (`src/sessionStore.js`) on better-sqlite3 with
a `sessions` table (sid TEXT PK, data TEXT, expires INTEGER), created by
migration 1 in `src/schema.js`. It implements the full store contract
required by @fastify/session v11: `set`, `get`, `compareAndSet` (with
`__fastifySessionMetadata.generation` checking and `ENOENT` errors), and
`destroy`.

**Rationale**
- The package's bundled SQLite store (`@fastify/session/store/sqlite`) is not
  present in the installed version (v11.2.2 ships no sqlite store; only an
  in-memory default), so a custom store was the only zero-external-service
  option.
- better-sqlite3 is already a hard dependency and synchronous, so the store
  stays trivial (~100 lines) with no new packages.
- Sessions live in the same database file as users — one backup unit, and
  sessions survive restarts (verified by an integration test that closes and
  reopens the file).
- Rolling 7-day expiry: the store re-stamps a 7-day TTL on every save; the
  cookie itself rolls per response via @fastify/session's rolling default.

**Consequences**
- Session garbage for expired rows is lazy (rows are overwritten or deleted
  on use); a periodic cleanup can be added in m4 if needed.
- If the app ever moves off single-process SQLite, the store interface must
  move with it (same constraint as ADR-001).

## ADR-004 — CSRF defense-in-depth: Origin header check on cookie-authed API mutations

**Status:** accepted
**Date:** 2026-12-28

**Context**
ADR-002 uses session cookies with `SameSite=Lax`. Lax blocks the classic
cross-site attack (a third-party form POST or auto-submitting form does not
carry the cookie), so the session cookie alone is already a reasonable CSRF
defense for this API. However, defense-in-depth was requested for the
hardening milestone: Lax's guarantees have historically varied across
browsers, and a same-site-subdomain XSS or an old browser could bypass it.

**Decision**
Add a Fastify `onRequest` hook (`src/security.js`) that, for mutating methods
(POST/PATCH/DELETE) on `/api/*`, rejects with 403 JSON when the request
carries a session cookie **and** an `Origin` header whose normalized
`hostname:port` (empty ports resolved to the protocol default, 80/443)
differs from the request's `hostname:port` (from the Host header). The same
hook file sets the CSP and standard security response headers.

**Rationale**
- Browsers always send `Origin` on cross-origin fetch/XHR and on form posts;
  same-origin requests send a matching `Origin` (or none). Checking Origin
  against the Host header is the standard token-less CSRF mitigation and
  needs no new dependencies or schema changes.
- Requests without an `Origin` header are non-browser clients (curl, server-
  to-server) which have no cookie jar to weaponize; blocking them would
  break legitimate API use. The cookie + SameSite=Lax remains the primary
  browser defense; the Origin check catches what Lax misses.
- Comparing full `hostname:port` (scheme-stripped, with empty ports
  normalized to 80/443) avoids accidentally allowing a different port on
  another hostname, and makes `localhost` and `localhost:80` compare equal.
- An unparseable `Origin` value is rejected outright — it is never produced
  by conforming browsers.

**Consequences**
- Legitimate cross-origin embedders (none today — the frontend is same-origin
  by ADR-002) would need an explicit allowlist.
- The check runs only when a session cookie is present, so pre-login public
  endpoints and health checks are unaffected (they still have their own
  rate limits).
- Tests cover both the reject (mismatched Origin → 403) and allow
  (matching Origin → 201/200) paths.
