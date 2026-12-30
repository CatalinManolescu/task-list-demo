import { z } from 'zod';

// Tag names: trimmed, 1..50 chars (ADR-011). The route trims before zod so
// whitespace-only names are rejected as min(1) failures, not passed through.
const tagNameSchema = z.string().trim().min(1).max(50);
const tagBodySchema = z.object({ name: tagNameSchema });

/** Non-negative integer path param, or undefined when not an integer. */
function parseId(raw) {
  if (!/^\d+$/.test(String(raw))) {
    return undefined;
  }
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : undefined;
}

/**
 * Tag routes (ADR-011), all behind `requireAuth`. Foreign and missing ids
 * both read as 404 — never 403 — matching the app-wide no-leak posture.
 *
 * Registered via app.register(tagsRoutes, { tags }) in server.js.
 *
 * @param {import('fastify').FastifyInstance} app
 * @param {{ tags: ReturnType<import('../tags/repo.js').default> }} opts
 */
export default async function tagsRoutes(app, opts) {
  const { tags } = opts;
  const auth = { preHandler: app.requireAuth };

  app.get('/api/tags', auth, async (request) => {
    return { tags: tags.list(request.user.id) };
  });

  // Idempotent create: a case-insensitive duplicate returns the existing
  // tag with 200 (friendlier chip UX than 409); a fresh tag gets 201.
  app.post('/api/tags', auth, async (request, reply) => {
    const parsed = tagBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'validation failed',
        details: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message
        }))
      });
    }
    const { tag, created } = tags.findOrCreate(
      request.user.id,
      parsed.data.name
    );
    return reply.code(created ? 201 : 200).send({ tag });
  });

  app.patch('/api/tags/:id', auth, async (request, reply) => {
    const id = parseId(request.params.id);
    if (id === undefined) {
      return reply.code(400).send({ error: 'invalid tag id' });
    }
    const parsed = tagBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'validation failed',
        details: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message
        }))
      });
    }
    const result = tags.rename(request.user.id, id, parsed.data.name);
    if (result.ok === false) {
      if (result.reason === 'conflict') {
        return reply.code(409).send({ error: 'tag name already in use' });
      }
      return reply.code(404).send({ error: 'tag not found' });
    }
    return { tag: result.tag };
  });

  // Unlink via cascade (task_tags ON DELETE CASCADE); orphan tags are kept
  // by policy (ADR-011) — this is the only removal path.
  app.delete('/api/tags/:id', auth, async (request, reply) => {
    const id = parseId(request.params.id);
    if (id === undefined) {
      return reply.code(400).send({ error: 'invalid tag id' });
    }
    const deleted = tags.delete(request.user.id, id);
    if (!deleted) {
      return reply.code(404).send({ error: 'tag not found' });
    }
    return reply.code(204).send();
  });
}