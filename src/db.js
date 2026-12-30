import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Database from 'better-sqlite3';

/**
 * Open (or create) a SQLite database and apply pragmas.
 *
 * No schema is created here yet; schema migrations arrive in a later
 * milestone. The parent directory of the file is created if missing.
 *
 * @param {string} [dbPath] Path to the SQLite file; ':memory:' for in-memory.
 * @returns {import('better-sqlite3').Database}
 */
export function createDb(dbPath = ':memory:') {
  const target = dbPath === ':memory:' ? ':memory:' : resolve(dbPath);
  if (target !== ':memory:') {
    mkdirSync(dirname(target), { recursive: true });
  }

  const db = new Database(target);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // Wait (instead of failing with SQLITE_BUSY) on locked DBs, e.g. brief
  // overlap with backup/ops tooling.
  db.pragma('busy_timeout = 5000');
  return db;
}

export default createDb;