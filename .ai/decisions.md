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


## ADR-008 — m8.1 UI sort/filter/pagination: frontend-only, load-more, localStorage view state

**Status:** accepted
**Date:** 2026-12-30

**Context**
The backend list endpoint already supports `sort` (`created_at|due_at|priority`), `order` (`asc|desc`), `status`, `priority`, `search`, `limit` (max 500, default 100), `offset`, and returns `{ tasks, total }` (src/routes/tasks.js, src/tasks/repo.js). The frontend hardcodes `sort=created_at&order=desc`, has no priority filter, and loads one page. The m8.1 feature is explicitly frontend-only.

**Decision**
No backend or schema change. Frontend contract (public/app.js, public/index.html):

- **Sort controls**: two `<select>` elements — sort field (`created_at` | `due_at` | `priority`) and order (`asc` | `desc`). Default `created_at` / `desc`. Change triggers a list reset (offset → 0) and reload.
- **Priority filter**: one additional `<select>` (`'' | low | medium | high`) beside the existing status filter buttons; `''` sends no `priority` param.
- **Pagination: load-more, not page numbers.** Fixed page size 50 (`limit=50`). `loadTasks(reset)` replaces the list when `reset` is true (any filter/sort/search change) and appends when loading more via `offset += 50`. A "Load more" button shows when the cumulative loaded count < `total` from the response; it hides otherwise. Rationale: append-style keeps scroll position, matches the existing generation-guard pattern, and `total` already exists.
- **Stale-response guard**: keep the `loadGeneration` counter; a load-more response is only appended if its generation is still current; filter changes bump the generation and reset `offset`.
- **localStorage persistence**: persist the last view (not search text, not offset) under key `tasklist.view.v1` as JSON `{ status, priority, sort, order }`. Restore at boot after each successful `loadTasks` init; **validate every restored value against the known enum sets before use** (a corrupt/foreign localStorage payload must fall back to defaults, never be sent raw). Never persist `search`, `offset`, or `deleted` view state.
- Accessibility: sort/filter controls get `aria-label`s; "Load more" announcements via the existing live region.

**Rationale / alternatives considered**

- *Numbered pages vs load-more:* numbered pages need a page-count UI and jank on every filter change; load-more is less code, uses the same `limit/offset/total` contract, and is a common pattern for timeline lists. Chosen: load-more.
- *Persisting full query state (incl. search):* persisting search text surprises users on next login and can 404-no-match them into an empty view; persist only stable enum-ish controls.
- *Persisting in sessionStorage instead:* rejected — cross-device convenience was not requested and localStorage is already the zero-dependency option.

**Isolation implications:** none (server already scopes every query by `user_id`).

**Frontend approach:** pure `public/` changes; no CSP-relevant patterns introduced (no inline handlers/styles).

---

## ADR-009 — m8.2 Soft delete via `tasks.deleted_at` (migration 3), restore/permanent-purge routes, 30-day lazy TTL

**Status:** accepted
**Date:** 2026-12-30

**Context**
`DELETE /api/tasks/:id` hard-deletes (src/tasks/repo.js `delete()`). docs/security.md lists no-trash/no-undo as missing ergonomics. The app needs reversible deletion with an eventual hard purge, without weakening the isolation invariant (foreign/unowned ids read as 404, never 403) or the append-only migration rule.

**Decision**

**Schema — migration id 3** (append to `MIGRATIONS` in src/schema.js; existing 1–2 untouched):

```sql
-- idempotent guard: only ALTER when the column is absent
-- (check PRAGMA table_info(tasks) for 'deleted_at' in up(db)):
ALTER TABLE tasks ADD COLUMN deleted_at TEXT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_user_deleted_at ON tasks (user_id, deleted_at);
```

`deleted_at` holds the ISO timestamp (same format as other columns) when trashed, NULL when active. The index supports the trash query and keeps the active-list predicate cheap. Idempotency: `ALTER TABLE ADD COLUMN` is not `IF NOT EXISTS`-able, so `up(db)` must check `PRAGMA table_info(tasks)` before altering — required because the runner documents each `up` as idempotent.

**Read-path changes (src/tasks/repo.js):**

