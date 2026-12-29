
# Setup

## Prerequisites

- **Node.js >= 22** (declared in `package.json` `engines`; the app uses plain
  ESM JavaScript and built-in `node:` modules).
- npm (ships with Node).
- No database server, cache, or other external service is needed — storage is
  an embedded SQLite file managed by `better-sqlite3` (see ADR-001 in
  `.ai/decisions.md`).

## Local development

From the repository root:

```bash
npm install
cp .env.example .env
npm start
```

`npm start` runs `node src/index.js`. The server prints
`task-list listening on http://<host>:<port>` on startup. Defaults are
`0.0.0.0:3000`, so open <http://localhost:3000>.

Every value in `.env` is optional during development; the app falls back to
development-friendly defaults (see [configuration.md](configuration.md) for
the full list). `.env` is loaded by `dotenv` at startup
(`import 'dotenv/config'` in `src/index.js`). `.env` and `data/` are
gitignored — never commit secrets or the database.

### Generating a session secret

Even in development it is good practice to set a real secret:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Paste the output into `.env` as `SESSION_SECRET`. Without it, the app uses a
development-only placeholder (`DEV_SESSION_SECRET` in `src/config.js`) that
the production config explicitly rejects — the process refuses to boot when
`NODE_ENV=production` and the secret is missing or still the placeholder.

## First-run behavior

On boot, `src/index.js`:

1. Loads environment configuration (`src/config.js`). In production this
   throws if `SESSION_SECRET` is missing or is the dev placeholder
   (`validateSessionSecret` — fail-fast).
2. Opens the SQLite file at `DB_PATH` (default `data/tasks.db`), creating the
   parent directory if missing, and applies the pragmas `journal_mode = WAL`
   and `foreign_keys = ON` (`src/db.js`).
3. Runs pending schema migrations (`runMigrations` in `src/schema.js`) inside
   a single transaction, tracking applied ids in the `_migrations` table. The
   runner is idempotent — restarting against an existing database is safe.
4. Starts listening on `HOST`:`PORT`. `SIGINT`/`SIGTERM` trigger a graceful
   shutdown (close Fastify, close the DB, exit — `src/index.js`).

A fresh checkout plus `npm start` therefore gives you a fully working app:
schema migrations auto-run on boot; there is no separate migrate step.

## Creating accounts

Open the app and use the **Register** tab, or call the API directly:

```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"a-strong-password","name":"Your Name"}'
```

Registration rules (enforced by zod in `src/routes/auth.js`):

- `email` must be a valid email; uniqueness is case-insensitive (the column
  is `COLLATE NOCASE`).
- `password` must be 8–128 characters.
- `name` must be 1–100 characters.

A successful registration returns `201` with the public user object (the
password hash is never included) and sets the session cookie automatically —
you are logged in immediately. Login is `POST /api/auth/login` with
`{ email, password }`; both routes regenerate the session id (defeating
session fixation).

## Running tests

```bash
npm test
```

Runs all vitest suites once. See [testing.md](testing.md).