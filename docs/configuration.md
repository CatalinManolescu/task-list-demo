
# Configuration

All configuration is read from environment variables (or a `.env` file —
`src/index.js` imports `dotenv/config` first). Names and defaults below match
`src/config.js` exactly; `.env.example` mirrors them.

Values are resolved once at module load time (`loadConfig()`), so changing
the environment requires a restart.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP listen port (`src/index.js` → `app.listen`). |
| `HOST` | `0.0.0.0` | Bind address. Set to `127.0.0.1` when running behind a reverse proxy. |
| `NODE_ENV` | `development` | `production` enables Secure cookies, masks 500 error messages, and enforces `SESSION_SECRET`. Any other value (e.g. `test`) behaves like development for these purposes. |
| `DB_PATH` | `data/tasks.db` | SQLite file path; `:memory:` for an ephemeral database. The parent directory is created automatically (`src/db.js`). |
| `SESSION_SECRET` | dev placeholder (`dev-only-insecure-secret-change-me`) | Session secret. **Required in production** — the app throws at startup if it is missing, equal to a known placeholder (including the dev fallback and the `.env.example` value), or shorter than 32 characters (review remediation S2). Use ≥ 32 random characters. |
| `LOG_LEVEL` | `info` | Pino level: `fatal`, `error`, `warn`, `info`, `debug`, `trace`. Passed to the Fastify/pino logger; the app does not validate the value. |
| `RATE_LIMIT_MAX` | `300` | Global per-IP API rate limit. Stamped onto every route except `/health` (exempt) and the auth routes (stricter, hardcoded at 30 requests/minute). |
| `RATE_LIMIT_TIME_WINDOW_MS` | `60000` | Rate-limit window in milliseconds. |
| `SESSION_TTL_DAYS` | `7` | Rolling session lifetime in days. The store re-stamps the TTL on every save, so active sessions slide forward and idle ones expire. Also sets the cookie `maxAge`/`expires`. |
| `SESSION_GC_INTERVAL_MS` | `3600000` | Expired-session sweep interval in ms (unref'd timer in `src/sessionStore.js`). |

The numeric tuning vars (`RATE_LIMIT_MAX`, `RATE_LIMIT_TIME_WINDOW_MS`,
`SESSION_TTL_DAYS`, `SESSION_GC_INTERVAL_MS`) are parsed with a
positive-integer rule in `src/config.js` (`positiveInt`): non-numeric, zero,
or negative values silently fall back to the default.

> **Note on disabling the session GC:** the session store accepts
> `gcIntervalMs: 0` programmatically (tests use this), but `0` cannot be
> expressed via the environment — `positiveInt` treats it as invalid and
> falls back to the 1-hour default.

## Development vs production

Behavior switches on `NODE_ENV === 'production'`:

- **`SESSION_SECRET` fail-fast**: `validateSessionSecret()` — called from
  both `loadConfig()` (`src/config.js`) and `buildServer()`
  (`src/server.js`) — throws `SESSION_SECRET must be set to a real secret
  when NODE_ENV=production` if the secret is missing, is a known
  placeholder, or is shorter than 32 characters (review remediation S2).
  The denylist covers the dev fallback (`dev-only-insecure-secret-change-me`)
  and the `.env.example` value. The process exits before listening.
- **Secure cookies**: the session cookie is set with `secure: true` only in
  production (`src/server.js`). In development it is not `Secure`, so plain
  HTTP works locally. Cookie flags in both modes: name `sessionId`,
  `httpOnly: true`, `sameSite: 'lax'`, `path: '/'`, with `maxAge`/`expires`
  matching the session TTL.
- **Error masking**: the central error handler (`src/server.js` →
  `setErrorHandler`) returns a generic `{ "error": "internal server error" }`
  for 5xx responses in production (the real error is logged with the request
  id). In other environments the error message is returned — never the stack.

Everything else — rate limits, security headers, the CSRF Origin check, zod
validation, log redaction — is identical across environments. The logger is
disabled when `NODE_ENV === 'test'` or when `disableLogger: true` is passed
to `buildServer`.

## .env handling

Copy `.env.example` to `.env` and edit. `.env` is gitignored. No variable is
required for development; see [deployment.md](deployment.md) for the
production minimum.