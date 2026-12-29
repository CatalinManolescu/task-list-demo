
# Deployment

The app is a **standalone single-process deployment** by design (ADR-001 in
`.ai/decisions.md`): one Node process serves the API, the session store, and
the static frontend, and owns the SQLite file. Do **not** run multiple
instances against the same `DB_PATH` — SQLite single-writer semantics and the
in-process session GC/rate-limit state are built for one process.

## Production checklist

- Node.js >= 22 installed on the host.
- `npm ci --omit=dev` (devDependencies include only vitest/supertest).
- `.env` (or service-manager environment) with at minimum:

  ```ini
  NODE_ENV=production
  SESSION_SECRET=<64-hex-chars from crypto.randomBytes(32)>
  HOST=127.0.0.1        # if behind a reverse proxy on the same host
  PORT=3000
  DB_PATH=/var/lib/task-list/tasks.db   # a path under backup
  ```

  The app refuses to boot without a real `SESSION_SECRET` (fail-fast in
  `src/config.js`). `NODE_ENV=production` also turns on Secure cookies and
  masks 500 responses — both require terminating TLS at a proxy (below).
- `data/` (or your `DB_PATH` directory) owned by the service user and
  covered by backup (see [backup-recovery.md](backup-recovery.md)).

Run with `npm start` (i.e. `node src/index.js`).

## systemd unit

```ini
# /etc/systemd/system/task-list.service
[Unit]
Description=task-list web app
After=network.target

[Service]
Type=simple
User=tasklist
WorkingDirectory=/opt/task-list
EnvironmentFile=/opt/task-list/.env
ExecStart=/usr/bin/node src/index.js
Restart=on-failure
RestartSec=2
# Give the app a chance to shut down gracefully (SIGTERM handler closes
# Fastify + SQLite cleanly).
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now task-list
```

systemd sends `SIGTERM` on stop/restart, which the app handles gracefully
(see [operations.md](operations.md)).

### pm2 alternative

```bash
pm2 start src/index.js --name task-list -i 1   # single instance only
pm2 save
```

pm2 sends `SIGTERM` on restart/stop, which the app handles gracefully (see
[operations.md](operations.md)).

## Reverse proxy (TLS termination)

Terminate TLS in nginx/Caddy/Traefik and proxy to
`http://127.0.0.1:3000`. Two app-specific caveats:

- **`X-Forwarded-Proto` is honored by the CSRF check, nothing else.** The
  CSRF Origin comparison in `src/security.js` treats a request as secure if
  `request.protocol === 'https'` **or** the `x-forwarded-proto` header is
  `https`, so an `https://` Origin matches the request host even though the
  proxy hop itself is plain HTTP.
- **Fastify `trustProxy` is NOT configured by the app.** `buildServer` does
  not enable `@fastify/proxy-addr`/`trustProxy`, so Fastify does not derive
  `request.protocol` or `request.ip` from forwarded headers. Consequences:
  - Rate limiting keys on the **direct peer address**, i.e. the proxy's IP,
    not the real client — all clients share the proxy's bucket. Behind a
    proxy you may want to raise `RATE_LIMIT_MAX`, or enforce per-IP limits at
    the proxy instead.
  - The only header the app reads for security purposes is
    `x-forwarded-proto` (and only in the CSRF check). No other forwarded
    header affects behavior.
- **Cookies**: with TLS at the proxy and `NODE_ENV=production`, the session
  cookie is `Secure` — plain-HTTP access through the proxy will drop it, as
  intended. Keep the app on `127.0.0.1` only.

Minimal nginx sketch:

```nginx
server {
  listen 443 ssl http2;
  server_name tasks.example.com;
  # ssl_certificate ... / ssl_certificate_key ...

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

## Firewall notes

- With a local reverse proxy: bind `HOST=127.0.0.1` and open only 80/443.
- Running the app directly (no proxy): bind `HOST=0.0.0.0` only if you
  accept that `NODE_ENV=production` Secure cookies will not be sent over
  plain HTTP — either terminate TLS yourself or keep the port firewalled to
  trusted networks.
- Never expose the SQLite directory over the network; SQLite file access on a
  shared filesystem adds corruption risk on top of the single-process design.