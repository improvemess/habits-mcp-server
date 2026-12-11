import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  InviteRedeemError,
  type ShareSyncService,
  ShareSyncError,
} from '@improvemess/lib-habits-share';
import { createApp } from '../app.js';
import { AddShareRateLimiter } from '../shares/add-share-rate-limit.js';
import { MemoryVaultStore } from '../vault/memory-vault-store.js';
import { UnsafeShareHostError } from '../security/unsafe-share-host-error.js';
import { generateConnectCode, parseConnectCode } from '../connect-code/connect-code.js';
import { deriveFromConnectCode } from '../vault/derive.js';
import { updateShares } from '../vault/update-shares.js';
import { sealToken } from '../oauth/token-codec.js';

const SECRET_KEY = 'SECRETKEYSECRETKEYSECRETKEY';
const INVITE = `https://habits.example.com/invite/CODE123#k=${SECRET_KEY}&v=1`;
const READER_TOKEN = 'reader-token-secret';

function setup(redeem = vi.fn()): {
  app: ReturnType<typeof createApp>;
  store: MemoryVaultStore;
  redeem: ReturnType<typeof vi.fn>;
} {
  const store = new MemoryVaultStore();
  if (redeem.getMockImplementation() === undefined) {
    redeem.mockResolvedValue({ shareId: 'share-1', readerToken: READER_TOKEN });
  }
  const app = createApp({
    vaultStore: store,
    syncService: { redeemInviteOrFail: redeem } as unknown as ShareSyncService,
    shareHostOptions: { resolver: () => Promise.resolve(['93.184.216.34']) },
    addShareLimiter: new AddShareRateLimiter({ max: 1000 }),
  });
  return { app, store, redeem };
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

function add(
  app: ReturnType<typeof createApp>,
  session: Login,
  body: object = { inviteUrl: INVITE },
): request.Test {
  return request(app)
    .post('/shares/api/shares')
    .set('Cookie', session.cookie)
    .set('X-CSRF-Token', session.csrf)
    .send(body);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /shares/add', () => {
  it('sets a strict CSP with nonce, no-referrer, no-store and frame protection', async () => {
    const { app } = setup();
    const res = await request(app).get('/shares/add').expect(200);
    const csp = res.headers['content-security-policy'] as string;
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeDefined();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain('unsafe-inline');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.text).toContain(`<script nonce="${nonce}">`);
    expect(res.text).not.toMatch(/ on[a-z]+=/);
    // A fresh nonce per response.
    const again = await request(app).get('/shares/add');
    expect(again.headers['content-security-policy']).not.toBe(csp);
  });

  it('removes the fragment with replaceState before any request is made', async () => {
    const { app } = setup();
    const { text } = await request(app).get('/shares/add').expect(200);
    const script = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(text)?.[1] ?? '';
    const replace = script.indexOf('history.replaceState');
    expect(replace).toBeGreaterThan(-1);
    expect(replace).toBeLessThan(script.indexOf('fetch('));
    expect(script.indexOf('location.hash')).toBeLessThan(replace);
    expect(script).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
  });

  it('never receives or logs the fragment', async () => {
    const { app } = setup();
    const out: string[] = [];
    const log = vi
      .spyOn(console, 'log')
      .mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
    const err = vi
      .spyOn(console, 'error')
      .mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
    // Browsers strip the fragment from the request line; whatever a client sends must not be logged.
    await request(app).get(`/shares/add?x=${SECRET_KEY}`).expect(200);
    const session = await login(app);
    await add(app, session);
    await add(app, session, { inviteUrl: 'not-an-invite' });
    log.mockRestore();
    err.mockRestore();
    stdout.mockRestore();
    expect(out.length).toBeGreaterThan(0);
    const joined = out.join('\n');
    expect(joined).not.toContain(SECRET_KEY);
    expect(joined).not.toContain(session.code);
    expect(joined).not.toContain(READER_TOKEN);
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
    const { app, redeem } = setup();
    const s = await login(app);
    await request(app)
      .post('/shares/api/shares')
      .set('Cookie', s.cookie)
      .send({ inviteUrl: INVITE })
      .expect(403);
    await request(app)
      .post('/shares/api/shares')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', 'wrong')
      .send({ inviteUrl: INVITE })
      .expect(403);
    await request(app).delete('/shares/api/shares/x').set('Cookie', s.cookie).expect(403);
    await request(app).post('/shares/api/logout').set('Cookie', s.cookie).send({}).expect(403);
    expect(redeem).not.toHaveBeenCalled();
  });

  it('rejects form-encoded (cross-site capable) posts and malformed JSON', async () => {
    const { app } = setup();
    const s = await login(app);
    await request(app)
      .post('/shares/api/shares')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .type('form')
      .send({ inviteUrl: INVITE })
      .expect(415);
    const bad = await request(app)
      .post('/shares/api/shares')
      .set('Cookie', s.cookie)
      .set('Content-Type', 'application/json')
      .send('{"inviteUrl": ')
      .expect(400);
    expect(JSON.stringify(bad.body)).not.toContain('inviteUrl');
  });

  it('rejects incomplete add requests', async () => {
    const { app } = setup();
    const s = await login(app);
    await add(app, s, {}).expect(400);
    await add(app, s, { inviteUrl: INVITE, displayName: 'x'.repeat(101) }).expect(400);
    await add(app, s, { inviteUrl: INVITE, displayName: 5 }).expect(400);
  });
});

