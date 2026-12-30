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