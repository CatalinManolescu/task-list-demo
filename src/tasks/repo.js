/**
 * Task repository: parameterized queries against the `tasks` table.
 *
 * Ownership is enforced here, not (only) in the routes: every function takes
 * `userId` as its first argument and every statement filters by `user_id`.
 * A row that belongs to another user is simply not found.
 */

const TASK_COLUMNS =
  'id, user_id, title, description, status, priority, due_at, created_at, updated_at';

const SORT_COLUMNS = Object.freeze({
  created_at: 'created_at',
  due_at: 'due_at',
  priority: 'priority'
});

function nowIso() {
  return new Date().toISOString();
}

/** Escape LIKE wildcards so user search text matches literally. */
function escapeLike(term) {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * @param {import('better-sqlite3').Database} db
 */
export function createTaskRepo(db) {
  return {
    /**
     * List a user's tasks with optional filters and whitelisted sorting.
     *
     * @param {number} userId
     * @param {object} [filters]
     * @param {string} [filters.status] todo|in_progress|done
     * @param {string} [filters.priority] low|medium|high
     * @param {string} [filters.search] LIKE %q% on title/description
     * @param {boolean} [filters.includeDone] when false, exclude done tasks
     * @param {string} [filters.sort] created_at|due_at|priority (whitelisted)
     * @param {string} [filters.order] asc|desc
     * @returns {Array<object>}
     */
    list(userId, filters = {}) {
      const where = ['user_id = ?'];
      const params = [userId];

      if (filters.status) {
        where.push('status = ?');
        params.push(filters.status);
      }
      if (filters.priority) {
        where.push('priority = ?');
        params.push(filters.priority);
      }
      if (filters.includeDone === false) {
        where.push("status != 'done'");
      }
      if (filters.search) {
        where.push(
          "(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\')"
        );
        const like = `%${escapeLike(filters.search)}%`;
        params.push(like, like);
      }

      // Whitelisted sort: unknown values fall back to created_at desc.
      const sortColumn = SORT_COLUMNS[filters.sort] ?? SORT_COLUMNS.created_at;
      const order = filters.order === 'asc' ? 'ASC' : 'DESC';

      const sortExpr = (() => {
        if (sortColumn === 'priority') {
          // Enum columns are TEXT; rank them semantically, not alphabetically.
          const rank =
            order === 'ASC'
              ? "CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END"
              : "CASE priority WHEN 'low' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END";
          return `${rank} ${order}`;
        }
        // due_at is nullable; keep NULLs last in both directions via a
        // leading IS-NULL flag (plain `NULLS LAST` is not SQLite syntax).
        if (sortColumn === 'due_at') {
          return `(due_at IS NULL), due_at ${order}`;
        }
        return `${sortColumn} ${order}`;
      })();

      const orderBy = `${sortExpr}, id ${order}`;

      return db
        .prepare(
          `SELECT ${TASK_COLUMNS} FROM tasks
           WHERE ${where.join(' AND ')}
           ORDER BY ${orderBy}`
        )
        .all(...params);
    },

    /**
     * Create a task owned by `userId`.
     *
     * @param {number} userId
     * @param {{ title: string, description?: string, status?: string, priority?: string, due_at?: string | null }} data
     * @returns {object}
     */
    create(userId, data) {
      const timestamp = nowIso();
      const info = db
        .prepare(
          `INSERT INTO tasks (user_id, title, description, status, priority, due_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          userId,
          data.title,
          data.description ?? '',
          data.status ?? 'todo',
          data.priority ?? 'medium',
          data.due_at ?? null,
          timestamp,
          timestamp
        );
      return this.getById(userId, info.lastInsertRowid);
    },

    /**
     * @param {number} userId
     * @param {number} id
     * @returns {object | undefined}
     */
    getById(userId, id) {
      return db
        .prepare(
          `SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ? AND user_id = ?`
        )
        .get(id, userId);
    },

    /**
     * Partial update; only provided fields change, `updated_at` always moves.
     *
     * @param {number} userId
     * @param {number} id
     * @param {Partial<object>} patch
     * @returns {object | undefined} the updated row, or undefined if not owned
     */
    update(userId, id, patch) {
      const fields = [];
      const params = [];
      for (const key of [
        'title',
        'description',
        'status',
        'priority',
        'due_at'
      ]) {
        if (patch[key] !== undefined) {
          fields.push(`${key} = ?`);
          params.push(patch[key]);
        }
      }
      if (fields.length === 0) {
        return this.getById(userId, id);
      }
      fields.push('updated_at = ?');
      params.push(nowIso());
      params.push(id, userId);

      db.prepare(
        `UPDATE tasks SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`
      ).run(...params);
      return this.getById(userId, id);
    },

    /**
     * @param {number} userId
     * @param {number} id
     * @returns {boolean} whether a row was deleted
     */
    delete(userId, id) {
      const info = db
        .prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?')
        .run(id, userId);
      return info.changes > 0;
    }
  };
}

export default createTaskRepo;