describe('add, list and remove', () => {
  it('adds a share and lists it without any secret', async () => {
    const { app, redeem } = setup();
    const s = await login(app);
    const res = await add(app, s, { inviteUrl: INVITE, displayName: ' Anna ' }).expect(201);
    expect(redeem).toHaveBeenCalledWith('https://habits.example.com', 'CODE123', 'Anna');
    expect(res.body).toEqual({
      share: {
        shareId: 'share-1',
        label: 'Anna',
        serverHost: 'habits.example.com',
        addedAt: expect.any(String) as string,
      },
      outcome: 'added',
    });
    const list = await request(app).get('/shares/api/shares').set('Cookie', s.cookie).expect(200);
    const text = JSON.stringify(list.body);
    expect(text).toContain('Anna');
    expect(text).not.toContain(SECRET_KEY);
    expect(text).not.toContain(READER_TOKEN);
    expect(text).not.toContain('readerToken');
    expect(text).not.toContain(s.code);
    expect(JSON.stringify(res.body)).not.toContain(SECRET_KEY);
  });

  it('removes a share by id', async () => {
    const { app } = setup();
    const s = await login(app);
    await add(app, s).expect(201);
    await request(app)
      .delete('/shares/api/shares/share-1')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .expect(200);
    const list = await request(app).get('/shares/api/shares').set('Cookie', s.cookie);
    expect(list.body).toEqual({ shares: [] });
    await request(app)
      .delete('/shares/api/shares/share-1')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .expect(404);
  });

  it('keeps users apart', async () => {
    const { app } = setup();
    const a = await login(app);
    const b = await login(app);
    await add(app, a).expect(201);
    expect((await request(app).get('/shares/api/shares').set('Cookie', b.cookie)).body).toEqual({
      shares: [],
    });
  });

  it('updates an existing share with a new key and token, keeping the label', async () => {
    const redeem = vi
      .fn()
      .mockResolvedValueOnce({ shareId: 's', readerToken: 'one' })
      .mockResolvedValueOnce({ shareId: 's', readerToken: 'two' });
    const { app, store } = setup(redeem);
    const s = await login(app);
    await add(app, s, { inviteUrl: INVITE, displayName: 'Anna' }).expect(201);
    const res = await add(app, s, {
      inviteUrl: INVITE.replace('CODE123', 'C2').replace(SECRET_KEY, 'NEWKEYNEWKEYNEWKEY'),
    }).expect(200);
    const body = res.body as { outcome: string; share: { label: string } };
    expect(body.outcome).toBe('updated');
    expect(body.share.label).toBe('Anna');
    const id = deriveFromConnectCode(parseConnectCode(s.code) ?? new Uint8Array());
    let seen: { key: string; readerToken: string }[] = [];
    await updateShares(store, id.blobId, id.blobKey, (shares) => {
      seen = shares;
      return shares;
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ key: 'NEWKEYNEWKEYNEWKEY', readerToken: 'two' });
  });

  const cases: [string, unknown, number, string, RegExp?][] = [
    [
      'consumed',
      new InviteRedeemError('already-redeemed', 400),
      410,
      'invite_consumed',
      /new invite/,
    ],
    ['expired', new InviteRedeemError('expired', 400), 410, 'invite_expired', /new invite/],
    ['invalid', new InviteRedeemError('invalid', 400), 400, 'invalid_invite'],
    ['unsafe host', new UnsafeShareHostError('private-address', 'x'), 400, 'unsafe_host'],
    ['unreachable', new ShareSyncError('boom'), 502, 'share_server'],
  ];
  it.each(cases)('maps %s', async (_name, failure, status, code, advice) => {
    const { app } = setup(vi.fn().mockRejectedValue(failure));
    const s = await login(app);
    const res = await add(app, s).expect(status);
    const body = res.body as { error: string; message: string };
    expect(body.error).toBe(code);
    if (advice !== undefined) {
      expect(body.message).toMatch(advice);
    }
    expect(JSON.stringify(res.body)).not.toContain(SECRET_KEY);
  });

  it('maps a malformed invite to 400 and does not contact the server', async () => {
    const { app, redeem } = setup();
    const s = await login(app);
    const res = await add(app, s, { inviteUrl: 'nope' }).expect(400);
    expect((res.body as { error: string }).error).toBe('invalid_invite');
    expect(redeem).not.toHaveBeenCalled();
  });

  it('maps the share limit to 422', async () => {
    const { app, store, redeem } = setup();
    const s = await login(app);
    const bytes = parseConnectCode(s.code);
    const blob = deriveFromConnectCode(bytes ?? new Uint8Array());
    await updateShares(store, blob.blobId, blob.blobKey, () =>
      Array.from({ length: 50 }, (_, i) => ({
        shareId: `s${i}`,
        serverBaseUrl: 'https://other.example.com',
        readerToken: 't',
        key: 'k',
        addedAt: '2026-01-01T00:00:00.000Z',
        source: 'invite',
      })),
    );
    const res = await add(app, s).expect(422);
    expect((res.body as { error: string }).error).toBe('share_limit');
    expect(redeem).not.toHaveBeenCalled();
  });

  it('maps a failed save after redeeming to 500 with the consumed-invite text', async () => {
    const { app, store } = setup();
    const s = await login(app);
    vi.spyOn(store, 'put').mockRejectedValue(new Error('disk full'));
    const res = await add(app, s).expect(500);
    const body = res.body as { error: string; message: string };
    expect(body.error).toBe('persist_failed');
    expect(body.message).toMatch(/consumed/);
    expect(body.message).toMatch(/new invite/);
  });

  it('rate limits adds', async () => {
    const { app } = setup(vi.fn().mockRejectedValue(new InviteRedeemError('invalid', 400)));
    const s = await login(app);
    for (let i = 0; i < 29; i++) {
      await add(app, s).expect(400);
    }
    await add(app, s).expect(429);
  });
});
