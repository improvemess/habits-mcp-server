import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  EmojiVerificationService,
  FriendApiError,
  parseFriendLink,
  ShareIdentityService,
  ShareSyncError,
  type FriendRequest,
  type SasRevealOptions,
  type ShareSyncService,
} from '@improvemess/lib-habits-share';
import { createApp } from '../app.js';
import { bearer } from '../__tests__/auth.js';
import { generateConnectCode, parseConnectCode } from '../connect-code/connect-code.js';
import { toQrPath } from '../friends/qr.js';
import { MemoryVaultStore } from '../vault/memory-vault-store.js';
import { openVault } from '../vault/seal.js';
import { deriveFromConnectCode } from '../vault/derive.js';

const SERVER = 'https://habits.example.com';
const lib = ShareIdentityService.createInstance();
const peer = lib.generateIdentity();
const peerFp = lib.fingerprintOf(peer);
const peerKeys = {
  identityId: 'peer-1',
  x25519PublicKey: peer.x25519.publicKey.toString('base64url'),
  ed25519PublicKey: peer.ed25519.publicKey.toString('base64url'),
  // A lying server claim: must be ignored.
  fingerprint: '9'.repeat(60),
  displayName: 'Alice',
};

const emojis = EmojiVerificationService.createInstance();
const REQUESTER_NONCE = 'r'.repeat(43);

type Fn = ReturnType<typeof vi.fn>;

function setup(over: Record<string, unknown> = {}): {
  app: ReturnType<typeof createApp>;
  store: MemoryVaultStore;
  fns: Record<string, Fn>;
} {
  const store = new MemoryVaultStore();
  // The values habits-server would relay: the commitment of the last code, once one was made.
  const relay: { commitment?: string } = {};
  const fns: Record<string, Fn> = {
    registerIdentityOrFail: vi.fn(() => Promise.resolve({ identityId: 'me-1' })),
    signInOrFail: vi.fn(() =>
      Promise.resolve({
        sessionToken: 'it_session',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }),
    ),
    deleteIdentityOrFail: vi.fn(() => Promise.resolve()),
    createVerifiableFriendCodeOrFail: vi.fn(
      (server: string, _token: string, options: { issuerFingerprint: string }) => {
        // The code response names the fingerprint of the key that was registered.
        const registration = fns['registerIdentityOrFail']?.mock.calls[0]?.[1] as {
          x25519PublicKey: string;
          ed25519PublicKey: string;
        };
        const draft = emojis.createIssuerDraftOrFail(server, options.issuerFingerprint);
        const code = 'Zq3v1mT0cX8yWb2nA5rK4g';
        const expiresAt = '2027-01-01T00:00:00.000Z';
        relay.commitment = draft.commitment;
        return Promise.resolve({
          friendCode: {
            codeId: 'c1',
            code,
            url: `${SERVER}/friend/${code}`,
            fingerprint: lib.computeFingerprintOrFail(
              registration.x25519PublicKey,
              registration.ed25519PublicKey,
            ),
            expiresAt,
          },
          sas: { ...draft, code, expiresAt },
        });
      },
    ),
    // The real client rules of the library, without the call that stores the value on the server.
    revealFriendRequestOrFail: vi.fn(
      (server: string, _token: string, friendRequest: FriendRequest, options: SasRevealOptions) =>
        emojis.revealToRequesterOrFail(server, friendRequest, options, () =>
          (fns['reveal'] as unknown as () => Promise<void>)(),
        ),
    ),
    reveal: vi.fn(() => Promise.resolve()),
    listFriendRequestsOrFail: vi.fn(() =>
      Promise.resolve([
        {
          requestId: 'req-1',
          direction: 'incoming',
          state: 'pending',
          peer: peerKeys,
          createdAt: 'x',
          expiresAt: '2027-01-01T00:00:00.000Z',
          ...(relay.commitment === undefined
            ? {}
            : { sas: { commitment: relay.commitment, requesterNonce: REQUESTER_NONCE } }),
        },
        {
          requestId: 'req-old',
          direction: 'incoming',
          state: 'declined',
          peer: peerKeys,
          createdAt: 'x',
          expiresAt: 'y',
        },
      ]),
    ),
    listFriendshipsOrFail: vi.fn(() =>
      Promise.resolve([
        {
          friendshipId: 'fr-1',
          state: 'active',
          endedReason: undefined,
          peer: { personId: 'p', displayName: 'Alice', fingerprint: peerFp },
          createdAt: 'x',
          endedAt: undefined,
        },
        {
          friendshipId: 'fr-ended',
          state: 'ended',
          endedReason: 'removed',
          peer: { personId: 'p', displayName: 'Bob', fingerprint: peerFp },
          createdAt: 'x',
          endedAt: 'x',
        },
      ]),
    ),
    acceptFriendRequestOrFail: vi.fn(() =>
      Promise.resolve({ friendshipId: 'fr-1', peer: peerKeys }),
    ),
    declineFriendRequestOrFail: vi.fn(() => Promise.resolve()),
    removeFriendshipOrFail: vi.fn(() => Promise.resolve()),
    ...(over as Record<string, Fn>),
  };
  const app = createApp({
    vaultStore: store,
    syncService: fns as unknown as ShareSyncService,
    shareHostOptions: { resolver: () => Promise.resolve(['93.184.216.34']) },
  });
  return { app, store, fns };
}

