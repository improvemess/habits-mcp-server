import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { ShareAccessError } from '@improvemess/lib-habits-share';
import type {
  HabitEntriesResult,
  HabitListItem,
  HabitOverviewService,
} from '@improvemess/lib-habits-share';
import { createApp } from '../../app.js';
import { bearer, newVaultIdentity } from '../../__tests__/auth.js';
import { createHabitOverview } from '../../habits/overview.js';
import { SCOPE_MANAGE } from '../../oauth/scopes.js';
import { sealShares } from '../../vault/seal.js';
import { updateVault } from '../../vault/update-shares.js';
import type { ShareEntry } from '../../vault/share-entry.js';
import { MemoryVaultStore } from '../../vault/memory-vault-store.js';

type Identity = ReturnType<typeof newVaultIdentity>;
type ToolResult = { content: { text: string }[]; isError?: boolean };

const SECRET_TOKEN = 'reader-token-SECRET';
const SECRET_KEY = 'share-key-SECRET';

function entry(shareId: string, label?: string): ShareEntry {
  return {
    shareId,
    serverBaseUrl: 'https://habits.example.com',
    readerToken: SECRET_TOKEN,
    key: SECRET_KEY,
    addedAt: '2026-01-01T00:00:00.000Z',
    source: 'invite',
    ...(label === undefined ? {} : { label }),
  };
}

function item(shareId: string, over: Partial<HabitListItem> = {}): HabitListItem {
  return {
    shareId,
    label: shareId,
    status: 'active',
    name: `Habit ${shareId}`,
    type: undefined,
    color: undefined,
    unit: undefined,
    historyStart: undefined,
    currentStatus: 'YES',
    lastCheckInDate: '2026-02-01',
    currentStreakDays: 3,
    completionRateLast30Days: 0.5,
    error: undefined,
    ...over,
  } as HabitListItem;
}

function fakeOverview(over: Partial<Record<'listShares' | 'getEntries', unknown>> = {}): {
  service: HabitOverviewService;
  listShares: ReturnType<typeof vi.fn>;
  getEntries: ReturnType<typeof vi.fn>;
} {
  const wrap = (fn: unknown): ReturnType<typeof vi.fn> =>
    vi.fn(() => new Promise((resolve) => resolve(typeof fn === 'function' ? fn() : undefined)));
  const listShares = wrap(over.listShares);
  const getEntries = wrap(over.getEntries);
  return {
    service: { listShares, getEntries } as unknown as HabitOverviewService,
    listShares,
    getEntries,
  };
}

async function setup(
  shares: ShareEntry[] | undefined,
  habitOverview: HabitOverviewService,
  scopes?: string[],
): Promise<{
  app: ReturnType<typeof createApp>;
  auth: string;
  identity: Identity;
  store: MemoryVaultStore;
}> {
  const store = new MemoryVaultStore();
  const identity = newVaultIdentity();
  if (shares !== undefined) {
    await store.put(identity.blobId, sealShares(shares, identity.blobKey, identity.blobId));
  }
  const app = createApp({ vaultStore: store, habitOverview });
  return { app, auth: await bearer(identity, scopes), identity, store };
}

