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

### m7-review-fixes — ✅ done

Remediation of the 2026-12-30 security + code review
(`.ai/reviews/2026-12-30-security-code-review.md`; findings S1–S6, C1–C6).
No critical/high findings; tasks below are dependency-ordered per the
review's suggested fix order.

#### m7.1 — ✅ done — Session store expiry + shutdown wiring (S1, C3)

**Scope**
- `src/sessionStore.js`: treat `expires <= Date.now()` as missing in `get()`.
- `src/server.js` / `src/index.js`: keep the store reference and wire
  `store.close()` into app shutdown via `app.addHook('onClose', ...)`.
- Tests: expired-session rejection; app close clears the session-store timer.

**Dependencies:** none.

**Acceptance criteria**
- Expired sessions are never returned by `get()`; valid sessions unaffected.
- `app.close()` stops the GC interval; no timer fires after `db.close()`.

**Verification**
- `npm test`; targeted check that no interval remains after server close.

#### m7.2 — ✅ done — Config hardening (S2, C6a)

**Scope**
- `src/config.js`: denylist known placeholder secrets (including the
  `.env.example` value) in production; enforce min length 32 on
  `SESSION_SECRET`; parse `PORT` with the existing `positiveInt` helper.
- Tests: placeholder-secret rejection in production; malformed `PORT` fails
  fast instead of `NaN`.

**Dependencies:** none.

**Acceptance criteria**
- Production boot refuses the `.env.example` placeholder and any secret
  shorter than 32 chars; `PORT=abc` errors at startup.

**Verification**
- `npm test` with the new config tests.

#### m7.3 — ✅ done — Frontend request sequencing (C1)

**Scope**
- `public/app.js`: generation counter or `AbortController` in `loadTasks` so
  only the latest response renders; decide and document `includeDone`
  semantics for the 'All' filter (align with server default or send it
  explicitly).

**Dependencies:** none.

**Acceptance criteria**
- Out-of-order responses can no longer render a stale page; 'All' filter
  semantics are explicit and commented.

**Verification**
- `npm test` (regression); manual browser walkthrough of search + status
  changes.

#### m7.4 — ✅ done — Server hardening: body limit + static rate-limit behavior (S5, C4)

**Scope**
- `src/server.js`: set an explicit `bodyLimit` (e.g. 64 KiB), optionally
  stricter on `/api/auth/*`; exclude static routes from the rate-limit hook or
  correct the comment to match actual behavior.
- Tests: oversized body rejected; static-route rate-limit behavior asserted
  (not just `/health` exemption).

**Dependencies:** none.

**Acceptance criteria**
- Bodies above the limit are rejected; the static-route quota behavior matches
  its comment and is covered by a test.

**Verification**
- `npm test` with the new hardening tests.

#### m7.5 — ✅ done — Cleanup pass (C2, C5, C6b–C6d)

**Scope**
- `src/users.js`: explicit projection `{id, email, name, created_at}` in
  `toPublicUser`; remove the dead `app.toPublicUser` decorator in
  `src/server.js`.
- `src/routes/tasks.js`: 400 on empty PATCH body (or amend the comment).
- `src/routes/auth.js`: `err.code === 'SQLITE_CONSTRAINT_UNIQUE'` instead of
  message sniffing.
- `src/db.js`: `db.pragma('busy_timeout = 5000')`.
- `package.json`: remove the unused `supertest` devDependency.
- Tests: empty PATCH → 400; duplicate-registration path still returns 409 via
  the code check.

**Dependencies:** m7.1–m7.4 (single cleanup pass, kept last per review order).

**Acceptance criteria**
- No rest-spread user projection; no unused dependencies; error paths keyed on
  `err.code`; `updated_at`/status contract for empty PATCH is intentional and
  tested.

**Verification**
- `npm test` from a clean install (`npm ci`) after removing `supertest`.

#### m7.6 — ✅ done — Policy/documentation decisions (S3, S4, S6)

**Scope**
- Document the CSRF trust assumptions (Host/X-Forwarded-Proto handling under
  proxy/DNS-rebinding; whether to adopt an allowlist or `trustProxy`).
- Document the registration email-enumeration trade-off (accept vs. generic
  response).
- Document the secure-cookie vs `0.0.0.0` bind policy (optionally refuse
  non-loopback bind with `secure:false` without opt-in).