interface Login {
  cookie: string;
  csrf: string;
  code: string;
}

async function login(app: ReturnType<typeof createApp>): Promise<Login> {
  const code = generateConnectCode();
  const res = await request(app).post('/shares/api/login').send({ code }).expect(200);
  const setCookie = (res.headers['set-cookie'] as unknown as string[])[0] ?? '';
  return { cookie: setCookie.split(';')[0] ?? '', csrf: (res.body as { csrf: string }).csrf, code };
}

function post(
  app: ReturnType<typeof createApp>,
  s: Login,
  path: string,
  body: object,
): request.Test {
  return request(app)
    .post(`/shares/api/friend/${path}`)
    .set('Cookie', s.cookie)
    .set('X-CSRF-Token', s.csrf)
    .send(body);
}

function createLink(ctx: ReturnType<typeof setup>, s: Login, server = SERVER): request.Test {
  return post(ctx.app, s, 'link', { serverBaseUrl: server });
}

async function vaultOf(store: MemoryVaultStore, s: Login): Promise<ReturnType<typeof openVault>> {
  const blob = deriveFromConnectCode(parseConnectCode(s.code) ?? new Uint8Array());
  return openVault((await store.get(blob.blobId)) ?? new Uint8Array(), blob.blobKey, blob.blobId);
}

