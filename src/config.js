/**
 * Application configuration, loaded from environment variables with sane
 * defaults. Import this module to read config; values are resolved once at
 * module load time.
 */

/** Development-only fallback; rejected in production (see validateSecret). */
export const DEV_SESSION_SECRET = 'dev-only-insecure-secret-change-me';

/**
 * Known placeholder secrets that must never be accepted in production: the
 * dev fallback above and the value shipped in .env.example.
 */
export const PLACEHOLDER_SESSION_SECRETS = Object.freeze([
  DEV_SESSION_SECRET,
  'change-me-to-a-real-secret-at-least-32-chars'
]);

/** Minimum production secret length. */
export const MIN_SESSION_SECRET_LENGTH = 32;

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
 * Fail fast in production if the session secret is missing, a known
 * placeholder (dev fallback or .env.example value), or shorter than
 * MIN_SESSION_SECRET_LENGTH characters.
 *
 * @param {string} nodeEnv
 * @param {string} sessionSecret
 */
export function validateSessionSecret(nodeEnv, sessionSecret) {
  if (nodeEnv !== 'production') {
    return;
  }
  if (!sessionSecret) {
    throw new Error(
      'SESSION_SECRET must be set to a real secret when NODE_ENV=production'
    );
  }
  if (PLACEHOLDER_SESSION_SECRETS.includes(sessionSecret)) {
    throw new Error(
      'SESSION_SECRET must not be a known placeholder value when NODE_ENV=production'
    );
  }
  if (sessionSecret.length < MIN_SESSION_SECRET_LENGTH) {
    throw new Error(
      `SESSION_SECRET must be at least ${MIN_SESSION_SECRET_LENGTH} characters when NODE_ENV=production`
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
 * Parse a positive integer that must be present and valid; throws instead of
 * falling back, so malformed startup values fail fast with a clear message.
 *
 * @param {string | undefined} raw
 * @param {string} name Env var name, for the error message.
 * @param {number} fallback
 * @returns {number}
 */
function requiredPositiveInt(raw, name, fallback) {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

/**
 * Build a config object from an env-like object (defaults to process.env).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ port: number, host: string, sessionSecret: string, nodeEnv: string, dbPath: string, logLevel: string, rateLimitMax: number, rateLimitTimeWindowMs: number, sessionTtlDays: number, sessionGcIntervalMs: number }}
 */
export function loadConfig(env = process.env) {
  const config = {
    port: requiredPositiveInt(env.PORT, 'PORT', 3000),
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