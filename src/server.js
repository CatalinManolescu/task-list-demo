import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import session from '@fastify/session';
import rateLimit from '@fastify/rate-limit';
import staticFiles from '@fastify/static';

import { loadConfig, validateSessionSecret } from './config.js';
import { createDb } from './db.js';
import { runMigrations } from './schema.js';
import { createSessionStore } from './sessionStore.js';
import { createUserRepo, toPublicUser } from './users.js';
import { createTaskRepo } from './tasks/repo.js';
import authRoutes from './routes/auth.js';
import tasksRoutes from './routes/tasks.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));

/**
 * Build a configured Fastify application instance.
 *
 * The caller owns the lifecycle: await app.ready() and app.close() as needed.
 * If no db is injected, one is created from config.dbPath (or ':memory:') and
 * is NOT closed by app.close() — the caller must close it.
 *
 * @param {object} [opts]
 * @param {import('better-sqlite3').Database} [opts.db] Injected database handle.
 * @param {object} [opts.config] Injected config (defaults to loadConfig()).
 * @param {object} [opts.logger] Fastify logger options.
 * @param {boolean} [opts.disableLogger] Force the logger off.
 * @returns {import('fastify').FastifyInstance}
 */
export function buildServer(opts = {}) {
  const config = opts.config ?? loadConfig();
  validateSessionSecret(config.nodeEnv, config.sessionSecret);

  const isTest = process.env.NODE_ENV === 'test';
  const logger =
    opts.disableLogger || isTest
      ? false
      : opts.logger ?? { level: process.env.LOG_LEVEL ?? 'info' };

  const app = Fastify({ logger });

  const db = opts.db ?? createDb(':memory:');
  runMigrations(db);

  app.register(cookie);

  app.register(session, {
    secret: config.sessionSecret,
    store: createSessionStore(db),
    cookie: {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.nodeEnv === 'production',
      // 7 days absolute expiry. The cookie itself rolls on each response
      // (rolling defaults to true); the store re-stamps its TTL on every
      // save, so active sessions slide forward, idle ones expire.
      maxAge: 7 * 24 * 60 * 60 * 1000,
      expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    },
    saveUninitialized: false
  });

  // Basic per-IP limit on auth endpoints (tuned further in m4).
  // CSRF protection hooks in here as well during m4 hardening.
  app.register(rateLimit, {
    global: false,
    max: 30,
    timeWindow: '1 minute'
  });

  // Auth guard: rejects unauthenticated requests with 401 JSON. Routes use
  // `preHandler: app.requireAuth`. Loads the user row onto request.user.
  const users = createUserRepo(db);
  app.decorateRequest('user', null);
  app.decorate('requireAuth', async (request, reply) => {
    const userId = request.session?.userId;
    const user = userId !== undefined ? users.findById(userId) : undefined;
    if (!user) {
      return reply.code(401).send({ error: 'authentication required' });
    }
    request.user = user;
  });

  app.decorate('toPublicUser', toPublicUser);

  // Static frontend (public/), served last so API and auth routes win.
  app.register(staticFiles, {
    root: PUBLIC_DIR,
    prefix: '/',
    index: ['index.html'],
    decorateReply: false
  });

  app.get('/health', async () => ({ status: 'ok' }));

  const tasks = createTaskRepo(db);
  app.register(authRoutes, { users });
  app.register(tasksRoutes, { tasks });

  return app;
}

export default buildServer;