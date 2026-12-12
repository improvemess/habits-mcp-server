import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  ShareAccessError,
  ShareCipherService,
  ShareContextService,
} from '@improvemess/lib-habits-share';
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
type ToolResult = {
  content: { text: string }[];
  isError?: boolean;
  _meta?: Record<string, unknown>;
};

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
    const advice = result?.content[1]?.text ?? '';
    expect(advice).toContain('"Habit b" (share id b) is no longer shared with you');
    expect(advice).toContain('(share id c) cannot be opened anymore');
    expect(advice).not.toContain('share id e');
    expect(advice).not.toMatch(/grant|stale key/i);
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

  it('says what to do next, with the link, when nothing is shared', async () => {
    const empty = fakeOverview({ listShares: () => [] });
    for (const shares of [[], undefined]) {
      const ctx = await setup(shares, empty.service);
      const { result } = await call(ctx.app, ctx.auth, 'habits_share_list');
      expect(result?.content).toEqual([
        {
          type: 'text',
          text: 'Nothing is shared with you yet. Add this assistant as a friend in the app, then share a habit. Setup: http://localhost:3000/friend',
        },
      ]);
      const entries = await call(ctx.app, ctx.auth, 'habits_share_get_entries', { habit: 'x' });
      expect(entries.result?.content[0]?.text).toContain('Nothing is shared with you yet.');
    }
  });

  it('still answers to the former name list_shares, which is not listed', async () => {
    const { service } = fakeOverview({ listShares: () => [item('a')] });
    const { app, auth } = await setup([entry('a')], service);
    const { result } = await call(app, auth, 'list_shares', { fields: ['shareId', 'serverHost'] });
    expect(result?.content[0]?.text).toBe('shareId\tserverHost\na\thabits.example.com');
  });

  it('has one list tool, with titles, annotations and instructions', async () => {
    const { service } = fakeOverview();
    const { app, auth } = await setup([], service);
    const rpc = async (method: string, params: object): Promise<string> => {
      const res = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Authorization', auth)
        .send({ jsonrpc: '2.0', id: 1, method, params })
        .expect(200);
      return (
        res.text
          .split('\n')
          .find((l) => l.startsWith('data:'))
          ?.slice(5) ?? res.text
      );
    };
    const { result } = JSON.parse(await rpc('tools/list', {})) as {
      result: {
        tools: { name: string; title?: string; annotations?: Record<string, boolean> }[];
      };
    };
    expect(
      result.tools.map((t) => [t.name, t.annotations?.['readOnlyHint'], t.title !== undefined]),
    ).toEqual([
      ['remove_share', false, true],
      ['delete_all_shares', false, true],
      ['habits_share_list', true, true],
      ['habits_share_get_entries', true, true],
    ]);
    expect(
      result.tools.filter((t) => t.annotations?.['destructiveHint'] === true).map((t) => t.name),
    ).toEqual(['remove_share', 'delete_all_shares']);
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'c', version: '1' },
    });
    expect(init).toContain('"instructions":"Improvemess Habits is a habit tracker app.');
    expect(init).toContain('http://localhost:3000/friend');
  });

  it('lists only what the vault holds for a manage-only token', async () => {
    const { service, listShares } = fakeOverview();
    const { app, auth } = await setup([entry('a', 'Run')], service, [SCOPE_MANAGE]);
    const { result } = await call(app, auth, 'habits_share_list');
    expect(result?.content[0]?.text).toBe(
      'shareId\tlabel\tsharedBy\tserverHost\taddedAt\na\tRun\t\thabits.example.com\t2026-01-01T00:00:00.000Z',
    );
    expect(listShares).not.toHaveBeenCalled();
  });

  it('requires the read or manage scope', async () => {
    const { service, listShares } = fakeOverview();
    const { app, auth } = await setup([entry('a')], service, []);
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

  it('returns a summary row and an entries table, passing label and range', async () => {
    const { service, getEntries } = fakeOverview({
      listShares: () => [item('a', { label: 'Run' })],
      getEntries: () => full,
    });
    const { app, auth } = await setup([entry('a', 'Run')], service);
    const { result } = await call(app, auth, 'habits_share_get_entries', {
      habit: 'Run',
      from: '2026-02-01',
    });
    expect(result?.content[0]?.text).toBe(
      'shareId\tlabel\tsharedBy\tstatus\trevision\tcurrentStatus\tlastCheckInDate\tcurrentStreakDays\tcompletionRateLast30Days\tname\ttype\tunit\ttarget\ttargetType\ttargetUpper\tfrequency\n' +
        'a\tRun\t\tactive\t7\tYES\t2026-02-01\t3\t0.5\t\t\t\t\t\t\t',
    );
    expect(result?.content[1]?.text).toBe(
      'date\tstate\tvalue\n2026-02-01\tYES\t\n2026-02-02\tSKIP\t2',
    );
    expect(getEntries).toHaveBeenCalledWith(
      [expect.objectContaining({ shareId: 'a' })],
      'a',
      undefined,
      { from: '2026-02-01', to: undefined },
    );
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
    const { result } = await call(app, auth, 'habits_share_get_entries', { habit: 'a' });
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain('Unknown shared habit.');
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
    expect(result?.content[0]?.text).toContain('could not be reached or opened');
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
    ['stale-key', 'stale-key', 'share it with this assistant again'],
    ['reader-expired', 'stale-key', 'share it with this assistant again'],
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
    // The merged list shows the friend from the lib's rows; here they only echo the configs.
    listShares.mockImplementation(((configs: { shareId: string; sharedBy?: string }[]) =>
      Promise.resolve(
        configs.map((c) => item(c.shareId, { sharedBy: c.sharedBy })),
      )) as unknown as () => void);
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

  it('names the friend in habits_share_list and remove_share', async () => {
    const { app, auth } = await withFriends();
    const list = await call(app, auth, 'habits_share_list');
    expect(list.raw).toContain('Anna');
    expect(list.raw).toContain('a friend without a name');
    expect(list.raw).not.toContain('friendshipId');
    const removed = await call(app, auth, 'remove_share', { share: 'a' });
    expect(removed.raw).toContain('Anna');
  });
});

describe('habits_share_get_entries by name and friend', () => {
  const server = 'https://habits.example.com';
  const key = Buffer.alloc(32, 7);
  const cipher = ShareCipherService.createInstance();
  const context = ShareContextService.createInstance();
  const HABITS: Record<string, { name: string; friend: string }> = {
    a: { name: 'Running', friend: 'fr-anna' },
    b: { name: 'Running', friend: 'fr-ben' },
    c: { name: 'Morning run', friend: 'fr-anna' },
    d: { name: 'Read\tpages', friend: 'fr-ben' },
  };

  /** A habits-server with really encrypted habits. */
  const fetchImpl = vi.fn<typeof fetch>((input) => {
    const shareId = new URL(String(input)).pathname.split('/').at(-1) ?? '';
    const meta = JSON.stringify({
      v: 1,
      name: HABITS[shareId]?.name,
      color: 1,
      freqNum: 1,
      freqDen: 1,
      type: 'NUMERICAL',
      unit: 'km',
      target: 5,
      targetType: 'AT_LEAST',
      historyStart: '2026-01-01',
    });
    const entries = ['2026-11-30', '2026-12-01', '2026-12-02'].map((date, i) => ({
      date,
      data: cipher.sealText(
        key,
        JSON.stringify({ v: 1, state: 'VALUE', value: i + 4 }),
        context.entryAad(shareId, date),
      ),
      updatedAt: 'x',
      deviceId: 'd',
    }));
    return Promise.resolve(
      Response.json({
        status: 'active',
        revision: 3,
        meta: cipher.sealText(key, meta, context.metadataAad(shareId)),
        entries,
      }),
    );
  });

  async function ask(args: object): Promise<{ result: ToolResult; text: string }> {
    const { app, auth, identity, store } = await setup(undefined, createHabitOverview(fetchImpl));
    await updateVault(store, identity.blobId, identity.blobKey, (doc) => ({
      ...doc,
      friends: ['Anna', 'Ben'].map((label) => ({
        friendId: `fr-${label.toLowerCase()}`,
        serverBaseUrl: server,
        fingerprint: '1'.repeat(60),
        x25519PublicKey: 'x',
        ed25519PublicKey: 'e',
        addedAt: '2026-01-01T00:00:00.000Z',
        label,
      })),
      shares: Object.entries(HABITS).map(([shareId, { friend }]) => ({
        ...entry(shareId),
        key: key.toString('base64url'),
        source: 'grant' as const,
        friendId: friend,
      })),
    }));
    const { result } = await call(app, auth, 'habits_share_get_entries', args);
    const answer = result ?? { content: [] };
    return { result: answer, text: answer.content.map((c) => c.text).join('\n\n') };
  }

  it('answers about one friend and period in one call, with unit and target', async () => {
    const { result, text } = await ask({
      habit: ' running ',
      friend: 'anna',
      from: '2026-12-01',
      to: '2026-12-07',
    });
    expect(result.isError).toBeUndefined();
    expect(text).toContain('a\ta\tAnna\tactive\t3\t');
    expect(text).toContain('Running\tNUMERICAL\tkm\t5\tAT_LEAST\t\t1 per 1 days');
    expect(result.content[1]?.text).toBe(
      'date\tstate\tvalue\n2026-12-01\tVALUE\t5\n2026-12-02\tVALUE\t6',
    );
  });

  it('carries the card data next to the text, without ids or secrets', async () => {
    const { result } = await ask({ habit: 'a', from: '2026-12-01', to: '2026-12-02' });
    const card = result._meta?.['habits/card'];
    expect(card).toMatchObject({ name: 'Running', friend: 'Anna', ended: false });
    // The weeks before the asked period stay on the card.
    expect(JSON.stringify(card)).toContain('"date":"2026-11-30","kind":"partial","value":"4"');
    expect(JSON.stringify(card)).not.toContain(key.toString('base64url'));
    expect(JSON.stringify(card)).not.toMatch(/"a"|fr-anna|habits\.example|1{60}/);
  });

  it('returns the candidates if several habits match', async () => {
    const same = await ask({ habit: 'Running' });
    expect(same.result.isError).toBeUndefined();
    expect(same.text).toContain('Several shared habits match.');
    expect(same.text).toContain('a\tRunning\tAnna\nb\tRunning\tBen');
    const partial = await ask({ habit: 'run', friend: 'Anna' });
    expect(partial.text).toContain('a\tRunning\tAnna\nc\tMorning run\tAnna');
  });

  it('finds part of a name and takes a share id as it is', async () => {
    expect((await ask({ habit: 'morning' })).text).toContain('\tMorning run\t');
    fetchImpl.mockClear();
    await ask({ habit: 'b' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('lists what there is if nothing matches, without breaking the table', async () => {
    const none = await ask({ habit: 'Swimming', friend: 'Ben' });
    expect(none.result.isError).toBe(true);
    expect(none.text).toContain('b\tRunning\tBen\nd\tRead pages\tBen');
    const stranger = await ask({ habit: 'Running', friend: 'Carla' });
    expect(stranger.result.isError).toBe(true);
    expect(stranger.text).toContain('Friends who share with you: Anna, Ben.');
  });

  it('explains an impossible period', async () => {
    const { result, text } = await ask({ habit: 'a', from: '2026-12-07', to: '2026-12-01' });
    expect(result.isError).toBe(true);
    expect(text).toContain('is after "to"');
  });
});

describe('habit card', () => {
  type App = Awaited<ReturnType<typeof setup>>['app'];
  const rpc = async (app: App, auth: string, method: string, params: object) => {
    const res = await request(app)
      .post('/mcp')
      .set('Authorization', auth)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method, params });
    const data = res.text.split('\n').find((line) => line.startsWith('data: '));
    return JSON.parse(data === undefined ? res.text : data.slice(6)) as {
      result: Record<string, unknown>;
    };
  };

  it('is announced by the entries tool and served as an MCP App', async () => {
    const { app, auth } = await setup([], fakeOverview({}).service);
    const listed = await rpc(app, auth, 'tools/list', {});
    const tools = listed.result['tools'] as { name: string; _meta?: object }[];
    expect(tools.find((t) => t.name === 'habits_share_get_entries')?._meta).toMatchObject({
      ui: { resourceUri: 'ui://habits/habit-card.html' },
    });
    const read = await rpc(app, auth, 'resources/read', { uri: 'ui://habits/habit-card.html' });
    expect(read.result['contents']).toMatchObject([
      { mimeType: 'text/html;profile=mcp-app', text: expect.stringContaining('ui/initialize') },
    ]);
  });
});