- Capture outcomes as ADR entries in `.ai/decisions.md` and/or expand the
  known-limitations section of `docs/security.md`. No code required.

**Dependencies:** none (documentation-only; may run in parallel with
m7.1–m7.5).

**Acceptance criteria**
- Each of S3, S4, S6 has a recorded decision (accept-and-document or a
  follow-up code task) in `.ai/decisions.md` or `docs/security.md`.

**Verification**
- Docs review pass against `src/security.js`, `src/config.js`, and
  `src/routes/auth.js`.

### m8-p1-enhancements — ✅ done

P1 feature batch from the approved researched roadmap (2026-12-30). Focus:
unlock value already present in the backend (sort/filter/pagination) and
close the candid known-limitations in `docs/security.md`. Constraints apply:
standalone (no external services), no build step, no frontend framework,
append-only migrations, per-user isolation.

#### m8.1 — ✅ done — UI sort/filter/pagination

**Scope**
- `public/app.js` + `public/index.html`: expose the sort/order, priority
  filter, and limit/offset pagination that `GET /api/tasks` already supports
  (app.js currently hardcodes `sort=created_at&order=desc` and never sends
  `priority`/pagination params). No backend change. Effort: S.

**Dependencies:** none (backend support exists since m3/m4).

**Acceptance criteria**
- UI controls for sort field/order, priority filter, and paging (limit/
  offset) drive the API call; existing search/status filters keep working.
- Only the latest response renders (m7.3 sequencing still holds).

**Verification**
- `npm test` (regression); manual browser walkthrough changing sort,
  priority, and pages.

**Delivered (2026-12-30)**
- Sort selects (created_at/due_at/priority × asc/desc, default created_at
  desc) and a priority filter driving `GET /api/tasks` (ADR-008); empty
  priority filter sends no param.
- Load-more pagination at fixed `limit=50` with `offset += 50` append;
  button visible while loaded < total; every view-state change resets the
  offset and bumps the `loadGeneration` stale-response guard.
- View prefs `{status, priority, sort, order}` persisted under
  `tasklist.view.v1` (enum-validated on read; search/offset never
  persisted); aria-labels + live-region announcements for results.

#### m8.2 — ✅ done — Soft delete + trash + undo

**Scope**
- `src/schema.js`: append migration adding `deleted_at` column + index on
  `tasks`.
- `src/tasks/repo.js`: soft-delete on delete; **all read paths must exclude
  soft-deleted rows** (`_whereClause`, `list`, `count`, `getById`, `update`,
  `delete`).
- Restore route + purge route (hard delete of a trashed task).
- Frontend: "Undo" toast after delete and a trash view. Effort: M.

**Dependencies:** none new (follows m7).

