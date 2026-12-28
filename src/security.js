/**
 * Security hardening hooks (m4).
 *
 * - CSP + standard security response headers, set in one onSend hook
 *   (no new dependencies).
 * - CSRF defense-in-depth for cookie-authed API mutations: SameSite=Lax
 *   already blocks classic cross-site form POSTs; this adds an Origin check
 *   (see ADR-004 in .ai/decisions.md).
 */

/** CSP for the whole app: everything is same-origin, no inline anything. */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'"
].join('; ');

const SECURITY_HEADERS = Object.freeze({
  'content-security-policy': CSP,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()'
});

/** Methods treated as state-changing for the CSRF check. */
const MUTATING_METHODS = new Set(['POST', 'PATCH', 'DELETE']);

/**
 * "hostname:port" comparison key, with missing/empty ports normalized to
 * the protocol default (80 for http, 443 for https) so `localhost` and
 * `localhost:80` compare equal. Non-default explicit ports must match
 * exactly — that is the CSRF check.
 */
function hostPortKey(hostname, rawPort, isSecure) {
  const defaultPort = isSecure ? '443' : '80';
  const port = rawPort === '' || rawPort === null || rawPort === undefined
    ? defaultPort
    : String(rawPort);
  return `${String(hostname).toLowerCase()}:${port}`;
}

/**
 * The "hostname:port" the request was addressed to (CSRF Origin check).
 *
 * Derived from the Host header, falling back to the request url's authority.
 * Note: light-my-request (app.inject) synthesizes `localhost:80` when the
 * caller sets no Host header, so injected same-origin tests must send a
 * matching Host or an Origin without an explicit port.
 */
function requestHostPort(request, isSecure) {
  const raw = request.headers.host;
  if (raw === undefined) {
    const url = new URL(request.url, 'http://localhost');
    return hostPortKey(url.hostname, url.port, isSecure);
  }
  const at = raw.lastIndexOf('@');
  const hostPort = raw.slice(at + 1);
  const colon = hostPort.lastIndexOf(':');
  if (colon === -1) {
    return hostPortKey(hostPort, '', isSecure);
  }
  return hostPortKey(hostPort.slice(0, colon), hostPort.slice(colon + 1), isSecure);
}

/** The "hostname:port" of an Origin header value, for comparison. */
function originHostPort(origin) {
  const url = new URL(origin);
  return hostPortKey(url.hostname, url.port, url.protocol === 'https:');
}

/**
 * Register security hooks on a Fastify instance.
 *
 * @param {import('fastify').FastifyInstance} app
 */
export function registerSecurity(app) {
  app.addHook('onSend', async (request, reply) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      reply.header(name, value);
    }
  });

  // CSRF defense-in-depth: when a request carries a session cookie AND an
  // Origin header (browser clients), the Origin host must match the request
  // host, otherwise reject with 403 JSON. Non-browser clients without an
  // Origin header are unaffected; SameSite=Lax is the primary defense.
  app.addHook('onRequest', async (request, reply) => {
    if (!MUTATING_METHODS.has(request.method)) {
      return;
    }
    if (!request.url.startsWith('/api/')) {
      return;
    }
    const hasSessionCookie =
      request.headers.cookie !== undefined &&
      /sessionId=/.test(request.headers.cookie);
    const origin = request.headers.origin;
    if (!hasSessionCookie || origin === undefined) {
      return;
    }
    let requestedOrigin;
    try {
      requestedOrigin = originHostPort(origin);
    } catch {
      // Unparseable Origin: never produced by conforming browsers.
      return reply.code(403).send({ error: 'cross-origin request rejected' });
    }
    const isSecure =
      request.protocol === 'https' ||
      String(request.headers['x-forwarded-proto'] ?? '') === 'https';
    if (requestedOrigin !== requestHostPort(request, isSecure)) {
      return reply.code(403).send({ error: 'cross-origin request rejected' });
    }
  });
}

export default registerSecurity;