async function call(
  app: ReturnType<typeof createApp>,
  auth: string,
  name: string,
  args: object = {},
): Promise<{ raw: string; result?: ToolResult; error?: { message: string } }> {
  const res = await request(app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', auth)
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    .expect(200);
  const line = res.text.split('\n').find((l) => l.startsWith('data:'));
  const body = JSON.parse(line?.slice(5) ?? res.text) as {
    result?: ToolResult;
    error?: { message: string };
  };
  return { raw: res.text, ...body };
}

describe('habits_share_list', () => {
  it('returns a TSV with the default fields across all shares', async () => {
    const { service, listShares } = fakeOverview({
      listShares: () => [item('a'), item('b')],
    });
    const { app, auth } = await setup([entry('a'), entry('b', 'Run')], service);
    const { result } = await call(app, auth, 'habits_share_list');
    expect(result?.content[0]?.text).toBe(
      [
        'shareId\tlabel\tsharedBy\tstatus\tname\tcurrentStatus\tcurrentStreakDays',
        'a\ta\t\tactive\tHabit a\tYES\t3',
        'b\tb\t\tactive\tHabit b\tYES\t3',
      ].join('\n'),
    );
    expect(listShares).toHaveBeenCalledWith([
      expect.objectContaining({ shareId: 'a', label: 'a', key: SECRET_KEY }),
      expect.objectContaining({ shareId: 'b', label: 'Run' }),
    ]);
  });

  it('selects the requested fields', async () => {
    const { service } = fakeOverview({ listShares: () => [item('a')] });
    const { app, auth } = await setup([entry('a')], service);
    const { result } = await call(app, auth, 'habits_share_list', {
      fields: ['shareId', 'lastCheckInDate'],
    });
    expect(result?.content[0]?.text).toBe('shareId\tlastCheckInDate\na\t2026-02-01');
  });

  it('reports a failing share with status error without failing the list', async () => {
    const { service } = fakeOverview({
      listShares: () => [
        item('a'),
        item('b', { status: 'error', name: undefined, error: `403 for ${SECRET_TOKEN}` }),
      ],
    });
    const { app, auth } = await setup([entry('a'), entry('b')], service);
    const { result, raw } = await call(app, auth, 'habits_share_list', {
      fields: ['shareId', 'status', 'error'],
    });
    expect(result?.isError).toBeUndefined();
    expect(result?.content[0]?.text).toBe(
      'shareId\tstatus\terror\na\tactive\t\nb\terror\t403 for [redacted]',
    );
    expect(raw).not.toContain(SECRET_TOKEN);
  });

  it('reports revoked and stale-key shares with advice and keeps healthy ones', async () => {
    const { service } = fakeOverview({
      listShares: () => [
        item('a'),
        item('b', { status: 'error', error: `x ${SECRET_TOKEN}`, errorReason: 'access-revoked' }),
        item('c', { status: 'error', errorReason: 'stale-key' }),
        item('d', { status: 'error', errorReason: 'reader-expired' }),
        item('e', { status: 'error', errorReason: 'other' }),
      ],
    });
    const { app, auth } = await setup([entry('a')], service);
    const { result, raw } = await call(app, auth, 'habits_share_list', {
      fields: ['shareId', 'status'],
    });
    expect(result?.isError).toBeUndefined();
    expect(result?.content[0]?.text).toBe(
      'shareId\tstatus\na\tactive\nb\trevoked\nc\tstale-key\nd\tstale-key\ne\terror',
    );
    expect(result?.content[1]?.text).toContain('b: Access to this share was removed');
    expect(result?.content[1]?.text).toContain('c: The share key is outdated');
    expect(result?.content[1]?.text).not.toContain('e:');
    expect(raw).not.toContain(SECRET_TOKEN);
  });

  it('isolates a failing share using the real service and the injected fetch', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.reject(new Error(`network down ${SECRET_TOKEN}`)),
    );
    const { app, auth } = await setup([entry('a'), entry('b')], createHabitOverview(fetchImpl));
    const { result, raw } = await call(app, auth, 'habits_share_list', {
      fields: ['shareId', 'status'],
    });
    expect(result?.content[0]?.text).toBe('shareId\tstatus\na\terror\nb\terror');
    expect(fetchImpl).toHaveBeenCalled();
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('https://habits.example.com/');
    expect(raw).not.toContain(SECRET_TOKEN);
    expect(raw).not.toContain(SECRET_KEY);
  });

  it('returns just the header for an empty or missing vault', async () => {
    const empty = fakeOverview({ listShares: () => [] });
    const a = await setup([], empty.service);
    expect((await call(a.app, a.auth, 'habits_share_list')).result?.content[0]?.text).toBe(
      'shareId\tlabel\tsharedBy\tstatus\tname\tcurrentStatus\tcurrentStreakDays',
    );
    const b = await setup(undefined, empty.service);
    expect((await call(b.app, b.auth, 'habits_share_list')).result?.content[0]?.text).toBe(
      'shareId\tlabel\tsharedBy\tstatus\tname\tcurrentStatus\tcurrentStreakDays',
    );
  });

  it('mentions how to add shares in the tool description', async () => {
    const { service } = fakeOverview();
    const { app, auth } = await setup([], service);
    const res = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', auth)
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      .expect(200);
    expect(res.text).toContain('http://localhost:3000/friend');
    expect(res.text).toContain('habits_share_get_entries');
  });

  it('requires the read scope', async () => {
    const { service, listShares } = fakeOverview();
    const { app, auth } = await setup([entry('a')], service, [SCOPE_MANAGE]);
    const { raw } = await call(app, auth, 'habits_share_list');
    expect(raw).toContain('Missing scope: habits-share:read');
    expect(listShares).not.toHaveBeenCalled();
  });

  it('reports an undecryptable vault without detail', async () => {
    const { service, listShares } = fakeOverview();
    const { app, identity, store } = await setup([entry('a')], service);
    const other = newVaultIdentity();
    await store.put(identity.blobId, sealShares([entry('a')], other.blobKey, identity.blobId));
    const { result, raw } = await call(app, await bearer(identity), 'habits_share_list');
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain('could not be decrypted');
    expect(listShares).not.toHaveBeenCalled();
    expect(raw).not.toContain(SECRET_KEY);
  });
});

