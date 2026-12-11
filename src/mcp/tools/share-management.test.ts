import { describe, expect, it, vi, type Mock } from 'vitest';
import request from 'supertest';
import {
  InviteRedeemError,
  ShareSyncError,
  type ShareSyncService,
} from '@improvemess/lib-habits-share';
import { createApp } from '../../app.js';
import { bearer, newVaultIdentity } from '../../__tests__/auth.js';
import { SCOPE_MANAGE, SCOPE_READ } from '../../oauth/scopes.js';
import { UnsafeShareHostError } from '../../security/unsafe-share-host-error.js';
import { openShares } from '../../vault/seal.js';
import { AddShareRateLimiter } from '../../shares/add-share-rate-limit.js';
import { MemoryVaultStore } from '../../vault/memory-vault-store.js';
import { updateShares } from '../../vault/update-shares.js';
import type { ShareEntry } from '../../vault/share-entry.js';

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
  const syncService = { redeemInviteOrFail: redeem } as unknown as ShareSyncService;
  const app = createApp({
    vaultStore: store,
    syncService,
    shareHostOptions: { resolver: () => Promise.resolve(['93.184.216.34']) },
    addShareLimiter: new AddShareRateLimiter({ max: 1000 }),
  });
  return { app, store, redeem };
}

async function call(
  app: ReturnType<typeof createApp>,
  authorization: string,
  name: string,
  args: object,
): Promise<{ text: string; isError: boolean; rpcError: boolean }> {
  const res = await request(app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', authorization)
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    .expect(200);
  const line = res.text.split('\n').find((l) => l.startsWith('data:'));
  const body = JSON.parse(line?.slice(5) ?? res.text) as {
    result?: { content: { text: string }[]; isError?: boolean };
    error?: { message: string };
  };
  return {
    text: body.result?.content[0]?.text ?? body.error?.message ?? '',
    isError: body.result?.isError === true,
    rpcError: body.error !== undefined,
  };
}

function entry(shareId: string, label?: string): ShareEntry {
  return {
    shareId,
    serverBaseUrl: 'https://other.example.com',
    readerToken: 't',
    key: 'k',
    addedAt: '2026-01-01T00:00:00.000Z',
    source: 'invite',
    ...(label === undefined ? {} : { label }),
  };
}

describe('add_share', () => {
  it('redeems, stores the share encrypted and never returns key or token', async () => {
    const { app, store, redeem } = setup();
    const id = newVaultIdentity();
    const out = await call(app, await bearer(id), 'add_share', {
      inviteUrl: INVITE,
      displayName: 'Anna',
    });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('share-1');
    expect(out.text).not.toContain(SECRET_KEY);
    expect(out.text).not.toContain(READER_TOKEN);
    expect(redeem).toHaveBeenCalledWith('https://habits.example.com', 'CODE123', 'Anna');
    const stored = openShares(
      (await store.get(id.blobId)) ?? new Uint8Array(),
      id.blobKey,
      id.blobId,
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ shareId: 'share-1', key: SECRET_KEY, label: 'Anna' });
  });

  it('describes the key leak and the web page in the tool description', async () => {
    const { app } = setup();
    const res = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', await bearer())
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      .expect(200);
    expect(res.text).toContain('LLM provider');
    expect(res.text).toContain('http://localhost:3000/shares/add');
  });

  async function stored(
    store: MemoryVaultStore,
    id: ReturnType<typeof newVaultIdentity>,
  ): Promise<ShareEntry[]> {
    return openShares((await store.get(id.blobId)) ?? new Uint8Array(), id.blobKey, id.blobId);
  }

  it('updates key, token and date after a rotation and keeps the label', async () => {
    const { app, store, redeem } = setup();
    const id = newVaultIdentity();
    const auth = await bearer(id);
    await call(app, auth, 'add_share', { inviteUrl: INVITE, displayName: 'Anna' });
    redeem.mockResolvedValue({ shareId: 'share-1', readerToken: 'rotated-token' });
    const out = await call(app, auth, 'add_share', {
      inviteUrl: INVITE.replace('CODE123', 'OTHER').replace(SECRET_KEY, 'ROTATEDKEYROTATEDKEY'),
    });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('Share updated with the new key.');
    expect(out.text).toContain('Anna');
    expect(out.text).not.toContain('ROTATEDKEY');
    const entries = await stored(store, id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: 'ROTATEDKEYROTATEDKEY',
      readerToken: 'rotated-token',
      label: 'Anna',
    });
  });

  it('replaces the label when an update gives a new display name', async () => {
    const { app, store, redeem } = setup();
    const id = newVaultIdentity();
    const auth = await bearer(id);
    await call(app, auth, 'add_share', { inviteUrl: INVITE, displayName: 'Anna' });
    redeem.mockResolvedValue({ shareId: 'share-1', readerToken: 'again' });
    await call(app, auth, 'add_share', { inviteUrl: INVITE, displayName: 'Anna B' });
    expect((await stored(store, id))[0]?.label).toBe('Anna B');
  });

  it('does not count an update against the share cap', async () => {
    const { app, store, redeem } = setup();
    const id = newVaultIdentity();
    const auth = await bearer(id);
    await call(app, auth, 'add_share', { inviteUrl: INVITE });
    // Other shares fill the list to the cap while the invite is being redeemed.
    (redeem as Mock<() => Promise<unknown>>).mockImplementation(() =>
      updateShares(store, id.blobId, id.blobKey, (shares) => [
        ...shares,
        ...Array.from({ length: 49 }, (_, i) => entry(`s${i}`)),
      ]).then(() => ({ shareId: 'share-1', readerToken: 'rotated-token' })),
    );
    const out = await call(app, auth, 'add_share', { inviteUrl: INVITE });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('Share updated');
    const entries = await stored(store, id);
    expect(entries).toHaveLength(50);
    expect(entries.find((e) => e.shareId === 'share-1')?.readerToken).toBe('rotated-token');
  });

  it('keeps a concurrent add when an update is written', async () => {
    const { app, store, redeem } = setup();
    const id = newVaultIdentity();
    const auth = await bearer(id);
    await call(app, auth, 'add_share', { inviteUrl: INVITE });
    (redeem as Mock<() => Promise<unknown>>).mockImplementation(() =>
      updateShares(store, id.blobId, id.blobKey, (shares) => [...shares, entry('other')]).then(
        () => ({ shareId: 'share-1', readerToken: 'rotated-token' }),
      ),
    );
    await call(app, auth, 'add_share', { inviteUrl: INVITE });
    const entries = await stored(store, id);
    expect(entries.map((e) => e.shareId).sort()).toEqual(['other', 'share-1']);
    expect(entries.find((e) => e.shareId === 'share-1')?.readerToken).toBe('rotated-token');
  });

  it('keeps the old entry and says the invite is used up when an update cannot be saved', async () => {
    const { app, store, redeem } = setup();
    const id = newVaultIdentity();
    const auth = await bearer(id);
    await call(app, auth, 'add_share', { inviteUrl: INVITE });
    const before = await store.get(id.blobId);
    vi.spyOn(store, 'put').mockRejectedValue(new Error('disk full'));
    redeem.mockResolvedValue({ shareId: 'share-1', readerToken: 'rotated-token' });
    const out = await call(app, auth, 'add_share', { inviteUrl: INVITE });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('now used up');
    expect(await store.get(id.blobId)).toEqual(before);
  });

  it.each([
    'not a url',
    'https://habits.example.com/invite/CODE123',
    'https://habits.example.com/invite/CODE#v=1',
  ])('rejects the invalid link %s without redeeming', async (inviteUrl) => {
    const { app, redeem } = setup();
    const out = await call(app, await bearer(), 'add_share', { inviteUrl });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('not valid');
    expect(redeem).not.toHaveBeenCalled();
  });

  it('reports a consumed invite', async () => {
    const { app } = setup(
      vi.fn().mockRejectedValue(new InviteRedeemError('already-redeemed', 410)),
    );
    const out = await call(app, await bearer(), 'add_share', { inviteUrl: INVITE });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('already been used');
  });

  it('reports an expired invite', async () => {
    const { app } = setup(vi.fn().mockRejectedValue(new InviteRedeemError('expired', 410)));
    const out = await call(app, await bearer(), 'add_share', { inviteUrl: INVITE });
    expect(out.text).toContain('expired');
  });

  it('reports an unknown invite and an unreachable server', async () => {
    const unknown = setup(vi.fn().mockRejectedValue(new InviteRedeemError('invalid', 404)));
    expect(
      (await call(unknown.app, await bearer(), 'add_share', { inviteUrl: INVITE })).text,
    ).toContain('not valid');
    const down = setup(vi.fn().mockRejectedValue(new ShareSyncError('Could not reach')));
    expect(
      (await call(down.app, await bearer(), 'add_share', { inviteUrl: INVITE })).text,
    ).toContain('could not be reached');
  });

  it('rejects a host that fails the SSRF guard before redeeming', async () => {
    const { app, redeem } = setup();
    const out = await call(app, await bearer(), 'add_share', {
      inviteUrl: 'https://127.0.0.1/invite/CODE#k=abc',
    });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('Share host rejected');
    expect(out.text).not.toContain('abc');
    expect(redeem).not.toHaveBeenCalled();
  });

  it('passes an unsafe-host error raised during the redeem through', async () => {
    const { app } = setup(
      vi
        .fn()
        .mockRejectedValue(new ShareSyncError('x', new UnsafeShareHostError('private-address'))),
    );
    const out = await call(app, await bearer(), 'add_share', { inviteUrl: INVITE });
    expect(out.text).toContain('private-address');
  });

  it('does not redeem when the blob cannot be decrypted', async () => {
    const { app, store, redeem } = setup();
    const id = newVaultIdentity();
    await updateShares(store, id.blobId, id.blobKey, () => [entry('a')]);
    const wrongKey = { blobId: id.blobId, blobKey: newVaultIdentity().blobKey };
    const out = await call(app, await bearer(wrongKey), 'add_share', { inviteUrl: INVITE });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('could not be decrypted');
    expect(redeem).not.toHaveBeenCalled();
  });

  it('refuses at the share cap without redeeming', async () => {
    const { app, store, redeem } = setup();
    const id = newVaultIdentity();
    await updateShares(store, id.blobId, id.blobKey, () =>
      Array.from({ length: 50 }, (_, i) => entry(`s${i}`)),
    );
    const out = await call(app, await bearer(id), 'add_share', { inviteUrl: INVITE });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('At most 50');
    expect(redeem).not.toHaveBeenCalled();
  });

  it('tells the user the invite is used up when saving fails after the redeem', async () => {
    const { app, store, redeem } = setup();
    vi.spyOn(store, 'put').mockRejectedValue(new Error(`disk full ${SECRET_KEY}`));
    const out = await call(app, await bearer(), 'add_share', { inviteUrl: INVITE });
    expect(redeem).toHaveBeenCalledTimes(1);
    expect(out.isError).toBe(true);
    expect(out.text).toContain('now used up');
    expect(out.text).toContain('new invite');
    expect(out.text).not.toContain(SECRET_KEY);
    expect(out.text).not.toContain('CODE123');
  });

  it('retries a failed write once and succeeds', async () => {
    const { app, store } = setup();
    const id = newVaultIdentity();
    const put = vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('transient'));
    put.mockImplementation(MemoryVaultStore.prototype.put.bind(store));
    const out = await call(app, await bearer(id), 'add_share', { inviteUrl: INVITE });
    expect(out.isError).toBe(false);
    expect(await store.get(id.blobId)).toBeDefined();
  });

  it('requires the manage scope', async () => {
    const { app, redeem } = setup();
    const out = await call(app, await bearer(newVaultIdentity(), [SCOPE_READ]), 'add_share', {
      inviteUrl: INVITE,
    });
    expect(out.rpcError || out.isError).toBe(true);
    expect(out.text).toContain('Missing scope: habits-share:manage');
    expect(redeem).not.toHaveBeenCalled();
  });
});

