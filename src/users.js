/**
 * User repository: parameterized queries against the `users` table.
 *
 * Never returns `password_hash`; use verifyPassword() to check credentials.
 */

const USER_COLUMNS = 'id, email, name, created_at';

/**
 * @param {import('better-sqlite3').Database} db
 */
export function createUserRepo(db) {
  return {
    /**
     * @param {{ email: string, passwordHash: string, name: string }} input
     * @returns {{ id: number, email: string, name: string, created_at: string }}
     */
    create({ email, passwordHash, name }) {
      const info = db
        .prepare(
          'INSERT INTO users (email, password_hash, name) VALUES (?, ?, ?)'
        )
        .run(email, passwordHash, name);
      return this.findById(info.lastInsertRowid);
    },

    /**
     * @param {string} email
     * @returns {{ id: number, email: string, name: string, created_at: string } | undefined}
     */
    findByEmail(email) {
      // email column uses COLLATE NOCASE, so this match is case-insensitive.
      return db
        .prepare(`SELECT ${USER_COLUMNS}, password_hash FROM users WHERE email = ?`)
        .get(email);
    },

    /**
     * @param {number|string} id
     * @returns {{ id: number, email: string, name: string, created_at: string } | undefined}
     */
    findById(id) {
      return db
        .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`)
        .get(id);
    },

    /**
     * Like findByEmail, fetch by id **including** the password hash. Only
     * for credential-verification paths (change password, account
     * deletion); never select this in a response — use toPublicUser().
     *
     * @param {number|string} id
     * @returns {{ id: number, email: string, name: string, created_at: string, password_hash: string } | undefined}
     */
    findWithHashById(id) {
      return db
        .prepare(`SELECT ${USER_COLUMNS}, password_hash FROM users WHERE id = ?`)
        .get(id);
    },

    /**
     * Replace the stored password hash (ADR-010, change password).
     *
     * @param {number|string} id
     * @param {string} passwordHash
     * @returns {boolean} whether a row was updated
     */
    updatePasswordHash(id, passwordHash) {
      const info = db
        .prepare('UPDATE users SET password_hash = ? WHERE id = ?')
        .run(passwordHash, id);
      return info.changes > 0;
    },

    /**
     * Hard-delete the user row; ON DELETE CASCADE removes their tasks
     * (and, per ADR-011, tags/task_tags) in one FK cascade (ADR-010).
     *
     * @param {number|string} id
     * @returns {boolean} whether a row was deleted
     */
    delete(id) {
      const info = db.prepare('DELETE FROM users WHERE id = ?').run(id);
      return info.changes > 0;
    }
  };
}

/**
 * Public-safe projection of a user row: allowlist of response columns, so
 * sensitive or future columns (e.g. password_hash) can never leak.
 *
 * @param {{ id: number, email: string, name: string, created_at: string, password_hash?: string }} row
 */
export function toPublicUser(row) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    created_at: row.created_at
  };
}

export default createUserRepo;