- `_whereClause`: base condition becomes `['user_id = ?', 'deleted_at IS NULL']` — every existing `list()`/`count()` read excludes trashed rows automatically; `total` counts active tasks only.
- `getById`: append `AND deleted_at IS NULL` — so GET/PATCH/restore-visibility of a trashed task reads as **404**, preserving the no-existence-leak semantics for the normal task API.
- `delete()` becomes soft: `UPDATE tasks SET deleted_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL`; returns `changes > 0` (so deleting an already-trashed task is 404, same as foreign).
- New repo functions: `listTrash(userId, { limit, offset })` (sorted `deleted_at DESC, id DESC`, trashed only), `restore(userId, id)` (`UPDATE ... SET deleted_at = NULL WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`, re-fetch via trash-visible get), `purge(userId, id)` (hard `DELETE ... WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`), `purgeExpired(beforeIso)` (`DELETE FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at < ?`).

**Routes (src/routes/tasks.js):**

- `GET /api/tasks/trash` — behind `requireAuth`; `{ tasks, total }` with the same `limit/offset` semantics. Registered as a static segment; find-my-way prefers it over `/api/tasks/:id`, and `:id` is numeric-only (`parseId`), so there is no ambiguity.
- `POST /api/tasks/:id/restore` — 204 on success; **404** when the task is foreign, missing, or not trashed (single generic message `'task not found'`).
- `DELETE /api/tasks/:id/permanent` — 204 on success; same 404 rule. FK cascades remove any `task_tags` rows (ADR-011).
- `DELETE /api/tasks/:id` keeps its current shape and 204/404 semantics; it now soft-deletes.

**Purge policy: automatic, lazy, 30-day TTL.** Before serving `GET /api/tasks/trash`, synchronously run `purgeExpired(now - 30d)`. better-sqlite3 makes this a cheap indexed statement; no timer, no test flake, and the trash endpoint is the only moment the retention matters. Constant `TRASH_RETENTION_DAYS = 30` defined in the routes module. Hard delete from the UI remains available immediately via the permanent route.

**Frontend:** Delete keeps the confirm dialog; after a successful DELETE, show a single reusable undo toast ("Task deleted — Undo", ~5 s, auto-dismiss) with a button calling the restore route, plus "Show trash" link switching the list to trash mode. Trash view rows offer **Restore** and **Delete forever** (second confirm). All DOM via `textContent` (no innerHTML), toast is a hidden `<div>` toggled with `hidden` — CSP-clean. Undo is best-effort: after the toast expires or the page reloads, the task stays in trash (retriable there).

**Isolation implications:** unchanged invariant. Trash/restore/purge are user-scoped at the repo layer; cross-user ids 404. Soft-deleted tasks are invisible to the active API (404), so no new enumeration surface.

**Alternatives considered:**

- *Separate `deleted_tasks` table:* rejected — duplicating the schema forces two-table restores and complicates every FK; a nullable column keeps one source of truth.
- *Timer-based purge (setInterval, like session GC):* rejected — adds lifecycle and test-timing concerns for zero benefit when a lazy sweep at read time gives the same guarantee.
- *`purge_after` explicit column:* rejected — retention is a constant, not per-row data; the derived cutoff keeps the schema minimal.

---

## ADR-010 — m8.3 Change password (keep current session, revoke others via JSON scan) and account deletion (hard delete with session cleanup)

**Status:** accepted
**Date:** 2026-12-30

**Context**
docs/security.md lists "no password change", "no account deletion", and "no logout everywhere / session revocation" as limitations. Sessions are opaque rows in `sessions (sid, data, expires)` where `data` is JSON containing `userId` (set in src/routes/auth.js). The session store (src/sessionStore.js) has no user index.

**Decision**

**Change password — `POST /api/auth/change-password`** (src/routes/auth.js, behind `requireAuth`, rate limit `max: 10, timeWindow: '1 minute'`):

- Body (zod): `{ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(8).max(128) }`.
- Flow: load the caller's row **with** the hash (new repo helper `users.findWithHashById(id)`); `argon2.verify(currentPassword, row.password_hash)`; mismatch → **401 `{ error: 'invalid credentials' }`** (same shape as login failure). On success `argon2.hash(newPassword)` and `users.updatePasswordHash(id, hash)`.
- **Session policy: keep the current session authenticated; revoke every other session for the user.** The user is already authenticated, so forcing immediate re-login adds friction without security value; stolen-session persistence is the real threat revocation addresses.

