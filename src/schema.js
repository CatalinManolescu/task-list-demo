/**
 * Tiny migration runner for better-sqlite3.
 *
 * Migrations are plain objects `{ id, up }` applied in ascending `id` order.
 * Applied ids are tracked in the `_migrations` table, so running the runner
 * repeatedly (or against an existing database) is idempotent. Each migration
 * `up(db)` should itself be idempotent (`CREATE TABLE IF NOT EXISTS`, ...).
 *
 * Later milestones slot in by appending entries to MIGRATIONS with the next
 * id — e.g. the m3 tasks table.
 */

/** Ordered list of migrations. Append-only; never edit an applied migration. */
export const MIGRATIONS = [
  {
    id: 1,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email TEXT NOT NULL UNIQUE COLLATE NOCASE,
          password_hash TEXT NOT NULL,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );

        CREATE TABLE IF NOT EXISTS sessions (
          sid TEXT PRIMARY KEY,
          data TEXT NOT NULL,
          expires INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires);
      `);
    }
  },
  {
    id: 2,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'todo'
            CHECK (status IN ('todo', 'in_progress', 'done')),
          priority TEXT NOT NULL DEFAULT 'medium'
            CHECK (priority IN ('low', 'medium', 'high')),
          due_at TEXT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );

        CREATE INDEX IF NOT EXISTS idx_tasks_user_status ON tasks (user_id, status);
      `);
    }
  }
];

/**
 * Create the migration-tracking table and apply any pending migrations
 * in order, inside a single transaction.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function runMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);

  const applied = new Set(
    db.prepare('SELECT id FROM _migrations').all().map((row) => row.id)
  );
  const pending = MIGRATIONS.filter((m) => !applied.has(m.id)).sort(
    (a, b) => a.id - b.id
  );

  const apply = db.transaction(() => {
    const insert = db.prepare('INSERT INTO _migrations (id) VALUES (?)');
    for (const migration of pending) {
      migration.up(db);
      insert.run(migration.id);
    }
  });
  apply();

  return pending.length;
}

export default runMigrations;