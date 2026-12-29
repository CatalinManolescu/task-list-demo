
# Operations

## Logging

The app logs via **pino** (Fastify's built-in logger), configured in
`src/server.js`:

- Level comes from `LOG_LEVEL` (default `info`).
- **Redaction**: `req.headers.authorization` and `req.headers.cookie` are
  redacted at all levels, so credential material never reaches the logs.
- Logs are newline-delimited JSON on stdout/stderr by default — suitable for
  log shippers. (`pino-pretty` is installed as a dependency but is **not**
  wired into the app; add it via a pino transport if you want human-readable
  local output.)
- The logger is disabled when `NODE_ENV === 'test'`.
- Fastify generates a request id (`crypto.randomUUID`) per request; it is
  included in 5xx error logs (`request failed` entries carry `err` and
  `reqId`).

## Health endpoint

`GET /health` returns `200 { "status": "ok" }` with no auth and **no rate
limit** (deliberately exempted in `src/server.js` so orchestrator probes are
never throttled). It verifies the process is up and serving; it does not
check the database.

## Graceful shutdown

`src/index.js` handles `SIGINT` and `SIGTERM`:

1. Logs `received <signal>, shutting down`.
2. Awaits `app.close()` (stops accepting connections and lets in-flight
   requests finish).
3. Closes the SQLite handle (`db.close()`), which cleanly checkpoints WAL.
   The session GC timer is `unref()`'d, so it never delays exit; the store's
   own `close()` is not wired into shutdown by the app.
4. Exits 0 (or 1 if shutdown fails).

Send `SIGTERM` for restarts (`systemctl restart`, `pm2 restart`,
`docker stop` do this by default). There is no `SIGUSR`-style reload; config
changes require a restart.

## Session garbage collection

Expired session rows are swept by an interval timer in
`src/sessionStore.js` (`SESSION_GC_INTERVAL_MS`, default 1 hour). The timer
is `unref()`'d so it never holds the process open. There is no cap on the
sessions table between sweeps beyond the TTL-based expiry.

## Monitoring suggestions

The app exposes no metrics endpoint. Practical monitoring options:

- **Liveness**: poll `GET /health`; alert on non-200 or connection failure.
- **Process supervision**: let systemd/pm2 restart on crash (see
  [deployment.md](deployment.md)) and alert on restart loops.
- **Logs**: ship stdout JSON to your log stack; watch for `request failed`
  (5xx with request id), `error`-level config messages at boot, and pino's
  own fatal errors.
- **Rate-limit rejections**: 429 responses are visible in access logs if you
  log at `info` with request logging enabled.
- **Disk**: alert on free space for the SQLite directory (`data/`); WAL mode
  keeps `tasks.db-wal` alongside the main file (see
  [backup-recovery.md](backup-recovery.md)).

## Session TTL behavior

Sessions are rolling: the store re-stamps a `SESSION_TTL_DAYS`-long expiry on
every save, and the cookie rolls on each response (`@fastify/session`
rolling default). Idle sessions expire after the TTL; active ones slide
forward. Logout destroys the server-side row and clears the cookie.