describe('GET /friend', () => {
  it('passes kind=mcp on to the app link of the landing page', async () => {
    const { app } = setup();
    const { text } = await request(app).get('/friend').expect(200);
    expect(text).toContain("if (p.get('kind') === 'mcp') { q.set('kind', 'mcp'); }");
  });

  it('asks to compare the safety number and offers both answers, without a checkbox', async () => {
    const { app } = setup();
    const { text } = await request(app).get('/friend').expect(200);
    expect(text).toContain('They match</button>');
    expect(text).toContain("They don't match</button>");
    expect(text).toContain('fingerprint: request.fingerprint');
    expect(text).toContain('id="later"');
  });

  it('has a script that parses, in both languages', async () => {
    const { app } = setup();
    for (const language of ['en', 'de']) {
      const { text } = await request(app).get('/friend').set('Accept-Language', language);
      const script = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(text)?.[1] ?? '';
      expect(script).not.toBe('');
      // Parses it without running it.
      expect(() => new Function(script)).not.toThrow();
    }
  });

  it('has every element the script looks up', async () => {
    const { app } = setup();
    const { text } = await request(app).get('/friend');
    const wanted = [...text.matchAll(/\$\('([a-z-]+)'\)/g)].map((m) => m[1] ?? '');
    expect(wanted.length).toBeGreaterThan(30);
    for (const id of wanted.filter((w) => !w.endsWith('-'))) {
      expect(text, id).toContain(`id="${id}"`);
    }
  });

  it('serves a hardened, script-light page with the default server', async () => {
    const { app } = setup();
    const res = await request(app).get('/friend').expect(200);
    expect(res.headers['content-security-policy']).toMatch(/script-src 'nonce-/);
    expect(res.headers['content-security-policy']).toMatch(/default-src 'none'/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.text).toContain('value="https://uhabits.oliverlorenz.com"');
    expect(res.text).not.toMatch(/<script[^>]+src=/);
    expect(res.text).not.toContain('innerHTML');
    expect(res.text).toContain('the people who run it');
  });
});

describe('friends API', () => {
  it('requires a session and, for changes, the CSRF token', async () => {
    const { app } = setup();
    await request(app).get('/shares/api/friend/overview').expect(401);
    await request(app).post('/shares/api/friend/link').send({ serverBaseUrl: SERVER }).expect(401);
    const s = await login(app);
    await request(app)
      .post('/shares/api/friend/link')
      .set('Cookie', s.cookie)
      .send({ serverBaseUrl: SERVER })
      .expect(403);
    await request(app)
      .post('/shares/api/friend/link')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .type('form')
      .send('serverBaseUrl=x')
      .expect(415);
  });

  it('creates a secret-free friends link whose fingerprint matches the stored key, plus a QR code', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    const res = await createLink(ctx, s);
    expect(res.status).toBe(201);
    const body = res.body as {
      link: string;
      fingerprint: string;
      expiresAt: string;
      qr: { size: number; path: string };
    };
    // The test instance runs on http; a real one is https, which the parser requires.
    const parsed = parseFriendLink(body.link.replace('http://', 'https://'));
    expect(parsed.serverBaseUrl).toBe(SERVER);
    expect(parsed.code).toBe('Zq3v1mT0cX8yWb2nA5rK4g');
    expect(new URL(body.link).origin).toBe('http://localhost:3000');
    expect(new URL(body.link).pathname).toBe('/friend');
    expect(new URL(body.link).search).toBe('');
    const fragment = new URLSearchParams(new URL(body.link).hash.slice(1));
    expect(fragment.get('v')).toBe('1');
    expect(fragment.get('kind')).toBe('mcp');

    const doc = await vaultOf(ctx.store, s);
    const identity = doc.identities[0];
    expect(identity?.fingerprint).toBe(parsed.fingerprint);
    expect(
      lib.computeFingerprint(identity?.x25519PublicKey ?? '', identity?.ed25519PublicKey ?? ''),
    ).toBe(parsed.fingerprint);
    expect(body.fingerprint.replace(/ /g, '')).toBe(parsed.fingerprint);

    // No secret anywhere in the response.
    expect(res.text).not.toContain(identity?.x25519PrivateKey);
    expect(res.text).not.toContain(identity?.ed25519PrivateKey);
    expect(res.text).not.toContain(s.code);
    expect(body.qr.size).toBeGreaterThanOrEqual(21);
    expect(body.qr.path).toMatch(/^M\d+ \d+h1v1h-1z/);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('registers only once and reuses the identity for further links', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await createLink(ctx, s);
    await createLink(ctx, s);
    expect(ctx.fns['registerIdentityOrFail']).toHaveBeenCalledTimes(1);
    expect(ctx.fns['createVerifiableFriendCodeOrFail']).toHaveBeenCalledTimes(2);
  });

  it('refuses a link when the server claims another fingerprint for the identity', async () => {
    const lying = setup({
      createVerifiableFriendCodeOrFail: vi.fn(() =>
        Promise.resolve({
          friendCode: {
            codeId: 'c',
            code: 'Zq3v1mT0cX8yWb2nA5rK4g',
            url: 'u',
            fingerprint: '8'.repeat(60),
            expiresAt: 'x',
          },
          sas: undefined,
        }),
      ),
    });
    const s2 = await login(lying.app);
    const res = await post(lying.app, s2, 'link', { serverBaseUrl: SERVER });
    expect(res.status).toBe(502);
    expect(res.text).not.toContain('REPLACED');
  });

  it('rejects invalid, unsafe and missing servers and maps server rejections', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await post(ctx.app, s, 'link', { serverBaseUrl: 'ftp://x' }).expect(400);
    await post(ctx.app, s, 'link', {}).expect(400);
    const unsafe = await post(ctx.app, s, 'link', { serverBaseUrl: 'http://127.0.0.1:9' });
    expect(unsafe.status).toBe(400);
    expect((unsafe.body as { error: string }).error).toBe('unsafe_host');
    expect(ctx.fns['registerIdentityOrFail']).not.toHaveBeenCalled();

    const rejected = setup({
      registerIdentityOrFail: vi.fn(() =>
        Promise.reject(new FriendApiError('identity_limit_reached', 409)),
      ),
    });
    const s2 = await login(rejected.app);
    const res = await post(rejected.app, s2, 'link', { serverBaseUrl: SERVER });
    expect(res.status).toBe(502);
    expect((res.body as { error: string }).error).toBe('identity_identity_limit');
  });

  it('says that a habits-server cannot be reached', async () => {
    const down = setup({
      registerIdentityOrFail: vi.fn(() =>
        Promise.reject(new ShareSyncError('Could not reach SECRET', new Error('ECONNREFUSED'))),
      ),
    });
    const s = await login(down.app);
    const registration = await post(down.app, s, 'link', { serverBaseUrl: SERVER });
    expect(registration.status).toBe(502);
    expect((registration.body as { message: string }).message).toContain('could not be reached');

    const unresolved = await post(down.app, s, 'link', {
      serverBaseUrl: 'https://127.0.0.1',
    });
    expect(unresolved.status).toBe(400);
    expect((unresolved.body as { message: string }).message).toContain('could not be reached');

    const ctx = setup();
    const s2 = await login(ctx.app);
    await createLink(ctx, s2);
    ctx.fns['createVerifiableFriendCodeOrFail']?.mockRejectedValueOnce(
      new ShareSyncError('SECRET'),
    );
    const again = await post(ctx.app, s2, 'link', { serverBaseUrl: SERVER });
    expect(again.status).toBe(502);
    expect((again.body as { message: string }).message).toContain('could not be reached');
    expect(again.text).not.toContain('SECRET');
  });

  it('sends the chosen or the neutral name with the friend code', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    const nameOfLastCode = (): unknown =>
      ctx.fns['createVerifiableFriendCodeOrFail']?.mock.calls.at(-1)?.[2];

    await post(ctx.app, s, 'link', { serverBaseUrl: SERVER, name: '  ' }).expect(201);
    expect(nameOfLastCode()).toMatchObject({ displayName: 'AI assistant' });
    await post(ctx.app, s, 'link', { serverBaseUrl: SERVER, name: ' Work bot ' }).expect(201);
    expect(nameOfLastCode()).toMatchObject({ displayName: 'Work bot' });
    await post(ctx.app, s, 'link', { serverBaseUrl: SERVER }).expect(201);
    expect(nameOfLastCode()).toMatchObject({ displayName: 'Work bot' });
    expect((await vaultOf(ctx.store, s)).identities[0]?.displayName).toBe('Work bot');

    await post(ctx.app, s, 'link', { serverBaseUrl: SERVER, name: 'x'.repeat(41) }).expect(400);
    await post(ctx.app, s, 'link', { serverBaseUrl: SERVER, name: 7 }).expect(400);
    expect(ctx.fns['createVerifiableFriendCodeOrFail']).toHaveBeenCalledTimes(3);
  });

  it('lists pending requests with a locally recomputed fingerprint and the active friends', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await createLink(ctx, s);
    const res = await request(ctx.app)
      .get('/shares/api/friend/overview')
      .set('Cookie', s.cookie)
      .expect(200);
    const body = res.body as {
      identities: unknown[];
      requests: { requestId: string; fingerprint: string; displayName: string }[];
      friends: { friendshipId: string; pinned: boolean }[];
      unavailable: string[];
    };
    expect(body.identities).toHaveLength(1);
    expect(body.requests).toHaveLength(1);
    expect(body.requests[0]?.fingerprint).toBe(lib.formatFingerprint(peerFp));
    expect(res.text).not.toContain('9999999999');
    expect(body.friends).toEqual([
      expect.objectContaining({ friendshipId: 'fr-1', pinned: false }),
    ]);
    expect(body.unavailable).toEqual([]);
  });

  it('keeps going when one server is unreachable', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await createLink(ctx, s);
    ctx.fns['listFriendRequestsOrFail']?.mockRejectedValueOnce(new Error('down SECRET'));
    const res = await request(ctx.app)
      .get('/shares/api/friend/overview')
      .set('Cookie', s.cookie)
      .expect(200);
    expect((res.body as { unavailable: string[] }).unavailable).toEqual(['habits.example.com']);
    expect(res.text).not.toContain('SECRET');
  });

  it('accepts a request only with the matching fingerprint and pins the keys in the vault', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await createLink(ctx, s);
    const wrong = await post(ctx.app, s, 'accept', {
      serverBaseUrl: SERVER,
      requestId: 'req-1',
      fingerprint: '1'.repeat(60),
    });
    expect(wrong.status).toBe(409);
    expect(ctx.fns['acceptFriendRequestOrFail']).not.toHaveBeenCalled();

    const ok = await post(ctx.app, s, 'accept', {
      serverBaseUrl: SERVER,
      requestId: 'req-1',
      fingerprint: lib.formatFingerprint(peerFp),
      later: true,
    });
    expect(ok.status).toBe(200);
    expect(ctx.fns['acceptFriendRequestOrFail']).toHaveBeenCalledWith(
      SERVER,
      'it_session',
      'req-1',
    );
    const doc = await vaultOf(ctx.store, s);
    expect(doc.friends).toEqual([
      expect.objectContaining({
        friendId: 'fr-1',
        serverBaseUrl: SERVER,
        fingerprint: peerFp,
        x25519PublicKey: peerKeys.x25519PublicKey,
        ed25519PublicKey: peerKeys.ed25519PublicKey,
        label: 'Alice',
      }),
    ]);
    const overview = await request(ctx.app)
      .get('/shares/api/friend/overview')
      .set('Cookie', s.cookie);
    expect((overview.body as { friends: { pinned: boolean }[] }).friends[0]?.pinned).toBe(true);
  });

  it('answers unknown and closed requests', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await createLink(ctx, s);
    const body = { serverBaseUrl: SERVER, fingerprint: peerFp };
    expect((await post(ctx.app, s, 'accept', { ...body, requestId: 'nope' })).status).toBe(404);
    expect((await post(ctx.app, s, 'accept', { ...body, requestId: 'req-old' })).status).toBe(410);
    expect((await post(ctx.app, s, 'accept', { serverBaseUrl: SERVER })).status).toBe(400);
  });

  it('reports a failed pin after accepting without leaking details', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await createLink(ctx, s);
    // The lock is stored by the page load, so that the next write is the pin.
    await request(ctx.app).get('/shares/api/friend/overview').set('Cookie', s.cookie).expect(200);
    vi.spyOn(ctx.store, 'put').mockRejectedValueOnce(new Error('disk SECRET'));
    const res = await post(ctx.app, s, 'accept', {
      serverBaseUrl: SERVER,
      requestId: 'req-1',
      fingerprint: peerFp,
      later: true,
    });
    expect(res.status).toBe(500);
    expect((res.body as { error: string }).error).toBe('persist_failed');
    expect(res.text).not.toContain('SECRET');
  });

  it('declines a request', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await createLink(ctx, s);
    await post(ctx.app, s, 'decline', { serverBaseUrl: SERVER, requestId: 'req-1' }).expect(200);
    expect(ctx.fns['declineFriendRequestOrFail']).toHaveBeenCalledWith(
      SERVER,
      'it_session',
      'req-1',
    );
    ctx.fns['declineFriendRequestOrFail']?.mockRejectedValueOnce(
      new FriendApiError('friend_request_not_pending', 409),
    );
    await post(ctx.app, s, 'decline', { serverBaseUrl: SERVER, requestId: 'req-1' }).expect(410);
  });

  it('removes a friend on the server and drops the pin, even if the server forgot it', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await createLink(ctx, s);
    await post(ctx.app, s, 'accept', {
      serverBaseUrl: SERVER,
      requestId: 'req-1',
      fingerprint: peerFp,
      later: true,
    }).expect(200);
    await post(ctx.app, s, 'remove', { serverBaseUrl: SERVER, friendshipId: 'fr-1' }).expect(200);
    expect(ctx.fns['removeFriendshipOrFail']).toHaveBeenCalledWith(SERVER, 'it_session', 'fr-1');
    expect((await vaultOf(ctx.store, s)).friends).toEqual([]);

    await post(ctx.app, s, 'accept', {
      serverBaseUrl: SERVER,
      requestId: 'req-1',
      fingerprint: peerFp,
      later: true,
    }).expect(200);
    ctx.fns['removeFriendshipOrFail']?.mockRejectedValueOnce(
      new FriendApiError('friendship_not_found', 404),
    );
    await post(ctx.app, s, 'remove', { serverBaseUrl: SERVER, friendshipId: 'fr-1' }).expect(200);
    expect((await vaultOf(ctx.store, s)).friends).toEqual([]);

    ctx.fns['removeFriendshipOrFail']?.mockRejectedValueOnce(
      new FriendApiError('rate_limited', 429),
    );
    expect(
      (await post(ctx.app, s, 'remove', { serverBaseUrl: SERVER, friendshipId: 'fr-1' })).status,
    ).toBe(502);
  });

  it('answers with no identity for the actions of a vault that never registered', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    const res = await post(ctx.app, s, 'decline', { serverBaseUrl: SERVER, requestId: 'r' });
    expect(res.status).toBe(404);
    expect((res.body as { error: string }).error).toBe('no_identity');
    const overview = await request(ctx.app)
      .get('/shares/api/friend/overview')
      .set('Cookie', s.cookie)
      .expect(200);
    expect((overview.body as { identities: unknown[] }).identities).toEqual([]);
  });
});

