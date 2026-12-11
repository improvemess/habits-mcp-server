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

describe('limits and retention', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('has documented defaults', async () => {
    for (const name of [
      'MAX_SHARES_PER_BLOB',
      'MAX_BLOB_BYTES',
      'ADD_SHARE_MAX_PER_HOUR',
      'BLOB_RETENTION_DAYS',
      'CLEANUP_INTERVAL_HOURS',
    ]) {
      vi.stubEnv(name, '');
    }
    const config = await loadConfig();
    expect(config.maxSharesPerBlob).toBe(50);
    expect(config.maxBlobBytes).toBe(131072);
    expect(config.addShareMaxPerHour).toBe(10);
    expect(config.blobRetentionDays).toBe(365);
    expect(config.cleanupIntervalHours).toBe(24);
  });

  it('reads the environment and allows 0 days to disable the cleanup', async () => {
    vi.stubEnv('MAX_SHARES_PER_BLOB', '5');
    vi.stubEnv('MAX_BLOB_BYTES', '2048');
    vi.stubEnv('ADD_SHARE_MAX_PER_HOUR', '3');
    vi.stubEnv('BLOB_RETENTION_DAYS', '0');
    vi.stubEnv('CLEANUP_INTERVAL_HOURS', '6');
    const config = await loadConfig();
    expect(config).toMatchObject({
      maxSharesPerBlob: 5,
      maxBlobBytes: 2048,
      addShareMaxPerHour: 3,
      blobRetentionDays: 0,
      cleanupIntervalHours: 6,
    });
  });

  it.each([
    ['MAX_SHARES_PER_BLOB', '0'],
    ['MAX_BLOB_BYTES', '10'],
    ['ADD_SHARE_MAX_PER_HOUR', 'abc'],
    ['BLOB_RETENTION_DAYS', '-1'],
    ['CLEANUP_INTERVAL_HOURS', '1.5'],
  ])('rejects invalid %s=%s', async (name, value) => {
    vi.stubEnv(name, value);
    await expect(loadConfig()).rejects.toThrow(name);
  });
});
