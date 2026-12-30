import { z } from 'zod';
import { tasksToCsv } from '../tasks/csv.js';

const STATUSES = ['todo', 'in_progress', 'done'];
const PRIORITIES = ['low', 'medium', 'high'];
const SORTS = ['created_at', 'due_at', 'priority'];
const ORDERS = ['asc', 'desc'];

const dueAtSchema = z.iso.datetime({ offset: true });

// POST body: title required, everything else optional with defaults handled
// by the repo/schema.
const createTaskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000).optional(),
  status: z.enum(STATUSES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  due_at: dueAtSchema.nullable().optional()
});

// PATCH body: same rules, all optional (at least one field expected).
// `tags` is a full-replace list of tag ids (ADR-011); ownership is checked
// against the caller before linking.
const patchTaskSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(5000).optional(),
  status: z.enum(STATUSES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  due_at: dueAtSchema.nullable().optional(),
  tags: z.array(z.coerce.number().int().positive()).max(20).optional()
});

const LIST_DEFAULT_LIMIT = 100;
const LIST_MAX_LIMIT = 500;

// Lazy TTL for the trash (ADR-009): tasks trashed more than this many days
// ago are hard-deleted the next time the trash view is served.
const TRASH_RETENTION_DAYS = 30;
const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;

// Tag filter (ADR-011): comma-separated names, ≤5 names, each ≤50 chars.
// Split in a transform so the route gets a clean array; overlong names or
// more than 5 entries fail validation with 400.
const tagNamesSchema = z
  .string()
  .max(5 * 52)
  .transform((value) =>
    value
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
  )
  .pipe(z.array(z.string().min(1).max(50)).max(5));

const listQuerySchema = z.object({
  status: z.enum(STATUSES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  search: z.string().max(200).optional(),
  includeDone: z.enum(['true', 'false']).optional(),
  sort: z.enum(SORTS).optional(),
  order: z.enum(ORDERS).optional(),
  tags: tagNamesSchema.optional(),
  limit: z.coerce.number().int().min(1).max(LIST_MAX_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).optional()
});

// Export query (ADR-012): the list filters plus sort/order and a format
// switch. `limit`/`offset` may appear (frontend URLs carry them) but are
// ignored — export always returns everything matching.
const exportQuerySchema = listQuerySchema
  .omit({ limit: true, offset: true })
  .extend({ format: z.enum(['csv', 'json']).default('csv') });

function validationErrorReply(reply, error) {
  return reply.code(400).send({
    error: 'validation failed',
    details: error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message
    }))
  });
}

/** Non-negative integer path param, or undefined when not an integer. */
function parseId(raw) {
  if (!/^\d+$/.test(String(raw))) {
    return undefined;
  }
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : undefined;
}

/**
 * Task routes, all behind `requireAuth`. Ownership filtering happens in the
 * repo (every query takes userId); other users' ids read as 404 to avoid
 * leaking existence.
 *
 * Registered via app.register(tasksRoutes, { tasks }) in server.js.
 *
 * @param {import('fastify').FastifyInstance} app
 * @param {{ tasks: ReturnType<import('../tasks/repo.js').default>, tags: ReturnType<import('../tags/repo.js').default> }} opts
 */
