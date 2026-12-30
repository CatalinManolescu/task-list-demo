/**
 * m8.3 change password + account deletion (ADR-010).
 *
 * Change password: verifies the current password, re-hashes, revokes every
 * other session (current survives). Account deletion: password-confirmed
 * hard delete with FK cascade and session cleanup. Conventions mirror
 * tests/tasks.test.js.
 */
import { describe, it, expect, afterEach } from 'vitest';

import { buildServer } from '../src/server.js';
import { createDb } from '../src/db.js';

import { sessionCookie } from './helpers.js';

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

describe('account management (m8.3)', () => {
  let app;
  let db;

  function setup() {
    db = createDb(':memory:');
    app = buildServer({ db, config: makeConfig() });
    return app;
  }

  async function register(email, name, password = 'password123') {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, password, name }
    });
    expect(res.statusCode).toBe(201);
    return sessionCookie(res);
  }

  async function login(email, password) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password }
    });
    return res.statusCode === 200 ? sessionCookie(res) : undefined;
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

  describe('POST /api/auth/change-password', () => {
    it('rejects unauthenticated callers with 401', async () => {
      setup();
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        payload: { currentPassword: 'password123', newPassword: 'newpassword1' }
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('authentication required');
    });

    it('rejects malformed bodies with 400', async () => {
      setup();
      const cookie = await register('alice@example.com', 'Alice');
      const calls = [
        { currentPassword: 'password123' }, // missing newPassword
        { newPassword: 'newpassword1' }, // missing currentPassword
        { currentPassword: '', newPassword: 'newpassword1' }, // empty current
        { currentPassword: 'password123', newPassword: 'short' }, // < 8 chars
        { currentPassword: 'password123', newPassword: 'x'.repeat(129) } // > 128
      ];
      for (const payload of calls) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/auth/change-password',
          headers: { cookie },
          payload
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe('validation failed');
      }
    });

    it('rejects a wrong current password with 401 invalid credentials', async () => {
      setup();
      const cookie = await register('alice@example.com', 'Alice');
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie },
        payload: { currentPassword: 'wrongpassword', newPassword: 'newpassword1' }
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('invalid credentials');
    });

    it('after success the new password works and the old one fails', async () => {
      setup();
      const cookie = await register('alice@example.com', 'Alice');
      const change = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie },
        payload: { currentPassword: 'password123', newPassword: 'newpassword1' }
      });
      expect(change.statusCode).toBe(204);

      const oldLogin = await login('alice@example.com', 'password123');
      expect(oldLogin).toBeUndefined();

      const newCookie = await login('alice@example.com', 'newpassword1');
      expect(newCookie).toBeTruthy();
    });

    it('revokes other sessions but keeps the current one authenticated', async () => {
      setup();
      const cookie = await register('alice@example.com', 'Alice');
      // Second session for the same user (a "stolen" session).
      const otherCookie = await login('alice@example.com', 'password123');
      expect(otherCookie).toBeTruthy();

      const change = await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie },
        payload: { currentPassword: 'password123', newPassword: 'newpassword1' }
      });
      expect(change.statusCode).toBe(204);

      // The other-session sweep runs just after the response; app.inject
      // resolves before it. Yield a couple of turns so it has landed.
      await new Promise((resolve) => setTimeout(resolve, 20));

      // Current session survives.
      const me = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie }
      });
      expect(me.statusCode).toBe(200);

      // The other session is revoked.
      const meOther = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: otherCookie }
      });
      expect(meOther.statusCode).toBe(401);
    });

    it('does not touch other users sessions', async () => {
      setup();
      const alice = await register('alice@example.com', 'Alice');
      const bob = await register('bob@example.com', 'Bob');

      await app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers: { cookie: alice },
        payload: { currentPassword: 'password123', newPassword: 'newpassword1' }
      });
      const bobMe = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: bob }
      });
      expect(bobMe.statusCode).toBe(200);
    });
  });

  describe('DELETE /api/account', () => {
    it('rejects unauthenticated callers with 401', async () => {
      setup();
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/account',
        payload: { password: 'password123' }
      });
      expect(res.statusCode).toBe(401);
    });

    it('rejects malformed bodies with 400', async () => {
      setup();
      const cookie = await register('alice@example.com', 'Alice');
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/account',
        headers: { cookie },
        payload: {}
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('validation failed');
    });

    it('rejects a wrong password with 401 and keeps the account', async () => {
      setup();
      const cookie = await register('alice@example.com', 'Alice');
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/account',
        headers: { cookie },
        payload: { password: 'wrongpassword' }
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('invalid credentials');

      const me = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie }
      });
      expect(me.statusCode).toBe(200);
    });

    it('deletes the account: tasks cascade away, cookie is cleared, stale cookie → 401', async () => {
      setup();
      const cookie = await register('alice@example.com', 'Alice');
      const task = await createTask(cookie, { title: 'Doomed task' });

      const del = await app.inject({
        method: 'DELETE',
        url: '/api/account',
        headers: { cookie },
        payload: { password: 'password123' }
      });
      expect(del.statusCode).toBe(204);

      // Cookie cleared.
      const setCookie = del.headers['set-cookie'];
      const cleared = Array.isArray(setCookie) ? setCookie.join(' ') : setCookie;
      expect(cleared || '').toMatch(/sessionId=;/);

      // The user row and their tasks are gone (FK cascade).
      const userRow = db.prepare('SELECT id FROM users WHERE email = ?').get('alice@example.com');
      expect(userRow).toBeUndefined();
      const taskRow = db.prepare('SELECT id FROM tasks WHERE id = ?').get(task.id);
      expect(taskRow).toBeUndefined();

      // A stale replay of the old cookie can never authenticate again.
      const me = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie }
      });
      expect(me.statusCode).toBe(401);

      const tasks = await app.inject({
        method: 'GET',
        url: '/api/tasks',
        headers: { cookie }
      });
      expect(tasks.statusCode).toBe(401);
    });

    it('leaves other users data untouched', async () => {
      setup();
      const alice = await register('alice@example.com', 'Alice');
      const bob = await register('bob@example.com', 'Bob');
      await createTask(alice, { title: 'Alice task' });
      const bobTask = await createTask(bob, { title: 'Bob task' });

      const del = await app.inject({
        method: 'DELETE',
        url: '/api/account',
        headers: { cookie: alice },
        payload: { password: 'password123' }
      });
      expect(del.statusCode).toBe(204);

      // Bob's account, session, and task are untouched.
      const bobMe = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: bob }
      });
      expect(bobMe.statusCode).toBe(200);
      const bobTasks = await app.inject({
        method: 'GET',
        url: '/api/tasks',
        headers: { cookie: bob }
      });
      expect(bobTasks.statusCode).toBe(200);
      expect(bobTasks.json().tasks.map((t) => t.id)).toEqual([bobTask.id]);
    });
  });
});