**Revocation mechanism (no schema change):** add a method to the store returned by `createSessionStore` (src/sessionStore.js), e.g.:

```sql
DELETE FROM sessions
 WHERE sid != ?
   AND json_extract(data, '$.userId') = ?
   AND expires > ?   -- skip already-expired rows; gc handles those
```

(`json_extract` is available: SQLite JSON1 is compiled in by default in better-sqlite3.) The full-table scan is acceptable: the sessions table is small and the operation is rare. Expose it as `sessionStore.destroyAllForUserExcept(currentSid, userId)`; the route obtains the current sid from `request.session.id` (via the @fastify/session request session). This also closes the "no logout everywhere" limitation for the most important trigger (credential change).

**Account deletion — `DELETE /api/account`** (src/routes/auth.js, behind `requireAuth`, rate limit `max: 5, timeWindow: '1 minute'`):

- Body (zod): `{ password: z.string().min(1).max(128) }`. Verify with the same 401-on-mismatch rule as change-password.
- **Ordering (the isolation-critical part):**
  1. Verify password.
  2. `users.delete(userId)` — the existing `ON DELETE CASCADE` from `users` removes tasks (and, per ADR-011, `tags`/`task_tags`) in one FK cascade.
  3. Destroy session rows: current session via `request.session.destroy()`, then `destroyAllForUserExcept`-style sweep for any stragglers (best-effort; after step 2 no session can authenticate anyway).
  4. `reply.clearCookie('sessionId')` and return 204.
- **Why the ordering is safe even in the worst case:** `requireAuth` (src/server.js) loads the user row on *every* authenticated request and returns 401 when it is missing. A deleted user's still-live cookie can therefore never authenticate a subsequent request, regardless of session-row cleanup timing. Session cleanup is hygiene, not the security boundary — but we still do it so nothing dangles.

**Helper placement:** `users.js` gains `findWithHashById(id)`, `updatePasswordHash(id, hash)`, `delete(id)` (returns `changes > 0`); `toPublicUser` is unchanged (hash never selectable). Session revocation lives in `sessionStore.js` (it owns the table and its statements).

**Frontend:** a settings/account section in the task view: a change-password form (three password fields; on success keep the session and announce), and a danger zone with a password-confirmation dialog (`<dialog>` like the edit dialog; on 204 → clear state, `showView('auth')`, announce "Account deleted"). 401 renders "Invalid credentials" inline.

**Alternatives considered:**

- *Revoke ALL sessions including current on password change:* rejected — unnecessary re-login for the common self-service case; the current session is provably password-authenticated.
- *Add `user_id` column to `sessions` via migration for indexed revocation:* rejected for now — the `json_extract` scan is O(sessions) but rare-path and small-N; a migration adds store-contract complexity. Revisit if the sessions table grows large (recorded below).
- *Soft-deactivate accounts (`deleted_at` on users):* rejected — no product need for reversible account deletion, and a soft-delete flag would have to be checked in every query path (login, requireAuth, register uniqueness) — more isolation surface for zero value.
- *Anonymous/audit-preserving deletion:* out of scope (no audit log per docs/security.md).

**Isolation implications:** deletion cascades only within the user's own rows; other users' data untouched. The 401-on-missing-user guard in `requireAuth` makes stale cookies inert immediately.

---

## ADR-011 — m8.4 Tags: user-scoped `tags` + `task_tags` (migration 4), AND semantics, name-based filter, tags in task payloads

**Status:** accepted
**Date:** 2026-12-30

**Context**
No tagging exists. Requirements: user-scoped tag names, attach/detach on tasks, list filtering by tag, without breaking isolation or the 404 semantics. Soft delete (ADR-009) must not destroy tag links on trash.

**Decision**

**Schema — migration id 4** (append after migration 3; `up` idempotent per runner contract):

