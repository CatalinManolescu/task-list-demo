/**
 * Shared test helpers for the m5 test suites.
 *
 * Conventions mirror the existing suites (tests/auth.test.js,
 * tests/tasks.test.js): an injected db handle + a plain config object,
 * cookies passed between app.inject() calls as `headers.cookie` with the
 * `name=value` pair only (first set-cookie header, split on ';').
 */
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';

import { buildServer } from '../src/server.js';
import { createDb } from '../src/db.js';

import { loadConfig } from '../src/config.js';

export const TEST_SECRET = 'a-test-session-secret-with-at-least-32-chars';
export const TEST_PASSWORD = 'password123';

/**
 * Build a test config. `dbPath` defaults to ':memory:'; pass a file path
 * (via overrides) for persistence tests.
 *
 * The config object is seeded from loadConfig({}) so it stays compatible
 * with config fields added over time (e.g. sessionTtlDays, rateLimitMax);
 * the test-specific values below override only what matters for tests.
 */
export function makeConfig(overrides = {}) {
  return {
    ...loadConfig({}),
    port: 0,
    host: '127.0.0.1',
    sessionSecret: TEST_SECRET,
    nodeEnv: 'test',
    dbPath: ':memory:',
    // Session GC sweep: short interval so any stray timer is unref'd and
    // harmless under vitest teardown, while still exercising the sweep path.
    sessionGcIntervalMs: 60_000,
    ...overrides
  };
}

/**
 * Extract the session cookie pair for a given cookie name from an inject
 * response. Follows the pattern used in the existing tests: first
 * set-cookie header for that name, cut at the first ';'.
 *
 * @param {import('light-my-request').MockResponse} res
 * @param {string} [name] Cookie name (default 'sessionId').
 * @returns {string|undefined} the cookie pair (e.g. 'sessionId=abc'), or
 *   undefined when that cookie is not set.
 */
export function sessionCookie(res, name = 'sessionId') {
  const raw = res.headers['set-cookie'];
  if (!raw) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  const match = list.find((c) => c.startsWith(`${name}=`));
  return match ? match.split(';')[0] : undefined;
}

/** Create a fresh temp directory under os.tmpdir() for a test run. */
export function makeTempDir(prefix = 'task-list-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Build a test app plus everything needed to tear it down.
 *
 * `opts.dbPath` may be a file path (persistence tests: pass the same path
 * across restarts) or omitted for ':memory:'. The caller still owns app/db
 * lifecycle for "restart" simulations (close app + db, then build a new
 * pair on the same path); cleanup() is idempotent and never throws on
 * already-closed handles.
 *
 * @param {object} [opts]
 * @param {string} [opts.dbPath] Explicit SQLite file path.
 * @param {object} [opts.config] Config overrides (see makeConfig).
 * @returns {{ app, db, dbPath, tmpDir, cleanup }}
 */
export function buildTestApp(opts = {}) {
  // dbPath may be an explicit file path (persistence tests: pass the same
  // path across restarts) or ':memory:' (default). When it is a file path,
  // the parent directory is created by createDb; cleanup() removes only
  // files we created under os.tmpdir(), never caller-owned paths.
  // dbPath may be an explicit file path (persistence tests: pass the same
  // path across restarts) or omitted for ':memory:'. A file path given via
  // opts.dbPath or opts.config.dbPath is used as-is.
  const config = makeConfig({
    ...(opts.dbPath !== undefined ? { dbPath: opts.dbPath } : {}),
    ...opts.config
  });
  let db;
  let app;
  // Only clean up directories that live under os.tmpdir() and that we
  // created via makeTempDir(); caller-provided paths elsewhere are left
  // alone by cleanup().
  const tmpDir =
    config.dbPath !== ':memory:' &&
    resolve(config.dbPath).startsWith(resolve(tmpdir()) + '/')
      ? dirname(resolve(config.dbPath))
      : undefined;

  db = createDb(config.dbPath);
  // NODE_ENV may not be 'test' inside vitest workers (vitest sets
  // VITEST but not NODE_ENV), which would enable request logging and
  // pollute output; disable it explicitly.
  app = buildServer({ db, config, disableLogger: true });

  let closed = false;
  async function cleanup() {
    if (closed) return;
    closed = true;
    try {
      await app.close();
    } catch {
      // App may already be closed by a restart simulation.
    }
    try {
      db.close();
    } catch {
      // Db may already be closed by a restart simulation.
    }
    if (tmpDir && existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return {
    app,
    db,
    dbPath: config.dbPath,
    tmpDir,
    cleanup,
    get closed() {
      return closed;
    }
  };
}

/**
 * Register a user through the API and return their session cookie plus the
 * public user object. Throws with a descriptive message on non-201.
 *
 * @param {import('fastify').FastifyInstance} app
 * @param {{ email: string, password?: string, name: string }} opts
 * @returns {Promise<{ cookie: string, user: object }>}
 */
export async function registerUser(app, opts) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email: opts.email,
      password: opts.password ?? TEST_PASSWORD,
      name: opts.name
    }
  });
  if (res.statusCode !== 201) {
    throw new Error(
      `registerUser failed for ${opts.email}: ${res.statusCode} ${res.body}`
    );
  }
  return { cookie: sessionCookie(res), user: res.json().user };
}

/**
 * Create a task as the given user and return the parsed {task} body.
 * Throws when creation fails so workflow tests fail loudly.
 *
 * @param {import('fastify').FastifyInstance} app
 * @param {string} cookie Session cookie of the owning user.
 * @param {object} payload Task fields (title defaults to 'Test task').
 */
export async function createTask(app, cookie, payload = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    headers: { cookie },
    payload: { title: 'Test task', ...payload }
  });
  if (res.statusCode !== 201) {
    throw new Error(`createTask failed: ${res.statusCode} ${res.body}`);
  }
  return res.json().task;
}