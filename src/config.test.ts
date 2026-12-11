import { afterEach, describe, expect, it, vi } from 'vitest';

describe('config', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('defaults the port to 3000', async () => {
    vi.stubEnv('PORT', '');
    vi.resetModules();
    delete process.env['PORT'];
    const { config } = await import('./config.js');
    expect(config.port).toBe(3000);
  });

  it('reads the port from the environment', async () => {
    vi.stubEnv('PORT', '4321');
    vi.resetModules();
    const { config } = await import('./config.js');
    expect(config.port).toBe(4321);
  });
});
