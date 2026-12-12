import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  FriendGrantService,
  GrantRedeemError,
  ShareIdentityService,
  type HabitOverviewService,
  type InboxItem,
  type ShareSyncService,
} from '@improvemess/lib-habits-share';
import { createApp } from '../app.js';
import { bearer, newVaultIdentity } from '../__tests__/auth.js';
import { IdentityService } from '../identity/identity-service.js';
import { describeInboxReport } from '../mcp/tools/inbox-notice.js';
import { MemoryVaultStore } from '../vault/memory-vault-store.js';
import { openVault } from '../vault/seal.js';
import type { ShareEntry } from '../vault/share-entry.js';
import { updateVault } from '../vault/update-shares.js';
import { InboxService } from './inbox-service.js';
import { SCOPE_MANAGE, SCOPE_READ } from '../oauth/scopes.js';

const SERVER = 'https://habits.example.com';
const SERVER_2 = 'https://other.example.org';
const lib = ShareIdentityService.createInstance();
const grants = FriendGrantService.createInstance();
const hostOptions = { resolver: (): Promise<string[]> => Promise.resolve(['93.184.216.34']) };

const SHARE_KEY = Buffer.alloc(32, 7);
const READER_TOKEN = 'rt_SECRETREADERTOKEN';

type Fn = ReturnType<typeof vi.fn>;

interface Sharer {
  identity: ReturnType<typeof lib.generateIdentity>;
  device: {
    identityId: string;
    x25519PublicKey: string;
    ed25519PublicKey: string;
    fingerprint: string;
    endorsement: null;
    state: 'active';
  };
}

function newSharer(): Sharer {
  const identity = lib.generateIdentity();
  return {
    identity,
    device: {
      identityId: 'sender-1',
      x25519PublicKey: identity.x25519.publicKey.toString('base64url'),
      ed25519PublicKey: identity.ed25519.publicKey.toString('base64url'),
      fingerprint: lib.fingerprintOf(identity),
      endorsement: null,
      state: 'active',
    },
  };
}

interface Ctx {
  store: MemoryVaultStore;
  blob: ReturnType<typeof newVaultIdentity>;
  fns: Record<string, Fn>;
  identities: IdentityService;
  inbox: InboxService;
  sharer: Sharer;
  recipient: { fingerprint: string; x: string; ed: string };
  clock: { now: Date };
  item: (over?: Partial<InboxItem>, opts?: { sign?: Sharer; revision?: number }) => InboxItem;
}

async function setup(
  opts: {
    over?: Record<string, unknown>;
    limits?: { maxShares?: number };
    pin?: boolean;
    servers?: string[];
  } = {},
): Promise<Ctx> {
  const store = new MemoryVaultStore();
  const blob = newVaultIdentity();
  const sharer = newSharer();
  const clock = { now: new Date('2026-12-11T12:00:00Z') };
  let n = 0;
  const fns: Record<string, Fn> = {
    registerIdentityOrFail: vi.fn(() => Promise.resolve({ identityId: `me-${++n}` })),
    signInOrFail: vi.fn(() =>
      Promise.resolve({
        sessionToken: 'it_session',
        expiresAt: new Date(clock.now.getTime() + 600_000).toISOString(),
      }),
    ),
    deleteIdentityOrFail: vi.fn(() => Promise.resolve()),
    listInboxOrFail: vi.fn(() => Promise.resolve([])),
    getFriendshipOrFail: vi.fn(() =>
      Promise.resolve({
        friendshipId: 'fr-1',
        state: 'active',
        peer: { personId: 'p', displayName: 'Alice', devices: [sharer.device] },
      }),
    ),
    redeemGrantOrFail: vi.fn(() =>
      Promise.resolve({
        shareId: 'sh-1',
        readerId: 'r',
        readerToken: READER_TOKEN,
        keyRevision: 1,
      }),
    ),
    ...((opts.over ?? {}) as Record<string, Fn>),
  };
  const sync = fns as unknown as ShareSyncService;
  const identities = new IdentityService({ vaultStore: store, syncService: sync, hostOptions });
  const servers = opts.servers ?? [SERVER];
  let entry;
  for (const s of servers) {
    entry = await identities.ensureIdentity(blob, s);
  }
  if (opts.pin !== false) {
    await updateVault(store, blob.blobId, blob.blobKey, (doc) => ({
      ...doc,
      friends: servers.map((s) => ({
        friendId: 'fr-1',
        serverBaseUrl: s,
        fingerprint: sharer.device.fingerprint,
        x25519PublicKey: sharer.device.x25519PublicKey,
        ed25519PublicKey: sharer.device.ed25519PublicKey,
        addedAt: 'x',
      })),
    }));
  }
  const first = entry ?? (await identities.ensureIdentity(blob, SERVER));
  const recipient = {
    fingerprint: first.fingerprint,
    x: first.x25519PublicKey,
    ed: first.ed25519PublicKey,
  };
  const inbox = new InboxService({
    vaultStore: store,
    syncService: sync,
    identities,
    throttleMs: 60_000,
    now: () => clock.now,
    ...(opts.limits === undefined ? {} : { limits: opts.limits }),
  });
  const item: Ctx['item'] = (over = {}, o = {}) => {
    const shareId = over.shareId ?? 'sh-1';
    const keyRevision = over.keyRevision ?? o.revision ?? 1;
    const grant = grants.wrapShareKeyOrFail({
      shareKey: SHARE_KEY,
      shareId,
      keyRevision,
      recipient: { x25519PublicKey: recipient.x, ed25519PublicKey: recipient.ed },
    });
    const signer = o.sign ?? sharer;
    return {
      grantId: 'g-1',
      friendshipId: 'fr-1',
      shareId,
      keyRevision,
      grant,
      senderIdentityId: 'sender-1',
      senderSignature: grants.signGrantOrFail({
        serverBaseUrl: SERVER,
        shareId,
        keyRevision,
        recipientFingerprint: recipient.fingerprint,
        grant,
        sender: signer.identity,
      }),
      createdAt: 'x',
      expiresAt: 'y',
      ...over,
    };
  };
  return { store, blob, fns, identities, inbox, sharer, recipient, clock, item };
}