interface Shown {
  status: string;
  indices?: number[];
  emojis?: { emoji: string; names: { en: string; de: string } }[];
  reason?: string;
}

interface Overview {
  requests: { requestId: string; fingerprint: string; verification: Shown }[];
  friends: { friendshipId: string; checked: boolean; verification?: Shown }[];
}

async function overviewOf(ctx: ReturnType<typeof setup>, s: Login): Promise<Overview> {
  const res = await request(ctx.app)
    .get('/shares/api/friend/overview')
    .set('Cookie', s.cookie)
    .expect(200);
  return res.body as Overview;
}

async function linked(
  over: Record<string, unknown> = {},
): Promise<{ ctx: ReturnType<typeof setup>; s: Login }> {
  const ctx = setup(over);
  const s = await login(ctx.app);
  await createLink(ctx, s).expect(201);
  return { ctx, s };
}

/** What the page sends for the pending request it shows. */
async function answerTo(
  ctx: ReturnType<typeof setup>,
  s: Login,
): Promise<{ serverBaseUrl: string; requestId: string; fingerprint: string; emojis: number[] }> {
  const [shown] = (await overviewOf(ctx, s)).requests;
  return {
    serverBaseUrl: SERVER,
    requestId: 'req-1',
    fingerprint: shown?.fingerprint ?? '',
    emojis: shown?.verification.indices ?? [],
  };
}

