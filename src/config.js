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
 * Build a config object from an env-like object (defaults to process.env).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ port: number, host: string, sessionSecret: string, nodeEnv: string, dbPath: string }}
 */
export function loadConfig(env = process.env) {
  const config = {
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '0.0.0.0',
    sessionSecret: resolveSessionSecret(env),
    nodeEnv: env.NODE_ENV ?? 'development',
    dbPath: env.DB_PATH ?? 'data/tasks.db'
  };
  validateSessionSecret(config.nodeEnv, config.sessionSecret);
  return config;
}

const config = loadConfig();

export default config;