async function vaultOf(ctx: Ctx): ReturnType<typeof Promise.resolve<ReturnType<typeof openVault>>> {
  return openVault(
    (await ctx.store.get(ctx.blob.blobId)) ?? new Uint8Array(),
    ctx.blob.blobKey,
    ctx.blob.blobId,
  );
}

function inboxReturns(ctx: Ctx, ...items: InboxItem[]): void {
  ctx.fns['listInboxOrFail']?.mockResolvedValue(items);
}

describe('InboxService', () => {
  it('verifies, opens, redeems and stores a grant, then reports host and label only', async () => {
    const ctx = await setup();
    inboxReturns(ctx, ctx.item());
    const report = await ctx.inbox.process(ctx.blob);
    expect(report).toEqual({
      added: [{ shareId: 'sh-1', serverHost: 'habits.example.com', outcome: 'added' }],
      problems: [],
    });
    expect(ctx.fns['redeemGrantOrFail']).toHaveBeenCalledWith(
      SERVER,
      'it_session',
      'g-1',
      'AI assistant',
    );
    const share = (await vaultOf(ctx)).shares[0] as ShareEntry;
    expect(share).toMatchObject({
      shareId: 'sh-1',
      serverBaseUrl: SERVER,
      readerToken: READER_TOKEN,
      key: SHARE_KEY.toString('base64url'),
      source: 'grant',
      friendId: ctx.item().friendshipId,
      revision: 1,
    });
    const text = describeInboxReport(report) ?? '';
    expect(text).toContain('sh-1');
    expect(text).not.toContain(READER_TOKEN);
    expect(text).not.toContain(SHARE_KEY.toString('base64url'));
    expect(JSON.stringify(report)).not.toContain(READER_TOKEN);
  });

  it('does nothing and makes no request when the vault has no identity', async () => {
    const ctx = await setup();
    const empty = newVaultIdentity();
    expect(await ctx.inbox.process(empty)).toEqual({ added: [], problems: [] });
    expect(ctx.fns['listInboxOrFail']).not.toHaveBeenCalled();
  });

  it('throttles runs per vault and runs again after the interval', async () => {
    const ctx = await setup();
    inboxReturns(ctx);
    await ctx.inbox.process(ctx.blob);
    await ctx.inbox.process(ctx.blob);
    expect(ctx.fns['listInboxOrFail']).toHaveBeenCalledTimes(1);
    ctx.clock.now = new Date(ctx.clock.now.getTime() + 61_000);
    await ctx.inbox.process(ctx.blob);
    expect(ctx.fns['listInboxOrFail']).toHaveBeenCalledTimes(2);
    // Another vault is not throttled by this one.
    const other = newVaultIdentity();
    await ctx.inbox.process(other);
  });

  it('runs once for concurrent calls of one vault and redeems a grant only once', async () => {
    const ctx = await setup();
    inboxReturns(ctx, ctx.item());
    const [a, b] = await Promise.all([ctx.inbox.process(ctx.blob), ctx.inbox.process(ctx.blob)]);
    expect(a.added.length + b.added.length).toBe(1);
    expect(ctx.fns['listInboxOrFail']).toHaveBeenCalledTimes(1);
    expect(ctx.fns['redeemGrantOrFail']).toHaveBeenCalledTimes(1);
    expect((await vaultOf(ctx)).shares).toHaveLength(1);
  });

  it('skips grants from someone who is not a pinned friend, without redeeming', async () => {
    const ctx = await setup({ pin: false });
    inboxReturns(ctx, ctx.item());
    const report = await ctx.inbox.process(ctx.blob);
    expect(report.problems).toEqual([
      { serverHost: 'habits.example.com', reason: 'unknown-friend', count: 1 },
    ]);
    expect(ctx.fns['redeemGrantOrFail']).not.toHaveBeenCalled();
    expect((await vaultOf(ctx)).shares).toEqual([]);
  });

  it('skips a grant whose sender device is not in the verified device list', async () => {
    const ctx = await setup();
    inboxReturns(ctx, ctx.item({ senderIdentityId: 'someone-else' }));
    const report = await ctx.inbox.process(ctx.blob);
    expect(report.problems[0]?.reason).toBe('unverified');
    expect(ctx.fns['redeemGrantOrFail']).not.toHaveBeenCalled();
  });

  it('ignores devices the server lists that do not chain to the pinned root', async () => {
    const ctx = await setup();
    const rogue = newSharer();
    ctx.fns['getFriendshipOrFail']?.mockResolvedValue({
      friendshipId: 'fr-1',
      state: 'active',
      peer: {
        personId: 'p',
        displayName: 'Alice',
        devices: [{ ...rogue.device, identityId: 'sender-1' }],
      },
    });
    inboxReturns(ctx, ctx.item({}, { sign: rogue }));
    const report = await ctx.inbox.process(ctx.blob);
    expect(report.problems[0]?.reason).toBe('unverified');
    expect(ctx.fns['redeemGrantOrFail']).not.toHaveBeenCalled();
  });

  it('skips a grant with a bad sender signature or a broken grant', async () => {
    const ctx = await setup();
    inboxReturns(ctx, ctx.item({}, { sign: newSharer() }));
    expect((await ctx.inbox.process(ctx.blob)).problems[0]?.reason).toBe('unverified');

    ctx.clock.now = new Date(ctx.clock.now.getTime() + 61_000);
    const good = ctx.item();
    inboxReturns(ctx, { ...good, grant: `${good.grant.slice(0, -4)}AAAA` });
    const report = await ctx.inbox.process(ctx.blob);
    expect(['unverified', 'invalid-grant']).toContain(report.problems[0]?.reason);
    expect(ctx.fns['redeemGrantOrFail']).not.toHaveBeenCalled();
  });

  it('updates a known share from a newer grant and keeps its label', async () => {
    const ctx = await setup();
    await updateVault(ctx.store, ctx.blob.blobId, ctx.blob.blobKey, (doc) => ({
      ...doc,
      shares: [
        {
          shareId: 'sh-1',
          serverBaseUrl: SERVER,
          readerToken: 'old',
          key: 'oldkey',
          addedAt: 'x',
          label: 'Run',
          source: 'grant',
          revision: 1,
        },
      ],
    }));
    ctx.fns['redeemGrantOrFail']?.mockResolvedValue({
      shareId: 'sh-1',
      readerId: 'r',
      readerToken: 'rt_new',
      keyRevision: 2,
    });
    inboxReturns(ctx, ctx.item({}, { revision: 2 }));
    const report = await ctx.inbox.process(ctx.blob);
    expect(report.added).toEqual([
      { shareId: 'sh-1', label: 'Run', serverHost: 'habits.example.com', outcome: 'updated' },
    ]);
    const shares = (await vaultOf(ctx)).shares;
    expect(shares).toHaveLength(1);
    expect(shares[0]).toMatchObject({
      label: 'Run',
      readerToken: 'rt_new',
      key: SHARE_KEY.toString('base64url'),
      revision: 2,
    });
  });

  it('skips a grant older than the stored key revision', async () => {
    const ctx = await setup();
    await updateVault(ctx.store, ctx.blob.blobId, ctx.blob.blobKey, (doc) => ({
      ...doc,
      shares: [
        {
          shareId: 'sh-1',
          serverBaseUrl: SERVER,
          readerToken: 'cur',
          key: 'curkey',
          addedAt: 'x',
          source: 'grant',
          revision: 5,
        },
      ],
    }));
    inboxReturns(ctx, ctx.item({}, { revision: 2 }));
    const report = await ctx.inbox.process(ctx.blob);
    expect(report.problems[0]?.reason).toBe('older-grant');
    expect(ctx.fns['redeemGrantOrFail']).not.toHaveBeenCalled();
  });

  it('keeps going after a grant that cannot be redeemed', async () => {
    const ctx = await setup();
    ctx.fns['redeemGrantOrFail']
      ?.mockRejectedValueOnce(new GrantRedeemError('already-redeemed', 410))
      .mockResolvedValue({ shareId: 'sh-2', readerId: 'r', readerToken: 'rt', keyRevision: 1 });
    inboxReturns(
      ctx,
      ctx.item({ grantId: 'g-1', shareId: 'sh-1' }),
      ctx.item({ grantId: 'g-2', shareId: 'sh-2' }),
    );
    const report = await ctx.inbox.process(ctx.blob);
    expect(report.problems).toEqual([
      { serverHost: 'habits.example.com', reason: 'already-redeemed', count: 1 },
    ]);
    expect(report.added.map((a) => a.shareId)).toEqual(['sh-2']);
  });

  it('reports a failed write after the redeem without leaking the token', async () => {
    const ctx = await setup();
    inboxReturns(ctx, ctx.item());
    vi.spyOn(ctx.store, 'put').mockRejectedValue(new Error(`disk ${READER_TOKEN}`));
    const report = await ctx.inbox.process(ctx.blob);
    expect(report.added).toEqual([]);
    expect(report.problems[0]?.reason).toBe('save-failed');
    expect(ctx.fns['redeemGrantOrFail']).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(report)).not.toContain(READER_TOKEN);
    expect(describeInboxReport(report)).toContain('ask your friend to share it again');
  });

  it('does not redeem when the share list is full', async () => {
    const ctx = await setup({ limits: { maxShares: 1 } });
    await updateVault(ctx.store, ctx.blob.blobId, ctx.blob.blobKey, (doc) => ({
      ...doc,
      shares: [
        {
          shareId: 'other',
          serverBaseUrl: SERVER,
          readerToken: 't',
          key: 'k',
          addedAt: 'x',
          source: 'invite',
        },
      ],
    }));
    inboxReturns(ctx, ctx.item());
    const report = await ctx.inbox.process(ctx.blob);
    expect(report.problems[0]?.reason).toBe('limit');
    expect(ctx.fns['redeemGrantOrFail']).not.toHaveBeenCalled();
  });

  it('isolates servers: one failing habits-server does not stop the others', async () => {
    const ctx = await setup({ servers: [SERVER, SERVER_2] });
    ctx.fns['listInboxOrFail']
      ?.mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue([ctx.item()]);
    // The item is signed for SERVER; for the second server the signature check fails, which is also isolated.
    const report = await ctx.inbox.process(ctx.blob);
    expect(
      report.problems.some(
        (p) => p.serverHost === 'habits.example.com' && p.reason === 'server-unavailable',
      ),
    ).toBe(true);
    expect(ctx.fns['listInboxOrFail']).toHaveBeenCalledTimes(2);
    expect(ctx.fns['redeemGrantOrFail']).not.toHaveBeenCalled();
    expect(report.problems.some((p) => p.serverHost === 'other.example.org')).toBe(true);
  });

  it('describes problems per host with counts', () => {
    const text = describeInboxReport({
      added: [{ shareId: 'a', label: 'Run', serverHost: 'h', outcome: 'updated' }],
      problems: [{ serverHost: 'h', reason: 'expired', count: 2 }],
    });
    expect(text).toContain(
      'A friend shared a habit again, it can be read with the new key ("Run").',
    );
    expect(text).toContain('2 shared habits did not arrive: it waited too long');
    expect(
      describeInboxReport({
        added: [{ shareId: 'a', friend: 'Anna', serverHost: 'h', outcome: 'added' }],
        problems: [
          { serverHost: 'h', reason: 'already-redeemed', count: 1, friend: 'Anna' },
          { serverHost: 'h', reason: 'server-unavailable', count: 1 },
        ],
      }),
    ).toBe(
      [
        'Anna shared a new habit with you (share id a).',
        'A shared habit from Anna did not arrive: it was already used, ask Anna to share it again.',
        'Could not look for newly shared habits on h: it did not answer.',
      ].join('\n'),
    );
    expect(describeInboxReport({ added: [], problems: [] })).toBeUndefined();
  });
});

