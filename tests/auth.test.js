import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildServer } from '../src/server.js';
import { createDb } from '../src/db.js';
import { loadConfig, DEV_SESSION_SECRET } from '../src/config.js';

const TEST_SECRET = 'a-test-session-secret-with-at-least-32-chars';

function makeConfig(overrides = {}) {
  return {
    port: 0,
    host: '127.0.0.1',
    sessionSecret: TEST_SECRET,
    nodeEnv: 'test',
    dbPath: ':memory:',
    ...overrides
  };
}

describe('auth', () => {
  let app;
  let db;

  function setup() {
    db = createDb(':memory:');
    app = buildServer({ db, config: makeConfig() });
    return app;
  }

  async function register(overrides = {}) {
    return app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'alice@example.com',
        password: 'password123',
        name: 'Alice',
        ...overrides
      }
    });
  }

  async function login(payload) {
    return app.inject({ method: 'POST', url: '/api/auth/login', payload });
  }

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    if (db) {
      db.close();
      db = undefined;
    }
  });

  describe('POST /api/auth/register', () => {
    it('creates a user and returns 201 without password_hash', async () => {
      setup();
      const res = await register();
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.user).toMatchObject({
        email: 'alice@example.com',
        name: 'Alice'
      });
      expect(body.user.id).toBeTypeOf('number');
      expect(JSON.stringify(body)).not.toContain('password');
      expect(body.user.password_hash).toBeUndefined();
    });

    it('rejects an invalid email with 400', async () => {
      setup();
      const res = await register({ email: 'not-an-email' });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('validation failed');
    });

    it('rejects a short password with 400', async () => {
      setup();
      const res = await register({ password: 'short' });
      expect(res.statusCode).toBe(400);
    });

    it('rejects a missing name with 400', async () => {
      setup();
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'a@b.co', password: 'password123' }
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects duplicate emails case-insensitively with 409', async () => {
      setup();
      const first = await register();
      expect(first.statusCode).toBe(201);

      const dupe = await register({ email: 'ALICE@example.com' });
      expect(dupe.statusCode).toBe(409);
      expect(dupe.json().error).toBe('email already registered');
    });

    it('stores the password hashed, not in plain text', async () => {
      setup();
      await register({ password: 'password123' });
      const row = db
        .prepare('SELECT password_hash FROM users WHERE email = ?')
        .get('alice@example.com');
      expect(row.password_hash).not.toBe('password123');
      expect(row.password_hash).toMatch(/^\$argon2/);
    });
  });

  describe('POST /api/auth/login', () => {
    it('sets a session cookie and /me works with it', async () => {
      setup();
      await register();
      const res = await login({
        email: 'alice@example.com',
        password: 'password123'
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().user.email).toBe('alice@example.com');

      const cookie = res.headers['set-cookie'];
      expect(cookie).toBeDefined();
      const sessionCookie = Array.isArray(cookie) ? cookie[0] : cookie;
      expect(sessionCookie).toMatch(/sessionId=/);
      expect(sessionCookie).toMatch(/HttpOnly/i);
      expect(sessionCookie).toMatch(/SameSite=Lax/i);

      const me = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: sessionCookie.split(';')[0] }
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().user).toMatchObject({ email: 'alice@example.com' });
      expect(JSON.stringify(me.json())).not.toContain('password');
    });

    it('returns a generic 401 on wrong password', async () => {
      setup();
      await register();
      const res = await login({
        email: 'alice@example.com',
        password: 'wrong-password'
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'invalid email or password' });
    });

    it('returns the same generic 401 on unknown email', async () => {
      setup();
      const res = await login({
        email: 'nobody@example.com',
        password: 'password123'
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'invalid email or password' });
    });
  });

  describe('POST /api/auth/logout', () => {
    it('destroys the session so /me then returns 401', async () => {
      setup();
      await register();
      const loginRes = await login({
        email: 'alice@example.com',
        password: 'password123'
      });
      const cookie = (
        Array.isArray(loginRes.headers['set-cookie'])
          ? loginRes.headers['set-cookie'][0]
          : loginRes.headers['set-cookie']
      ).split(';')[0];

      const meBefore = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie }
      });
      expect(meBefore.statusCode).toBe(200);

      const logoutRes = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie }
      });
      expect(logoutRes.statusCode).toBe(204);

      const meAfter = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie }
      });
      expect(meAfter.statusCode).toBe(401);
    });
  });

  describe('GET /api/auth/me', () => {
    it('returns 401 when unauthenticated', async () => {
      setup();
      const res = await app.inject({ method: 'GET', url: '/api/auth/me' });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBeDefined();
    });
  });

  describe('persistence across restart (file-based DB)', () => {
    let dir;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'task-list-auth-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('sessions and users survive close/reopen', async () => {
      const dbPath = join(dir, 'tasks.db');

      // First "run": register, login, capture cookie.
      const db1 = createDb(dbPath);
      const app1 = buildServer({ db: db1, config: makeConfig() });
      const reg = await app1.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'bob@example.com',
          password: 'password123',
          name: 'Bob'
        }
      });
      expect(reg.statusCode).toBe(201);

      const loginRes = await app1.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'bob@example.com', password: 'password123' }
      });
      expect(loginRes.statusCode).toBe(200);
      const cookie = (
        Array.isArray(loginRes.headers['set-cookie'])
          ? loginRes.headers['set-cookie'][0]
          : loginRes.headers['set-cookie']
      ).split(';')[0];

      await app1.close();
      db1.close();

      // Second "run": new app + new handle on the same file. Session and
      // user must still work.
      const db2 = createDb(dbPath);
      const app2 = buildServer({ db: db2, config: makeConfig() });

      const me = await app2.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie }
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().user.email).toBe('bob@example.com');

      const loginAgain = await app2.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'bob@example.com', password: 'password123' }
      });
      expect(loginAgain.statusCode).toBe(200);

      await app2.close();
      db2.close();
    });
  });

  describe('loadConfig production secret check', () => {
    it('throws in production when SESSION_SECRET is missing', () => {
      expect(() =>
        loadConfig({ NODE_ENV: 'production', SESSION_SECRET: undefined })
      ).toThrow(/SESSION_SECRET/);
    });

    it('throws in production when SESSION_SECRET is the dev placeholder', () => {
      expect(() =>
        loadConfig({ NODE_ENV: 'production', SESSION_SECRET: DEV_SESSION_SECRET })
      ).toThrow(/SESSION_SECRET/);
    });

    it('accepts a real secret in production', () => {
      const config = loadConfig({
        NODE_ENV: 'production',
        SESSION_SECRET: 'a-real-secret-with-enough-length-32chars'
      });
      expect(config.sessionSecret).toBe('a-real-secret-with-enough-length-32chars');
    });

    it('allows the dev placeholder outside production', () => {
      const config = loadConfig({ NODE_ENV: 'development' });
      expect(config.sessionSecret).toBe(DEV_SESSION_SECRET);
    });
  });
});