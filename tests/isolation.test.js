/**
 * m5 isolation/authorization matrix.
 *
 * Covers every task endpoint (GET list, POST, GET :id, PATCH :id,
 * DELETE :id) for cross-user access, session-cookie integrity, and
 * registration case-insensitivity. Complements the isolation block in
 * tests/tasks.test.js with a full matrix plus auth-level checks.
 */
import { describe, it, expect, afterEach } from 'vitest';

import { buildTestApp, registerUser, createTask, sessionCookie } from './helpers.js';

describe('user isolation and authorization matrix', () => {
  let ctx;

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup();
      ctx = undefined;
    }
  });

  async function twoUsers() {
    ctx = buildTestApp();
    const alice = await registerUser(ctx.app, {
      email: 'alice@example.com',
      password: 'password123',
      name: 'Alice'
    });
    const bob = await registerUser(ctx.app, {
      email: 'bob@example.com',
      password: 'password123',
      name: 'Bob'
    });
    return { app: ctx.app, alice: alice.cookie, bob: bob.cookie };
  }

  describe('full endpoint matrix: B cannot touch A\'s tasks', () => {
    it('GET /api/tasks/:id -> 404 and no data leakage', async () => {
      const { app, alice, bob } = await twoUsers();
      const task = await createTask(app, alice, { title: 'Alice secret plan' });

      const res = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: bob }
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('task not found');
      expect(res.body).not.toContain('Alice secret plan');
    });

    it('PATCH /api/tasks/:id -> 404 and task unchanged', async () => {
      const { app, alice, bob } = await twoUsers();
      const task = await createTask(app, alice);

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: bob },
        payload: { title: 'Hijacked', status: 'done', description: 'owned by bob' }
      });
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain('Hijacked');

      // A's task is byte-for-byte intact.
      const intact = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice }
      });
      expect(intact.json().task).toMatchObject({
        title: 'Test task',
        description: '',
        status: 'todo'
      });
    });

    it('DELETE /api/tasks/:id -> 404 and task survives', async () => {
      const { app, alice, bob } = await twoUsers();
      const task = await createTask(app, alice);

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: bob }
      });
      expect(res.statusCode).toBe(404);

      const stillThere = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice }
      });
      expect(stillThere.statusCode).toBe(200);
    });

    it('GET /api/tasks (list) -> only own tasks for every filter combo', async () => {
      const { app, alice, bob } = await twoUsers();
      await createTask(app, alice, { title: 'ALICE-alpha task' });
      await createTask(app, alice, {
        title: 'ALICE-beta task',
        status: 'in_progress',
        priority: 'high',
        due_at: '2027-01-15T00:00:00.000Z'
      });
      await createTask(app, bob, { title: 'BOB-secret task' });

      // B sees only their own.
      const bList = await app.inject({
        method: 'GET',
        url: '/api/tasks',
        headers: { cookie: bob }
      });
      expect(bList.statusCode).toBe(200);
      const bTitles = bList.json().tasks.map((t) => t.title);
      expect(bTitles).toEqual(['BOB-secret task']);
      expect(bList.body).not.toContain('ALICE');

      // Several filter permutations must never leak across users.
      for (const qs of [
        '?status=todo',
        '?status=in_progress',
        '?status=done',
        '?priority=high',
        '?priority=low',
        '?includeDone=false',
        '?search=task',
        '?search=secret',
        '?sort=due_at&order=asc',
        '?sort=priority&order=desc'
      ]) {
        const aList = await app.inject({
          method: 'GET',
          url: `/api/tasks${qs}`,
          headers: { cookie: alice }
        });
        expect(aList.statusCode, qs).toBe(200);
        expect(aList.body, qs).not.toContain('BOB-secret');
      }
    });

    it('POST /api/tasks creates under the caller, never under another user', async () => {
      const { app, alice, bob } = await twoUsers();
      const aliceMe = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: alice }
      });
      const res = await app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: { cookie: bob },
        payload: { title: 'Posted by bob', user_id: aliceMe.json().user.id }
      });
      // Unknown extra fields are ignored (zod strips them): the task is
      // owned by whoever presents the cookie, never a body-supplied owner.
      expect(res.statusCode).toBe(201);

      // A does not see B's freshly created task.
      const aList = await app.inject({
        method: 'GET',
        url: '/api/tasks?search=Posted%20by%20bob',
        headers: { cookie: alice }
      });
      expect(aList.json().tasks).toEqual([]);

      // Verify actual ownership at the db level.
      const bobUser = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: bob }
      });
      const aliceUser = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: alice }
      });
      expect(res.json().task.user_id).toBe(bobUser.json().user.id);
      expect(res.json().task.user_id).not.toBe(aliceUser.json().user.id);
    });
  });

  describe('registration email case-insensitivity', () => {
    it('rejects the same email in a different case with 409', async () => {
      ctx = buildTestApp();
      const first = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'mixedcase@example.com', password: 'password123', name: 'MC' }
      });
      expect(first.statusCode).toBe(201);

      for (const email of [
        'MIXEDCASE@example.com',
        'mixedCase@EXAMPLE.com',
        'mixedcase@EXAMPLE.COM'
      ]) {
        const dupe = await ctx.app.inject({
          method: 'POST',
          url: '/api/auth/register',
          payload: { email, password: 'password123', name: 'MC2' }
        });
        expect(dupe.statusCode, email).toBe(409);
        expect(dupe.json().error).toBe('email already registered');
      }

      // Only one user row exists.
      const count = ctx.db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
      expect(count).toBe(1);
    });

    it('login also matches emails case-insensitively', async () => {
      ctx = buildTestApp();
      await registerUser(ctx.app, { email: 'casey@example.com', name: 'Casey' });
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'CASEY@example.com', password: 'password123' }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().user.email).toBe('casey@example.com');
    });
  });

  describe('/me session requirements', () => {
    it('returns 401 with no cookie at all', async () => {
      ctx = buildTestApp();
      const res = await ctx.app.inject({ method: 'GET', url: '/api/auth/me' });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('authentication required');
    });

    it('returns 401 with a well-formed but unknown session id', async () => {
      ctx = buildTestApp();
      const res = await ctx.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: 'sessionId=00000000000000000000000000000000' }
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('tampered / forged / mismatched session cookies', () => {
    it('garbage cookie value is rejected with 401', async () => {
      ctx = buildTestApp();
      const res = await ctx.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: 'sessionId=garbage-not-a-real-session' }
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('authentication required');
    });

    it('valid cookie format but wrong secret-forged session id -> 401', async () => {
      ctx = buildTestApp();
      // A 32-hex-char sid with the right shape but that never existed.
      const res = await ctx.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: 'sessionId=deadbeefdeadbeefdeadbeefdeadbeef' }
      });
      expect(res.statusCode).toBe(401);
    });

    it('user A\'s session cookie cannot act as user B (identity is bound)', async () => {
      ctx = buildTestApp();
      const alice = await registerUser(ctx.app, { email: 'a1@example.com', name: 'A1' });
      await registerUser(ctx.app, { email: 'b1@example.com', name: 'B1' });

      const meA = await ctx.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: alice.cookie }
      });
      expect(meA.json().user.email).toBe('a1@example.com');

      // B's cookie from the *register* response is a distinct session; make
      // sure it authenticates as B, not A, and vice versa.
      const bRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'b1@example.com', password: 'password123' }
      });
      const bCookie = sessionCookie(bRes);
      expect(bCookie).toMatch(/^sessionId=/);
      expect(bCookie).not.toBe(alice.cookie);

      const meB = await ctx.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: bCookie }
      });
      expect(meB.json().user.email).toBe('b1@example.com');

      // Re-sending A's cookie still resolves to A even though B just logged
      // in: sessions are per-user and never cross-authenticate.
      const meA2 = await ctx.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: alice.cookie }
      });
      expect(meA2.json().user.email).toBe('a1@example.com');
    });

    it('logout by B does not destroy A\'s session', async () => {
      ctx = buildTestApp();
      const alice = await registerUser(ctx.app, { email: 'a2@example.com', name: 'A2' });
      const bob = await registerUser(ctx.app, { email: 'b2@example.com', name: 'B2' });

      const logout = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie: bob.cookie }
      });
      expect(logout.statusCode).toBe(204);

      // B is out...
      const meB = await ctx.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: bob.cookie }
      });
      expect(meB.statusCode).toBe(401);

      // ...but A is still in.
      const meA = await ctx.app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: alice.cookie }
      });
      expect(meA.statusCode).toBe(200);
    });
  });
});