describe('inbox in the tools', () => {
  async function waitingGrant(): Promise<{
    app: ReturnType<typeof createApp>;
    blob: ReturnType<typeof newVaultIdentity>;
    fns: Record<string, Fn>;
    listShares: Fn;
  }> {
    const store = new MemoryVaultStore();
    const blob = newVaultIdentity();
    const sharer = newSharer();
    let n = 0;
    const fns: Record<string, Fn> = {
      registerIdentityOrFail: vi.fn(() => Promise.resolve({ identityId: `me-${++n}` })),
      signInOrFail: vi.fn(() =>
        Promise.resolve({
          sessionToken: 'it_s',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
      ),
      listInboxOrFail: vi.fn(() => Promise.resolve([])),
      getFriendshipOrFail: vi.fn(() =>
        Promise.resolve({
          friendshipId: 'fr-1',
          state: 'active',
          peer: { personId: 'p', displayName: 'Alice', devices: [sharer.device] },
        }),
      ),
      redeemGrantOrFail: vi.fn(() =>
        Promise.resolve({
          shareId: 'sh-1',
          readerId: 'r',
          readerToken: READER_TOKEN,
          keyRevision: 1,
        }),
      ),
    };
    const sync = fns as unknown as ShareSyncService;
    const entry = await new IdentityService({
      vaultStore: store,
      syncService: sync,
      hostOptions,
    }).ensureIdentity(blob, SERVER);
    await updateVault(store, blob.blobId, blob.blobKey, (doc) => ({
      ...doc,
      friends: [
        {
          friendId: 'fr-1',
          serverBaseUrl: SERVER,
          fingerprint: sharer.device.fingerprint,
          x25519PublicKey: sharer.device.x25519PublicKey,
          ed25519PublicKey: sharer.device.ed25519PublicKey,
          addedAt: 'x',
        },
      ],
    }));
    const grant = grants.wrapShareKeyOrFail({
      shareKey: SHARE_KEY,
      shareId: 'sh-1',
      keyRevision: 1,
      recipient: {
        x25519PublicKey: entry.x25519PublicKey,
        ed25519PublicKey: entry.ed25519PublicKey,
      },
    });
    fns['listInboxOrFail']?.mockResolvedValue([
      {
        grantId: 'g-1',
        friendshipId: 'fr-1',
        shareId: 'sh-1',
        keyRevision: 1,
        grant,
        senderIdentityId: 'sender-1',
        senderSignature: grants.signGrantOrFail({
          serverBaseUrl: SERVER,
          shareId: 'sh-1',
          keyRevision: 1,
          recipientFingerprint: entry.fingerprint,
          grant,
          sender: sharer.identity,
        }),
        createdAt: 'x',
        expiresAt: 'y',
      },
    ]);
    const listShares = vi.fn(() => Promise.resolve([]));
    const app = createApp({
      vaultStore: store,
      syncService: sync,
      shareHostOptions: hostOptions,
      habitOverview: { listShares, getEntries: vi.fn() } as unknown as HabitOverviewService,
    });
    return { app, blob, fns, listShares };
  }

  async function callTool(
    app: ReturnType<typeof createApp>,
    authorization: string,
    name: string,
    args: object = {},
  ): Promise<string> {
    const res = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', authorization)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      .expect(200);
    return res.text;
  }

  it('applies waiting grants at the start of habits_share_list and tells what was added', async () => {
    const { app, blob, listShares } = await waitingGrant();
    const text = await callTool(app, await bearer(blob), 'habits_share_list');
    expect(text).toContain('A friend shared a new habit with you (share id sh-1).');
    expect(text).not.toContain(READER_TOKEN);
    expect(text).not.toContain(SHARE_KEY.toString('base64url'));
    expect(listShares).toHaveBeenCalledWith([
      expect.objectContaining({ shareId: 'sh-1', readerToken: READER_TOKEN }),
    ]);
  });

  it('redeems nothing for a token with the read scope only', async () => {
    const { app, blob, fns } = await waitingGrant();
    const readOnly = await bearer(blob, [SCOPE_READ]);
    await callTool(app, readOnly, 'list_shares');
    await callTool(app, readOnly, 'habits_share_list');
    await callTool(app, readOnly, 'habits_share_get_entries', { habit: 'sh-1' });
    expect(fns['listInboxOrFail']).not.toHaveBeenCalled();
    expect(fns['redeemGrantOrFail']).not.toHaveBeenCalled();

    // The grant is still there for a client that may manage shares.
    const text = await callTool(app, await bearer(blob, [SCOPE_MANAGE]), 'list_shares');
    expect(text).toContain('A friend shared a new habit with you');
    expect(fns['redeemGrantOrFail']).toHaveBeenCalledTimes(1);
  });
});