describe('habits_share_get_entries', () => {
  const full: HabitEntriesResult = {
    shareId: 'a',
    label: 'Run',
    status: 'active',
    revision: 7,
    entries: [
      { date: '2026-02-01', state: 'YES', value: undefined },
      { date: '2026-02-02', state: 'SKIP', value: 2 },
    ],
    currentStatus: 'YES',
    lastCheckInDate: '2026-02-01',
    currentStreakDays: 3,
    completionRateLast30Days: 0.5,
  };

  it('returns a summary row and an entries table, passing label and since', async () => {
    const { service, getEntries } = fakeOverview({ getEntries: () => full });
    const { app, auth } = await setup([entry('a', 'Run')], service);
    const { result } = await call(app, auth, 'habits_share_get_entries', {
      habit: 'Run',
      since: 5,
    });
    expect(result?.content[0]?.text).toBe(
      'shareId\tlabel\tsharedBy\tstatus\trevision\tcurrentStatus\tlastCheckInDate\tcurrentStreakDays\tcompletionRateLast30Days\n' +
        'a\tRun\t\tactive\t7\tYES\t2026-02-01\t3\t0.5',
    );
    expect(result?.content[1]?.text).toBe(
      'date\tstate\tvalue\n2026-02-01\tYES\t\n2026-02-02\tSKIP\t2',
    );
    expect(getEntries).toHaveBeenCalledWith([expect.objectContaining({ shareId: 'a' })], 'Run', 5);
  });

  it('supports the fields parameter', async () => {
    const { service } = fakeOverview({ getEntries: () => full });
    const { app, auth } = await setup([entry('a')], service);
    const { result } = await call(app, auth, 'habits_share_get_entries', {
      habit: 'a',
      fields: ['date'],
    });
    expect(result?.content[1]?.text).toBe('date\n2026-02-01\n2026-02-02');
  });

  it('answers Unknown share', async () => {
    const { service } = fakeOverview({ getEntries: () => undefined });
    const { app, auth } = await setup([entry('a')], service);
    const { result } = await call(app, auth, 'habits_share_get_entries', { habit: 'zzz' });
    expect(result).toEqual({ content: [{ type: 'text', text: 'Unknown share' }], isError: true });
  });

  it('reports an unreachable share without leaking secrets', async () => {
    const { service } = fakeOverview({
      getEntries: () => {
        throw new Error(`boom ${SECRET_TOKEN} ${SECRET_KEY}`);
      },
    });
    const { app, auth } = await setup([entry('a')], service);
    const { result, raw } = await call(app, auth, 'habits_share_get_entries', { habit: 'a' });
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain('could not be reached or decrypted');
    expect(raw).not.toContain('SECRET');
  });

  it('handles non-Error failures', async () => {
    const { service } = fakeOverview({
      getEntries: () => {
        throw 'x';
      },
    });
    const { app, auth } = await setup([entry('a')], service);
    const { result } = await call(app, auth, 'habits_share_get_entries', { habit: 'a' });
    expect(result?.content[0]?.text).toContain('Unknown error');
  });

  it('requires the read scope', async () => {
    const { service } = fakeOverview();
    const { app, auth } = await setup([entry('a')], service, [SCOPE_MANAGE]);
    const { raw } = await call(app, auth, 'habits_share_get_entries', { habit: 'a' });
    expect(raw).toContain('Missing scope: habits-share:read');
  });
});

