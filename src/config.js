/**
 * Application configuration, loaded from environment variables with sane
 * defaults. Import this module to read config; values are resolved once at
 * module load time.
 */

/** Development-only fallback; rejected in production (see validateSecret). */
export const DEV_SESSION_SECRET = 'dev-only-insecure-secret-change-me';

/**
 * Resolve the session secret.
 *
 * Uses SESSION_SECRET from the environment when present, otherwise falls
 * back to a development-only placeholder that production refuses (below).
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveSessionSecret(env) {
  return env.SESSION_SECRET || DEV_SESSION_SECRET;
}

/**
 * Fail fast in production if the session secret is missing or still the
 * dev placeholder.
 *
 * @param {string} nodeEnv
 * @param {string} sessionSecret
 */
export function validateSessionSecret(nodeEnv, sessionSecret) {
  if (
    nodeEnv === 'production' &&
    (!sessionSecret || sessionSecret === DEV_SESSION_SECRET)
  ) {
    throw new Error(
      'SESSION_SECRET must be set to a real secret when NODE_ENV=production'
    );
  }
}

/**
 * Parse a positive integer environment value, falling back to a default.
 *
 * @param {string | undefined} raw
 * @param {number} fallback
 * @returns {number}
 */
function positiveInt(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

/**
 * Build a config object from an env-like object (defaults to process.env).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ port: number, host: string, sessionSecret: string, nodeEnv: string, dbPath: string, logLevel: string, rateLimitMax: number, rateLimitTimeWindowMs: number, sessionTtlDays: number, sessionGcIntervalMs: number }}
 */
export function loadConfig(env = process.env) {
  const config = {
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '0.0.0.0',
    sessionSecret: resolveSessionSecret(env),
    nodeEnv: env.NODE_ENV ?? 'development',
    dbPath: env.DB_PATH ?? 'data/tasks.db',
    logLevel: env.LOG_LEVEL ?? 'info',
    // Moderate global API limit (per IP); auth routes carry stricter
    // per-route limits (see routes/auth.js).
    rateLimitMax: positiveInt(env.RATE_LIMIT_MAX, 300),
    rateLimitTimeWindowMs: positiveInt(env.RATE_LIMIT_TIME_WINDOW_MS, 60_000),
    // Rolling session lifetime; the session store re-stamps this on every
    // save, so active sessions slide forward and idle ones expire.
    sessionTtlDays: positiveInt(env.SESSION_TTL_DAYS, 7),
    // Expired-session sweep cadence; 0 disables (tests use this).
    sessionGcIntervalMs: positiveInt(env.SESSION_GC_INTERVAL_MS, 60 * 60 * 1000)
  };
  validateSessionSecret(config.nodeEnv, config.sessionSecret);
  return config;
}

const config = loadConfig();

export default config;