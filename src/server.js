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
import { createUserRepo } from './users.js';
import { createTaskRepo } from './tasks/repo.js';
import { createTagRepo } from './tags/repo.js';
import { registerSecurity } from './security.js';
import authRoutes from './routes/auth.js';
import tasksRoutes from './routes/tasks.js';
import tagsRoutes from './routes/tags.js';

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

  // Created up front so close() can be wired into the app lifecycle (the
  // store owns a GC interval that must stop before any db.close()).
  const db = opts.db ?? createDb(':memory:');
  runMigrations(db);

  // Tolerate injected test configs that omit the newer fields.
  const sessionTtlDays = config.sessionTtlDays ?? 7;
  const rateLimitMax = config.rateLimitMax ?? 300;
  const rateLimitTimeWindowMs = config.rateLimitTimeWindowMs ?? 60_000;
  const sessionTtlMs = sessionTtlDays * 24 * 60 * 60 * 1000;
  const sessionStore = createSessionStore(db, {
    ttlMs: sessionTtlMs,
    gcIntervalMs: config.sessionGcIntervalMs
  });

  const isTest = process.env.NODE_ENV === 'test';
  const logger =
    opts.disableLogger || isTest
      ? false
      : opts.logger ?? {
          level: config.logLevel,
          // Never log credential material, even at higher log levels.
          redact: ['req.headers.authorization', 'req.headers.cookie']
        };

  // Fastify's default genReqId is enabled (crypto.randomUUID); request ids
  // are included in error logs below. Explicit 64 KiB body limit: generous
  // for the largest payload (5000-char description + JSON envelope), well
  // under the 1 MiB default, so oversized bodies are rejected before heavy
  // buffering/parsing (413 FST_ERR_CTP_BODY_TOO_LARGE).
  const app = Fastify({ logger, bodyLimit: 64 * 1024 });

  // Stop the session-store GC timer during app.close(), before a caller-closed
  // db would break the sweep (timer is unref'd; closing twice is a no-op).
  app.addHook('onClose', () => sessionStore.close());

  // Expose the db handle for tests/introspection (documented by the m5
  // suites); lifecycle remains owned by the caller of buildServer.
  app.decorate('db', db);

  app.register(cookie);

  app.register(session, {
    secret: config.sessionSecret,
    store: sessionStore,
    cookie: {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.nodeEnv === 'production',
      // Absolute expiry matching the session TTL. The cookie itself rolls on
      // each response (rolling defaults to true); the store re-stamps its TTL
      // on every save, so active sessions slide forward, idle ones expire.
      maxAge: sessionTtlMs,
      expires: new Date(Date.now() + sessionTtlMs)
    },
    saveUninitialized: false
  });

  // Per-IP limits: a moderate global API limit (300/min by default, /health
  // excluded) on top of the stricter per-route auth limits below. global:false
  // keeps every route opt-in, so /health and static assets are unmetered.
  app.register(rateLimit, {
    global: false,
    max: rateLimitMax,
    timeWindow: rateLimitTimeWindowMs
  });
  // global:false leaves every route unmetered unless it opts in, so stamp
  // the global default onto routes that carry no rateLimit config of their
  // own — except /health and static assets, which stay exempt. Routes with
  // an explicit config.rateLimit (auth) keep their stricter limits.
  app.addHook('onRoute', (routeOptions) => {
    if (routeOptions.config?.rateLimit !== undefined) {
      return;
    }
    // Static assets are served on the catch-all '/*' route registered by
    // @fastify/static; keep it unmetered like /health.
    const isStatic = routeOptions.url === '/*';
    routeOptions.config = {
      ...routeOptions.config,
      rateLimit:
        routeOptions.url === '/health' || isStatic
          ? false
          : { max: rateLimitMax, timeWindow: rateLimitTimeWindowMs }
    };
  });

  // Security headers + CSRF origin check (see src/security.js, ADR-004).
  registerSecurity(app);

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

  // Static frontend (public/), served last so API and auth routes win.
  app.register(staticFiles, {
    root: PUBLIC_DIR,
    prefix: '/',
    index: ['index.html'],
    decorateReply: false
  });

  app.get('/health', async () => ({ status: 'ok' }));

  // Unknown routes: normalize Fastify's default 404 ({message, error,
  // statusCode}) to the app-wide { error } shape. Without this, the error
  // handler below never sees unmatched routes and the default shape leaks.
  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send({ error: 'not found' });
  });

  const tasks = createTaskRepo(db);
  const tags = createTagRepo(db);
  app.register(authRoutes, { users, session: sessionStore });
  app.register(tasksRoutes, { tasks, tags });
  app.register(tagsRoutes, { tags });

  // Consistent JSON error shape: { error: message } everywhere, with the
  // request id included in error logs. 4xx errors (404s, fastify schema
  // validation, rate-limit 429s) keep their messages; 5xx internals are
  // logged with the request id and masked in production.
  app.setErrorHandler((error, request, reply) => {
    const statusCode = error.statusCode ?? 500;

    if (statusCode < 500) {
      // Keep Fastify's `code` alongside the consistent { error } message —
      // existing clients and tests read `code` for parser errors like
      // FST_ERR_CTP_INVALID_JSON_BODY. Fastify's own `statusCode` field is
      // deliberately dropped in favor of the HTTP status line, so the body
      // stays exactly { error, code? } and never carries a stale copy.
      const body = { error: error.message };
      if (error.code) {
        body.code = error.code;
      }
      return reply.code(statusCode).send(body);
    }

    request.log.error({ err: error, reqId: request.id }, 'request failed');
    if (config.nodeEnv === 'production') {
      return reply.code(500).send({ error: 'internal server error' });
    }
    // Development/test: keep the useful message, never the stack.
    return reply.code(500).send({ error: error.message });
  });

  return app;
}

export default buildServer;