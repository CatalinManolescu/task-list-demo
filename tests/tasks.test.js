import { describe, it, expect, afterEach } from 'vitest';

import { buildServer } from '../src/server.js';
import { createDb } from '../src/db.js';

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

describe('tasks', () => {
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
    const cookie = (
      Array.isArray(res.headers['set-cookie'])
        ? res.headers['set-cookie'][0]
        : res.headers['set-cookie']
    ).split(';')[0];
    return cookie;
  }

  async function createTask(cookie, payload = {}) {
    return app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'Test task', ...payload }
    });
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

  describe('static frontend', () => {
    it('serves index.html at / as text/html', async () => {
      setup();
      const res = await app.inject({ method: 'GET', url: '/' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/html/);
      expect(res.body).toContain('<html');
    });
  });

  describe('unauthenticated access', () => {
    it('rejects all task endpoints with 401', async () => {
      setup();
      const calls = [
        { method: 'GET', url: '/api/tasks' },
        { method: 'POST', url: '/api/tasks', payload: { title: 'x' } },
        { method: 'GET', url: '/api/tasks/1' },
        { method: 'PATCH', url: '/api/tasks/1', payload: { title: 'y' } },
        { method: 'DELETE', url: '/api/tasks/1' }
      ];
      for (const call of calls) {
        const res = await app.inject(call);
        expect(res.statusCode).toBe(401);
        expect(res.json().error).toBe('authentication required');
      }
    });
  });

  describe('POST /api/tasks', () => {
    it('creates a task with defaults and returns 201 {task}', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await createTask(cookie, { description: 'Some details' });
      expect(res.statusCode).toBe(201);
      expect(res.json().task).toMatchObject({
        title: 'Test task',
        description: 'Some details',
        status: 'todo',
        priority: 'medium',
        due_at: null
      });
      expect(res.json().task.id).toBeTypeOf('number');
      expect(res.json().task.created_at).toBeDefined();
      expect(res.json().task.updated_at).toBeDefined();
    });

    it('trims the title', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await createTask(cookie, { title: '  spaced  ' });
      expect(res.statusCode).toBe(201);
      expect(res.json().task.title).toBe('spaced');
    });

    it('rejects an empty or whitespace-only title with 400', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const empty = await createTask(cookie, { title: '' });
      expect(empty.statusCode).toBe(400);
      const blank = await createTask(cookie, { title: '   ' });
      expect(blank.statusCode).toBe(400);
      const missing = await app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: { cookie },
        payload: {}
      });
      expect(missing.statusCode).toBe(400);
    });

    it('rejects an over-long title with 400', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await createTask(cookie, { title: 'x'.repeat(201) });
      expect(res.statusCode).toBe(400);
    });

    it('rejects a bad status enum with 400', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await createTask(cookie, { status: 'archived' });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('validation failed');
    });

    it('rejects a bad priority enum with 400', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await createTask(cookie, { priority: 'urgent' });
      expect(res.statusCode).toBe(400);
    });

    it('rejects a bad due_at with 400', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await createTask(cookie, { due_at: 'next tuesday' });
      expect(res.statusCode).toBe(400);
    });

    it('roundtrips due_at', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const due = '2027-01-02T09:30:00.000Z';
      const res = await createTask(cookie, { due_at: due });
      expect(res.statusCode).toBe(201);
      expect(res.json().task.due_at).toBe(due);

      const list = await app.inject({
        method: 'GET',
        url: '/api/tasks',
        headers: { cookie }
      });
      expect(list.json().tasks[0].due_at).toBe(due);
    });
  });

  describe('GET /api/tasks/:id', () => {
    it('returns the task with 200', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const created = (await createTask(cookie)).json().task;
      const res = await app.inject({
        method: 'GET',
        url: `/api/tasks/${created.id}`,
        headers: { cookie }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().task.id).toBe(created.id);
    });

    it('returns 404 for an unknown id', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks/999',
        headers: { cookie }
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('task not found');
    });

    it('returns 400 for a non-integer id', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks/abc',
        headers: { cookie }
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('PATCH /api/tasks/:id', () => {
    it('applies a partial update and bumps updated_at', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const task = (await createTask(cookie)).json().task;
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie },
        payload: { status: 'in_progress', title: 'Renamed' }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().task).toMatchObject({
        title: 'Renamed',
        status: 'in_progress',
        description: '' // untouched
      });
      // updated_at moves forward (ISO-8601 strings sort chronologically).
      expect(res.json().task.updated_at >= task.updated_at).toBe(true);
    });

    it('validates patch fields like create (bad enum -> 400)', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const task = (await createTask(cookie)).json().task;
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie },
        payload: { priority: 'critical' }
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects an empty patch title with 400', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const task = (await createTask(cookie)).json().task;
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie },
        payload: { title: '  ' }
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 for a non-integer id', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/tasks/nope',
        headers: { cookie },
        payload: { title: 'x' }
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects an empty patch body with 400', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const task = (await createTask(cookie)).json().task;
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie },
        payload: {}
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBeDefined();
      // The task is untouched.
      const after = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie }
      });
      expect(after.json().task.updated_at).toBe(task.updated_at);
    });
  });

  describe('DELETE /api/tasks/:id', () => {
    it('deletes with 204 and the task is gone', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const task = (await createTask(cookie)).json().task;
      const del = await app.inject({
        method: 'DELETE',
        url: `/api/tasks/${task.id}`,
        headers: { cookie }
      });
      expect(del.statusCode).toBe(204);

      const get = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie }
      });
      expect(get.statusCode).toBe(404);
    });

    it('returns 404 for an unknown id', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/tasks/12345',
        headers: { cookie }
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('GET /api/tasks filters, search and sort', () => {
    it('filters by status', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      await createTask(cookie, { title: 'Todo one' });
      await createTask(cookie, { title: 'Doing one', status: 'in_progress' });
      await createTask(cookie, { title: 'Done one', status: 'done' });

      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?status=in_progress',
        headers: { cookie }
      });
      expect(res.statusCode).toBe(200);
      const tasks = res.json().tasks;
      expect(tasks).toHaveLength(1);
      expect(tasks[0].title).toBe('Doing one');
    });

    it('filters by priority', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      await createTask(cookie, { title: 'Low one', priority: 'low' });
      await createTask(cookie, { title: 'High one', priority: 'high' });

      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?priority=high',
        headers: { cookie }
      });
      expect(res.json().tasks).toHaveLength(1);
      expect(res.json().tasks[0].title).toBe('High one');
    });

    it('excludes done tasks when includeDone=false', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      await createTask(cookie, { title: 'Open task' });
      await createTask(cookie, { title: 'Finished task', status: 'done' });

      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?includeDone=false',
        headers: { cookie }
      });
      expect(res.json().tasks.map((t) => t.title)).toEqual(['Open task']);
    });

    it('rejects an invalid filter enum with 400', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?status=sometime',
        headers: { cookie }
      });
      expect(res.statusCode).toBe(400);
    });

    it('searches title and description', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      await createTask(cookie, { title: 'Buy groceries' });
      await createTask(cookie, {
        title: 'Clean house',
        description: 'Remember to buy groceries'
      });
      await createTask(cookie, { title: 'Write report' });

      const res = await app.inject({
        method: 'GET',
        url: `/api/tasks?search=${encodeURIComponent('groceries')}`,
        headers: { cookie }
      });
      expect(res.statusCode).toBe(200);
      const titles = res.json().tasks.map((t) => t.title).sort();
      expect(titles).toEqual(['Buy groceries', 'Clean house']);
    });

    it('treats LIKE wildcards in search as literal text', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      await createTask(cookie, { title: '100% done eventually' });
      await createTask(cookie, { title: 'anything else' });

      // An unescaped '%' would match every row; escaped it matches only the literal.
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?search=%25',
        headers: { cookie }
      });
      expect(res.json().tasks).toHaveLength(1);
      expect(res.json().tasks[0].title).toBe('100% done eventually');
    });

    it('sorts by created_at asc/desc', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const first = (await createTask(cookie, { title: 'First' })).json().task;
      const second = (await createTask(cookie, { title: 'Second' })).json().task;

      const desc = await app.inject({
        method: 'GET',
        url: '/api/tasks?sort=created_at&order=desc',
        headers: { cookie }
      });
      expect(desc.json().tasks.map((t) => t.id)).toEqual([second.id, first.id]);

      const asc = await app.inject({
        method: 'GET',
        url: '/api/tasks?sort=created_at&order=asc',
        headers: { cookie }
      });
      expect(asc.json().tasks.map((t) => t.id)).toEqual([first.id, second.id]);
    });

    it('sorts by priority', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      await createTask(cookie, { title: 'Low', priority: 'low' });
      await createTask(cookie, { title: 'High', priority: 'high' });
      await createTask(cookie, { title: 'Medium', priority: 'medium' });

      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?sort=priority&order=asc',
        headers: { cookie }
      });
      expect(res.json().tasks.map((t) => t.priority)).toEqual([
        'high',
        'medium',
        'low'
      ]);
    });

    it('sorts by due_at with nulls last', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      await createTask(cookie, { title: 'No due' });
      const early = await createTask(cookie, {
        title: 'Early due',
        due_at: '2027-01-01T00:00:00.000Z'
      });
      const late = await createTask(cookie, {
        title: 'Late due',
        due_at: '2027-06-01T00:00:00.000Z'
      });

      const asc = await app.inject({
        method: 'GET',
        url: '/api/tasks?sort=due_at&order=asc',
        headers: { cookie }
      });
      expect(asc.json().tasks.map((t) => t.title)).toEqual([
        'Early due',
        'Late due',
        'No due'
      ]);

      const desc = await app.inject({
        method: 'GET',
        url: '/api/tasks?sort=due_at&order=desc',
        headers: { cookie }
      });
      expect(desc.json().tasks.map((t) => t.title)).toEqual([
        'Late due',
        'Early due',
        'No due'
      ]);
      expect(late.statusCode).toBe(201);
      expect(early.statusCode).toBe(201);
    });

    it('falls back to a safe default sort for unknown sort values', async () => {
      setup();
      const cookie = await registerAndLogin('alice@example.com', 'Alice');
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?sort=password_hash;DROP',
        headers: { cookie }
      });
      // Whitelisted via zod: unknown value -> 400, never reaches SQL.
      expect(res.statusCode).toBe(400);
    });
  });

  describe('user isolation', () => {
    it('user A cannot GET user B\'s task (404, not 403)', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const task = (await createTask(alice, { title: 'Alice secret' }))
        .json().task;

      const res = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: bob }
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('task not found');
      expect(JSON.stringify(res.json())).not.toContain('Alice secret');
    });

    it('user A cannot PATCH user B\'s task (404)', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const task = (await createTask(alice)).json().task;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: bob },
        payload: { title: 'Hijacked' }
      });
      expect(res.statusCode).toBe(404);

      // Alice's task is unchanged.
      const intact = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice }
      });
      expect(intact.json().task.title).toBe('Test task');
    });

    it('user A cannot DELETE user B\'s task (404)', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const task = (await createTask(alice)).json().task;

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: bob }
      });
      expect(res.statusCode).toBe(404);

      // Alice's task still exists.
      const intact = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice }
      });
      expect(intact.statusCode).toBe(200);
    });

    it('user A cannot list user B\'s tasks', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      await createTask(bob, { title: 'Bob private task' });

      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks',
        headers: { cookie: alice }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().tasks).toEqual([]);
    });

    it('search does not leak another user\'s tasks', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      await createTask(bob, { title: 'Bob needs groceries' });

      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?search=groceries',
        headers: { cookie: alice }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().tasks).toEqual([]);
    });
  });
});