/** A pending request with the given `sas`, as habits-server would relay it. */
function requestsWith(sas: unknown, state = 'pending', peerOf = peerKeys): Fn {
  return vi.fn(() =>
    Promise.resolve([
      { requestId: 'req-1', direction: 'incoming', state, peer: peerOf, expiresAt: 'x', sas },
    ]),
  );
}

describe('emoji verification', () => {
  it('stores the value before the link offers sas=1, after kind=mcp', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    const res = await createLink(ctx, s).expect(201);
    expect((res.body as { link: string }).link).toContain('&kind=mcp&sas=1');
    const doc = await vaultOf(ctx.store, s);
    expect(doc.verifications).toHaveLength(1);
    expect(doc.identities[0]?.sasOffered).toBe(true);
    expect(res.text).not.toContain(doc.verifications[0]?.issuerNonce);
  });

  it('gives no link when the value cannot be stored', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await createLink(ctx, s).expect(201);
    vi.spyOn(ctx.store, 'put').mockRejectedValueOnce(new Error('disk'));
    await createLink(ctx, s).expect(500);
  });

  it('offers no sas=1 without the echo and warns if the server offered it before', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    const without = (): Promise<unknown> => {
      const registration = ctx.fns['registerIdentityOrFail']?.mock.calls[0]?.[1] as {
        x25519PublicKey: string;
        ed25519PublicKey: string;
      };
      return Promise.resolve({
        friendCode: {
          code: 'Zq3v1mT0cX8yWb2nA5rK4g',
          fingerprint: lib.computeFingerprintOrFail(
            registration.x25519PublicKey,
            registration.ed25519PublicKey,
          ),
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
        sas: undefined,
      });
    };
    ctx.fns['createVerifiableFriendCodeOrFail']?.mockImplementationOnce(without as () => void);
    const older = await createLink(ctx, s).expect(201);
    expect(older.body).not.toHaveProperty('emojiCheckLost');
    expect((older.body as { link: string }).link).not.toContain('sas=1');

    await createLink(ctx, s).expect(201);
    ctx.fns['createVerifiableFriendCodeOrFail']?.mockImplementationOnce(without as () => void);
    const lost = await createLink(ctx, s).expect(201);
    expect(lost.body).toMatchObject({ emojiCheckLost: true });
    expect((lost.body as { link: string }).link).not.toContain('sas=1');
  });

  it('locks and reveals on page load, shows seven emojis and writes the lock only once', async () => {
    const { ctx, s } = await linked();
    const put = vi.spyOn(ctx.store, 'put');
    const [first] = (await overviewOf(ctx, s)).requests;
    expect(first?.verification.status).toBe('emojis');
    expect(first?.verification.emojis).toHaveLength(7);
    expect(ctx.fns['reveal']).toHaveBeenCalledTimes(1);
    const record = (await vaultOf(ctx.store, s)).verifications[0];
    expect(record?.lock).toEqual({
      requesterFingerprint: peerFp,
      requesterNonce: REQUESTER_NONCE,
    });
    const [again] = (await overviewOf(ctx, s)).requests;
    expect(again?.verification).toEqual(first?.verification);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('reveals nothing when the lock cannot be stored', async () => {
    const { ctx, s } = await linked();
    vi.spyOn(ctx.store, 'put').mockRejectedValueOnce(new Error('disk'));
    const [shown] = (await overviewOf(ctx, s)).requests;
    expect(shown?.verification).toEqual({ status: 'unavailable' });
    expect(ctx.fns['reveal']).not.toHaveBeenCalled();
  });

  it('refuses another requester value for a locked code and requests from itself', async () => {
    const { ctx, s } = await linked();
    await overviewOf(ctx, s);
    const commitment = (await vaultOf(ctx.store, s)).verifications[0]?.commitment;
    ctx.fns['listFriendRequestsOrFail'] = requestsWith(undefined);
    ctx.fns['listFriendRequestsOrFail'].mockImplementation(
      requestsWith({ commitment, requesterNonce: 's'.repeat(43) }),
    );
    const [conflict] = (await overviewOf(ctx, s)).requests;
    expect(conflict?.verification).toEqual({ status: 'refused' });
    const res = await post(ctx.app, s, 'accept', {
      serverBaseUrl: SERVER,
      requestId: 'req-1',
      fingerprint: peerFp,
    });
    expect(res.status).toBe(409);
    expect((res.body as { error: string }).error).toBe('verification_refused');
    expect(ctx.fns['acceptFriendRequestOrFail']).not.toHaveBeenCalled();

    const me = (await vaultOf(ctx.store, s)).identities[0];
    ctx.fns['listFriendRequestsOrFail'].mockImplementation(
      requestsWith(undefined, 'pending', {
        ...peerKeys,
        x25519PublicKey: me?.x25519PublicKey ?? '',
        ed25519PublicKey: me?.ed25519PublicKey ?? '',
      }),
    );
    const [own] = (await overviewOf(ctx, s)).requests;
    expect(own?.verification).toEqual({ status: 'refused' });
  });

  it('falls back to the safety number when the other side took no part', async () => {
    const { ctx, s } = await linked();
    ctx.fns['listFriendRequestsOrFail']?.mockImplementation(requestsWith(undefined));
    const [shown] = (await overviewOf(ctx, s)).requests;
    expect(shown?.verification).toEqual({ status: 'digits', reason: 'not-offered' });
  });

  it('pins a match as checked, with the emojis', async () => {
    const { ctx, s } = await linked();
    const answer = await answerTo(ctx, s);
    const wrong = { ...answer, emojis: answer.emojis.map((i) => (i + 1) % 64) };
    await post(ctx.app, s, 'accept', wrong).expect(409);
    await post(ctx.app, s, 'accept', { ...answer, emojis: undefined }).expect(409);
    await post(ctx.app, s, 'accept', { ...answer, emojis: 'x' }).expect(400);
    expect(ctx.fns['acceptFriendRequestOrFail']).not.toHaveBeenCalled();

    const res = await post(ctx.app, s, 'accept', answer).expect(200);
    expect(res.body).toMatchObject({ friend: { checked: true } });
    expect((await vaultOf(ctx.store, s)).friends[0]).toMatchObject({
      verified: true,
      sasIndices: answer.emojis,
    });
    expect((await overviewOf(ctx, s)).friends[0]?.verification).toBeUndefined();
  });

  it('does not pin when the accept returns other keys than the compared ones', async () => {
    const other = lib.generateIdentity();
    const { ctx, s } = await linked({
      acceptFriendRequestOrFail: vi.fn(() =>
        Promise.resolve({
          friendshipId: 'fr-1',
          peer: {
            ...peerKeys,
            x25519PublicKey: other.x25519.publicKey.toString('base64url'),
          },
        }),
      ),
    });
    await post(ctx.app, s, 'accept', await answerTo(ctx, s)).expect(500);
    expect((await vaultOf(ctx.store, s)).friends).toEqual([]);
  });

  it('accepts with "later" unchecked, repeats the reveal and takes the answer later', async () => {
    const { ctx, s } = await linked();
    const answer = await answerTo(ctx, s);
    await post(ctx.app, s, 'accept', { ...answer, emojis: undefined, later: true }).expect(200);
    expect((await vaultOf(ctx.store, s)).friends[0]?.verified).toBe(false);

    const commitment = (await vaultOf(ctx.store, s)).verifications[0]?.commitment;
    ctx.fns['listFriendRequestsOrFail']?.mockImplementation(
      requestsWith({ commitment, requesterNonce: REQUESTER_NONCE }, 'accepted'),
    );
    ctx.fns['reveal']?.mockClear();
    const [friend] = (await overviewOf(ctx, s)).friends;
    expect(friend?.checked).toBe(false);
    expect(friend?.verification?.indices).toEqual(answer.emojis);
    expect(ctx.fns['reveal']).toHaveBeenCalledTimes(1);

    const body = { serverBaseUrl: SERVER, friendshipId: 'fr-1', fingerprint: answer.fingerprint };
    await post(ctx.app, s, 'verify', body).expect(409);
    await post(ctx.app, s, 'verify', { ...body, friendshipId: 'nope' }).expect(404);
    await post(ctx.app, s, 'verify', { serverBaseUrl: SERVER }).expect(400);
    await post(ctx.app, s, 'verify', { ...body, emojis: answer.emojis }).expect(200);
    expect((await overviewOf(ctx, s)).friends[0]?.checked).toBe(true);

    ctx.fns['listFriendRequestsOrFail']?.mockImplementation(
      requestsWith({ commitment, requesterNonce: 's'.repeat(43) }, 'accepted'),
    );
    await post(ctx.app, s, 'remove', { serverBaseUrl: SERVER, friendshipId: 'fr-1' }).expect(200);
    const doc = await vaultOf(ctx.store, s);
    expect(doc.friends).toEqual([]);
    expect(doc.verifications).toEqual([]);
  });

  it('warns about an accepted friend whose security check fails', async () => {
    const { ctx, s } = await linked();
    const answer = await answerTo(ctx, s);
    await post(ctx.app, s, 'accept', { ...answer, later: true }).expect(200);
    const commitment = (await vaultOf(ctx.store, s)).verifications[0]?.commitment;
    ctx.fns['listFriendRequestsOrFail']?.mockImplementation(
      requestsWith({ commitment, requesterNonce: 's'.repeat(43) }, 'accepted'),
    );
    expect((await overviewOf(ctx, s)).friends[0]?.verification).toEqual({ status: 'refused' });
  });

  it('forgets the value of a declined request', async () => {
    const { ctx, s } = await linked();
    await overviewOf(ctx, s);
    await post(ctx.app, s, 'decline', { serverBaseUrl: SERVER, requestId: 'req-1' }).expect(200);
    expect((await vaultOf(ctx.store, s)).verifications).toEqual([]);
  });

  it('drops records that no request can use any more', async () => {
    const { ctx, s } = await linked();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-09T00:00:00.000Z') });
    try {
      const relogin = await request(ctx.app).post('/shares/api/login').send({ code: s.code });
      const cookie = (relogin.headers['set-cookie'] as unknown as string[])[0] ?? '';
      await request(ctx.app)
        .get('/shares/api/friend/overview')
        .set('Cookie', cookie.split(';')[0] ?? '')
        .expect(200);
      expect((await vaultOf(ctx.store, s)).verifications).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('data deletion deregisters first', () => {
  it('ends friendships and removes the device key before the vault goes, on the web page', async () => {
    const events: string[] = [];
    const ctx = setup({
      deleteIdentityOrFail: vi.fn(() => {
        events.push('identity');
        return Promise.resolve();
      }),
    });
    const s = await login(ctx.app);
    await createLink(ctx, s);
    const blob = deriveFromConnectCode(parseConnectCode(s.code) ?? new Uint8Array());
    const del = ctx.store.delete.bind(ctx.store);
    vi.spyOn(ctx.store, 'delete').mockImplementation((id) => {
      events.push('vault');
      return del(id);
    });
    const res = await request(ctx.app)
      .delete('/shares/api/blob')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({ confirm: true })
      .expect(200);
    const body = res.body as { deleted: boolean; notes: string[] };
    expect(body.deleted).toBe(true);
    expect(body.notes).toEqual([
      'On habits.example.com: 1 friendship(s) ended and the device key removed.',
    ]);
    expect(ctx.fns['removeFriendshipOrFail']).toHaveBeenCalledWith(SERVER, 'it_session', 'fr-1');
    expect(events).toEqual(['identity', 'vault']);
    expect(await ctx.store.get(blob.blobId)).toBeUndefined();
  });

  it('still deletes the vault and says what is left when habits-server refuses', async () => {
    const ctx = setup({
      deleteIdentityOrFail: vi.fn(() => Promise.reject(new Error('refused'))),
    });
    const s = await login(ctx.app);
    await createLink(ctx, s);
    const res = await request(ctx.app)
      .delete('/shares/api/blob')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({ confirm: true })
      .expect(200);
    expect((res.body as { notes: string[] }).notes[0]).toContain(
      'the device key could not be removed',
    );
    const blob = deriveFromConnectCode(parseConnectCode(s.code) ?? new Uint8Array());
    expect(await ctx.store.get(blob.blobId)).toBeUndefined();
  });

  it('tells the delete_all_shares tool result what happened on habits-server', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    await createLink(ctx, s);
    const blob = deriveFromConnectCode(parseConnectCode(s.code) ?? new Uint8Array());
    const res = await request(ctx.app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', await bearer(blob))
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'delete_all_shares', arguments: { confirm: true } },
      })
      .expect(200);
    expect(res.text).toContain('All your shares were deleted from this server.');
    expect(res.text).toContain(
      'On habits.example.com: 1 friendship(s) ended and the device key removed.',
    );
    expect(await ctx.store.get(blob.blobId)).toBeUndefined();
  });

  it('answers without notes when nothing was registered', async () => {
    const ctx = setup();
    const s = await login(ctx.app);
    const res = await request(ctx.app)
      .delete('/shares/api/blob')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({ confirm: true })
      .expect(200);
    expect(res.body).toEqual({ deleted: true });
    expect(ctx.fns['signInOrFail']).not.toHaveBeenCalled();
  });
});

describe('toQrPath', () => {
  it('draws a square code with finder patterns in the corners', () => {
    const qr = toQrPath('https://example.com/friend#s=x');
    expect(qr.size).toBeGreaterThanOrEqual(21);
    expect(qr.path).toContain('M0 0h1v1h-1z');
    expect(qr.path).toContain(`M${qr.size - 1} 0h1v1h-1z`);
  });
});
