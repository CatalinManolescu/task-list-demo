/**
 * m8.2 soft delete (ADR-009): DELETE soft-deletes into a trash view with
 * restore/permanent-purge routes, lazy 30-day TTL, and the app-wide
 * 404-not-403 isolation rule for every trash operation.
 *
 * Conventions mirror tests/tasks.test.js (inline makeConfig, registerAndLogin).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';

import { buildServer } from '../src/server.js';
import { createDb } from '../src/db.js';
import { makeTempDir, buildTestApp } from './helpers.js';

const TEST_SECRET = 'a-test-session-secret-with-at-least-32-chars';

function makeConfig(overrides = {}) {
  return {
    port: 0,
    host: '127.0.0.1',
    sessionSecret: TEST_SECRET,
    nodeEnv: 'test',
    dbPath: ':memory:',
    ...overrides
  };
}

describe('soft delete (m8.2)', () => {
  let app;
  let db;

  function setup() {
    db = createDb(':memory:');
    app = buildServer({ db, config: makeConfig() });
    return app;
  }

  async function registerAndLogin(email, name) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, password: 'password123', name }
    });
    expect(res.statusCode).toBe(201);
    const raw = res.headers['set-cookie'];
    return (Array.isArray(raw) ? raw[0] : raw).split(';')[0];
  }

  async function createTask(cookie, payload = {}) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'Test task', ...payload }
    });
    expect(res.statusCode).toBe(201);
    return res.json().task;
  }

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    if (db) {
      db.close();
      db = undefined;
    }
  });

  describe('GET /api/tasks/trash', () => {
    it('rejects unauthenticated access with 401', async () => {
      setup();
      const res = await app.inject({ method: 'GET', url: '/api/tasks/trash' });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('authentication required');
    });

    it('lists only the caller’s trashed tasks, newest-deleted first', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      await registerAndLogin('bob@example.com', 'Bob');

      const a1 = await createTask(alice, { title: 'A1' });
      const a2 = await createTask(alice, { title: 'A2' });

      // Trash a1 then a2 so a2 is newest.
      expect(
        (
          await app.inject({ method: 'DELETE', url: `/api/tasks/${a1.id}`, headers: { cookie: alice } })
        ).statusCode
      ).toBe(204);
      expect(
        (
          await app.inject({ method: 'DELETE', url: `/api/tasks/${a2.id}`, headers: { cookie: alice } })
        ).statusCode
      ).toBe(204);

      const res = await app.inject({ method: 'GET', url: '/api/tasks/trash', headers: { cookie: alice } });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.total).toBe(2);
      expect(body.tasks.map((t) => t.id)).toEqual([a2.id, a1.id]);
      expect(body.tasks[0].deleted_at).toBeTruthy();
    });
  });

  describe('isolation (404, never 403)', () => {
    it('cross-user restore of another user’s trashed task → 404', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const task = await createTask(alice, { title: 'Alice task' });
      await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}`, headers: { cookie: alice } });

      const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/restore`, headers: { cookie: bob } });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('task not found');
    });

    it('cross-user permanent delete of another user’s trashed task → 404', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const task = await createTask(alice, { title: 'Alice task' });
      await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}`, headers: { cookie: alice } });

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/tasks/${task.id}/permanent`,
        headers: { cookie: bob }
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('task not found');
    });

    it('cross-user GET of another user’s trashed task → 404', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const task = await createTask(alice, { title: 'Alice task' });
      await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}`, headers: { cookie: alice } });

      const res = await app.inject({ method: 'GET', url: `/api/tasks/${task.id}`, headers: { cookie: bob } });
      expect(res.statusCode).toBe(404);
    });

    it('missing ids on restore/permanent → 404; malformed ids → 400', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');

      const missingRestore = await app.inject({
        method: 'POST',
        url: '/api/tasks/99999/restore',
        headers: { cookie: alice }
      });
      expect(missingRestore.statusCode).toBe(404);

      const missingPurge = await app.inject({
        method: 'DELETE',
        url: '/api/tasks/99999/permanent',
        headers: { cookie: alice }
      });
      expect(missingPurge.statusCode).toBe(404);

      const malformed = await app.inject({
        method: 'POST',
        url: '/api/tasks/abc/restore',
        headers: { cookie: alice }
      });
      expect(malformed.statusCode).toBe(400);

      const malformedPurge = await app.inject({
        method: 'DELETE',
        url: '/api/tasks/1.5/permanent',
        headers: { cookie: alice }
      });
      expect(malformedPurge.statusCode).toBe(400);
    });

    it('restore/permanent/trash endpoints reject unauthenticated callers with 401', async () => {
      setup();
      const calls = [
        { method: 'POST', url: '/api/tasks/1/restore' },
        { method: 'DELETE', url: '/api/tasks/1/permanent' },
        { method: 'GET', url: '/api/tasks/trash' }
      ];
      for (const call of calls) {
        const res = await app.inject(call);
        expect(res.statusCode).toBe(401);
      }
    });
  });

  describe('soft delete visibility', () => {
    it('deleted task is invisible to list, count, get, and patch', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const a = await createTask(alice, { title: 'Keep' });
      const b = await createTask(alice, { title: 'Gone' });

      await app.inject({ method: 'DELETE', url: `/api/tasks/${b.id}`, headers: { cookie: alice } });

      const list = await app.inject({ method: 'GET', url: '/api/tasks', headers: { cookie: alice } });
      expect(list.json().tasks.map((t) => t.id)).toEqual([a.id]);
      expect(list.json().total).toBe(1);

      const get = await app.inject({ method: 'GET', url: `/api/tasks/${b.id}`, headers: { cookie: alice } });
      expect(get.statusCode).toBe(404);

      const patch = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${b.id}`,
        headers: { cookie: alice },
        payload: { title: 'revived?' }
      });
      expect(patch.statusCode).toBe(404);
    });

    it('double-delete of the same task → 404 the second time', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const task = await createTask(alice);

      const first = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}`, headers: { cookie: alice } });
      expect(first.statusCode).toBe(204);

      const second = await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}`, headers: { cookie: alice } });
      expect(second.statusCode).toBe(404);
      expect(second.json().error).toBe('task not found');
    });

    it('restore of a non-trashed task → 404', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const task = await createTask(alice);

      const res = await app.inject({
        method: 'POST',
        url: `/api/tasks/${task.id}/restore`,
        headers: { cookie: alice }
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('task not found');
    });

    it('purge of an active (non-trashed) task → 404 and the task survives', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const task = await createTask(alice);

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/tasks/${task.id}/permanent`,
        headers: { cookie: alice }
      });
      expect(res.statusCode).toBe(404);

      const get = await app.inject({ method: 'GET', url: `/api/tasks/${task.id}`, headers: { cookie: alice } });
      expect(get.statusCode).toBe(200);
    });

    it('restore brings the task back to the active list', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const task = await createTask(alice, { title: 'Restore me' });
      await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}`, headers: { cookie: alice } });

      const restore = await app.inject({
        method: 'POST',
        url: `/api/tasks/${task.id}/restore`,
        headers: { cookie: alice }
      });
      expect(restore.statusCode).toBe(204);

      const get = await app.inject({ method: 'GET', url: `/api/tasks/${task.id}`, headers: { cookie: alice } });
      expect(get.statusCode).toBe(200);

      const trash = await app.inject({ method: 'GET', url: '/api/tasks/trash', headers: { cookie: alice } });
      expect(trash.json().total).toBe(0);
    });

    it('permanent delete removes the task irreversibly', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const task = await createTask(alice);
      await app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}`, headers: { cookie: alice } });

      const purge = await app.inject({
        method: 'DELETE',
        url: `/api/tasks/${task.id}/permanent`,
        headers: { cookie: alice }
      });
      expect(purge.statusCode).toBe(204);

      const trash = await app.inject({ method: 'GET', url: '/api/tasks/trash', headers: { cookie: alice } });
      expect(trash.json().total).toBe(0);

      const get = await app.inject({ method: 'GET', url: `/api/tasks/${task.id}`, headers: { cookie: alice } });
      expect(get.statusCode).toBe(404);

      const restoreAgain = await app.inject({
        method: 'POST',
        url: `/api/tasks/${task.id}/restore`,
        headers: { cookie: alice }
      });
      expect(restoreAgain.statusCode).toBe(404);
    });
  });

  describe('lazy TTL sweep (30-day retention)', () => {
    function trashTaskAt(userId, id, deletedAtIso) {
      db.prepare('UPDATE tasks SET deleted_at = ? WHERE id = ? AND user_id = ?').run(
        deletedAtIso,
        id,
        userId
      );
    }

    it('purges rows trashed more than 30 days ago when the trash is served; newer rows survive', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const old = await createTask(alice, { title: 'Old' });
      const fresh = await createTask(alice, { title: 'Fresh' });

      const userId = db.prepare('SELECT id FROM users WHERE email = ?').get('alice@example.com').id;
      const now = Date.now();
      const dayMs = 24 * 60 * 60 * 1000;
      trashTaskAt(userId, old.id, new Date(now - 31 * dayMs).toISOString());
      trashTaskAt(userId, fresh.id, new Date(now - 1 * dayMs).toISOString());

      const res = await app.inject({ method: 'GET', url: '/api/tasks/trash', headers: { cookie: alice } });
      expect(res.statusCode).toBe(200);
      expect(res.json().total).toBe(1);
      expect(res.json().tasks.map((t) => t.id)).toEqual([fresh.id]);

      // The purged row is gone from the database entirely.
      const row = db.prepare('SELECT id FROM tasks WHERE id = ?').get(old.id);
      expect(row).toBeUndefined();
    });
  });

  describe('restart-style persistence', () => {
    it('trash state survives an app/db restart on the same file', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'softdelete.db');

      const first = buildTestApp({ dbPath });
      try {
        const reg = await first.app.inject({
          method: 'POST',
          url: '/api/auth/register',
          payload: { email: 'alice@example.com', password: 'password123', name: 'Alice' }
        });
        const cookie = (
          Array.isArray(reg.headers['set-cookie'])
            ? reg.headers['set-cookie'][0]
            : reg.headers['set-cookie']
        ).split(';')[0];

        const create = await first.app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { cookie },
          payload: { title: 'Persisted' }
        });
        const task = create.json().task;

        await first.app.inject({ method: 'DELETE', url: `/api/tasks/${task.id}`, headers: { cookie } });
      } finally {
        await first.app.close();
        first.db.close();
      }

      const second = buildTestApp({ dbPath });
      try {
        const login = await second.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { email: 'alice@example.com', password: 'password123' }
        });
        const cookie = (
          Array.isArray(login.headers['set-cookie'])
            ? login.headers['set-cookie'][0]
            : login.headers['set-cookie']
        ).split(';')[0];

        const trash = await second.app.inject({ method: 'GET', url: '/api/tasks/trash', headers: { cookie } });
        expect(trash.statusCode).toBe(200);
        expect(trash.json().total).toBe(1);

        const restore = await second.app.inject({
          method: 'POST',
          url: `/api/tasks/1/restore`,
          headers: { cookie }
        });
        expect(restore.statusCode).toBe(204);

        const list = await second.app.inject({ method: 'GET', url: '/api/tasks', headers: { cookie } });
        expect(list.json().total).toBe(1);
      } finally {
        await second.app.close();
        second.db.close();
      }
    });
  });
});