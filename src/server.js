import Fastify from 'fastify';
import cookie from '@fastify/cookie';

/**
 * Build a configured Fastify application instance.
 *
 * The caller owns the lifecycle: await app.ready() and app.close() as needed.
 *
 * @param {object} [opts]
 * @param {object} [opts.logger] Fastify logger options.
 * @param {boolean} [opts.disableLogger] Force the logger off.
 * @returns {import('fastify').FastifyInstance}
 */
export function buildServer(opts = {}) {
  const isTest = process.env.NODE_ENV === 'test';
  const logger =
    opts.disableLogger || isTest
      ? false
      : opts.logger ?? { level: process.env.LOG_LEVEL ?? 'info' };

  const app = Fastify({ logger });

  app.register(cookie);

  app.get('/health', async () => ({ status: 'ok' }));

  return app;
}

export default buildServer;