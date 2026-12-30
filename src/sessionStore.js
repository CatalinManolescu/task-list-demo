/**
 * SQLite-backed session store for @fastify/session v11.
 *
 * @fastify/session ships only an in-memory default store, so we provide a
 * small better-sqlite3-backed store (see ADR-003 in .ai/decisions.md).
 *
 * The store contract (from @fastify/session's README):
 *   set(sessionStoreId, session, callback)
 *   get(sessionStoreId, callback)
 *   compareAndSet(sessionStoreId, expectedGeneration, session, callback)
 *   destroy(sessionStoreId, callback)
 *
 * `compareAndSet` must replace the session only when the stored
 * `__fastifySessionMetadata.generation` matches `expectedGeneration` (or the
 * session has no metadata, in which case the generation is the store id).
 * Missing/stale generations must produce an error with `code = 'ENOENT'`.
 */

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days, rolling
const DEFAULT_GC_INTERVAL_MS = 60 * 60 * 1000; // sweep expired rows hourly

function generationOf(session, fallbackId) {
  return session?.__fastifySessionMetadata?.generation ?? fallbackId;
}

/**
 * @param {import('better-sqlite3').Database} db A migrated database handle
 *   (migration 1 creates the `sessions` table).
 * @param {object} [opts]
 * @param {number} [opts.ttlMs] Rolling session TTL (default 7 days).
 * @param {number} [opts.gcIntervalMs] Expired-session sweep interval;
 *   0 disables the timer (tests). Defaults to 1 hour.
 * @returns {{ set: Function, get: Function, compareAndSet: Function, destroy: Function, gc: Function, close: Function }}
 */
export function createSessionStore(db, opts = {}) {
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const gcIntervalMs = opts.gcIntervalMs ?? DEFAULT_GC_INTERVAL_MS;

  const insertStmt = db.prepare(
    'INSERT OR REPLACE INTO sessions (sid, data, expires) VALUES (?, ?, ?)'
  );
  const updateStmt = db.prepare(
    'UPDATE sessions SET data = ?, expires = ? WHERE sid = ?'
  );
  const selectStmt = db.prepare('SELECT data, expires FROM sessions WHERE sid = ?');
  const deleteStmt = db.prepare('DELETE FROM sessions WHERE sid = ?');
  const deleteExpiredStmt = db.prepare(
    'DELETE FROM sessions WHERE expires <= ?'
  );

  function serialize(session) {
    return {
      data: JSON.stringify(session),
      expires: Date.now() + ttlMs
    };
  }

  function notFound() {
    const err = new Error('Session does not exist');
    err.code = 'ENOENT';
    return err;
  }

  /**
   * Delete expired session rows. Exposed for tests; the periodic timer below
   * calls it. Returns the number of rows removed.
   */
  function gc() {
    return deleteExpiredStmt.run(Date.now()).changes;
  }

  /**
   * Current-session-aware user revocation (ADR-010). @fastify/session v11
   * keeps the store key private (a symbol inside the Session object) and
   * the cookie payload encrypted, so the route cannot hand us the current
   * sid directly. Instead it stamps a fresh per-request nonce onto the
   * session (saved by @fastify/session after the handler returns); the row
   * carrying that nonce *is* the current session, and every other
   * unexpired row of the user is revoked. Must be called after the
   * response flushes the session. Returns the number of revoked rows.
   *
   * @param {number} userId
   * @param {string} nonce Value stamped onto the current session payload.
   */
  function revokeOtherSessionsForUser(userId, nonce) {
    return db
      .prepare(
        `DELETE FROM sessions
          WHERE json_extract(data, '$.userId') = ?
            AND (json_extract(data, '$.__currentNonce') IS NULL
                 OR json_extract(data, '$.__currentNonce') != ?)
            AND expires > ?`
      )
      .run(userId, nonce, Date.now()).changes;
  }

  /**
   * Unconditional user revocation (account deletion, ADR-010): removes
   * every session row of the user, including the one that triggered the
   * deletion. Unlike revokeOtherSessionsForUser this is safe to call
   * inline in a handler because no "current" session must survive.
   *
   * @param {number} userId
   * @returns {number} Number of revoked rows.
   */
  function revokeAllSessionsForUser(userId) {
    return db
      .prepare(
        `DELETE FROM sessions WHERE json_extract(data, '$.userId') = ?`
      )
      .run(userId).changes;
  }

  // Periodic sweep of expired rows. unref() so the timer never holds the
  // process open; pass gcIntervalMs: 0 to disable (tests).
  let timer = null;
  if (gcIntervalMs > 0) {
    timer = setInterval(gc, gcIntervalMs);
    timer.unref();
  }

  return {
    gc,
    revokeOtherSessionsForUser,
    revokeAllSessionsForUser,

    close() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    set(sessionStoreId, session, callback) {
      try {
        const { data, expires } = serialize(session);
        insertStmt.run(sessionStoreId, data, expires);
        callback();
      } catch (err) {
        callback(err);
      }
    },

    get(sessionStoreId, callback) {
      try {
        const row = selectStmt.get(sessionStoreId);
        if (!row) {
          callback(null, undefined);
          return;
        }
        // Expired rows are treated as missing immediately (without waiting
        // for the periodic sweep; the rolling TTL only re-stamps on save)
        // and deleted on sight.
        if (row.expires <= Date.now()) {
          deleteStmt.run(sessionStoreId);
          callback(null, undefined);
          return;
        }
        callback(null, JSON.parse(row.data));
      } catch (err) {
        callback(err);
      }
    },

    compareAndSet(sessionStoreId, expectedGeneration, session, callback) {
      try {
        db.transaction(() => {
          const row = selectStmt.get(sessionStoreId);
          if (!row) {
            throw notFound();
          }
          // Treat expired rows as missing here too, consistent with get().
          if (row.expires <= Date.now()) {
            throw notFound();
          }
          const current = JSON.parse(row.data);
          if (generationOf(current, sessionStoreId) !== expectedGeneration) {
            throw notFound();
          }
          const { data, expires } = serialize(session);
          updateStmt.run(data, expires, sessionStoreId);
        })();
        callback();
      } catch (err) {
        callback(err);
      }
    },

    destroy(sessionStoreId, callback) {
      try {
        deleteStmt.run(sessionStoreId);
        callback();
      } catch (err) {
        callback(err);
      }
    }
  };
}

export default createSessionStore;