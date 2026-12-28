/**
 * m5 failure/malformed-input scenarios.
 *
 * Only assertions matching CURRENT behavior are included; each documents
 * the observed behavior in a comment. DB-closed-mid-request handling was
 * intentionally left out of scope (unreliable to simulate through
 * app.inject — see task brief).
 */
import { describe, it, expect, afterEach } from 'vitest';

import { buildTestApp, registerUser, createTask, sessionCookie } from './helpers.js';

describe('malformed request handling', () => {
  let ctx;
  let cookie;

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup();
      ctx = undefined;
    }
  });

  async function setup() {
    ctx = buildTestApp();
    ({ cookie } = await registerUser(ctx.app, {
      email: 'failure@example.com',
      name: 'Failure'
    }));
    return ctx;
  }

  it('POST with a non-JSON content-type does not reach the schema as an object', async () => {
    await setup();
    // Current behavior: fastify accepts text/plain bodies as strings, then
    // the zod schema rejects the string with a 400 `validation failed`
    // (path "" — the whole body is the offending value). No crash, no 500.
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie, 'content-type': 'text/plain' },
      payload: 'title=hacked'
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation failed');
  });

  it('POST with content-type application/json but no parseable body -> 400', async () => {
    await setup();
    // Fastify's parser rejects empty bodies declared as JSON before any
    // handler runs (FST_ERR_CTP_EMPTY_JSON_BODY), and malformed JSON with
    // FST_ERR_CTP_INVALID_JSON_BODY; the error handler forwards `code`.
    const empty = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie, 'content-type': 'application/json' },
      payload: ''
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().code).toBe('FST_ERR_CTP_EMPTY_JSON_BODY');

    const malformed = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie, 'content-type': 'application/json' },
      payload: '{oops'
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().code).toBe('FST_ERR_CTP_INVALID_JSON_BODY');
  });

  it('malformed cookie header does not crash; treated as unauthenticated', async () => {
    await setup();
    // @fastify/cookie silently ignores unparsable cookie values, so the
    // request proceeds without a session and requireAuth returns 401.
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: 'this-is-not=a=cookie-header-at-all' }
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('authentication required');

    // Same for a task endpoint.
    const tasks = await ctx.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { cookie: 'sessionId' }
    });
    expect(tasks.statusCode).toBe(401);
  });

  it('nonsensical pagination query params are rejected (400), unknown keys ignored', async () => {
    await setup();
    // Current behavior (m4 pagination): limit/offset are validated with
    // zod.coerce.number().int(), so non-numeric/garbage values fail with a
    // 400 `validation failed` rather than being silently ignored. Unknown
    // query keys (page) are still stripped.
    await createTask(ctx.app, cookie, { title: 'Only task' });
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/tasks?limit=abc&offset=zzz&page=-1',
      headers: { cookie }
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation failed');
    expect(res.json().details).toBeDefined();

    // Unknown keys only: stripped, full list returned with 200.
    const unknown = await ctx.app.inject({
      method: 'GET',
      url: '/api/tasks?page=-1&foo=bar',
      headers: { cookie }
    });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json().tasks).toHaveLength(1);

    // Known-but-invalid enum values, by contrast, are validated: 400.
    const bad = await ctx.app.inject({
      method: 'GET',
      url: '/api/tasks?status=sometime&includeDone=maybe',
      headers: { cookie }
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('validation failed');
  });

  it('non-integer and unsafe task ids in the path -> 400', async () => {
    await setup();
    for (const id of ['abc', '1.5', '-3', '99999999999999999999999']) {
      const res = await ctx.app.inject({
        method: 'GET',
        url: `/api/tasks/${encodeURIComponent(id)}`,
        headers: { cookie }
      });
      // parseId() rejects non-digit strings and non-safe integers -> 400.
      expect(res.statusCode, id).toBe(400);
    }
  });

  it('concurrent PATCHes on the same task from two logins of one user: last write wins, no corruption', async () => {
    await setup();
    // Two independent sessions for the SAME user (two logins), racing two
    // full-field patches on one task. better-sqlite3 is synchronous, so
    // both statements run to completion; whichever runs last wins entirely.
    const loginA = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'failure@example.com', password: 'password123' }
    });
    const loginB = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'failure@example.com', password: 'password123' }
    });
    // set-cookie can arrive as a string (light-my-request joins multiple
    // headers with ', '), so normalize through the shared helper instead of
    // indexing [0] (which would yield a single character).
    const cookieA = sessionCookie(loginA);
    const cookieB = sessionCookie(loginB);
    expect(cookieA).toBeDefined();
    expect(cookieB).toBeDefined();
    expect(cookieA).not.toBe(cookieB); // distinct sessions

    const task = await createTask(ctx.app, cookie);

    const patchA = { title: 'A-version', status: 'in_progress', priority: 'low' };
    const patchB = { title: 'B-version', status: 'done', priority: 'high' };

    // Fire both without awaiting between them; Promise.all awaits both.
    const [resA, resB] = await Promise.all([
      ctx.app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: cookieA },
        payload: patchA
      }),
      ctx.app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: cookieB },
        payload: patchB
      })
    ]);
    expect(resA.statusCode).toBe(200);
    expect(resB.statusCode).toBe(200);

    // The final row must be one complete patch — a mix of A and B fields
    // would indicate corruption. Which patch lands last is scheduler-
    // dependent, so accept either full patch (never a hybrid).
    const final = await ctx.app.inject({
      method: 'GET',
      url: `/api/tasks/${task.id}`,
      headers: { cookie }
    });
    expect(final.statusCode).toBe(200);
    const row = final.json().task;
    const fields = { title: row.title, status: row.status, priority: row.priority };
    expect([patchA, patchB]).toContainEqual(fields);

    // The DB row itself is internally consistent (CHECK constraints held).
    const dbRow = ctx.db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id);
    expect(['todo', 'in_progress', 'done']).toContain(dbRow.status);
    expect(['low', 'medium', 'high']).toContain(dbRow.priority);
  });

  it('server keeps serving after a burst of invalid requests', async () => {
    await setup();
    // No 500s or crashes: every malformed request is a clean 4xx, and the
    // app is still healthy afterwards.
    const badRequests = [
      { method: 'POST', url: '/api/tasks', headers: { cookie, 'content-type': 'application/json' }, payload: '{oops' },
      { method: 'POST', url: '/api/tasks', headers: { cookie }, payload: { title: 123 } },
      { method: 'PATCH', url: '/api/tasks/notanumber', headers: { cookie }, payload: { title: 'x' } },
      { method: 'GET', url: '/api/tasks?status=bogus', headers: { cookie } },
      { method: 'POST', url: '/api/auth/register', payload: { email: 'nope', password: 'x' } }
    ];
    for (const req of badRequests) {
      const res = await ctx.app.inject(req);
      expect(res.statusCode, req.url).toBeGreaterThanOrEqual(400);
      expect(res.statusCode, req.url).toBeLessThan(500);
    }

    const health = await ctx.app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: 'ok' });
  });
});