describe('habits_share_get_entries failures', () => {
  it.each([
    ['access-revoked', 'revoked', 'remove_share'],
    ['stale-key', 'stale-key', 'share the habit with this server again'],
    ['reader-expired', 'stale-key', 'share the habit with this server again'],
  ] as const)('maps %s to status %s with advice', async (reason, status, advice) => {
    const { service } = fakeOverview({
      getEntries: () => {
        throw new ShareAccessError(reason, 403);
      },
    });
    const { app, auth } = await setup([entry('a')], service);
    const { result, raw } = await call(app, auth, 'habits_share_get_entries', { habit: 'a' });
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain(`status: ${status}.`);
    expect(result?.content[0]?.text).toContain(advice);
    expect(raw).not.toContain(SECRET_TOKEN);
    expect(raw).not.toContain(SECRET_KEY);
  });
});

describe('who shared a habit', () => {
  const friend = {
    friendId: 'fr-1',
    serverBaseUrl: 'https://habits.example.com',
    fingerprint: '1'.repeat(60),
    x25519PublicKey: 'x',
    ed25519PublicKey: 'e',
    addedAt: '2026-01-01T00:00:00.000Z',
  };

  async function withFriends(): Promise<{
    app: ReturnType<typeof createApp>;
    auth: string;
    listShares: ReturnType<typeof vi.fn>;
  }> {
    const { service, listShares } = fakeOverview({ listShares: () => [] });
    const { app, auth, identity, store } = await setup(undefined, service);
    await updateVault(store, identity.blobId, identity.blobKey, (doc) => ({
      ...doc,
      friends: [
        { ...friend, label: 'Anna' },
        { ...friend, friendId: 'fr-2' },
      ],
      shares: [
        { ...entry('a'), source: 'grant', friendId: 'fr-1' },
        { ...entry('b'), source: 'grant', friendId: 'fr-2' },
        { ...entry('c'), source: 'grant', friendId: 'fr-removed' },
        entry('d'),
      ],
    }));
    return { app, auth, listShares };
  }

  it('passes the friend name to the read tools, with a fallback instead of an id', async () => {
    const { app, auth, listShares } = await withFriends();
    await call(app, auth, 'habits_share_list');
    const configs = listShares.mock.calls[0]?.[0] as { sharedBy?: string }[];
    expect(configs.map((c) => c.sharedBy)).toEqual([
      'Anna',
      'a friend without a name',
      undefined,
      undefined,
    ]);
  });

  it('names the friend in list_shares and remove_share', async () => {
    const { app, auth } = await withFriends();
    const list = await call(app, auth, 'list_shares');
    expect(list.raw).toContain('Anna');
    expect(list.raw).toContain('a friend without a name');
    expect(list.raw).not.toContain('friendshipId');
    const removed = await call(app, auth, 'remove_share', { share: 'a' });
    expect(removed.raw).toContain('Anna');
  });
});