**Acceptance criteria**
- Deleted tasks disappear from all list/get/count/update/delete paths until
  restored; purge is irreversible and ownership-checked (404 for other
  users' tasks).
- Undo toast restores within the session without a page reload.

**Verification**
- `npm test`: soft-delete isolation tests (soft-deleted rows invisible to
  every read path), restore, purge, cross-user 404; manual browser
  walkthrough of delete → undo → trash → purge.

**Delivered (2026-12-30)**
- Migration 3 (ADR-009): `tasks.deleted_at` + `(user_id, deleted_at)`
  index; `_whereClause` base is now `user_id=? AND deleted_at IS NULL` so
  list/count/get/patch all exclude trashed rows (404-not-403 preserved).
- `DELETE /api/tasks/:id` soft-deletes (same 204/404 surface); new
  `GET /api/tasks/trash`, `POST /api/tasks/:id/restore` (204),
  `DELETE /api/tasks/:id/permanent` (204); lazy 30-day TTL sweep runs
  before each trash read (`purgeExpired`).
- Frontend: ~5s CSP-clean undo toast after delete (restore on click) and
  a trash view with Restore and confirm-guarded Delete-forever.
- Tests: `tests/softdelete.test.js` (15 tests incl. cross-user 404s,
  state-transition 404s, TTL expiry, restart persistence).

#### m8.3 — ✅ done — Change password + account deletion

**Scope**
- `POST /api/auth/change-password`: verify current password, re-hash with
  argon2, revoke other sessions via `sessionStore`.
- `DELETE /api/auth/account`: password confirmation, cascade delete to tasks
  and sessions.
- Update the known-limitations section of `docs/security.md`.
- Effort: M. **Out of scope:** password reset via email (violates the
  standalone constraint).

**Dependencies:** none new (follows m7).

**Acceptance criteria**
- Change password rejects a wrong current password; after success, other
  sessions are invalidated and the current session survives.
- Account deletion requires the correct password and removes all tasks and
  sessions in one transaction.

**Verification**
- `npm test`: auth tests for change-password (wrong current, success,
  session revocation) and account deletion (confirmation, cascade); docs
  review pass on `docs/security.md`.

**Delivered (2026-12-30)**
- `POST /api/auth/change-password` (ADR-010): zod-validated, verifies the
  current password (401 `invalid credentials` on mismatch), re-hashes with
  argon2, and revokes all other sessions for the user via a nonce-stamped
  sweep; the current session survives. 10/min rate limit.
- `DELETE /api/account`: password confirmation, then FK-cascade user
  deletion (tasks, tags, sessions) + straggler session sweep + cookie
  clear → 204. 5/min rate limit.
- Frontend: Account section (change-password form + danger-zone deletion
  dialog with password confirmation).
- Tests: `tests/account.test.js` (12 tests incl. revocation semantics and
  cascade isolation); `docs/security.md` limitations updated.

#### m8.4 — ✅ done — Tags with filtering

**Scope**
- `src/schema.js`: append migration adding `tags` + `task_tags` tables.
- User-scoped tag CRUD routes; `tags=` filter on `GET /api/tasks` implemented
  as a parameterized EXISTS subquery; frontend chip input + tag filter.
- Tag ids on assignment must be ownership-validated (a user can only attach
  their own tags). Effort: M.

**Dependencies:** none new (follows m7).

**Acceptance criteria**
- Tag CRUD is user-scoped; assigning another user's tag id is rejected.
- `tags=` filter returns only matching tasks and is injection-safe
  (parameterized); tag deletion detaches cleanly from tasks.

**Verification**
- `npm test`: tag CRUD isolation, cross-user tag-assignment rejection,
  filter correctness; manual browser walkthrough of chip input + filtering.

**Delivered (2026-12-30)**
- Migration 4 (ADR-011): user-scoped `tags` (`UNIQUE(user_id, name)`
  COLLATE NOCASE) + `task_tags` composite PK with cascade deletes.
- Tag CRUD (`src/routes/tags.js` + `src/tags/repo.js`): case-insensitive
  dedupe (duplicate → existing tag 200), rename with 409 collision, 404
  for foreign/missing ids.
- `GET /api/tasks?tags=a,b`: ≤5 names, AND semantics, one parameterized
  case-insensitive EXISTS per name sharing `_whereClause` (so `total`
  stays consistent); batched tag merge on task payloads (no N+1).
- `PATCH /api/tasks/:id` `tags` full-replace (≤20 ids) with generic 400
  for foreign/missing ids; trash keeps tag links, restore brings them
  back, purge/account-delete cascade.
- Frontend: chip inputs (create form + edit dialog) with datalist
  autocomplete from `/api/tags`, read-only chips on task items,
  toggle-chip filter row; `?counts=true` deferred per ADR-011.
- Tests: `tests/tags.test.js` (24 tests incl. NOCASE isolation,
  injection-safe names, lifecycle interactions, restart persistence).

#### m8.5 — ✅ done — CSV/JSON export

**Scope**
- `GET /api/tasks/export?format=csv|json` streaming the caller's own tasks;
  `Content-Disposition: attachment` header.
- RFC 4180 quoting; CSV formula-injection escaping for cells starting with
  `=`, `+`, `-`, `@`.
- Frontend Export button. Export only — import is deferred. Effort: S.

**Dependencies:** none new (follows m7).

**Acceptance criteria**
- Export contains only the caller's tasks; format validated (unknown format
  → 400); CSV output round-trips fields containing commas/quotes/newlines
  and neutralizes formula-leading cells.

**Verification**
- `npm test`: export isolation, format validation, RFC 4180 quoting and
  formula-escaping unit tests; manual download check in the browser.

**Delivered (2026-12-30)**
- `GET /api/tasks/export?format=csv|json` (ADR-012): buffered, behind
  `requireAuth`; accepts the list filters + sort/order, ignores
  limit/offset; unknown format → 400; active tasks only (trash excluded).
- `src/tasks/csv.js`: fixed columns, CRLF, always-quote RFC 4180 with
  `""` escaping, formula-injection `'` prefix for `=` `+` `-` `@` TAB CR,
  empty cell for null `due_at`, semicolon-joined tags; JSON envelope
  `{ tasks: [...] }` with tag arrays.
