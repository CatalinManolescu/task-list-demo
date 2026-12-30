import { randomBytes } from 'node:crypto';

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

// m8.3 (ADR-010): change password and account deletion bodies.
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(8).max(128)
});

const deleteAccountSchema = z.object({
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
 * Auth routes: register, login, logout, me, change-password, account
 * deletion.
 *
 * Registered via app.register(authRoutes, { users, session }) in server.js;
 * the `requireAuth` decorator is applied per-route. Rate
 * limiting on register/login is basic here; CSRF protection hooks in at m4.
 *
 * @param {import('fastify').FastifyInstance} app
 * @param {{ users: ReturnType<import('../users.js').default>, session: object }} opts
 */
export default async function authRoutes(app, opts) {
  const { users, session } = opts;
  const auth = { preHandler: app.requireAuth };

  // "Revoke other sessions" job for the change-password route (ADR-010).
  // @fastify/session saves the session asynchronously (its own onResponse
  // hook), so the sweep cannot run inline in the handler — the row might
  // not carry the nonce yet. The handler queues the job; this hook drains
  // it on the next event-loop turn, by which time the save has completed.
  let pendingRevoke = null;
  app.addHook('onResponse', async (_request, reply) => {
    if (reply.statusCode >= 500) {
      return;
    }
    setImmediate(() => {
      const job = pendingRevoke;
      pendingRevoke = null;
      if (!job) return;
      try {
        session.revokeOtherSessionsForUser(job.userId, job.nonce);
      } catch {
        // Best-effort hygiene; the response is already on its way out.
      }
    });
  });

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

  // Change password (m8.3 / ADR-010). On success the current session stays
  // authenticated; every other session of the user is revoked.
  app.post(
    '/api/auth/change-password',
    { ...auth, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = changePasswordSchema.safeParse(request.body);
      if (!parsed.success) {
        return validationErrorReply(reply, parsed.error);
      }
      const { currentPassword, newPassword } = parsed.data;

      const row = users.findWithHashById(request.user.id);
      let valid = false;
      try {
        valid = await argon2.verify(row.password_hash, currentPassword);
      } catch {
        valid = false;
      }
      if (!valid) {
        // Same shape as a login failure; never reveal which field was wrong.
        return reply.code(401).send({ error: 'invalid credentials' });
      }

      const passwordHash = await argon2.hash(newPassword);
      users.updatePasswordHash(request.user.id, passwordHash);

      // Revoke every other session (keep the current one; ADR-010). The
      // current session's store key is private to @fastify/session, so the
      // route stamps a per-request nonce onto the session; once the plugin
      // has saved it (onResponse), the row carrying the nonce *is* the
      // current session and every other row of the user is revoked.
      pendingRevoke = {
        userId: request.user.id,
        nonce: randomBytes(16).toString('hex')
      };
      request.session.__currentNonce = pendingRevoke.nonce;

      return reply.code(204).send();
    }
  );

  // Delete the caller's account (m8.3 / ADR-010). Ordering is the
  // isolation-critical part: verify → cascade-delete the user row →
  // destroy sessions → clear the cookie. A deleted user's still-live
  // cookie can never authenticate again (requireAuth loads the user row
  // on every request), so the cleanup is hygiene, not the boundary.
  app.delete(
    '/api/account',
    { ...auth, config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const parsed = deleteAccountSchema.safeParse(request.body);
      if (!parsed.success) {
        return validationErrorReply(reply, parsed.error);
      }

      const row = users.findWithHashById(request.user.id);
      let valid = false;
      try {
        valid = await argon2.verify(row.password_hash, parsed.data.password);
      } catch {
        valid = false;
      }
      if (!valid) {
        return reply.code(401).send({ error: 'invalid credentials' });
      }

      // 1) Hard delete: FK cascade removes tasks (and tags/task_tags).
      users.delete(request.user.id);
      // 2) Session cleanup: current session, then any stragglers.
      await request.session.destroy();
      try {
        session.revokeAllSessionsForUser(request.user.id);
      } catch {
        // Best-effort hygiene; a stale cookie can never authenticate a
        // deleted user (requireAuth loads the user row every request).
      }
      // 3) Belt and braces: clear the cookie explicitly.
      reply.clearCookie('sessionId', { path: '/' });
      return reply.code(204).send();
    }
  );
}