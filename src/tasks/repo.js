/**
 * Task repository: parameterized queries against the `tasks` table.
 *
 * Ownership is enforced here, not (only) in the routes: every function takes
 * `userId` as its first argument and every statement filters by `user_id`.
 * A row that belongs to another user is simply not found.
 */

const TASK_COLUMNS =
  'id, user_id, title, description, status, priority, due_at, created_at, updated_at';

// Columns visible to trash operations (adds the soft-delete marker).
const TRASH_COLUMNS = `${TASK_COLUMNS}, deleted_at`;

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
     * Count a user's tasks with the same filters as `list` (for pagination).
     *
     * @param {number} userId
     * @param {object} [filters] Same filter fields as `list` (without sort).
     * @returns {number}
     */
    count(userId, filters = {}) {
      const { where, params } = this._whereClause(userId, filters);
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n FROM tasks WHERE ${where.join(' AND ')}`
        )
        .get(...params);
      return row.n;
    },

    /**
     * Build the WHERE clause + bound params shared by list() and count().
     *
     * @private
     * @param {number} userId
     * @param {object} filters
     */
    _whereClause(userId, filters) {
      // Base condition excludes soft-deleted rows (ADR-009): every list/
      // count read sees active tasks only.
      const where = ['user_id = ?', 'deleted_at IS NULL'];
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
      // Tag filter (ADR-011): AND semantics — one parameterized EXISTS per
      // name (never interpolated). Matching is case-insensitive to line up
      // with the tags table's COLLATE NOCASE dedupe. The t.user_id predicate
      // makes a foreign name collision impossible. count() shares this
      // clause, so `total` stays consistent.
      if (Array.isArray(filters.tags)) {
        for (const name of filters.tags) {
          where.push(
            `EXISTS (SELECT 1 FROM task_tags tt JOIN tags t ON t.id = tt.tag_id
                      WHERE tt.task_id = tasks.id AND t.user_id = ?
                        AND t.name = ? COLLATE NOCASE)`
          );
          params.push(userId, name);
        }
      }

      return { where, params };
    },

    /**
     * Merge a `tags: [{id, name}]` array onto task rows via one batched
     * query (ADR-011; no N+1, no join-driven row duplication). `tagsFor`
     * is injected (the tags repo) to keep repos decoupled; server.js wires
     * both against the same db.
     *
     * @param {number} userId
     * @param {Array<object>} taskRows mutable page of task rows
     * @param {Function} tagsFor (userId, taskIds) => Map<taskId, tags[]>
     * @returns {Array<object>} the same rows with tags merged
     */
    withTags(userId, taskRows, tagsFor) {
      const byTask = tagsFor(
        userId,
        taskRows.map((task) => task.id)
      );
      for (const task of taskRows) {
        task.tags = byTask.get(task.id) ?? [];
      }
      return taskRows;
    },

    /**
     * List a user's tasks with optional filters, whitelisted sorting, and
     * pagination.
     *
     * @param {number} userId
     * @param {object} [filters]
     * @param {string} [filters.status] todo|in_progress|done
     * @param {string} [filters.priority] low|medium|high
     * @param {string} [filters.search] LIKE %q% on title/description
     * @param {boolean} [filters.includeDone] when false, exclude done tasks
     * @param {string} [filters.sort] created_at|due_at|priority (whitelisted)
     * @param {string} [filters.order] asc|desc
     * @param {number} [filters.limit] Page size (default 100, capped by route).
     * @param {number} [filters.offset] Rows to skip (default 0).
     * @returns {Array<object>}
     */
    list(userId, filters = {}) {
      const { where, params } = this._whereClause(userId, filters);

      // LIMIT/OFFSET are bound parameters (not interpolated SQL); the route
      // layer clamps them, the repo only guards against negatives.
      const limit = Math.max(0, Math.trunc(filters.limit ?? 100));
      const offset = Math.max(0, Math.trunc(filters.offset ?? 0));

      return db
        .prepare(
          `SELECT ${TASK_COLUMNS} FROM tasks
           WHERE ${where.join(' AND ')}
           ORDER BY ${this._orderClause(filters)}
           LIMIT ? OFFSET ?`
        )
        .all(...params, limit, offset);
    },

    /**
     * Build the ORDER BY expression from a whitelisted sort field and
     * direction. Unknown values fall back to created_at desc. Shared by
     * list() and exportList() so both order identically.
     *
     * @private
     * @param {object} filters
     */
    _orderClause(filters) {
      const sortColumn =
        SORT_COLUMNS[filters.sort] ?? SORT_COLUMNS.created_at;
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

      return `${sortExpr}, id ${order}`;
    },

    /**
     * Export variant of list() (ADR-012): same filters and sort, but no
     * pagination — "everything matching". Soft-deleted rows are excluded
     * automatically (export is active tasks only).
     *
     * @param {number} userId
     * @param {object} [filters] same as list() minus limit/offset
     * @returns {Array<object>}
     */
    exportList(userId, filters = {}) {
      const { where, params } = this._whereClause(userId, filters);
      return db
        .prepare(
          `SELECT ${TASK_COLUMNS} FROM tasks
           WHERE ${where.join(' AND ')}
           ORDER BY ${this._orderClause(filters)}`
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
      // Trashed tasks are invisible to the normal API (404), preserving the
      // no-existence-leak semantics for GET/PATCH (ADR-009).
      return db
        .prepare(
          `SELECT ${TASK_COLUMNS} FROM tasks
           WHERE id = ? AND user_id = ? AND deleted_at IS NULL`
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
     * Soft delete (ADR-009): stamps `deleted_at`. Deleting an already
     * trashed (or foreign/missing) task reports false, so the route answers
     * 404 — same as every non-visible id.
     *
     * @param {number} userId
     * @param {number} id
     * @returns {boolean} whether a row was trashed
     */
    delete(userId, id) {
      const info = db
        .prepare(
          `UPDATE tasks SET deleted_at = ?
           WHERE id = ? AND user_id = ? AND deleted_at IS NULL`
        )
        .run(nowIso(), id, userId);
      return info.changes > 0;
    },

    /**
     * List the caller's trashed tasks, newest-deleted first.
     *
     * @param {number} userId
     * @param {object} [filters]
     * @param {number} [filters.limit] Page size.
     * @param {number} [filters.offset] Rows to skip.
     * @returns {Array<object>}
     */
    listTrash(userId, filters = {}) {
      const limit = Math.max(0, Math.trunc(filters.limit ?? 100));
      const offset = Math.max(0, Math.trunc(filters.offset ?? 0));
      return db
        .prepare(
          `SELECT ${TRASH_COLUMNS} FROM tasks
           WHERE user_id = ? AND deleted_at IS NOT NULL
           ORDER BY deleted_at DESC, id DESC
           LIMIT ? OFFSET ?`
        )
        .all(userId, limit, offset);
    },

    /**
     * Count the caller's trashed tasks (pairs with listTrash).
     *
     * @param {number} userId
     * @returns {number}
     */
    countTrash(userId) {
      const row = db
        .prepare(
          'SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND deleted_at IS NOT NULL'
        )
        .get(userId);
      return row.n;
    },

    /**
     * Fetch a trashed task (trash-view visibility only).
     *
     * @param {number} userId
     * @param {number} id
     * @returns {object | undefined}
     */
    getTrashed(userId, id) {
      return db
        .prepare(
          `SELECT ${TRASH_COLUMNS} FROM tasks
           WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`
        )
        .get(id, userId);
    },

    /**
     * Restore a trashed task (ADR-009).
     *
     * @param {number} userId
     * @param {number} id
     * @returns {boolean} whether a row was restored
     */
    restore(userId, id) {
      const info = db
        .prepare(
          `UPDATE tasks SET deleted_at = NULL
           WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL`
        )
        .run(id, userId);
      return info.changes > 0;
    },

    /**
     * Permanently delete a trashed task; tag links cascade (ADR-011).
     *
     * @param {number} userId
     * @param {number} id
     * @returns {boolean} whether a row was purged
     */
    purge(userId, id) {
      const info = db
        .prepare(
          'DELETE FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL'
        )
        .run(id, userId);
      return info.changes > 0;
    },

    /**
     * Lazy TTL sweep (ADR-009): hard-delete everything trashed before
     * `beforeIso`. Called by the trash endpoint before serving it.
     *
     * @param {string} beforeIso ISO cutoff timestamp.
     * @returns {number} rows removed.
     */
    purgeExpired(beforeIso) {
      const info = db
        .prepare(
          'DELETE FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at < ?'
        )
        .run(beforeIso);
      return info.changes;
    }
  };
}

export default createTaskRepo;