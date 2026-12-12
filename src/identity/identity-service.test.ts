import { describe, expect, it, vi } from 'vitest';
import {
  FriendApiError,
  ShareIdentityService,
  type ShareSyncService,
} from '@improvemess/lib-habits-share';
import { newVaultIdentity } from '../__tests__/auth.js';
import { UnsafeShareHostError } from '../security/unsafe-share-host-error.js';
import { MemoryVaultStore } from '../vault/memory-vault-store.js';
import { openVault } from '../vault/seal.js';
import {
  IdentityGoneError,
  IdentityPersistError,
  IdentityRegistrationError,
  IdentityService,
  InvalidIdentityServerError,
  NoIdentityError,
} from './identity-service.js';

const SERVER = 'https://habits.example.com';
const hostOptions = { resolver: (): Promise<string[]> => Promise.resolve(['93.184.216.34']) };
const lib = ShareIdentityService.createInstance();

function fakeSync(over: Partial<Record<string, unknown>> = {}): {
  sync: ShareSyncService;
  fns: Record<string, ReturnType<typeof vi.fn>>;
} {
  const fns = {
    registerIdentityOrFail: vi.fn((_server: string, _registration: unknown, _o?: unknown) =>
      Promise.resolve({ identityId: 'id-1' }),
    ),
    signInOrFail: vi.fn(() =>
      Promise.resolve({
        sessionToken: 'it_session',
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      }),
    ),
    deleteIdentityOrFail: vi.fn(() => Promise.resolve()),
    ...over,
  } as Record<string, ReturnType<typeof vi.fn>>;
  return { sync: fns as unknown as ShareSyncService, fns };
}

function setup(over: Partial<Record<string, unknown>> = {}): {
  service: IdentityService;
  store: MemoryVaultStore;
  blob: ReturnType<typeof newVaultIdentity>;
  fns: Record<string, ReturnType<typeof vi.fn>>;
} {
  const store = new MemoryVaultStore();
  const { sync, fns } = fakeSync(over);
  const service = new IdentityService({ vaultStore: store, syncService: sync, hostOptions });
  return { service, store, blob: newVaultIdentity(), fns };
}

