/**
 * m5 critical end-to-end API workflows plus validation failure scenarios.
 */
import { describe, it, expect, afterEach } from 'vitest';

import { buildTestApp, registerUser, createTask, makeConfig } from './helpers.js';

describe('critical workflow: full task lifecycle for one user', () => {
  let ctx;

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup();
      ctx = undefined;
    }
  });

  it('register -> create -> filter -> status transitions -> search -> delete -> final state', async () => {
    ctx = buildTestApp();
    const { app } = ctx;

    // 1. Register.
    const { cookie, user } = await registerUser(app, {
      email: 'workflow@example.com',
      password: 'password123',
      name: 'Workflow User'
    });
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie }
    });
    expect(me.json().user).toMatchObject({ id: user.id, email: 'workflow@example.com' });

    // 2. Create several tasks across statuses and priorities.
    const grocery = await createTask(app, cookie, {
      title: 'Buy groceries',
      description: 'milk, bread, eggs',
      priority: 'low'
    });
    const report = await createTask(app, cookie, {
      title: 'Write quarterly report',
      description: 'Include revenue charts',
      priority: 'high',
      due_at: '2027-02-01T09:00:00.000Z'
    });
    const meeting = await createTask(app, cookie, {
      title: 'Prepare for meeting',
      status: 'in_progress'
    });

    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n).toBe(3);

    // 3. Filter by status.
    const todo = await app.inject({
      method: 'GET',
      url: '/api/tasks?status=todo',
      headers: { cookie }
    });
    expect(todo.json().tasks.map((t) => t.id).sort()).toEqual(
      [grocery.id, report.id].sort()
    );
    const inProgress = await app.inject({
      method: 'GET',
      url: '/api/tasks?status=in_progress',
      headers: { cookie }
    });
    expect(inProgress.json().tasks.map((t) => t.id)).toEqual([meeting.id]);

    // 4. Move a task todo -> in_progress -> done via PATCH.
    const toProgress = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${grocery.id}`,
      headers: { cookie },
      payload: { status: 'in_progress' }
    });
    expect(toProgress.statusCode).toBe(200);
    expect(toProgress.json().task.status).toBe('in_progress');

    const toDone = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${grocery.id}`,
      headers: { cookie },
      payload: { status: 'done' }
    });
    expect(toDone.statusCode).toBe(200);
    expect(toDone.json().task.status).toBe('done');

    // done tasks are excluded by default when includeDone=false, included otherwise.
    const openOnly = await app.inject({
      method: 'GET',
      url: '/api/tasks?includeDone=false',
      headers: { cookie }
    });
    expect(openOnly.json().tasks.map((t) => t.id)).not.toContain(grocery.id);

    // 5. Search still finds it by title and description.
    const search = await app.inject({
      method: 'GET',
      url: `/api/tasks?search=${encodeURIComponent('groceries')}`,
      headers: { cookie }
    });
    expect(search.json().tasks.map((t) => t.id)).toContain(grocery.id);

    // 6. Delete the report task.
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/tasks/${report.id}`,
      headers: { cookie }
    });
    expect(del.statusCode).toBe(204);

    // 7. Final state: grocery done, meeting in_progress, report gone.
    const finalList = await app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { cookie }
    });
    expect(finalList.statusCode).toBe(200);
    expect(finalList.json().tasks.map((t) => t.id).sort()).toEqual(
      [grocery.id, meeting.id].sort()
    );
    const gone = await app.inject({
      method: 'GET',
      url: `/api/tasks/${report.id}`,
      headers: { cookie }
    });
    expect(gone.statusCode).toBe(404);

    const statuses = Object.fromEntries(
      finalList.json().tasks.map((t) => [t.title, t.status])
    );
    expect(statuses).toEqual({
      'Buy groceries': 'done',
      'Prepare for meeting': 'in_progress'
    });
  });

  it('logout ends the workflow: session is dead, tasks unreachable', async () => {
    ctx = buildTestApp();
    const { app } = ctx;
    const { cookie } = await registerUser(app, { email: 'bye@example.com', name: 'Bye' });
    const task = await createTask(app, cookie);

    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie }
    });
    expect(logout.statusCode).toBe(204);

    const list = await app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { cookie }
    });
    expect(list.statusCode).toBe(401);

    const get = await app.inject({
      method: 'GET',
      url: `/api/tasks/${task.id}`,
      headers: { cookie }
    });
    expect(get.statusCode).toBe(401);
  });
});

describe('validation failure scenarios', () => {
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
      email: 'validator@example.com',
      name: 'Validator'
    }));
    return ctx;
  }

  it('empty JSON body on POST /api/tasks -> 400 validation failed', async () => {
    await setup();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: {}
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation failed');
  });

  it('malformed JSON body -> 400 from the fastify content-type parser', async () => {
    await setup();
    // Fastify itself rejects malformed JSON before any route handler runs:
    // FST_ERR_CTP_INVALID_JSON_BODY with Fastify's default error shape
    // (not our zod `validation failed` shape). Documenting actual behavior.
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie, 'content-type': 'application/json' },
      payload: '{"title": "unclosed'
    });
    expect(res.statusCode).toBe(400);
    // The error handler normalizes the body to { error, code } — the HTTP
    // status lives on the response line, not duplicated in the body.
    const body = res.json();
    expect(body.code).toBe('FST_ERR_CTP_INVALID_JSON_BODY');
    expect(body.error).toBeTypeOf('string');
    expect(body.statusCode).toBeUndefined();
  });

  it('unknown extra fields are ignored (zod strips them), not rejected', async () => {
    await setup();
    // Current schema behavior: zod objects strip unknown keys by default, so
    // extra fields are silently dropped and the create succeeds with the
    // known fields only. Asserting that actual behavior (documented here
    // deliberately; a stricter contract could change this to 400 later).
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'Known + unknown', evil_field: '<script>', another: 42 }
    });
    expect(res.statusCode).toBe(201);
    const task = res.json().task;
    expect(task.title).toBe('Known + unknown');
    expect(task.evil_field).toBeUndefined();
    expect(task.another).toBeUndefined();
  });

  it('title > 200 chars -> 400; exactly 200 chars -> 201', async () => {
    await setup();
    const tooLong = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'x'.repeat(201) }
    });
    expect(tooLong.statusCode).toBe(400);

    const exactly = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'y'.repeat(200) }
    });
    expect(exactly.statusCode).toBe(201);
    expect(exactly.json().task.title).toHaveLength(200);
  });

  it('description > 5000 chars -> 400', async () => {
    await setup();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'long desc', description: 'd'.repeat(5001) }
    });
    expect(res.statusCode).toBe(400);
  });

  it('invalid due_at -> 400; null clears the due date', async () => {
    await setup();
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'bad due', due_at: 'soon-ish' }
    });
    expect(bad.statusCode).toBe(400);

    // Also rejected on PATCH.
    const task = await createTask(ctx.app, cookie, {
      title: 'has due',
      due_at: '2027-05-05T05:05:00.000Z'
    });
    const badPatch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${task.id}`,
      headers: { cookie },
      payload: { due_at: '05/05/2027' }
    });
    expect(badPatch.statusCode).toBe(400);

    // null is explicitly allowed and clears the field.
    const cleared = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${task.id}`,
      headers: { cookie },
      payload: { due_at: null }
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().task.due_at).toBeNull();
  });

  it('invalid status/priority -> 400 on both POST and PATCH', async () => {
    await setup();
    const badStatus = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'x', status: 'finished' }
    });
    expect(badStatus.statusCode).toBe(400);

    const badPriority = await ctx.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie },
      payload: { title: 'x', priority: 'URGENT' }
    });
    expect(badPriority.statusCode).toBe(400);

    const task = await createTask(ctx.app, cookie);
    const badPatch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${task.id}`,
      headers: { cookie },
      payload: { status: 'archived' }
    });
    expect(badPatch.statusCode).toBe(400);
  });

  it('unknown API route returns a JSON 404', async () => {
    await setup();
    // The app's not-found handler normalizes unmatched routes to the
    // app-wide { error } shape (m4 error-handling consistency).
    const res = await ctx.app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    const body = res.json();
    expect(body.error).toBe('not found');
    expect(body.statusCode).toBeUndefined();
  });
});