export default async function tasksRoutes(app, opts) {
  const { tasks, tags } = opts;
  const auth = { preHandler: app.requireAuth };

  app.get(
    '/api/tasks',
    auth,
    async (request, reply) => {
      const parsed = listQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return validationErrorReply(reply, parsed.error);
      }
      const {
        status,
        priority,
        search,
        includeDone,
        sort,
        order,
        tags: tagNames,
        limit,
        offset
      } = parsed.data;
      const filters = {
        status,
        priority,
        search: search || undefined,
        includeDone: includeDone !== 'false',
        sort,
        order,
        tags: tagNames && tagNames.length > 0 ? tagNames : undefined,
        limit: limit ?? LIST_DEFAULT_LIMIT,
        offset: offset ?? 0
      };
      const list = tasks.list(request.user.id, filters);
      const total = tasks.count(request.user.id, filters);
      return { tasks: tasks.withTags(request.user.id, list, tags.tagsForTasks), total };
    }
  );

  app.post('/api/tasks', auth, async (request, reply) => {
    const parsed = createTaskSchema.safeParse(request.body);
    if (!parsed.success) {
      return validationErrorReply(reply, parsed.error);
    }
    const task = tasks.create(request.user.id, parsed.data);
    task.tags = [];
    return reply.code(201).send({ task });
  });

  // Trash view (ADR-009). Registered as a static segment; find-my-way
  // prefers it over '/api/tasks/:id', and :id is numeric-only (parseId),
  // so there is no ambiguity. Runs the lazy TTL sweep before serving.
  app.get('/api/tasks/trash', auth, async (request, reply) => {
    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return validationErrorReply(reply, parsed.error);
    }
    const cutoff = new Date(Date.now() - TRASH_RETENTION_MS).toISOString();
    tasks.purgeExpired(cutoff);
    const { limit, offset } = parsed.data;
    const userId = request.user.id;
    return {
      tasks: tasks.listTrash(userId, {
        limit: limit ?? LIST_DEFAULT_LIMIT,
        offset: offset ?? 0
      }),
      total: tasks.countTrash(userId)
    };
  });

  // Buffered export (ADR-012 / m8.5). Static segment; find-my-way prefers
  // it over '/api/tasks/:id'. Accepts list filters + sort/order, ignores
  // limit/offset. Active tasks only — trash is never exported.
  app.get('/api/tasks/export', auth, async (request, reply) => {
    const parsed = exportQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return validationErrorReply(reply, parsed.error);
    }
    const {
      status,
      priority,
      search,
      includeDone,
      sort,
      order,
      tags: tagNames,
      format
    } = parsed.data;
    const filters = {
      status,
      priority,
      search: search || undefined,
      includeDone: includeDone !== 'false',
      sort,
      order,
      tags: tagNames && tagNames.length > 0 ? tagNames : undefined
    };
    const rows = tasks.withTags(
      request.user.id,
      tasks.exportList(request.user.id, filters),
      tags.tagsForTasks
    );

    // Server date only in the filename — never user-supplied content.
    const filename = `tasks-${new Date().toISOString().slice(0, 10)}.${format}`;
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);
    if (format === 'json') {
      reply.header('Content-Type', 'application/json; charset=utf-8');
      return reply.send({ tasks: rows });
    }
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    return reply.send(tasksToCsv(rows));
  });

  app.get('/api/tasks/:id', auth, async (request, reply) => {
    const id = parseId(request.params.id);
    if (id === undefined) {
      return reply.code(400).send({ error: 'invalid task id' });
    }
    const task = tasks.getById(request.user.id, id);
    if (!task) {
      return reply.code(404).send({ error: 'task not found' });
    }
    return {
      task: tasks.withTags(
        request.user.id,
        [task],
        tags.tagsForTasks
      )[0]
    };
  });

  app.patch('/api/tasks/:id', auth, async (request, reply) => {
    const id = parseId(request.params.id);
    if (id === undefined) {
      return reply.code(400).send({ error: 'invalid task id' });
    }
    const parsed = patchTaskSchema.safeParse(request.body);
    if (!parsed.success) {
      return validationErrorReply(reply, parsed.error);
    }
    if (Object.keys(parsed.data).length === 0) {
      return reply.code(400).send({ error: 'at least one field to update is required' });
    }
    const { tags: tagIds, ...fields } = parsed.data;
    // Tag full-replace (ADR-011): validate ownership BEFORE touching any
    // fields, so a rejected request never partially applies updates. Any
    // missing or foreign id answers the same generic 400 (no existence
    // leak). Deduplicate first: ownedIds() returns a deduped set, so a
    // repeated owned id (e.g. 'work' + 'Work' resolving to one tag) is
    // valid, and setTaskTags links each tag only once.
    let uniqueTagIds = tagIds;
    if (tagIds !== undefined) {
      uniqueTagIds = [...new Set(tagIds)];
      const owned = tags.ownedIds(request.user.id, uniqueTagIds);
      if (owned.length !== uniqueTagIds.length) {
        return reply.code(400).send({ error: 'one or more tags not found' });
      }
    }
    const task = tasks.update(request.user.id, id, fields);
    if (!task) {
      return reply.code(404).send({ error: 'task not found' });
    }
    if (uniqueTagIds !== undefined) {
      tags.setTaskTags(request.user.id, id, uniqueTagIds);
    }
    return {
      task: tasks.withTags(request.user.id, [task], tags.tagsForTasks)[0]
    };
  });

  app.delete('/api/tasks/:id', auth, async (request, reply) => {
    const id = parseId(request.params.id);
    if (id === undefined) {
      return reply.code(400).send({ error: 'invalid task id' });
    }
    // Soft delete (ADR-009): 204/404 semantics unchanged; already-trashed
    // and foreign ids both read as 'task not found'.
    const deleted = tasks.delete(request.user.id, id);
    if (!deleted) {
      return reply.code(404).send({ error: 'task not found' });
    }
    return reply.code(204).send();
  });

  // Restore a trashed task (ADR-009). Foreign, missing, or non-trashed ids
  // all answer the same generic 404.
  app.post('/api/tasks/:id/restore', auth, async (request, reply) => {
    const id = parseId(request.params.id);
    if (id === undefined) {
      return reply.code(400).send({ error: 'invalid task id' });
    }
    const restored = tasks.restore(request.user.id, id);
    if (!restored) {
      return reply.code(404).send({ error: 'task not found' });
    }
    return reply.code(204).send();
  });

  // Permanently delete a trashed task (ADR-009). Task_tags rows cascade.
  app.delete('/api/tasks/:id/permanent', auth, async (request, reply) => {
    const id = parseId(request.params.id);
    if (id === undefined) {
      return reply.code(400).send({ error: 'invalid task id' });
    }
    const purged = tasks.purge(request.user.id, id);
    if (!purged) {
      return reply.code(404).send({ error: 'task not found' });
    }
    return reply.code(204).send();
  });
}