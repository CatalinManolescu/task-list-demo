/**
 * m8.4 tags (ADR-011): user-scoped tags with case-insensitive dedupe,
 * full-replace task linking with generic-400 ownership validation, AND
 * semantics for the ?tags= filter, tags in task payloads, and the soft-
 * delete/purge lifecycle interactions. Conventions mirror softdelete.test.js.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';

import { buildServer } from '../src/server.js';
import { createDb } from '../src/db.js';
import { makeTempDir, buildTestApp, sessionCookie } from './helpers.js';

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

describe('tags (m8.4)', () => {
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

  describe('tag CRUD', () => {
    it('rejects unauthenticated access to all tag routes with 401', async () => {
      setup();
      const get = await app.inject({ method: 'GET', url: '/api/tags' });
      expect(get.statusCode).toBe(401);
      const post = await app.inject({
        method: 'POST',
        url: '/api/tags',
        payload: { name: 'x' }
      });
      expect(post.statusCode).toBe(401);
      const patch = await app.inject({
        method: 'PATCH',
        url: '/api/tags/1',
        payload: { name: 'y' }
      });
      expect(patch.statusCode).toBe(401);
      const del = await app.inject({ method: 'DELETE', url: '/api/tags/1' });
      expect(del.statusCode).toBe(401);
    });

    it('creates a tag (201) and lists the caller’s tags by name', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');

      const created = await app.inject({
        method: 'POST',
        url: '/api/tags',
        headers: { cookie: alice },
        payload: { name: 'work' }
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().tag).toMatchObject({ name: 'work' });

      await createTag(alice, 'urgent');
      await createTag(alice, 'Home');

      const list = await app.inject({
        method: 'GET',
        url: '/api/tags',
        headers: { cookie: alice }
      });
      expect(list.statusCode).toBe(200);
      // name COLLATE NOCASE ASC: Home, urgent, work.
      expect(list.json().tags.map((t) => t.name)).toEqual([
        'Home',
        'urgent',
        'work'
      ]);
    });

    it('dedupes case-insensitively: duplicate name returns the existing tag with 200', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');

      const first = await createTag(alice, 'Bug');
      const second = await app.inject({
        method: 'POST',
        url: '/api/tags',
        headers: { cookie: alice },
        payload: { name: 'bug' }
      });
      expect(second.statusCode).toBe(200);
      expect(second.json().tag.id).toBe(first.id);

      const list = await app.inject({
        method: 'GET',
        url: '/api/tags',
        headers: { cookie: alice }
      });
      expect(list.json().tags).toHaveLength(1);
    });

    it('keeps NOCASE collisions per-user: bob may create his own "bug"', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');

      const aliceTag = await createTag(alice, 'Bug');
      const bobRes = await app.inject({
        method: 'POST',
        url: '/api/tags',
        headers: { cookie: bob },
        payload: { name: 'bug' }
      });
      expect(bobRes.statusCode).toBe(201);
      expect(bobRes.json().tag.id).not.toBe(aliceTag.id);

      const aliceList = await app.inject({
        method: 'GET',
        url: '/api/tags',
        headers: { cookie: alice }
      });
      const bobList = await app.inject({
        method: 'GET',
        url: '/api/tags',
        headers: { cookie: bob }
      });
      expect(aliceList.json().tags).toHaveLength(1);
      expect(bobList.json().tags).toHaveLength(1);
    });

    it('rejects malformed names with 400 (empty, whitespace-only, too long)', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');

      for (const name of ['', '   ', 'x'.repeat(51)]) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/tags',
          headers: { cookie: alice },
          payload: { name }
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toBe('validation failed');
      }
    });

    it('renames a tag; collision answers 409', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const a = await createTag(alice, 'alpha');
      await createTag(alice, 'beta');

      const renamed = await app.inject({
        method: 'PATCH',
        url: `/api/tags/${a.id}`,
        headers: { cookie: alice },
        payload: { name: 'gamma' }
      });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json().tag.name).toBe('gamma');

      // Renaming beta to gamma collides case-insensitively.
      const list = await app.inject({
        method: 'GET',
        url: '/api/tags',
        headers: { cookie: alice }
      });
      const beta = list.json().tags.find((t) => t.name === 'beta');
      const collide = await app.inject({
        method: 'PATCH',
        url: `/api/tags/${beta.id}`,
        headers: { cookie: alice },
        payload: { name: 'GAMMA' }
      });
      expect(collide.statusCode).toBe(409);
      expect(collide.json().error).toBe('tag name already in use');
    });

    it('reads foreign/missing tag ids as 404 on PATCH and DELETE', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const bobTag = await createTag(bob, 'bob-tag');
      const aliceTag = await createTag(alice, 'alice-tag');

      const patchForeign = await app.inject({
        method: 'PATCH',
        url: `/api/tags/${bobTag.id}`,
        headers: { cookie: alice },
        payload: { name: 'hijack' }
      });
      expect(patchForeign.statusCode).toBe(404);
      expect(patchForeign.json().error).toBe('tag not found');

      const deleteForeign = await app.inject({
        method: 'DELETE',
        url: `/api/tags/${bobTag.id}`,
        headers: { cookie: alice }
      });
      expect(deleteForeign.statusCode).toBe(404);

      const deleteMissing = await app.inject({
        method: 'DELETE',
        url: '/api/tags/99999',
        headers: { cookie: alice }
      });
      expect(deleteMissing.statusCode).toBe(404);

      // The foreign tag is untouched; alice can still delete her own.
      const bobList = await app.inject({
        method: 'GET',
        url: '/api/tags',
        headers: { cookie: bob }
      });
      expect(bobList.json().tags.map((t) => t.name)).toEqual(['bob-tag']);

      const deleteOwn = await app.inject({
        method: 'DELETE',
        url: `/api/tags/${aliceTag.id}`,
        headers: { cookie: alice }
      });
      expect(deleteOwn.statusCode).toBe(204);
    });

    it('answers 400 for malformed tag ids', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      for (const raw of ['abc', '1.5', '-1']) {
        const patch = await app.inject({
          method: 'PATCH',
          url: `/api/tags/${raw}`,
          headers: { cookie: alice },
          payload: { name: 'ok-name' }
        });
        expect(patch.statusCode).toBe(400);
        const del = await app.inject({
          method: 'DELETE',
          url: `/api/tags/${raw}`,
          headers: { cookie: alice }
        });
        expect(del.statusCode).toBe(400);
      }
    });

    it('stores injection-shaped tag names literally (parameterized SQL)', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const name = "o'brien; DROP TABLE tags; -- %_\\";
      const tag = await createTag(alice, name);
      expect(tag.name).toBe(name);

      const list = await app.inject({
        method: 'GET',
        url: '/api/tags',
        headers: { cookie: alice }
      });
      expect(list.json().tags.map((t) => t.name)).toEqual([name]);

      // The table still works after the attempted injection.
      await createTag(alice, 'normal');
      const list2 = await app.inject({
        method: 'GET',
        url: '/api/tags',
        headers: { cookie: alice }
      });
      expect(list2.json().tags).toHaveLength(2);

      // And it filters literally: no match for a mangled variant.
      const task = await createTask(alice);
      await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [tag.id] }
      });
      const filtered = await app.inject({
        method: 'GET',
        url: `/api/tasks?tags=${encodeURIComponent("o'brien")}`,
        headers: { cookie: alice }
      });
      expect(filtered.json().total).toBe(0);
    });
  });

  describe('task tag linking', () => {
    it('full-replaces a task’s tags and includes them in payloads', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const work = await createTag(alice, 'work');
      const urgent = await createTag(alice, 'urgent');
      const task = await createTask(alice);

      const linked = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [work.id, urgent.id] }
      });
      expect(linked.statusCode).toBe(200);
      expect(linked.json().task.tags.map((t) => t.name)).toEqual([
        'urgent',
        'work'
      ]);

      // Full replace (not delta): only work remains.
      const replaced = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [work.id] }
      });
      expect(replaced.json().task.tags).toEqual([
        expect.objectContaining({ id: work.id, name: 'work' })
      ]);

      // Empty array clears.
      const cleared = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [] }
      });
      expect(cleared.json().task.tags).toEqual([]);

      // GET /api/tasks and GET /api/tasks/:id carry the same shape.
      const list = await app.inject({
        method: 'GET',
        url: '/api/tasks',
        headers: { cookie: alice }
      });
      expect(list.json().tasks[0].tags).toEqual([]);
      const one = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice }
      });
      expect(one.json().task.tags).toEqual([]);
    });

    it('newly created tasks carry an empty tags array', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const task = await createTask(alice);
      expect(task.tags).toEqual([]);
    });

    it('rejects linking foreign or missing tag ids with a generic 400', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const bobTag = await createTag(bob, 'secret');
      const aliceTag = await createTag(alice, 'mine');
      const task = await createTask(alice);

      const foreign = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [aliceTag.id, bobTag.id] }
      });
      expect(foreign.statusCode).toBe(400);
      expect(foreign.json().error).toBe('one or more tags not found');

      const missing = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [999999] }
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error).toBe('one or more tags not found');

      // The failed patches changed nothing.
      const after = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice }
      });
      expect(after.json().task.tags).toEqual([]);
    });

    it('accepts duplicate owned tag ids and links the tag only once', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const work = await createTag(alice, 'work');
      const task = await createTask(alice);

      // ownedIds() dedupes, so a repeated owned id must not 400 (the UI can
      // produce this via NOCASE chip collisions like 'work' + 'Work').
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [work.id, work.id] }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().task.tags.map((t) => t.name)).toEqual(['work']);

      // Linked exactly once: no duplicate rows in the payload or the join.
      const after = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice }
      });
      expect(after.json().task.tags).toEqual([
        expect.objectContaining({ id: work.id, name: 'work' })
      ]);
    });

    it('a PATCH with one bad tag id leaves the task fields unchanged', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const aliceTag = await createTag(alice, 'mine');
      const task = await createTask(alice, {
        title: 'Original title',
        priority: 'low'
      });

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: {
          title: 'Mutated title',
          priority: 'high',
          tags: [aliceTag.id, 999999]
        }
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('one or more tags not found');

      // Tag validation happens before the field update: nothing applied.
      const after = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice }
      });
      expect(after.statusCode).toBe(200);
      expect(after.json().task.title).toBe('Original title');
      expect(after.json().task.priority).toBe('low');
      expect(after.json().task.tags).toEqual([]);
    });

    it('PATCH on a foreign/missing task answers 404 even with tags', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const bobTask = await createTask(bob);
      const aliceTag = await createTag(alice, 'mine');

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${bobTask.id}`,
        headers: { cookie: alice },
        payload: { tags: [aliceTag.id] }
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe('task not found');
    });

    it('rejects more than 20 tag ids with 400', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const ids = [];
      for (let i = 0; i < 21; i += 1) {
        ids.push(i + 1);
      }
      const task = await createTask(alice);
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: ids }
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('GET /api/tasks?tags= filtering', () => {
    it('applies AND semantics across multiple tag names', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const work = await createTag(alice, 'work');
      const urgent = await createTag(alice, 'urgent');
      const later = await createTag(alice, 'later');

      const both = await createTask(alice, { title: 'both' });
      await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${both.id}`,
        headers: { cookie: alice },
        payload: { tags: [work.id, urgent.id] }
      });
      const onlyWork = await createTask(alice, { title: 'only-work' });
      await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${onlyWork.id}`,
        headers: { cookie: alice },
        payload: { tags: [work.id, later.id] }
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?tags=work,urgent',
        headers: { cookie: alice }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().total).toBe(1);
      expect(res.json().tasks.map((t) => t.title)).toEqual(['both']);
    });

    it('matches names case-insensitively and ignores unknown names', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const tag = await createTag(alice, 'Work');
      const task = await createTask(alice);
      await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [tag.id] }
      });

      const ci = await app.inject({
        method: 'GET',
        url: '/api/tasks?tags=work',
        headers: { cookie: alice }
      });
      expect(ci.json().total).toBe(1);

      const unknown = await app.inject({
        method: 'GET',
        url: '/api/tasks?tags=nope',
        headers: { cookie: alice }
      });
      expect(unknown.json().total).toBe(0);
    });

    it('never leaks another user’s tag match even on identical names', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const bobTag = await createTag(bob, 'shared');
      const bobTask = await createTask(bob);
      await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${bobTask.id}`,
        headers: { cookie: bob },
        payload: { tags: [bobTag.id] }
      });
      // Alice has no 'shared' tag at all.
      const aliceRes = await app.inject({
        method: 'GET',
        url: '/api/tasks?tags=shared',
        headers: { cookie: alice }
      });
      expect(aliceRes.json().total).toBe(0);
    });

    it('keeps total consistent with the filtered list', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const tag = await createTag(alice, 'keep');
      await createTask(alice, { title: 'a' });
      for (let i = 0; i < 5; i += 1) {
        const t = await createTask(alice, { title: `t${i}` });
        await app.inject({
          method: 'PATCH',
          url: `/api/tasks/${t.id}`,
          headers: { cookie: alice },
          payload: { tags: [tag.id] }
        });
      }
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?tags=keep&limit=2',
        headers: { cookie: alice }
      });
      expect(res.json().total).toBe(5);
      expect(res.json().tasks).toHaveLength(2);
    });

    it('rejects more than 5 names or an overlong name with 400', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');

      const six = await app.inject({
        method: 'GET',
        url: '/api/tasks?tags=a,b,c,d,e,f',
        headers: { cookie: alice }
      });
      expect(six.statusCode).toBe(400);

      const longName = await app.inject({
        method: 'GET',
        url: `/api/tasks?tags=${'x'.repeat(51)}`,
        headers: { cookie: alice }
      });
      expect(longName.statusCode).toBe(400);
    });

    it('rejects unauthenticated filtered access with 401', async () => {
      setup();
      const res = await app.inject({
        method: 'GET',
        url: '/api/tasks?tags=work'
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('soft-delete lifecycle interactions', () => {
    it('trash keeps tag links; restore brings them back', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const tag = await createTag(alice, 'work');
      const task = await createTask(alice);
      await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [tag.id] }
      });

      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/tasks/${task.id}`,
            headers: { cookie: alice }
          })
        ).statusCode
      ).toBe(204);

      // Trashed tasks are filtered out.
      const trashed = await app.inject({
        method: 'GET',
        url: '/api/tasks?tags=work',
        headers: { cookie: alice }
      });
      expect(trashed.json().total).toBe(0);

      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/tasks/${task.id}/restore`,
            headers: { cookie: alice }
          })
        ).statusCode
      ).toBe(204);

      const restored = await app.inject({
        method: 'GET',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice }
      });
      expect(restored.json().task.tags).toEqual([
        expect.objectContaining({ name: 'work' })
      ]);
      const filtered = await app.inject({
        method: 'GET',
        url: '/api/tasks?tags=work',
        headers: { cookie: alice }
      });
      expect(filtered.json().total).toBe(1);
    });

    it('purge and tag delete cascade the links; the tag name survives', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const tag = await createTag(alice, 'temp');
      const task = await createTask(alice);
      await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [tag.id] }
      });
      await app.inject({
        method: 'DELETE',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice }
      });
      await app.inject({
        method: 'DELETE',
        url: `/api/tasks/${task.id}/permanent`,
        headers: { cookie: alice }
      });

      // The tag itself is kept (orphan policy, ADR-011) and reusable.
      const list = await app.inject({
        method: 'GET',
        url: '/api/tags',
        headers: { cookie: alice }
      });
      expect(list.json().tags).toHaveLength(1);

      // Deleting the tag unlinks it without error.
      const del = await app.inject({
        method: 'DELETE',
        url: `/api/tags/${tag.id}`,
        headers: { cookie: alice }
      });
      expect(del.statusCode).toBe(204);
    });

    it('account deletion cascades tags and links away', async () => {
      setup();
      const alice = await registerAndLogin('alice@example.com', 'Alice');
      const bob = await registerAndLogin('bob@example.com', 'Bob');
      const aliceTag = await createTag(alice, 'gone-soon');
      const task = await createTask(alice);
      await app.inject({
        method: 'PATCH',
        url: `/api/tasks/${task.id}`,
        headers: { cookie: alice },
        payload: { tags: [aliceTag.id] }
      });
      const bobTag = await createTag(bob, 'stays');

      const res = await app.inject({
        method: 'DELETE',
        url: '/api/account',
        headers: { cookie: alice },
        payload: { password: 'password123' }
      });
      expect(res.statusCode).toBe(204);

      const remaining = db
        .prepare('SELECT COUNT(*) AS n FROM tags WHERE user_id = ?')
        .get(aliceTag.id && 1).n; // alice is user id 1 (registered first)
      expect(remaining).toBe(0);
      const bobTags = db
        .prepare('SELECT COUNT(*) AS n FROM tags WHERE user_id = 2')
        .get().n;
      expect(bobTags).toBe(1);
      expect(bobTag.name).toBe('stays');
    });
  });

  describe('restart-style persistence', () => {
    it('tags and links survive an app/db restart on the same file', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'tags.db');

      const first = buildTestApp({ dbPath });
      try {
        const reg = await first.app.inject({
          method: 'POST',
          url: '/api/auth/register',
          payload: {
            email: 'alice@example.com',
            password: 'password123',
            name: 'Alice'
          }
        });
        // Registration responses may carry several Set-Cookie headers; pick
        // the session one (same convention as the softdelete suite).
        const raw = reg.headers['set-cookie'];
        const cookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0];

        const tagRes = await first.app.inject({
          method: 'POST',
          url: '/api/tags',
          headers: { cookie },
          payload: { name: 'persisted' }
        });
        const tag = tagRes.json().tag;

        const taskRes = await first.app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { cookie },
          payload: { title: 'Persisted task' }
        });
        const task = taskRes.json().task;

        const link = await first.app.inject({
          method: 'PATCH',
          url: `/api/tasks/${task.id}`,
          headers: { cookie },
          payload: { tags: [tag.id] }
        });
        expect(link.statusCode).toBe(200);
      } finally {
        // Close app/db directly (not cleanup(), which would remove the
        // caller-created temp dir the file lives in).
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
        expect(login.statusCode).toBe(200);
        const cookie = sessionCookie(login);
        expect(cookie).toBeTruthy();

        const list = await second.app.inject({
          method: 'GET',
          url: '/api/tasks?tags=persisted',
          headers: { cookie }
        });
        expect(list.json().total).toBe(1);
        expect(list.json().tasks[0].tags.map((t) => t.name)).toEqual([
          'persisted'
        ]);
      } finally {
        await second.app.close();
        second.db.close();
      }
    });
  });
});