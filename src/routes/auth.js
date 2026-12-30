import { z } from 'zod';
import argon2 from 'argon2';

import { toPublicUser } from '../users.js';

const registerSchema = z.object({
  email: z.email(),
  password: z.string().min(8).max(128),
  name: z.string().min(1).max(100)
});

const loginSchema = z.object({
  email: z.email(),
  password: z.string().min(1).max(128)
});

// Real argon2 hash of an arbitrary throwaway string, never matching a real
// user's password. Login verifies against it when the email is unknown so
// response timing does not reveal whether an account exists (timing-oracle
// mitigation).
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$XTJga3AKj0aUAazlTFNdxw$hZdds9cQLhD6jfnrFp/IQsgwEtoFAPQbSiN13zuS0I0';

async function verifyAgainstDummy(password) {
  try {
    await argon2.verify(DUMMY_PASSWORD_HASH, password);
  } catch {
    // Not expected for a well-formed hash; ignored either way.
  }
}

function validationErrorReply(reply, error) {
  return reply.code(400).send({
    error: 'validation failed',
    details: error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message
    }))
  });
}

/**
 * Auth routes: register, login, logout, me.
 *
 * Registered via app.register(authRoutes, { users }) in server.js; the
 * `requireAuth` decorator is applied by the /me route. Rate limiting on
 * register/login is basic here; CSRF protection hooks in at m4.
 *
 * @param {import('fastify').FastifyInstance} app
 * @param {{ users: ReturnType<import('../users.js').default> }} opts
 */
export default async function authRoutes(app, opts) {
  const { users } = opts;

  app.post(
    '/api/auth/register',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = registerSchema.safeParse(request.body);
      if (!parsed.success) {
        return validationErrorReply(reply, parsed.error);
      }
      const { email, password, name } = parsed.data;

      // Case-insensitive duplicate check (email column is COLLATE NOCASE);
      // the UNIQUE constraint is the final arbiter under concurrency.
      const existing = users.findByEmail(email);
      if (existing) {
        return reply.code(409).send({ error: 'email already registered' });
      }

      const passwordHash = await argon2.hash(password);

      let user;
      try {
        user = users.create({ email, passwordHash, name });
      } catch (err) {
        // Prefer the structured SQLite error code; fall back to message
        // sniffing only when a driver build does not expose `code`.
        const isUnique =
          err.code === 'SQLITE_CONSTRAINT_UNIQUE' ||
          (!err.code && String(err.message).includes('UNIQUE'));
        if (isUnique) {
          return reply.code(409).send({ error: 'email already registered' });
        }
        throw err;
      }

      // Fresh session identity on registration: defeats session fixation.
      await request.session.regenerate();
      request.session.userId = user.id;

      return reply.code(201).send({ user: toPublicUser(user) });
    }
  );

  app.post(
    '/api/auth/login',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = loginSchema.safeParse(request.body);
      if (!parsed.success) {
        return validationErrorReply(reply, parsed.error);
      }
      const { email, password } = parsed.data;

      const row = users.findByEmail(email);
      if (!row) {
        await verifyAgainstDummy(password);
        // Generic message; never reveal whether the email exists.
        return reply.code(401).send({ error: 'invalid email or password' });
      }

      let valid = false;
      try {
        valid = await argon2.verify(row.password_hash, password);
      } catch {
        valid = false;
      }
      if (!valid) {
        return reply.code(401).send({ error: 'invalid email or password' });
      }

      // Fresh session identity after authentication: defeats session fixation.
      await request.session.regenerate();
      request.session.userId = row.id;

      return { user: toPublicUser(row) };
    }
  );

  app.post('/api/auth/logout', async (request, reply) => {
    if (request.session) {
      await request.session.destroy();
    }
    // Belt and braces: clear the cookie explicitly.
    reply.clearCookie('sessionId', { path: '/' });
    return reply.code(204).send();
  });

  app.get(
    '/api/auth/me',
    { preHandler: app.requireAuth },
    async (request) => ({ user: toPublicUser(request.user) })
  );
}