describe('IdentityService', () => {
  it('registers lazily with a verifiable proof and stores the keys in the vault', async () => {
    const { service, store, blob, fns } = setup();
    const entry = await service.ensureIdentity(blob, `${SERVER}/`);
    expect(entry.identityId).toBe('id-1');
    expect(entry.serverBaseUrl).toBe(SERVER);
    const [server, registration, options] = fns['registerIdentityOrFail']?.mock.calls[0] as [
      string,
      Parameters<ShareIdentityService['verifyRegistration']>[0],
      { name: string },
    ];
    expect(server).toBe(SERVER);
    expect(options.name).toBe('AI assistant');
    expect(lib.verifyRegistration(registration, SERVER)).toBe(true);

    const stored = await store.get(blob.blobId);
    const doc = openVault(stored ?? new Uint8Array(), blob.blobKey, blob.blobId);
    expect(doc.identities).toEqual([entry]);
    expect(lib.computeFingerprint(entry.x25519PublicKey, entry.ed25519PublicKey)).toBe(
      entry.fingerprint,
    );
    expect(lib.restoreIdentity(entry.x25519PrivateKey, entry.ed25519PrivateKey)).toBeDefined();
  });

  it('remembers a chosen name and renames without registering again', async () => {
    const { service, blob, fns } = setup();
    const entry = await service.ensureIdentity(blob, SERVER, 'Kitchen assistant');
    expect(fns['registerIdentityOrFail']?.mock.calls[0]?.[2]).toEqual({
      name: 'Kitchen assistant',
    });
    expect(entry.displayName).toBe('Kitchen assistant');
    expect((await service.ensureIdentity(blob, SERVER)).displayName).toBe('Kitchen assistant');

    await service.ensureIdentity(blob, SERVER, 'Office assistant');
    expect((await service.list(blob))[0]?.displayName).toBe('Office assistant');
    expect(fns['registerIdentityOrFail']).toHaveBeenCalledTimes(1);

    const rotated = await service.rotateIdentity(blob, SERVER);
    expect(rotated.displayName).toBe('Office assistant');
  });

  it('does not register twice for the same server and does not expose private keys in list', async () => {
    const { service, blob, fns } = setup();
    const a = await service.ensureIdentity(blob, SERVER);
    const b = await service.ensureIdentity(blob, SERVER.toUpperCase());
    expect(b).toEqual(a);
    expect(fns['registerIdentityOrFail']).toHaveBeenCalledTimes(1);
    const listed = JSON.stringify(await service.list(blob));
    expect(listed).toContain(a.fingerprint);
    expect(listed).not.toContain(a.x25519PrivateKey);
    expect(listed).not.toContain(a.ed25519PrivateKey);
  });

  it('keeps one identity per server', async () => {
    const { service, blob, fns } = setup();
    await service.ensureIdentity(blob, SERVER);
    await service.ensureIdentity(blob, 'https://other.example.com');
    expect(fns['registerIdentityOrFail']).toHaveBeenCalledTimes(2);
    expect(await service.list(blob)).toHaveLength(2);
  });

  it('keeps the winner and deregisters the loser of a concurrent registration', async () => {
    const { service, blob, fns } = setup();
    const [a, b] = await Promise.all([
      service.ensureIdentity(blob, SERVER),
      service.ensureIdentity(blob, SERVER),
    ]);
    expect(await service.list(blob)).toHaveLength(1);
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(fns['registerIdentityOrFail']).toHaveBeenCalledTimes(2);
    expect(fns['deleteIdentityOrFail']).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['invalid_public_key', 'invalid-key'],
    ['identity_exists', 'identity-exists'],
    ['identity_limit_reached', 'identity-limit'],
    ['rate_limited', 'unreachable'],
  ] as const)('maps the server rejection %s to %s and stores nothing', async (code, reason) => {
    const { service, blob } = setup({
      registerIdentityOrFail: vi.fn(() => Promise.reject(new FriendApiError(code, 400))),
    });
    const error = await service.ensureIdentity(blob, SERVER).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IdentityRegistrationError);
    expect((error as IdentityRegistrationError).reason).toBe(reason);
    expect(await service.list(blob)).toEqual([]);
  });

  it('maps a network failure to unreachable', async () => {
    const { service, blob } = setup({
      registerIdentityOrFail: vi.fn(() => Promise.reject(new Error('boom SECRET'))),
    });
    const error = await service.ensureIdentity(blob, SERVER).catch((e: unknown) => e);
    expect((error as IdentityRegistrationError).reason).toBe('unreachable');
    expect((error as Error).message).not.toContain('SECRET');
  });

  it('rejects invalid and unsafe servers before any request', async () => {
    const { service, blob, fns } = setup();
    await expect(service.ensureIdentity(blob, 'ftp://x')).rejects.toBeInstanceOf(
      InvalidIdentityServerError,
    );
    await expect(service.ensureIdentity(blob, 'http://127.0.0.1:8080')).rejects.toBeInstanceOf(
      UnsafeShareHostError,
    );
    expect(fns['registerIdentityOrFail']).not.toHaveBeenCalled();
  });

  it('surfaces an unsafe host reported by the fetch layer', async () => {
    const { service, blob } = setup({
      registerIdentityOrFail: vi.fn(() =>
        Promise.reject(new Error('x', { cause: new UnsafeShareHostError('private-address') })),
      ),
    });
    await expect(service.ensureIdentity(blob, SERVER)).rejects.toBeInstanceOf(UnsafeShareHostError);
  });

  it('deregisters the new identity when the vault write fails', async () => {
    const { service, store, blob, fns } = setup();
    vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('disk full'));
    await expect(service.ensureIdentity(blob, SERVER)).rejects.toBeInstanceOf(IdentityPersistError);
    expect(fns['deleteIdentityOrFail']).toHaveBeenCalledWith(SERVER, 'it_session', 'id-1');
    expect(await service.list(blob)).toEqual([]);
  });

  it('rotates: a new key pair replaces the old identity, which is deregistered', async () => {
    let n = 0;
    const { service, blob, fns } = setup({
      registerIdentityOrFail: vi.fn(() => Promise.resolve({ identityId: `id-${++n}` })),
    });
    const first = await service.ensureIdentity(blob, SERVER);
    const second = await service.rotateIdentity(blob, SERVER);
    expect(second.identityId).toBe('id-2');
    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect(await service.list(blob)).toEqual([
      { serverBaseUrl: SERVER, fingerprint: second.fingerprint, createdAt: second.createdAt },
    ]);
    expect(fns['signInOrFail']).toHaveBeenCalledWith(
      'https://habits.example.com',
      'id-1',
      expect.anything(),
    );
    expect(fns['deleteIdentityOrFail']).toHaveBeenCalledWith(SERVER, 'it_session', 'id-1');
  });

  it('signs in with the stored identity and caches the session', async () => {
    const { service, blob, fns } = setup();
    await expect(service.signIn(blob, SERVER)).rejects.toBeInstanceOf(NoIdentityError);
    const entry = await service.ensureIdentity(blob, SERVER);
    const a = await service.signIn(blob, SERVER);
    const b = await service.signIn(blob, SERVER);
    expect(a.sessionToken).toBe('it_session');
    expect(b.entry).toEqual(entry);
    expect(fns['signInOrFail']).toHaveBeenCalledTimes(1);
    const identity = fns['signInOrFail']?.mock.calls[0]?.[2] as ReturnType<
      ShareIdentityService['generateIdentity']
    >;
    expect(identity.x25519.privateKey.toString('base64url')).toBe(entry.x25519PrivateKey);
  });

  it('renews an expired session', async () => {
    const { service, blob, fns } = setup({
      signInOrFail: vi.fn(() =>
        Promise.resolve({ sessionToken: 'it_x', expiresAt: new Date(0).toISOString() }),
      ),
    });
    await service.ensureIdentity(blob, SERVER);
    await service.signIn(blob, SERVER);
    await service.signIn(blob, SERVER);
    expect(fns['signInOrFail']).toHaveBeenCalledTimes(2);
  });

  it('reports a vanished identity so the caller can register again', async () => {
    const { service, blob, fns } = setup();
    await service.ensureIdentity(blob, SERVER);
    fns['signInOrFail']?.mockRejectedValueOnce(new FriendApiError('identity_expired', 401));
    await expect(service.signIn(blob, SERVER)).rejects.toBeInstanceOf(IdentityGoneError);
    fns['signInOrFail']?.mockRejectedValueOnce(new FriendApiError('identity_not_found', 404));
    await expect(service.signIn(blob, SERVER)).rejects.toBeInstanceOf(IdentityGoneError);
    fns['signInOrFail']?.mockRejectedValueOnce(new Error('network'));
    await expect(service.signIn(blob, SERVER)).rejects.toThrow('network');
  });

  it('forgets sessions of a vault', async () => {
    const { service, blob, fns } = setup();
    await service.ensureIdentity(blob, SERVER);
    await service.signIn(blob, SERVER);
    service.forgetSessions(blob.blobId);
    await service.signIn(blob, SERVER);
    expect(fns['signInOrFail']).toHaveBeenCalledTimes(2);
  });

  describe('deregisterAll', () => {
    function withFriends(extra: Partial<Record<string, unknown>> = {}): ReturnType<typeof setup> {
      return setup({
        listFriendshipsOrFail: vi.fn(() =>
          Promise.resolve([
            { friendshipId: 'fr-1', state: 'active' },
            { friendshipId: 'fr-2', state: 'active' },
            { friendshipId: 'fr-3', state: 'ended' },
          ]),
        ),
        removeFriendshipOrFail: vi.fn(() => Promise.resolve()),
        listFriendRequestsOrFail: vi.fn(() =>
          Promise.resolve([
            { requestId: 'rq-1', state: 'pending' },
            { requestId: 'rq-2', state: 'accepted' },
          ]),
        ),
        declineFriendRequestOrFail: vi.fn(() => Promise.resolve()),
        ...extra,
      });
    }

    it('ends active friendships, declines pending requests and removes the device key', async () => {
      const { service, blob, fns } = withFriends();
      await service.ensureIdentity(blob, SERVER);
      const report = await service.deregisterAll(blob);
      expect(report).toEqual({
        servers: [
          {
            serverHost: 'habits.example.com',
            friendshipsRemoved: 2,
            friendshipsFailed: 0,
            requestsDeclined: 1,
            identityRemoved: true,
          },
        ],
      });
      expect(fns['removeFriendshipOrFail']).toHaveBeenCalledTimes(2);
      expect(fns['declineFriendRequestOrFail']).toHaveBeenCalledWith(SERVER, 'it_session', 'rq-1');
      expect(fns['deleteIdentityOrFail']).toHaveBeenCalledWith(SERVER, 'it_session', 'id-1');
    });

    it('reports partial failures and never throws', async () => {
      const { service, blob } = withFriends({
        removeFriendshipOrFail: vi
          .fn()
          .mockRejectedValueOnce(new Error('boom SECRET'))
          .mockResolvedValue(undefined),
        deleteIdentityOrFail: vi.fn(() => Promise.reject(new Error('nope'))),
      });
      await service.ensureIdentity(blob, SERVER);
      const report = await service.deregisterAll(blob);
      expect(report.servers[0]).toMatchObject({
        friendshipsRemoved: 1,
        friendshipsFailed: 1,
        identityRemoved: false,
      });
      expect(JSON.stringify(report)).not.toContain('SECRET');
    });

    it('survives a server that cannot be signed in to, and does nothing without identities', async () => {
      const { service, blob, fns } = withFriends();
      expect(await service.deregisterAll(blob)).toEqual({ servers: [] });
      expect(fns['signInOrFail']).not.toHaveBeenCalled();
      await service.ensureIdentity(blob, SERVER);
      service.forgetSessions(blob.blobId);
      fns['signInOrFail']?.mockRejectedValue(new Error('down'));
      const report = await service.deregisterAll(blob);
      expect(report.servers[0]).toMatchObject({ identityRemoved: false, friendshipsRemoved: 0 });
      expect(fns['deleteIdentityOrFail']).not.toHaveBeenCalled();
    });
  });
});
