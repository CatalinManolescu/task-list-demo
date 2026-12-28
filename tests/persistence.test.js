/**
 * m5 persistence tests: file-based SQLite under os.tmpdir(), full
 * close/reopen cycles simulating process restarts, migration idempotency,
 * and FK cascade behavior.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';

import { buildTestApp, makeTempDir, makeConfig, registerUser, createTask, sessionCookie } from './helpers.js';
import { createDb } from '../src/db.js';
import { buildServer } from '../src/server.js';
import { runMigrations, MIGRATIONS } from '../src/schema.js';

describe('persistence across restarts', () => {
  let ctx;

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup();
      ctx = undefined;
    }
  });

  it('users, sessions and tasks survive a full close/reopen', async () => {
    // Explicit file path in a fresh temp dir: the whole point is that state
    // outlives the app/db handles, so no default in-memory db here.
    const tmpDir = makeTempDir('task-list-persist-');
    ctx = buildTestApp({ dbPath: join(tmpDir, 'tasks.db') });
    const { app, db, dbPath } = ctx;

    // "First run": two users, tasks for both, capture login cookies.
    const alice = await registerUser(app, {
      email: 'persist-alice@example.com',
      password: 'password123',
      name: 'Persist Alice'
    });
    await registerUser(app, {
      email: 'persist-bob@example.com',
      password: 'password123',
      name: 'Persist Bob'
    });
    const a1 = await createTask(app, alice.cookie, {
      title: 'Survive the restart',
      description: 'If I am still here, persistence works.',
      status: 'in_progress',
      priority: 'high',
      due_at: '2027-03-01T10:00:00.000Z'
    });
    await createTask(app, alice.cookie, { title: 'Second task', status: 'done' });

    // Re-login explicitly so we hold a login-issued cookie, then close
    // everything hard (simulating a process kill followed by restart).
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'persist-alice@example.com', password: 'password123' }
    });
    const cookie = sessionCookie(login);

    await app.close();
    db.close();

    // "Second run": brand-new db handle + server on the same file.
    const db2 = createDb(dbPath);
    const app2 = buildServer({ db: db2, config: makeConfig() });

    // Session from before the restart still authenticates (SQLite-backed store).
    const me = await app2.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie }
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe('persist-alice@example.com');

    // Login works with the original credentials.
    const relogin = await app2.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'persist-alice@example.com', password: 'password123' }
    });
    expect(relogin.statusCode).toBe(200);

    // Tasks are intact field-for-field.
    const list = await app2.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { cookie }
    });
    expect(list.statusCode).toBe(200);
    const titles = list.json().tasks.map((t) => t.title).sort();
    expect(titles).toEqual(['Second task', 'Survive the restart']);

    const got = await app2.inject({
      method: 'GET',
      url: `/api/tasks/${a1.id}`,
      headers: { cookie }
    });
    expect(got.json().task).toMatchObject({
      id: a1.id,
      title: 'Survive the restart',
      description: 'If I am still here, persistence works.',
      status: 'in_progress',
      priority: 'high',
      due_at: '2027-03-01T10:00:00.000Z'
    });

    // New writes after restart still work and are visible to a third handle.
    const created = await app2.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'Post-restart task' }
    });
    expect(created.statusCode).toBe(201);

    await app2.close();
    db2.close();

    const db3 = createDb(dbPath);
    const row = db3.prepare('SELECT title FROM tasks WHERE id = ?').get(created.json().task.id);
    expect(row.title).toBe('Post-restart task');
    db3.close();
  });

  it('the migration runner is idempotent across repeated opens', async () => {
    const tmpDir = makeTempDir('task-list-migrate-');
    ctx = buildTestApp({ dbPath: join(tmpDir, 'tasks.db') });
    const { db, dbPath } = ctx;

    // buildTestApp already ran migrations once via buildServer. Run again
    // on the same handle and then on a fresh handle: both must apply zero
    // pending migrations and leave data untouched.
    const pendingSameHandle = runMigrations(db);
    expect(pendingSameHandle).toBe(0);

    const appliedBefore = db.prepare('SELECT COUNT(*) AS n FROM _migrations').get().n;

    // Insert data, then reopen the file with a second handle and migrate
    // that one too.
    await registerUser(ctx.app, { email: 'idem@example.com', password: 'password123', name: 'Idem' });
    const db2 = createDb(dbPath);
    const pendingSecondHandle = runMigrations(db2);
    expect(pendingSecondHandle).toBe(0);

    // No duplicate migration rows, no data loss, tables all present.
    const appliedAfter = db.prepare('SELECT COUNT(*) AS n FROM _migrations').get().n;
    expect(appliedAfter).toBe(appliedBefore);
    expect(appliedBefore).toBe(MIGRATIONS.length);
    const users = db2.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    expect(users).toBe(1);
    for (const table of ['users', 'sessions', 'tasks', '_migrations']) {
      const exists = db2
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
        .get(table);
      expect(exists, table).toBeTruthy();
    }
    db2.close();
    // Reopen a third time for good measure: still zero pending.
    const db3 = createDb(dbPath);
    expect(runMigrations(db3)).toBe(0);
    db3.close();

    await ctx.app.close();
    await db.close();
  });

  it('deleting a user row cascades task removal (FK ON DELETE CASCADE)', async () => {
    ctx = buildTestApp();
    const { app, db } = ctx;

    const alice = await registerUser(app, { email: 'cascade@example.com', password: 'password123', name: 'Cascade' });
    const bob = await registerUser(app, { email: 'witness@example.com', password: 'password123', name: 'Witness' });
    const aTask = await createTask(app, alice.cookie, { title: 'Doomed task' });
    await createTask(app, alice.cookie, { title: 'Also doomed' });
    const bTask = await createTask(app, bob.cookie, { title: 'Not doomed' });

    // FK enforcement is ON (createDb sets foreign_keys = ON), so the delete
    // must cascade to tasks rather than fail or orphan rows.
    expect(() => db.prepare('DELETE FROM users WHERE id = ?').run(alice.user.id)).not.toThrow();

    const aliceTasks = db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE user_id = ?').get(alice.user.id);
    expect(aliceTasks.n).toBe(0);
    const bobTaskRow = db.prepare('SELECT title FROM tasks WHERE id = ?').get(bTask.id);
    expect(bobTaskRow.title).toBe('Not doomed');
    expect(aTask.id).not.toBe(bTask.id);

    // No orphaned rows anywhere.
    const orphans = db
      .prepare('SELECT COUNT(*) AS n FROM tasks WHERE user_id NOT IN (SELECT id FROM users)')
      .get().n;
    expect(orphans).toBe(0);

    // The deleted user's session can no longer authenticate (requireAuth
    // re-reads the user row on every request).
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: alice.cookie }
    });
    expect(me.statusCode).toBe(401);
  });

  it('FK enforcement actually rejects an invalid task insert', async () => {
    ctx = buildTestApp();
    const { db } = ctx;

    // Direct insert with a non-existent user must fail: proves foreign_keys
    // is really ON, which the cascade test above relies on.
    expect(() =>
      db
        .prepare('INSERT INTO tasks (user_id, title) VALUES (99999, ?)')
        .run('orphan')
    ).toThrow(/FOREIGN KEY/);
  });
});