/**
 * Application configuration, loaded from environment variables with sane
 * defaults. Import this module to read config; values are resolved once at
 * module load time.
 */

/**
 * Resolve the session secret.
 *
 * Later milestones will use a real secret for signed session cookies. For
 * now the structure is in place: use SESSION_SECRET from the environment when
 * present, otherwise fall back to a development-only placeholder.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function resolveSessionSecret(env) {
  return env.SESSION_SECRET || 'dev-only-insecure-secret-change-me';
}

/**
 * Build a config object from an env-like object (defaults to process.env).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ port: number, host: string, sessionSecret: string, nodeEnv: string, dbPath: string }}
 */
export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '0.0.0.0',
    sessionSecret: resolveSessionSecret(env),
    nodeEnv: env.NODE_ENV ?? 'development',
    dbPath: env.DB_PATH ?? 'data/tasks.db'
  };
}

const config = loadConfig();

export default config;