```sql
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS task_tags (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tag_id  INTEGER NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
  PRIMARY KEY (task_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_tags_user ON tags (user_id);
CREATE INDEX IF NOT EXISTS idx_task_tags_tag ON task_tags (tag_id);
```

- `COLLATE NOCASE` + `UNIQUE(user_id, name)`: names dedupe case-insensitively per user ("Bug" == "bug"); store the name as entered.
- `task_tags` carries no `user_id`: ownership is enforced by construction (both sides are user-owned and validated at link time); every read joins through the user-scoped `tags`/`tasks` anyway. Hard task delete (permanent purge, ADR-009) and account delete (ADR-010) cascade tags off; **soft delete (trash) keeps links** so restore brings tags back.

**Repository:** new `src/tags/repo.js` (`createTagRepo(db)`), wired in server.js alongside `tasks`. Orphan policy: tags are kept when unused (cheap; avoids surprise deletion of a name the user may re-add); the rename/unique constraint prevents clutter.

**Routes (new file src/routes/tags.js, all behind `requireAuth`):**

- `GET /api/tags` → `{ tags: [{ id, name, created_at }] }`, ordered by `name COLLATE NOCASE ASC`. Optional `?counts=true` adds `task_count` via a left-joined aggregate on non-deleted tasks (used by the filter UI; keep simple — can be omitted in v1).
- `POST /api/tags` `{ name }` (zod: trimmed, min 1, max 50) → 201 `{ tag }`; on duplicate (case-insensitive) return the **existing** tag with **200** (idempotent create — friendlier chip UX than 409).
- `PATCH /api/tags/:id` `{ name }` → rename; 409 `{ error: 'tag name already in use' }` on collision; 404 when not owned.
- `DELETE /api/tags/:id` → 204; unlink via cascade; 404 when not owned (same as everywhere: foreign == not found).

**Task↔tag linking — extend `PATCH /api/tasks/:id`:** add optional `tags: z.array(z.coerce.number().int().positive()).max(20).optional()` with **full-replace semantics**: within one better-sqlite3 transaction, delete the task's `task_tags` rows and re-insert for the given ids. **Ownership validation:** before linking, every id must exist *and* belong to the caller (`SELECT id FROM tags WHERE id IN (...) AND user_id = ?`); any missing/foreign id → **400 `{ error: 'one or more tags not found' }`** — deliberately generic (does not distinguish foreign from nonexistent, matching the no-leak posture). Replace-not-delta keeps the client stateless and the operation atomic.

**List filtering — `tags` query param on `GET /api/tasks`:** comma-separated **tag names** (max ~5 names, each ≤ 50 chars), **AND semantics** (task must carry all listed tags). AND is recommended over OR: it is predictable, matches how users combine facets, and OR degrades confusingly when a single tag is selected alongside others. Implemented in `_whereClause` as one parameterized EXISTS per name (never string interpolation):

```sql
AND EXISTS (
  SELECT 1 FROM task_tags tt JOIN tags t ON t.id = tt.tag_id
  WHERE tt.task_id = tasks.id AND t.user_id = ? AND t.name = ?
)
```

(the `t.user_id = ?` predicate makes a foreign-name collision impossible even before join order is considered.) `count()` shares the same `_whereClause`, so `total` stays consistent.

**Task payloads include tags:** after fetching a list page, one batched query loads tags for the returned ids and merges a `tags: [{id, name}]` array onto each task object:

```sql
SELECT tt.task_id, t.id, t.name FROM task_tags tt
  JOIN tags t ON t.id = tt.tag_id
 WHERE tt.task_id IN (?, ?, ...)  -- bound ids from the page, plus user scoping via tags.user_id
```

No N+1; no join-driven row duplication in the main list query.

**Frontend:** chip input in the create form and edit dialog — text field where Enter/comma commits a chip, Backspace on empty removes the last, chips rendered as removable `<span>`s (textContent only); datalist or fetched `/api/tags` provides autocomplete suggestions. Task items show tag chips (read-only in list view). Filter UI: a row of toggle chips (or multi-select) built from `GET /api/tags`; selected tags join the `tags=` param. All state changes reset pagination offset (ADR-008).