- `Content-Disposition: attachment; filename="tasks-YYYY-MM-DD.<ext>"`
  (server date only); content types `text/csv` / `application/json`, both
  `charset=utf-8`.
- Frontend: Export CSV / Export JSON anchors in the user bar whose hrefs
  track the current view filters ("export what you see").
- Tests: `tests/export.test.js` (16 tests incl. isolation, RFC 4180
  round-trip, injection prefixes, header/filename assertions).

### ux-review-fixes — ✅ done

Remediation of the remaining valid findings from the 2026-12-30 UX review
(`.ai/reviews/2026-12-30-ux-review.md`; findings 2–18, finding 1 landed
earlier with the account-controls work / ADR-013). Frontend-only
(`public/`), CSP-clean vanilla JS, no backend or test changes.

**Findings addressed**
- **2** shared visible error toast (`#error-toast`) for mutation failures,
  alongside `announce()`.
- **3** `selectedTagNames` cleared on logout/account-delete/auth submit;
  pruned against `allTags` in `renderTagFilterChips()`.
- **4** focus captured by task `data-id` + aria-label before re-render and
  restored after mutation-triggered reloads (graceful fallback).
- **5** in-flight guards: Add task / Edit save / Change password / Delete
  account buttons disabled with pending text; Load more gets
  disabled/"Loading…" state.
- **6** `#auth-banner` session-expiry banner on the auth view; both views
  start `hidden` so `boot()` never flashes the login form.
- **7** auth tabs downgraded from misdeclared `role=tablist/tab` to toggle
  buttons with `aria-pressed` (ADR-014).
- **8** `.empty-state` card wired for a brand-new empty account with
  distinct copy vs. the filtered-empty message.
- **9** selected auth tab / pressed filter chip text uses
  `--accent-strong` (AA on light; dark mode unchanged).
- **10** native `confirm()` replaced: reusable `#confirm-dialog` for the
  irreversible permanent delete; soft delete goes straight to the undo
  toast (ADR-014).
- **11** undo toast pauses its dismiss timer on hover/focus and gains a
  dismiss (×) button.
- **12** due-date chips at minute precision with a `.due-chip-overdue`
  danger treatment when overdue and not done.
- **13** proper pluralization ("1 task"/"N tasks", "Showing X of Y").
- **14** export anchors aria-disabled and href-less in trash mode
  (export is active-tasks-only, ADR-012).
- **15** 20-tag cap now announced + toasted; `role="group"` added to
  `#tag-filter-row`.
- **16** client-side auth validation (required fields, 8-char password on
  register) with focus-to-invalid.
- **17** orphan-tag-on-failed-save tradeoff documented (ADR-014 + code
  comments); no behavior change.
- **18** redundant `if/else` in `renderTasks` simplified; the
  `overflow-x: hidden` rule kept as-is.

**Verification**
- `node --check public/app.js` (parse); manual review that user-bar hidden
  rule, generation guard, tag AND semantics, trash view, and undo toast
  behaviors are preserved.

### m9-p2-solid — 📋 planned

P2 feature batch (solidify). Builds on m8: m9.2 assumes m8.2's soft delete
(simplifies later features).

#### m9.1 — 📋 planned — Task activity/audit log

**Scope**
- `src/schema.js`: append migration adding `activity_log` table.
- Write-through logging in `src/tasks/repo.js` on create/update/delete.
- User-scoped read route `GET /api/tasks/:id/activity`; pruning sweep for
  old entries (mirrors the sessionStore GC pattern).
- Frontend history panel on a task. Effort: M.

**Dependencies:** after m8 (batch order).

**Acceptance criteria**
- Every create/update/delete writes an ownership-scoped log entry; the read
  route 404s for tasks the caller doesn't own; pruning removes entries past
  the retention age without blocking requests.

**Verification**
- `npm test`: log-write tests per mutation, isolation on the read route,
  pruning test; manual browser walkthrough of the history panel.

#### m9.2 — 📋 planned — Recurring tasks

**Scope**
- Recurrence rule: hand-rolled daily/weekly/monthly subset (NOT full RRULE),
  plus `parent_task_id` column in an append migration.
- In-process timer mirroring the `sessionStore` GC pattern to materialize
  the next instance; "complete → spawn next" semantics. Effort: L.

