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
  },
  {
    id: 3,
    up(db) {
      // Soft delete (ADR-009): deleted_at holds the ISO timestamp when the
      // task is trashed, NULL when active. ALTER TABLE ADD COLUMN is not
      // IF NOT EXISTS-able, so guard on PRAGMA table_info for idempotency.
      const hasDeletedAt = db
        .prepare(`PRAGMA table_info(tasks)`)
        .all()
        .some((col) => col.name === 'deleted_at');
      if (!hasDeletedAt) {
        db.exec('ALTER TABLE tasks ADD COLUMN deleted_at TEXT NULL;');
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_tasks_user_deleted_at ON tasks (user_id, deleted_at);
      `);
    }
  },
  {
    id: 4,
    up(db) {
      // Tags (ADR-011): user-scoped names dedupe case-insensitively via
      // COLLATE NOCASE + UNIQUE(user_id, name); task_tags links cascade off
      // both parents (hard task delete and account delete). Soft delete
      // (ADR-009) keeps the links so restore brings tags back.
      db.exec(`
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