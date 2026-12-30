/**
 * Tag repository: parameterized queries against the `tags` and `task_tags`
 * tables (ADR-011).
 *
 * Ownership is enforced here, not (only) in the routes: every function takes
 * `userId` as its first argument and every statement filters by `user_id`.
 * A tag that belongs to another user is simply not found (404, never 403),
 * and linking a foreign tag id answers a generic 400 'one or more tags not
 * found' at the route layer — no existence leak.
 */

const TAG_COLUMNS = 'id, user_id, name, created_at';

function publicTag(row) {
  const { user_id: _userId, ...tag } = row;
  return tag;
}

/**
 * @param {import('better-sqlite3').Database} db
 */
export function createTagRepo(db) {
  return {
    /**
     * List the caller's tags, case-insensitive alphabetical order.
     *
     * @param {number} userId
     * @returns {Array<{ id: number, name: string, created_at: string }>}
     */
    list(userId) {
      return db
        .prepare(
          `SELECT ${TAG_COLUMNS} FROM tags WHERE user_id = ?
           ORDER BY name COLLATE NOCASE ASC, id ASC`
        )
        .all(userId)
        .map(publicTag);
    },

    /**
     * @param {number} userId
     * @param {number} id
     * @returns {{ id: number, name: string, created_at: string } | undefined}
     */
    getById(userId, id) {
      const row = db
        .prepare(
          `SELECT ${TAG_COLUMNS} FROM tags WHERE id = ? AND user_id = ?`
        )
        .get(id, userId);
      return row ? publicTag(row) : undefined;
    },

    /**
     * Idempotent create (ADR-011): returns the caller's existing tag when
     * the name collides case-insensitively (COLLATE NOCASE makes the lookup
     * and the UNIQUE index agree); otherwise inserts and returns the new
     * tag. The name is stored as entered.
     *
     * @param {number} userId
     * @param {string} name
     * @returns {{ tag: object, created: boolean }} created=false means the
     *   existing tag was returned (route answers 200 instead of 201).
     */
    findOrCreate(userId, name) {
      const select = db.prepare(
        `SELECT ${TAG_COLUMNS} FROM tags WHERE user_id = ? AND name = ?`
      );
      const existing = select.get(userId, name);
      if (existing) {
        return { tag: publicTag(existing), created: false };
      }
      try {
        const info = db
          .prepare('INSERT INTO tags (user_id, name) VALUES (?, ?)')
          .run(userId, name);
        return { tag: this.getById(userId, info.lastInsertRowid), created: true };
      } catch (err) {
        // Lost a race against a concurrent identical create (UNIQUE
        // constraint): return the row that won.
        if (String(err.message).includes('UNIQUE')) {
          const winner = select.get(userId, name);
          return { tag: publicTag(winner), created: false };
        }
        throw err;
      }
    },

    /**
     * Rename a tag. Collision on the caller's other tag with the same
     * (case-insensitive) name reports 'conflict'; a foreign/missing id
     * reports 'not-found' (route answers 404).
     *
     * @param {number} userId
     * @param {number} id
     * @param {string} name
     * @returns {{ ok: true, tag: object } | { ok: false, reason: 'not-found' | 'conflict' }}
     */
    rename(userId, id, name) {
      const tx = db.transaction(() => {
        const owns = db
          .prepare('SELECT id FROM tags WHERE id = ? AND user_id = ?')
          .get(id, userId);
        if (!owns) {
          return { ok: false, reason: 'not-found' };
        }
        const collides = db
          .prepare(
            'SELECT id FROM tags WHERE user_id = ? AND name = ? AND id != ?'
          )
          .get(userId, name, id);
        if (collides) {
          return { ok: false, reason: 'conflict' };
        }
        db.prepare(
          'UPDATE tags SET name = ? WHERE id = ? AND user_id = ?'
        ).run(name, id, userId);
        return { ok: true, tag: this.getById(userId, id) };
      });
      return tx();
    },

    /**
     * Delete a tag; task_tags rows cascade. Foreign/missing → false.
     *
     * @param {number} userId
     * @param {number} id
     * @returns {boolean} whether a row was deleted
     */
    delete(userId, id) {
      const info = db
        .prepare('DELETE FROM tags WHERE id = ? AND user_id = ?')
        .run(id, userId);
      return info.changes > 0;
    },

    /**
     * Which of the given ids exist *and* belong to the caller (ADR-011
     * link-time ownership validation). The route compares the result size
     * against the requested ids; any missing/foreign id yields the generic
     * 400 'one or more tags not found'.
     *
     * @param {number} userId
     * @param {number[]} ids
     * @returns {number[]} the owned subset of ids
     */
    ownedIds(userId, ids) {
      if (ids.length === 0) {
        return [];
      }
      const placeholders = ids.map(() => '?').join(', ');
      return db
        .prepare(
          `SELECT id FROM tags WHERE user_id = ? AND id IN (${placeholders})`
        )
        .all(userId, ...ids)
        .map((row) => row.id);
    },

    /**
     * Full-replace a task's tag set inside one transaction (ADR-011). The
     * caller must have validated the ids via ownedIds() first; both sides
     * of every link are user-owned by construction.
     *
     * @param {number} userId (guard: the task must belong to the caller)
     * @param {number} taskId
     * @param {number[]} tagIds ids to keep (full replace; [] clears all)
     * @returns {boolean} whether the task exists and belongs to the caller
     */
    setTaskTags(userId, taskId, tagIds) {
      const tx = db.transaction(() => {
        const task = db
          .prepare('SELECT id FROM tasks WHERE id = ? AND user_id = ?')
          .get(taskId, userId);
        if (!task) {
          return false;
        }
        db.prepare('DELETE FROM task_tags WHERE task_id = ?').run(taskId);
        const insert = db.prepare(
          'INSERT OR IGNORE INTO task_tags (task_id, tag_id) VALUES (?, ?)'
        );
        for (const tagId of tagIds) {
          insert.run(taskId, tagId);
        }
        return true;
      });
      return tx();
    },

    /**
     * Batched tag load for a page of tasks (ADR-011, no N+1): one query for
     * all task ids, merged in JS by the caller. The join goes through
     * tags.user_id, so foreign links (which cannot exist) stay invisible.
     *
     * @param {number} userId
     * @param {number[]} taskIds
     * @returns {Map<number, Array<{ id: number, name: string }>>}
     */
    tagsForTasks(userId, taskIds) {
      const map = new Map();
      if (taskIds.length === 0) {
        return map;
      }
      const placeholders = taskIds.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT tt.task_id AS task_id, t.id AS id, t.name AS name
             FROM task_tags tt
             JOIN tags t ON t.id = tt.tag_id
            WHERE t.user_id = ? AND tt.task_id IN (${placeholders})
            ORDER BY t.name COLLATE NOCASE ASC, t.id ASC`
        )
        .all(userId, ...taskIds);
      for (const row of rows) {
        const list = map.get(row.task_id) ?? [];
        list.push({ id: row.id, name: row.name });
        map.set(row.task_id, list);
      }
      return map;
    }
  };
}

export default createTagRepo;