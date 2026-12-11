import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';

describe('createApp', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('answers the health check', async () => {
    const res = await request(createApp()).get('/health').expect(200);
    expect(res.body.status).toBe('ok');
  });

  it('reports the dev version by default', async () => {
    vi.stubEnv('APP_VERSION', '');
    delete process.env['APP_VERSION'];
    const res = await request(createApp()).get('/version').expect(200);
    expect(res.body.version).toBe('dev');
  });

  it('reports the configured app version', async () => {
    vi.stubEnv('APP_VERSION', '1.2.3');
    const res = await request(createApp()).get('/version').expect(200);
    expect(res.body.version).toBe('1.2.3');
  });

  it('returns 404 for unknown routes', async () => {
    await request(createApp()).get('/nope').expect(404);
  });
});
