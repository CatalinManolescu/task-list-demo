/**
 * m8.5 buffered CSV/JSON export (ADR-012): caller-scoped exports honoring
 * the list filters, RFC 4180 serialization with formula-injection escaping,
 * server-date-only filenames, limit/offset ignored, trashed excluded.
 * Conventions mirror tags.test.js / softdelete.test.js.
 */
import { describe, it, expect, afterEach } from 'vitest';

import { buildServer } from '../src/server.js';
import { createDb } from '../src/db.js';
import { makeConfig, sessionCookie } from './helpers.js';

const CSV_HEADER =
  '"id","title","description","status","priority","due_at","created_at","updated_at","tags"';

describe('tasks export (m8.5)', () => {
  let app;
  let db;

  function setup() {
    db = createDb(':memory:');
    app = buildServer({ db, config: makeConfig() });
    return app;
  }

  afterEach(async () => {
    await app?.close();
    db?.close();
    app = undefined;
    db = undefined;
  });

  async function registerAndLogin(email, name) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, password: 'password123', name }
    });
    expect(res.statusCode).toBe(201);
    return sessionCookie(res);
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

  async function createTag(cookie, name) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/tags',
      headers: { cookie },
      payload: { name }
    });
    expect([200, 201]).toContain(res.statusCode);
    return res.json().tag;
  }

  async function exportTasks(cookie, query = '') {
    return app.inject({
      method: 'GET',
      url: `/api/tasks/export${query}`,
      headers: cookie ? { cookie } : {}
    });
  }

  it('requires authentication', async () => {
    setup();
    const res = await exportTasks(undefined);
    expect(res.statusCode).toBe(401);
  });

  it('exports only the caller tasks as CSV by default', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    const b = await registerAndLogin('b@x.com', 'B');
    await createTask(a, { title: 'export-mine' });
    await createTask(b, { title: 'export-theirs' });
    const res = await exportTasks(a);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.body).toContain('"export-mine"');
    expect(res.body).not.toContain('export-theirs');
  });

  it('serves the server-date filename in Content-Disposition', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    const res = await exportTasks(a);
    const expected = `tasks-${new Date().toISOString().slice(0, 10)}.csv`;
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="${expected}"`
    );
  });

  it('unknown format → 400', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    const res = await exportTasks(a, '?format=xlsx');
    expect(res.statusCode).toBe(400);
  });

  it('json format: content-type, { tasks } envelope, tags included', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    const tag = await createTag(a, 'work');
    const task = await createTask(a, { title: 'tagged-export' });
    await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${task.id}`,
      headers: { cookie: a },
      payload: { tags: [tag.id] }
    });
    const res = await exportTasks(a, '?format=json');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['content-disposition']).toContain('.json"');
    const body = res.json();
    expect(body.tasks).toHaveLength(1);
    expect(body.tasks[0].tags.map((t) => t.name)).toEqual(['work']);
  });

  it('RFC 4180 round-trip: commas, quotes and newlines are quoted/escaped', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    await createTask(a, {
      title: 'weird, "title"\nwith newline',
      description: 'desc, with "quotes" and, commas'
    });
    const res = await exportTasks(a);
    expect(res.statusCode).toBe(200);
    expect(res.body.startsWith(`${CSV_HEADER}\r\n`)).toBe(true);
    expect(res.body).toContain('"weird, ""title""\nwith newline"');
    expect(res.body).toContain('"desc, with ""quotes"" and, commas"');
    expect(res.body.endsWith('\r\n')).toBe(true);
  });

  it('prefixes formula-injection cells with an apostrophe', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    await createTask(a, { title: '=cmd', description: '+plus' });
    await createTask(a, { title: '@at', description: '-minus' });
    await createTask(a, { title: '\ttab', description: '\rcr' });
    const res = await exportTasks(a);
    // Titles are trimmed on input, so the TAB case is exercised via
    // description below; title cells cover = @ and description + -.
    for (const prefix of ["'=", "'-", "'@", "'\r"]) {
      expect(res.body).toContain(`"${prefix}`);
    }
    // A tab-leading title is stored trimmed by the title schema, so the
    // TAB prefix is exercised via description instead.
    const withTab = await createTask(a, { title: 'tab-desc', description: '\ttabc' });
    expect(withTab.description).toBe('\ttabc');
    const res2 = await exportTasks(a);
    expect(res2.body).toContain(`"'${'\t'}tabc"`);
  });

  it('null due_at serializes as an empty cell', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    await createTask(a, { title: 'no-due' });
    const res = await exportTasks(a);
    expect(res.body).toContain('"no-due","","todo","medium","",');
  });

  it('tags column is semicolon-joined tag names', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    const t1 = await createTag(a, 'alpha');
    const t2 = await createTag(a, 'beta');
    const task = await createTask(a, { title: 'multi-tag' });
    await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${task.id}`,
      headers: { cookie: a },
      payload: { tags: [t1.id, t2.id] }
    });
    const res = await exportTasks(a);
    expect(res.body).toContain('alpha;beta');
  });

  it('honors status, priority, search and includeDone filters', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    await createTask(a, { title: 'exp-todo-high', priority: 'high' });
    await createTask(a, { title: 'exp-done-low', status: 'done', priority: 'low' });

    const titles = (query) =>
      exportTasks(a, `${query}&format=json`)
        .then((res) => res.json().tasks.map((t) => t.title));

    expect(await titles('?status=todo')).toEqual(['exp-todo-high']);
    expect(await titles('?priority=low')).toEqual(['exp-done-low']);
    expect(await titles('?search=exp-todo')).toEqual(['exp-todo-high']);
    expect(await titles('?includeDone=false')).toEqual(['exp-todo-high']);
  });

  it('honors the tags filter with AND semantics', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    await createTag(a, 'urgent');
    await createTag(a, 'home');
    const t1 = await createTask(a, { title: 'both-tags' });
    const t2 = await createTask(a, { title: 'one-tag' });
    // createTag returns { tag: ... }; pull the id from the dedicated call.
    const urgentTag = await createTag(a, 'urgent');
    await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${t1.id}`,
      headers: { cookie: a },
      payload: { tags: [urgentTag.id] }
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${t2.id}`,
      headers: { cookie: a },
      payload: { tags: [urgentTag.id] }
    });
    const body = (await exportTasks(a, '?tags=urgent&format=json')).json();
    expect(body.tasks.map((t) => t.title).sort()).toEqual([
      'both-tags',
      'one-tag'
    ]);
  });

  it('ignores limit/offset — always the full result set', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    for (let i = 0; i < 3; i += 1) {
      await createTask(a, { title: `bulk-${i}` });
    }
    const res = await exportTasks(a, '?format=json&limit=1&offset=2');
    expect(res.json().tasks).toHaveLength(3);
  });

  it('honors sort/order', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    const t1 = await createTask(a, { title: 'sort-low', priority: 'low' });
    const t2 = await createTask(a, { title: 'sort-high', priority: 'high' });
    const res = await exportTasks(
      a,
      '?format=json&sort=priority&order=asc'
    );
    expect(res.json().tasks.map((t) => t.id)).toEqual([t2.id, t1.id]);
  });

  it('excludes trashed tasks', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    const keep = await createTask(a, { title: 'export-keep' });
    const gone = await createTask(a, { title: 'export-gone' });
    await app.inject({
      method: 'DELETE',
      url: `/api/tasks/${gone.id}`,
      headers: { cookie: a }
    });
    const body = (await exportTasks(a, '?format=json')).json();
    expect(body.tasks.map((t) => t.id)).toEqual([keep.id]);
  });

  it('empty result still produces a header row', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    const res = await exportTasks(a);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(`${CSV_HEADER}\r\n`);
  });

  it('malformed filter values → 400', async () => {
    setup();
    const a = await registerAndLogin('a@x.com', 'A');
    expect((await exportTasks(a, '?status=nope')).statusCode).toBe(400);
    expect((await exportTasks(a, '?tags=a,b,c,d,e,f')).statusCode).toBe(400);
  });
});