
# Backup & Recovery

The entire application state — users, sessions, tasks, and migration
tracking — lives in the SQLite database file named by `DB_PATH`
(default `data/tasks.db`). One file is the whole backup unit (ADR-001).

## WAL mode matters

The app opens the database with `journal_mode = WAL` (`src/db.js`). In WAL
mode, recent writes may sit in the sidecar files `tasks.db-wal` (and
`tasks.db-shm`) rather than the main file. **Copying only `tasks.db` while
the app runs can lose the newest writes.** Two safe strategies:

### Option A — online backup with SQLite (recommended)

Use SQLite's backup API, which produces a consistent single-file copy even
while the app is running:

```bash
sqlite3 /var/lib/task-list/tasks.db ".backup '/var/backups/task-list/tasks-$(date +%F-%H%M).db'"
```

The `.backup` command checkpoints/copies transactionally; the result is a
self-contained database file with no `-wal` sidecar. Any `sqlite3` CLI
version works — the app does not lock you out of standard tooling.

### Option B — stop, then copy

If you cannot use `sqlite3` CLI:

1. Stop the app (`systemctl stop task-list` / `pm2 stop task-list`). The
   SIGTERM handler closes SQLite cleanly, which checkpoints the WAL into the
   main file.
2. Copy `tasks.db` (the `-wal`/`-shm` files are gone or empty after a clean
   close; copy them too if they still exist, to be safe).
3. Start the app again.

> Do **not** `cp tasks.db` while the app is running without also copying
> `tasks.db-wal` — and even then a mid-write copy is racy. Prefer Option A.

## Restore procedure

1. Stop the app.
2. Move the current database aside (do not delete it — keep it for
   forensics): `mv tasks.db tasks.db.broken-$(date +%F)`. Also remove any
   stale `tasks.db-wal` / `tasks.db-shm` sidecars, or they will be applied on
   top of the restored file.
3. Copy the backup file into place as `tasks.db` and fix ownership.
4. Start the app. On boot, `runMigrations` (`src/schema.js`) runs against the
   restored file: because the runner is **idempotent** (applied ids are
   tracked in `_migrations`, and every migration uses
   `CREATE TABLE/INDEX IF NOT EXISTS`), it is a no-op on an up-to-date backup
   and safely applies anything missing from an older backup. Verified by the
   persistence tests.
5. Verify: `curl http://127.0.0.1:3000/health`, log in, list tasks.

## Migration safety

- Migrations are **append-only**: `MIGRATIONS` in `src/schema.js` is an
  ordered list applied in ascending `id`; applied migrations are never
  edited. There is no "down" migration support — restoring means restoring an
  older backup, not rolling the schema back.
- The runner applies all pending migrations in a single transaction and is
  safe to run on every boot, repeatedly, and against restored/older files.

## Recommended frequency

- **At minimum daily** (Option A online backup), retained 7–30 days.
- Backups are crash-consistent snapshots: with WAL and this app's write
  volume, the acceptable data loss between backups is whatever your backup
  cadence allows — pick it against how much task churn you can afford to
  lose.
- **Test restores periodically**: the restore procedure above is the one to
  rehearse; a backup you have never restored is a hypothesis.
- Store backups off-host; the database contains password hashes and session
  data — treat it as sensitive.