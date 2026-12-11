import { afterEach, describe, expect, it, vi } from 'vitest';
import type { config as Config } from './config.js';

async function loadConfig(): Promise<typeof Config> {
  vi.resetModules();
  return (await import('./config.js')).config;
}

describe('config', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('defaults port, data dir and proxy count', async () => {
    delete process.env['PORT'];
    delete process.env['DATA_DIR'];
    delete process.env['TRUST_PROXY'];
    const config = await loadConfig();
    expect(config.port).toBe(3000);
    expect(config.dataDir).toBe('./data');
    expect(config.trustProxy).toBe(0);
  });

  it('reads the environment', async () => {
    vi.stubEnv('PORT', '4321');
    vi.stubEnv('DATA_DIR', '/var/lib/habits');
    vi.stubEnv('PUBLIC_BASE_URL', 'https://habits.example.com');
    const config = await loadConfig();
    expect(config.port).toBe(4321);
    expect(config.dataDir).toBe('/var/lib/habits');
    expect(config.publicBaseUrl.origin).toBe('https://habits.example.com');
  });

  it('parses ALLOWED_SHARE_HOSTS', async () => {
    vi.stubEnv('ALLOWED_SHARE_HOSTS', 'a.example, *.b.example');
    vi.resetModules();
    const { config } = await import('./config.js');
    expect(config.allowedShareHosts).toEqual(['a.example', '*.b.example']);
  });
  it.each(['JWT_SECRET', 'PUBLIC_BASE_URL'])('requires %s', async (name) => {
    vi.stubEnv(name, '');
    await expect(loadConfig()).rejects.toThrow(name);
  });

  it.each(['not a url', 'https://example.com/sub', 'https://example.com/?x=1'])(
    'rejects the invalid PUBLIC_BASE_URL %s',
    async (value) => {
      vi.stubEnv('PUBLIC_BASE_URL', value);
      await expect(loadConfig()).rejects.toThrow('PUBLIC_BASE_URL');
    },
  );
});
