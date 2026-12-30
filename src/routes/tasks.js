import { z } from 'zod';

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
const patchTaskSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(5000).optional(),
  status: z.enum(STATUSES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  due_at: dueAtSchema.nullable().optional()
});

const LIST_DEFAULT_LIMIT = 100;
const LIST_MAX_LIMIT = 500;

const listQuerySchema = z.object({
  status: z.enum(STATUSES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  search: z.string().max(200).optional(),
  includeDone: z.enum(['true', 'false']).optional(),
  sort: z.enum(SORTS).optional(),
  order: z.enum(ORDERS).optional(),
  limit: z.coerce.number().int().min(1).max(LIST_MAX_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).optional()
});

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
 * @param {{ tasks: ReturnType<import('../tasks/repo.js').default> }} opts
 */
export default async function tasksRoutes(app, opts) {
  const { tasks } = opts;
  const auth = { preHandler: app.requireAuth };

  app.get(
    '/api/tasks',
    auth,
    async (request, reply) => {
      const parsed = listQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return validationErrorReply(reply, parsed.error);
      }
      const { status, priority, search, includeDone, sort, order, limit, offset } =
        parsed.data;
      const filters = {
        status,
        priority,
        search: search || undefined,
        includeDone: includeDone !== 'false',
        sort,
        order,
        limit: limit ?? LIST_DEFAULT_LIMIT,
        offset: offset ?? 0
      };
      const list = tasks.list(request.user.id, filters);
      const total = tasks.count(request.user.id, filters);
      return { tasks: list, total };
    }
  );

  app.post('/api/tasks', auth, async (request, reply) => {
    const parsed = createTaskSchema.safeParse(request.body);
    if (!parsed.success) {
      return validationErrorReply(reply, parsed.error);
    }
    const task = tasks.create(request.user.id, parsed.data);
    return reply.code(201).send({ task });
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
    return { task };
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
    const task = tasks.update(request.user.id, id, parsed.data);
    if (!task) {
      return reply.code(404).send({ error: 'task not found' });
    }
    return { task };
  });

  app.delete('/api/tasks/:id', auth, async (request, reply) => {
    const id = parseId(request.params.id);
    if (id === undefined) {
      return reply.code(400).send({ error: 'invalid task id' });
    }
    const deleted = tasks.delete(request.user.id, id);
    if (!deleted) {
      return reply.code(404).send({ error: 'task not found' });
    }
    return reply.code(204).send();
  });
}