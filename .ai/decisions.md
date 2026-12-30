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

## ADR-005 — CSRF trust assumptions: direct exposure or a properly configured proxy

**Status:** accepted
**Date:** 2026-12-30

**Context**
Security review finding S3 (2026-12-30, `.ai/reviews/2026-12-30-security-
code-review.md`) notes that the ADR-004 Origin-vs-Host check (`src/security.js`)
compares the `Origin` header against the request's `Host` header, which is
attacker-influenced, and trusts `x-forwarded-proto` without Fastify
`trustProxy` configured. Under a misconfigured reverse proxy or a DNS-
rebinding attack, `Origin` and `Host` can be made to match, degenerating the
check to a self-comparison. The question was whether to adopt a fixed Host/
Origin allowlist, `trustProxy`, or a per-session CSRF token — or to accept and
document the assumptions.

**Decision**
Accept-and-document. Keep the token-less Origin-vs-Host check as implemented.
The design assumes either direct exposure of the app or a properly configured
deployment:

- Behind a reverse proxy, the proxy **must overwrite** the `Host` and
  `X-Forwarded-Proto` headers (pass-through forwarding is not safe for this
  check), or Fastify `trustProxy` must be configured to match the deployment
  (`trustProxy` also affects rate-limit keying and `request.ip`).
- DNS rebinding is **out of scope** for the token-less design: a rebinding
  attacker makes the browser send a matching Origin/Host pair, which no
  Origin comparison can catch. `SameSite=Lax` remains the primary defense
  against CSRF in this app; the Origin check is defense-in-depth only.

**Rationale**
- For a demo-scale app served same-origin (ADR-002) and deployed per
  ADR-001, a fixed allowlist would add configuration burden without changing
  the practical risk picture: `SameSite=Lax` already blocks the classic
  cross-site attack regardless of the Origin check's outcome.
- The documented proxy requirement closes the misconfiguration path; only
  DNS rebinding remains, and that is mitigated at the same layer for any
  Origin-based scheme.

**Consequences**
- Deployment docs must carry the proxy header-overwrite requirement
  (reflected in `docs/security.md` known limitations).
- A misconfigured proxy weakens the Origin check to a self-comparison
  (SameSite=Lax still applies).
- Escalation path if stronger guarantees are ever needed: a per-session CSRF
  token (served to the same-origin frontend and echoed in a header), or a
  fixed Origin allowlist — both explicitly out of scope today.

## ADR-006 — Registration keeps the distinct 409 for existing emails

**Status:** accepted
**Date:** 2026-12-30

**Context**
Security review finding S4 notes that `POST /api/auth/register`
(`src/routes/auth.js`) returns a distinct `409 email already registered`,
partially undoing the login-side timing mitigation (dummy-hash verify +
generic 401) and making registration an email-enumeration oracle. The
remediation was framed as a product decision: accept and document the
trade-off, or move to a generic response flow.

**Decision**
Accept-and-document. Registration keeps the distinct 409. Duplicate-email
feedback is a common UX expectation for a small self-service app: the user
immediately learns what went wrong and can log in instead.

**Rationale**
- Enumeration is bounded by the existing rate limits: 30 register attempts
  per minute per IP on top of the 300/min global API limit, per IP from an
  in-memory store.
- Login remains timing-oracle-safe (dummy-hash verification, generic 401),
  so the practical enumeration cost stays low.
- A generic "check your email"-style flow or step-up verification adds real
  machinery (email delivery or extra round-trips) that this app, with no
  email verification at all, cannot meaningfully support.

**Consequences**
- Account existence is discoverable via registration — accepted and listed
  in `docs/security.md` known limitations.
- If enumeration ever becomes a concern, the documented alternative is a
  generic response for duplicates (e.g. always 201/202 with an async or
  email-based confirmation flow); that is a follow-up code task, not part of
  this milestone.

## ADR-007 — Secure-cookie flag vs. bind address: pairing requirement, no code guard

**Status:** accepted
**Date:** 2026-12-30

**Context**
Security review finding S6 notes that the session cookie's `secure` flag is
tied to `NODE_ENV === 'production'` (`src/server.js`), while `HOST` defaults
to `0.0.0.0` (`src/config.js`). An HTTP deployment on a public interface
would ship session cookies in cleartext. The review suggested documenting the
pairing requirement and optionally refusing a non-loopback bind with
`secure:false` without an explicit opt-in.

**Decision**
Accept-and-document; no code change in this milestone. The pairing
requirement is: **a non-loopback bind (`HOST` other than `127.0.0.1`/
`localhost`) must run with `NODE_ENV=production`**, which enables the
`Secure` cookie flag, and must be served over HTTPS (TLS terminated at the
reverse proxy, per the documented deployment shape in `docs/deployment.md`).
Plain-HTTP deployment is acceptable only on a loopback or trusted-private
interface with `NODE_ENV=development`.

**Rationale**
- The app is a single process intended to sit behind a reverse proxy
  (ADR-001, ADR-005); in the documented deployment the proxy terminates TLS,
  so the pairing requirement matches how it is actually run.
- A boot-time guard cannot see the TLS termination point (the app always
  speaks HTTP internally), so a code check would only fire on the `HOST`
  value and could be satisfied trivially — a documentation-and-deployment
  policy is the honest control here.

**Consequences**
- The requirement is recorded in `docs/security.md` known limitations and
  `docs/deployment.md` guidance.
- A development-mode bind on `0.0.0.0` remains possible and still unsafe over
  HTTP — it is the operator's responsibility, as documented.
- Optional future hardening (not scheduled): refuse a non-loopback bind with
  `secure:false` unless an explicit opt-in env var is set, failing fast at
  `buildServer()` startup.