describe('remove_share and list_shares', () => {
  async function seeded(): Promise<{
    app: ReturnType<typeof createApp>;
    store: MemoryVaultStore;
    id: ReturnType<typeof newVaultIdentity>;
    auth: string;
  }> {
    const { app, store } = setup();
    const id = newVaultIdentity();
    await updateShares(store, id.blobId, id.blobKey, () => [
      entry('a', 'Anna'),
      entry('b', 'Ben'),
      entry('c', 'Ben'),
    ]);
    return { app, store, id, auth: await bearer(id) };
  }

  it('lists without ever leaking key or reader token, with read scope only', async () => {
    const { app, id } = await seeded();
    const out = await call(app, await bearer(id, [SCOPE_READ]), 'list_shares', {});
    expect(out.isError).toBe(false);
    expect(out.text).toContain('other.example.com');
    expect(out.text).toContain('Anna');
    expect(out.text).not.toContain('readerToken');
    expect(out.text).not.toContain('"key"');
  });

  it('lists with manage scope only, and rejects a token with neither', async () => {
    const { app, id } = await seeded();
    expect((await call(app, await bearer(id, [SCOPE_MANAGE]), 'list_shares', {})).isError).toBe(
      false,
    );
    const none = await call(app, await bearer(id, []), 'list_shares', {});
    expect(none.text).toContain('Missing scope');
  });

  it('lists an empty vault', async () => {
    const { app } = setup();
    expect((await call(app, await bearer(), 'list_shares', {})).text).toBe('No shares yet.');
  });

  it('removes by id and by label', async () => {
    const { app, auth } = await seeded();
    expect((await call(app, auth, 'remove_share', { share: 'a' })).text).toContain('Share removed');
    const out = await call(app, auth, 'list_shares', {});
    expect(out.text).not.toContain('Anna');
    const byLabel = setup();
    const id = newVaultIdentity();
    await updateShares(byLabel.store, id.blobId, id.blobKey, () => [entry('a', 'Anna')]);
    expect(
      (await call(byLabel.app, await bearer(id), 'remove_share', { share: 'Anna' })).isError,
    ).toBe(false);
  });

  it('rejects unknown and ambiguous shares without writing', async () => {
    const { app, store, id, auth } = await seeded();
    const before = await store.get(id.blobId);
    const unknown = await call(app, auth, 'remove_share', { share: 'zzz' });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('No share');
    const ambiguous = await call(app, auth, 'remove_share', { share: 'Ben' });
    expect(ambiguous.text).toContain('Several shares');
    expect(await store.get(id.blobId)).toEqual(before);
  });

  it('does not create a vault when removing from an empty one', async () => {
    const { app, store } = setup();
    const id = newVaultIdentity();
    const out = await call(app, await bearer(id), 'remove_share', { share: 'a' });
    expect(out.isError).toBe(true);
    expect(await store.get(id.blobId)).toBeUndefined();
  });

  it('requires the manage scope to remove', async () => {
    const { app, id } = await seeded();
    const out = await call(app, await bearer(id, [SCOPE_READ]), 'remove_share', { share: 'a' });
    expect(out.text).toContain('Missing scope: habits-share:manage');
  });

  it('hides unexpected errors', async () => {
    const { app, store, id, auth } = await seeded();
    vi.spyOn(store, 'get').mockRejectedValue(new Error(`boom ${SECRET_KEY}`));
    const out = await call(app, auth, 'list_shares', {});
    expect(out.isError).toBe(true);
    expect(out.text).toBe('Unexpected error.');
    expect(id).toBeDefined();
  });
});
