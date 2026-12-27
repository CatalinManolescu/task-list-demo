import { describe, it, expect, afterEach } from 'vitest';
import { buildServer } from '../src/server.js';

describe('smoke', () => {
  let app;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
  });

  it('builds a server and responds on /health', async () => {
    app = buildServer({});
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('builds and closes cleanly', async () => {
    app = buildServer({});
    await app.ready();
    await app.close();
    app = undefined;
  });
});