**Isolation implications:** every statement is user-scoped (tags by `user_id`, links validated against the caller's tags, EXISTS re-checks `t.user_id`). Foreign tag ids yield a generic 400 — no existence leak.

**Alternatives considered:**

- *Join table with `user_id` on `task_tags`:* redundant denormalization; rejected.
- *Freeform tag names on tasks (no tags table):* rejected — no dedupe, no rename, weak filtering.
- *OR semantics:* see above; rejected for predictability.
- *Id-based `tags=` filter:* rejected — names are more bookmarkable and the NOCASE collision risk is already handled by the unique constraint; ids would force an extra resolve step in the UI.
- *Delta link/unlink endpoints:* rejected — more routes, non-atomic multi-step client flows; full-replace PATCH matches the project's small-API style.

---

## ADR-012 — m8.5 Export: buffered CSV/JSON at `GET /api/tasks/export`, active tasks only, RFC 4180 + formula-injection escaping

**Status:** accepted
**Date:** 2026-12-30

**Context**
Users need to export their tasks. The app is single-process SQLite with synchronous queries; the 64 KiB `bodyLimit` in server.js governs *request* bodies and is irrelevant to responses. Scale is a personal task list (hundreds–low thousands of rows per user).

**Decision**

**Endpoint:** `GET /api/tasks/export?format=csv|json` (zod: `format` enum, default `csv`), behind `requireAuth`, default rate limit. Accepts the same **filter** params as the list endpoint (`status`, `priority`, `search`, `includeDone`, plus tag filter from ADR-011) and `sort`/`order`, but **ignores `limit`/`offset`** — export is "everything matching". Implemented as a repo method `exportList(userId, filters)` that reuses `_whereClause` + sort logic without pagination (soft-deleted rows excluded automatically per ADR-009 — **export is active tasks only**; trash is not exportable).

**Buffered, not streamed.** The row set is materialized with the existing synchronous iteration and serialized in memory. Rationale: correctness of error handling beats marginal memory savings here — once a streaming response has flushed headers, a mid-serialization failure cannot produce a clean 500/`{ error }` JSON, whereas buffering serializes fully before any bytes go out. Per-user row counts at this app's scale make buffering trivially bounded. Revisit trigger (recorded): if a single user's task count routinely exceeds ~50k rows, switch to a `Readable` built on `db.iterate()` with pre-serialized escaping.

**Response headers:**

- CSV: `Content-Type: text/csv; charset=utf-8`; JSON: `application/json; charset=utf-8`.
- `Content-Disposition: attachment; filename="tasks-YYYY-MM-DD.csv"` (or `.json`) — date is server-generated; **no user-controlled content in the filename**, so no header-injection surface.
- Body shape: CSV with a header row and CRLF line endings (RFC 4180). JSON is `{ tasks: [...] }` with the same payload shape as the list endpoint (including `tags` arrays from ADR-011; CSV gets a `tags` column with semicolon-joined names).

**CSV serialization rules (src/routes/export.js or a small `src/tasks/csv.js` helper):**

- Columns, fixed order: `id, title, description, status, priority, due_at, created_at, updated_at, tags`.
- **Always quote every field** and escape internal `"` as `""` — always-quoting is unambiguously RFC 4180-valid and removes quoting-edge-case bugs (newlines/commas inside descriptions are handled by the same rule).
- **Formula-injection escaping:** if a field's first character is one of `=`, `+`, `-`, `@`, `\t`, `\r`, prefix it with a single quote `'` (OWASP CSV-injection mitigation). CSV output only — JSON is inert. Trade-off acknowledged: a title legitimately starting with `-` gets a cosmetic `'` prefix in CSV; standard practice, accepted.
- `null` due_at serializes as empty string.

**Frontend:** two `<a download>`-friendly buttons ("Export CSV", "Export JSON") in the user bar whose `href` is built from the *current* view filters (so export-wut-what-you-see). Plain anchor navigation sends the session cookie same-origin automatically — no fetch/blob handling, no CSP impact.

**Isolation implications:** the export reuses the user-scoped `_whereClause`; no cross-user surface. Export data contains only the caller's rows.

**Alternatives considered:**

- *Streaming CSV via `Readable.from(db.iterate())`:* rejected for now (error-shape correctness; see above) but documented as the scaling path.
- *Streaming JSON:* rejected — `JSON.stringify` of the array is simpler and the payloads are small.
- *POST-based export with a job:* rejected — massively overkill for synchronous SQLite at this scale.
- *Minimal quoting (only when needed):* rejected — always-quote is simpler to reason about and test, and equally valid.
- *Including trashed tasks behind a flag:* rejected for P1 scope — "export active only" matches the user's mental model of the list; flag can be added later without API break (`includeDeleted=true`).

---

## ADR-013 — Consolidate account controls behind a header "Account" dialog

**Status:** accepted
**Date:** 2026-12-30

**Context**
Account controls were split across two locations with no labelled account
surface: Export CSV/JSON and Log out sat in the sticky header user bar
(`public/index.html:16-23`), while the always-expanded change-password form
and the delete-account danger zone were at the bottom of the task view
(`public/index.html:163-190`). The reveal hierarchy was inverted — the
low-frequency sensitive password form was permanently visible while the
destructive action was hidden behind a dialog — and on mobile the password
form was the last element of the longest scroll, so it was effectively
undiscoverable. Established patterns (GitHub Settings + Danger Zone, Google
Account sections, Stripe dashboard) converge account actions into one grouped
settings surface. Follows from the UX placement review
(`.ai/reviews/2026-12-30-ux-review.md`) and the placement design research of
2026-12-30.

**Decision**
Frontend-only change (`public/`); no backend, route, or API changes.

1. **Header entry point:** add a single "Account" button to the sticky header
   user bar (final header: name · Account · Log out). Move the two export
   anchors out of the header into the dialog; element ids are unchanged, so
   the `syncExportLinks` logic is untouched.
2. **Grouped dialog:** a new native `<dialog>` `#account-dialog` groups
   account actions in frequency/risk order: **Security** (the
   change-password form, collapsed by default behind a disclosure button
   using `hidden` + `aria-expanded`), **Data** (Export CSV/JSON), and a
   **Danger zone** (delete account, reusing the existing `.danger-zone`
   styling, which opens the existing `#delete-account-dialog`).
3. **In-place replacement:** the inline change-password form at the bottom of
   the task view is replaced by a compact "Account" entry card (heading + two
   buttons opening the same dialogs), preserving the AT landmark and
   scroll-based discoverability.
4. **Prerequisite fix landed with it:** `.user-bar[hidden] { display: none; }`
   — UX review finding 1: the author's `display: flex` on `.user-bar`
   overrode the `hidden` attribute, leaking header controls onto the auth
   screen.

**Rationale**
- Fixes discoverability, grouping, and mobile placement in one change.
- Reuses existing patterns: native `<dialog>`, `hidden` toggling with
  `aria-expanded`, `.form-error`/`.form-success`, `.danger-zone`, and the
  ≤600px bottom-sheet styling.
- Collapsed-by-default matches the app's convention of hiding rare actions
  behind an affordance; danger-zone-last ordering matches established
  convention.

**Alternatives considered**

- *Collapse the password form in place with `<details>`:* rejected — keeps
  controls split across two locations and still buried at the end of the
  mobile scroll.
- *Dedicated third Account/Settings view:* rejected — overkill for three
  actions; noted as the escalation path if settings grow (sessions, profile,
  notifications).
- *Per-action header buttons:* rejected — more header clutter, and grouping
  is still absent.

**Consequences**
- Header decluttered to name · Account · Log out; password fields are no
  longer permanent page noise.
- Export anchors move in the DOM but keep their ids, so href syncing
  (`syncExportLinks`) is unaffected.
- Stacked-dialog focus return (account dialog → delete-account dialog) and
  mobile bottom-sheet behavior need browser verification.
- ADR-010's frontend description (inline settings section) is superseded by
  this placement; the endpoints and session/deletion semantics are unchanged.

**Amendment (2026-12-31):** The compact bottom "Account" entry card from
decision point 3 was removed as leftover; the header "Account" button is the
sole entry point to `#account-dialog`, which now holds all account controls.

---

## ADR-014 — UX review remediation: shared error banner, confirm-dialog reuse, ARIA downgrade

**Status:** accepted
**Date:** 2026-12-31

**Context**
The 2026-12-30 UX review (`.ai/reviews/2026-12-30-ux-review.md`) left
findings 2–18 open after finding 1 landed with the account-controls work.
Three of them required a pattern decision rather than a local fix:

- Mutation failures (finding 2) were announced only to the visually-hidden
  live region, so sighted users saw silent no-ops.
- Task delete and permanent delete used native `confirm()` while account
  deletion already used a styled `<dialog>` (finding 10) — inconsistent and
  unstyled.
- The auth "tabs" declared `role="tablist"/"tab"` without the supporting
  tabpanel/roving-tabindex machinery (finding 7) — misdeclared ARIA.

**Decision**
Frontend-only change (`public/`); no backend, route, or API changes.

1. **Shared visible error toast (finding 2):** a single reusable
   `#error-toast` (same fixed-bottom shell as `.undo-toast`, danger styling)
   shown via `showErrorToast()` alongside `announce()` for every mutation
   failure (status change, restore, permanent delete, undo-restore failure,
   tag cap). Auto-dismisses after 6 s with a dismiss (×) button; hidden when
   dropping to the auth view and on a fresh sign-in attempt. Chosen over
   styling `#list-status` because the failure can happen from any view and
   must not be overwritten by the list reload that follows.
2. **Confirm-dialog reuse (finding 10):** one Promise-based
   `#confirm-dialog` (title, message, Cancel/Confirm; confirm styled
   `.btn-danger`) replaces native `confirm()` for the irreversible
   **permanent delete**. The **soft delete** skips confirmation entirely and
   goes straight to delete + undo toast — the review's own suggestion, since
   the action is undoable (ADR-009). One dialog, two consistent patterns.
3. **ARIA downgrade (finding 7):** the auth tabs become two plain toggle
   buttons with `aria-pressed` (the "segmented control" the visual already
   suggests). Implementing the full ARIA tabs pattern (tabpanels, roving
   `tabindex`, arrow keys) was rejected as disproportionate for a two-mode
   switch with no panels of note.

Also covered (no separate decision needed): session-expiry banner
`#auth-banner` + both views hidden until `boot()` resolves (finding 6);
`selectedTagNames` cleared on session boundaries and pruned against
`allTags` (finding 3); focus restore across re-renders by `data-id` +
aria-label (finding 4); in-flight guards on submits and Load more
(finding 5); `.empty-state` card with distinct copy (finding 8);
`--accent-strong` for selected/pressed text states (finding 9); undo-toast
hover/focus pause + dismiss (finding 11); minute-precision due chips with
`.due-chip-overdue` (finding 12); proper pluralization (finding 13);
export anchors aria-disabled in trash mode since export is
active-tasks-only (finding 14, per ADR-012 — chosen over re-syncing hrefs
the anchors can never legitimately use in trash); 20-tag-cap announcement +
`role="group"` on the tag filter row (finding 15); client-side auth
validation with focus-to-invalid (finding 16); `renderTasks` branch
simplification (finding 18).

**Rationale**
- Reuses existing patterns (`.form-error` styling, `.undo-toast` shell,
  native `<dialog>`, `hidden` toggling) — no new dependencies, no build
  step, stays CSP-clean (textContent/DOM APIs only).
- Export-disabled-in-trash avoids stale-href bugs at the root rather than
  patching them per load path.
- **Finding 17 (orphan tags on failed save):** the create→link and
  edit→PATCH flows resolve/create tags *before* the task mutation, so a
  failed save can orphan newly created tags. Accepted tradeoff — tag
  creation is idempotent and cheap, orphans are invisible to task queries,
  and reordering (PATCH first, then tags) would complicate the full-replace
  semantics of ADR-011. Documented here and in code comments.

**Consequences**
- Two new fixed-position toasts share styling; both are dismissible and
  time-bounded, so they cannot permanently obscure the UI.
- The confirm dialog is modal and Promise-based; Cancel, Escape, and
  backdrop cancel all resolve false.
- Auth tab buttons lose the (never-functional) tab metaphor; CSS selectors
  moved from `[role="tab"]` to plain `button` with `[aria-pressed]`.
- `overflow-x: hidden` on body (finding 18) kept as-is.

---