**Dependencies:** after m8.2 (soft delete simplifies later features).

**Acceptance criteria**
- Daily/weekly/monthly rules spawn the next instance correctly (including
  month-end edge cases); completing an instance spawns the next one; the
  timer is unref'd and stops on `app.close()`; instances link back via
  `parent_task_id` and remain user-scoped.

**Verification**
- `npm test`: rule-expansion unit tests (date arithmetic), spawn-on-complete,
  timer-cleanliness on shutdown; manual walkthrough creating a recurring task.

#### m9.3 — 📋 planned — Keyboard shortcuts

**Scope**
- Global shortcuts in `public/app.js`: `n` = new task, `/` = focus search,
  `Del` = delete-with-undo, status toggle.
- Help dialog listing shortcuts; skip shortcuts when focus is in inputs;
  respect IME composition (`compositionstart`/`compositionend`). Effort: S.

**Dependencies:** after m8 (batch order; delete-with-undo builds on m8.2).

**Acceptance criteria**
- Shortcuts work when focus is on the document and are inert inside inputs
  or during IME composition; help dialog is reachable and accurate.

**Verification**
- Manual browser walkthrough of each shortcut, including the input-focus and
  IME cases; `npm test` (regression).

### m10-p3-later — 📋 planned

P3 feature batch (later). Deliberately deferred; sequence and prerequisites
noted per item.

#### m10.1 — 📋 planned — Task sharing/collaboration

**Scope**
- `task_shares` table (append migration), read/write grants, "Shared with
  me" list in the frontend. Effort: L.
- **Architectural note:** this breaks the "every query filters
  `user_id=?`" invariant behind the 404-not-403 rule and **requires an ADR
  first** (`.ai/decisions.md`) before any implementation.

**Dependencies:** after m8, and after its ADR.

**Acceptance criteria**
- An ADR exists and is accepted before coding starts; with it in place,
  share/unshare/list-shared behave per the ADR, grants are enforced
  server-side, and the 404/ownership semantics are re-specified for shared
  tasks.

**Verification**
- ADR review pass; once implemented: `npm test` for grant enforcement,
  cross-user access rules, and shared-list isolation.

#### m10.2 — 📋 planned — PWA offline shell

**Scope**
- `manifest.webmanifest` + a service worker caching the static shell only
  (HTML/CSS/JS assets). **Offline task editing is explicitly out of scope.**
- Effort: S–M.

**Dependencies:** after m8 (batch order).

**Acceptance criteria**
- App shell loads offline after one online visit; API calls fail gracefully
  offline (no silent data loss); CSP remains clean.

**Verification**
- Manual check in browser devtools (offline mode: shell loads, API errors
  handled); `npm test` (regression).

#### m10.3 — 📋 planned — i18n

**Scope**
- Extract UI strings to `public/locales/*.json` with a small `t()` helper
  and a language switcher persisted in `localStorage`. Effort: M.
- **Defer until a concrete second locale exists** (no speculative
  translation work).

**Dependencies:** after m8 (batch order); start only when a second locale is
concrete.

**Acceptance criteria**
- No hardcoded user-facing strings left in `public/`; switching language
  applies immediately and persists across reloads; missing-key fallback is
  deterministic.

**Verification**
- Manual walkthrough of the language switcher; grep check for leftover
  hardcoded strings; `npm test` (regression).

## Final state

All seven original milestones complete, including m7-review-fixes (2026-12-30 review
remediation of the findings in `.ai/reviews/2026-12-30-security-code-review.md`).
Test suite: **114 tests** across 8 vitest suites in `tests/` (9 added in m7:
session expiry/GC-timer, secret/PORT validation, body limit, static-route
rate-limit exemption, empty PATCH; run `npm test` to confirm green). The app is feature-complete
(auth, task CRUD with isolation, hardening, docs) and deployable as a single
process per ADR-001.

Roadmap (2026-12-30): three new milestone batches are planned —
**m8-p1-enhancements** (UI sort/filter/pagination, soft delete + trash +
undo, change password + account deletion, tags with filtering, CSV/JSON
export), **m9-p2-solid** (task activity/audit log, recurring tasks, keyboard
shortcuts), and **m10-p3-later** (task sharing/collaboration — ADR required,
PWA offline shell, i18n). All are status 📋 planned; m9 follows m8 and
m10.1 additionally requires its ADR before implementation.