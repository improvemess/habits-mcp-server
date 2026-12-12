import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { generateConnectCode } from '../connect-code/connect-code.js';
import { InboxService } from '../inbox/inbox-service.js';
import { openToken } from '../oauth/token-codec.js';
import { MemoryVaultStore } from '../vault/memory-vault-store.js';

interface Login {
  cookie: string;
  csrf: string;
}

const MINUTE = 60 * 1000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function app(): ReturnType<typeof createApp> {
  return createApp({ vaultStore: new MemoryVaultStore() });
}

function cookieOf(res: request.Response): string {
  return ((res.headers['set-cookie'] as unknown as string[])[0] ?? '').split(';')[0] ?? '';
}

async function login(server: ReturnType<typeof createApp>): Promise<Login> {
  const res = await request(server)
    .post('/shares/api/login')
    .send({ code: generateConnectCode() })
    .expect(200);
  expect(res.body).toMatchObject({ expiresIn: 900, canExtend: true });
  return { cookie: cookieOf(res), csrf: (res.body as { csrf: string }).csrf };
}

function post(server: ReturnType<typeof createApp>, s: Login, path: string): request.Test {
  return request(server)
    .post(`/shares/api/${path}`)
    .set('Cookie', s.cookie)
    .set('X-CSRF-Token', s.csrf)
    .send({});
}

describe('session renewal', () => {
  it('renews a session in use, keeps the CSRF nonce and ends an hour after the sign-in', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = app();
    let s = await login(server);
    const answers: { expiresIn: number; canExtend: boolean }[] = [];
    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(Date.now() + 14 * MINUTE);
      const res = await post(server, s, 'session/extend').expect(200);
      answers.push(res.body as { expiresIn: number; canExtend: boolean });
      s = { ...s, cookie: cookieOf(res) };
      const state = await request(server).get('/shares/api/session').set('Cookie', s.cookie);
      expect(state.body).toMatchObject({ loggedIn: true, csrf: s.csrf });
    }
    expect(answers.map((a) => a.canExtend)).toEqual([true, true, true, false]);
    // 56 minutes after the sign-in there are only 4 left.
    expect(answers[3]?.expiresIn).toBeLessThanOrEqual(4 * 60);
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    await post(server, s, 'session/extend').expect(401);
  });

  it('needs the session and the CSRF token, and reading alone does not renew', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const server = app();
    const s = await login(server);
    await request(server).post('/shares/api/session/extend').send({}).expect(401);
    await request(server)
      .post('/shares/api/session/extend')
      .set('Cookie', s.cookie)
      .send({})
      .expect(403);
    const read = await request(server).get('/shares/api/shares').set('Cookie', s.cookie);
    expect(read.headers['set-cookie']).toBeUndefined();
    vi.setSystemTime(Date.now() + 16 * MINUTE);
    await request(server).get('/shares/api/shares').set('Cookie', s.cookie).expect(401);
    const claims = openToken('session', s.cookie.split('=')[1] ?? '');
    await expect(claims).rejects.toThrow();
  });
});

describe('POST /shares/api/inbox', () => {
  it('needs the session and the CSRF token', async () => {
    const server = app();
    const s = await login(server);
    await request(server).post('/shares/api/inbox').send({}).expect(401);
    await request(server).post('/shares/api/inbox').set('Cookie', s.cookie).send({}).expect(403);
  });

  it('applies waiting grants for the signed-in vault and only counts them', async () => {
    const process = vi.spyOn(InboxService.prototype, 'process').mockResolvedValue({
      added: [{ shareId: 'SECRETID', serverHost: 'habits.example.com', outcome: 'added' }],
      problems: [
        { serverHost: 'habits.example.com', reason: 'unverified', count: 2 },
        { serverHost: 'habits.example.com', reason: 'server-unavailable', count: 1 },
        { serverHost: 'habits.example.com', reason: 'older-grant', count: 1 },
      ],
    } satisfies Awaited<ReturnType<InboxService['process']>>);
    const server = app();
    const s = await login(server);
    const res = await post(server, s, 'inbox').expect(200);
    expect(res.body).toEqual({ added: 1, failed: 2 });
    expect(process).toHaveBeenCalledTimes(1);

    process.mockRejectedValueOnce(new Error('SECRET'));
    const failed = await post(server, s, 'inbox').expect(500);
    expect(failed.text).not.toContain('SECRET');
  });

  it('has a limit of its own, so that automatic checks do not block the user', async () => {
    const server = app();
    const s = await login(server);
    for (let i = 0; i < 30; i++) {
      await post(server, s, 'inbox').expect(200);
    }
    await post(server, s, 'inbox').expect(429);
    await post(server, s, 'session/extend').expect(200);
  });
});
