import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { MemoryVaultStore } from '../vault/memory-vault-store.js';
import { generateConnectCode, parseConnectCode } from '../connect-code/connect-code.js';
import { deriveFromConnectCode } from '../vault/derive.js';
import { updateShares } from '../vault/update-shares.js';
import { sealToken } from '../oauth/token-codec.js';

const SECRET_KEY = 'SECRETKEYSECRETKEYSECRETKEY';
const READER_TOKEN = 'reader-token-secret';

function setup(): { app: ReturnType<typeof createApp>; store: MemoryVaultStore } {
  const store = new MemoryVaultStore();
  return { app: createApp({ vaultStore: store }), store };
}

interface Login {
  cookie: string;
  csrf: string;
  code: string;
}

async function login(
  app: ReturnType<typeof createApp>,
  code = generateConnectCode(),
): Promise<Login> {
  const res = await request(app).post('/shares/api/login').send({ code }).expect(200);
  const setCookie = (res.headers['set-cookie'] as unknown as string[])[0] ?? '';
  return { cookie: setCookie.split(';')[0] ?? '', csrf: (res.body as { csrf: string }).csrf, code };
}

/** Stores a share as a former invite link left it in the vault. */
async function seedInviteShare(store: MemoryVaultStore, session: Login): Promise<void> {
  const blob = deriveFromConnectCode(parseConnectCode(session.code) ?? new Uint8Array());
  await updateShares(store, blob.blobId, blob.blobKey, () => [
    {
      shareId: 'share-1',
      label: 'Anna',
      serverBaseUrl: 'https://habits.example.com',
      readerToken: READER_TOKEN,
      key: SECRET_KEY,
      addedAt: '2026-01-01T00:00:00.000Z',
      source: 'invite',
    },
  ]);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('removed invite link support', () => {
  it('has no add-share page and no endpoint that redeems invites', async () => {
    const { app } = setup();
    await request(app).get('/shares/add').expect(404);
    const s = await login(app);
    await request(app)
      .post('/shares/api/shares')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({ inviteUrl: 'https://habits.example.com/invite/CODE#k=abc&v=1' })
      .expect(404);
  });

  it('manages shares and deletion on the /friend page', async () => {
    const { app } = setup();
    const { text } = await request(app).get('/friend').expect(200);
    expect(text).toContain("api('GET', '/shares/api/shares')");
    expect(text).toContain("api('DELETE', '/shares/api/shares/'");
    expect(text).not.toContain('invite');
  });
});

describe('login and session', () => {
  it('logs in with a connect code and sets a hardened cookie', async () => {
    const { app } = setup();
    const res = await request(app)
      .post('/shares/api/login')
      .send({ code: generateConnectCode() })
      .expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0] ?? '';
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/shares/);
    expect(cookie).not.toMatch(/Secure/); // localhost
    expect(cookie).toMatch(/Max-Age=900/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(res.body)).not.toContain('blob');
  });

  it('answers wrong, malformed and missing codes identically', async () => {
    const { app } = setup();
    const valid = generateConnectCode();
    const wrongChecksum = valid.slice(0, -1) + (valid.endsWith('0') ? '1' : '0');
    const responses = await Promise.all(
      [
        { code: wrongChecksum },
        { code: 'nonsense' },
        {},
        { code: 5 },
        { code: 'x'.repeat(500) },
      ].map((body) => request(app).post('/shares/api/login').send(body)),
    );
    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual(responses[0]?.body);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
  });

  it('reports the session state and ends it on logout', async () => {
    const { app } = setup();
    expect((await request(app).get('/shares/api/session')).body).toEqual({ loggedIn: false });
    const s = await login(app);
    const state = await request(app).get('/shares/api/session').set('Cookie', s.cookie);
    expect(state.body).toEqual({ loggedIn: true, csrf: s.csrf });
    const out = await request(app)
      .post('/shares/api/logout')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({})
      .expect(200);
    expect((out.headers['set-cookie'] as unknown as string[])[0]).toMatch(/shares_session=;/);
  });

  it('rejects expired, tampered and foreign-purpose sessions', async () => {
    const { app } = setup();
    const claims = { blobId: 'a', blobKey: 'b', csrf: 'c'.repeat(24) };
    const expired = await sealToken('session', claims, -10);
    const foreign = await sealToken('access', claims, 600);
    for (const token of [expired, foreign, 'garbage']) {
      await request(app)
        .get('/shares/api/shares')
        .set('Cookie', `shares_session=${token}`)
        .expect(401);
    }
    await request(app).get('/shares/api/shares').expect(401);
  });

  it('rate limits login attempts', async () => {
    const { app } = setup();
    for (let i = 0; i < 10; i++) {
      await request(app).post('/shares/api/login').send({ code: 'bad' }).expect(401);
    }
    await request(app).post('/shares/api/login').send({ code: 'bad' }).expect(429);
  });
});

describe('CSRF and request hygiene', () => {
  it('rejects state-changing requests without or with a wrong CSRF token', async () => {
    const { app } = setup();
    const s = await login(app);
    await request(app).delete('/shares/api/shares/x').set('Cookie', s.cookie).expect(403);
    await request(app)
      .delete('/shares/api/shares/x')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', 'wrong')
      .expect(403);
    await request(app).post('/shares/api/logout').set('Cookie', s.cookie).send({}).expect(403);
  });

  it('rejects form-encoded (cross-site capable) posts and malformed JSON', async () => {
    const { app } = setup();
    await request(app).post('/shares/api/login').type('form').send({ code: 'x' }).expect(415);
    const bad = await request(app)
      .post('/shares/api/login')
      .set('Content-Type', 'application/json')
      .send('{"code": ')
      .expect(400);
    expect(JSON.stringify(bad.body)).not.toContain('"code"');
  });
});

describe('list and remove', () => {
  it('lists a former invite share without any secret and removes it', async () => {
    const { app, store } = setup();
    const s = await login(app);
    await seedInviteShare(store, s);
    const list = await request(app).get('/shares/api/shares').set('Cookie', s.cookie).expect(200);
    expect(list.body).toEqual({
      shares: [
        {
          shareId: 'share-1',
          label: 'Anna',
          serverHost: 'habits.example.com',
          addedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const remove = (): request.Test =>
      request(app)
        .delete('/shares/api/shares/share-1')
        .set('Cookie', s.cookie)
        .set('X-CSRF-Token', s.csrf);
    await remove().expect(200);
    const after = await request(app).get('/shares/api/shares').set('Cookie', s.cookie);
    expect(after.body).toEqual({ shares: [] });
    await remove().expect(404);
  });

  it('keeps users apart', async () => {
    const { app, store } = setup();
    const a = await login(app);
    const b = await login(app);
    await seedInviteShare(store, a);
    expect((await request(app).get('/shares/api/shares').set('Cookie', b.cookie)).body).toEqual({
      shares: [],
    });
  });
});
