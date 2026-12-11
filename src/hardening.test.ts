import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { type HabitOverviewService, type ShareSyncService } from '@improvemess/lib-habits-share';
import { createApp } from './app.js';
import { bearer, newVaultIdentity } from './__tests__/auth.js';
import { generateConnectCode, parseConnectCode } from './connect-code/connect-code.js';
import { SCOPE_MANAGE, SCOPE_READ } from './oauth/scopes.js';
import { AddShareRateLimiter } from './shares/add-share-rate-limit.js';
import { deriveFromConnectCode } from './vault/derive.js';
import { MemoryVaultStore } from './vault/memory-vault-store.js';
import { sealShares } from './vault/seal.js';
import type { ShareEntry } from './vault/share-entry.js';
import { updateShares } from './vault/update-shares.js';

const INVITE = (n: number): string => `https://habits.example.com/invite/CODE${n}#k=KEY${n}&v=1`;

function entry(shareId: string): ShareEntry {
  return {
    shareId,
    serverBaseUrl: 'https://other.example.com',
    readerToken: 't',
    key: 'k',
    addedAt: '2026-01-01T00:00:00.000Z',
    source: 'invite',
  };
}

function setup(options: Partial<Parameters<typeof createApp>[0]> = {}): {
  app: ReturnType<typeof createApp>;
  store: MemoryVaultStore;
  redeem: ReturnType<typeof vi.fn>;
} {
  const store = new MemoryVaultStore();
  let n = 0;
  const redeem = vi.fn().mockImplementation(() => {
    n++;
    return Promise.resolve({ shareId: `share-${n}`, readerToken: `tok-${n}` });
  });
  const app = createApp({
    vaultStore: store,
    syncService: { redeemInviteOrFail: redeem } as unknown as ShareSyncService,
    shareHostOptions: { resolver: () => Promise.resolve(['93.184.216.34']) },
    habitOverview: {
      listShares: vi.fn().mockResolvedValue([]),
      getEntries: vi.fn().mockResolvedValue(undefined),
    } as unknown as HabitOverviewService,
    ...options,
  });
  return { app, store, redeem };
}

async function tool(
  app: ReturnType<typeof createApp>,
  authorization: string,
  name: string,
  args: object,
): Promise<{ text: string; isError: boolean }> {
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
    isError: body.result?.isError === true || body.error !== undefined,
  };
}

async function login(
  app: ReturnType<typeof createApp>,
): Promise<{ cookie: string; csrf: string; blob: { blobId: string; blobKey: Uint8Array } }> {
  const code = generateConnectCode();
  const res = await request(app).post('/shares/api/login').send({ code }).expect(200);
  const cookie = ((res.headers['set-cookie'] as unknown as string[])[0] ?? '').split(';')[0] ?? '';
  const blob = deriveFromConnectCode(parseConnectCode(code) ?? new Uint8Array());
  return { cookie, csrf: (res.body as { csrf: string }).csrf, blob };
}

describe('add_share rate limit', () => {
  it('limits the MCP tool per vault and leaves other vaults alone', async () => {
    const { app, redeem } = setup({ addShareLimiter: new AddShareRateLimiter({ max: 2 }) });
    const a = await bearer(newVaultIdentity());
    expect((await tool(app, a, 'add_share', { inviteUrl: INVITE(1) })).isError).toBe(false);
    expect((await tool(app, a, 'add_share', { inviteUrl: INVITE(2) })).isError).toBe(false);
    const limited = await tool(app, a, 'add_share', { inviteUrl: INVITE(3) });
    expect(limited.isError).toBe(true);
    expect(limited.text).toContain('Too many attempts');
    expect(redeem).toHaveBeenCalledTimes(2);
    expect((await tool(app, await bearer(), 'add_share', { inviteUrl: INVITE(4) })).isError).toBe(
      false,
    );
  });

  it('limits the web API with 429 and shares the budget with the tool', async () => {
    const { app, redeem } = setup({ addShareLimiter: new AddShareRateLimiter({ max: 1 }) });
    const s = await login(app);
    const token = await bearer(s.blob);
    expect((await tool(app, token, 'add_share', { inviteUrl: INVITE(1) })).isError).toBe(false);
    const res = await request(app)
      .post('/shares/api/shares')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({ inviteUrl: INVITE(2) })
      .expect(429);
    expect((res.body as { error: string }).error).toBe('rate_limited');
    expect(redeem).toHaveBeenCalledTimes(1);
  });

  it('does not count links that do not even parse', async () => {
    const { app } = setup({ addShareLimiter: new AddShareRateLimiter({ max: 1 }) });
    const auth = await bearer();
    for (let i = 0; i < 3; i++) {
      expect((await tool(app, auth, 'add_share', { inviteUrl: 'nope' })).text).toContain(
        'not valid',
      );
    }
    expect((await tool(app, auth, 'add_share', { inviteUrl: INVITE(1) })).isError).toBe(false);
  });
});

describe('configurable vault limits', () => {
  it('enforces maxShares from the app options in tool and web API', async () => {
    const { app, store, redeem } = setup({ limits: { maxShares: 2 } });
    const id = newVaultIdentity();
    await updateShares(store, id.blobId, id.blobKey, () => [entry('a'), entry('b')]);
    const out = await tool(app, await bearer(id), 'add_share', { inviteUrl: INVITE(1) });
    expect(out.text).toContain('At most 2');
    const s = await login(app);
    await updateShares(store, s.blob.blobId, s.blob.blobKey, () => [entry('a'), entry('b')]);
    const res = await request(app)
      .post('/shares/api/shares')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({ inviteUrl: INVITE(2) })
      .expect(422);
    expect((res.body as { message: string }).message).toContain('at most 2');
    expect(redeem).not.toHaveBeenCalled();
  });

  it('enforces maxBytes and still lets the read tools open a vault above the old default', async () => {
    const { app, store } = setup({ limits: { maxBytes: 200_000 } });
    const id = newVaultIdentity();
    const big = Array.from({ length: 40 }, (_, i) => ({
      ...entry(`s${i}`),
      label: 'x'.repeat(1500),
    }));
    await store.put(id.blobId, sealShares(big, id.blobKey, id.blobId, { maxBytes: 200_000 }));
    const out = await tool(app, await bearer(id), 'list_shares', {});
    expect(out.isError).toBe(false);
    expect(out.text).toContain('s39');
    const read = await tool(app, await bearer(id), 'habits_share_list', {});
    expect(read.text).not.toContain('could not be decrypted');
  });

  it('refuses to grow a vault past maxBytes before redeeming', async () => {
    const { app, redeem } = setup({ limits: { maxBytes: 100 } });
    const out = await tool(app, await bearer(), 'add_share', { inviteUrl: INVITE(1) });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('full');
    expect(redeem).not.toHaveBeenCalled();
  });

  it('answers 422 in the web API and does not redeem when the vault is full', async () => {
    const { app, redeem } = setup({ limits: { maxBytes: 100 } });
    const s = await login(app);
    const res = await request(app)
      .post('/shares/api/shares')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({ inviteUrl: INVITE(1) })
      .expect(422);
    expect((res.body as { error: string }).error).toBe('vault_full');
    expect(redeem).not.toHaveBeenCalled();
  });
});

describe('use keeps a vault alive (touch)', () => {
  it('touches on list_shares, habits_share_list and the web list, not on unknown vaults', async () => {
    const { app, store } = setup();
    const id = newVaultIdentity();
    await updateShares(store, id.blobId, id.blobKey, () => [entry('a')]);
    const touch = vi.spyOn(store, 'touch');
    await tool(app, await bearer(id), 'list_shares', {});
    expect(touch).toHaveBeenCalledTimes(1);
    await tool(app, await bearer(id), 'habits_share_list', {});
    expect(touch).toHaveBeenCalledTimes(2);
    await tool(app, await bearer(), 'list_shares', {});
    expect(touch).toHaveBeenCalledTimes(2);
    const s = await login(app);
    await updateShares(store, s.blob.blobId, s.blob.blobKey, () => [entry('a')]);
    touch.mockClear();
    await request(app).get('/shares/api/shares').set('Cookie', s.cookie).expect(200);
    expect(touch).toHaveBeenCalledTimes(1);
  });
});

describe('delete_all_shares', () => {
  async function seeded(): Promise<{
    app: ReturnType<typeof createApp>;
    store: MemoryVaultStore;
    id: ReturnType<typeof newVaultIdentity>;
  }> {
    const { app, store } = setup();
    const id = newVaultIdentity();
    await updateShares(store, id.blobId, id.blobKey, () => [entry('a')]);
    return { app, store, id };
  }

  it('deletes the vault with confirm=true; the token then sees an empty list', async () => {
    const { app, store, id } = await seeded();
    const auth = await bearer(id);
    const out = await tool(app, auth, 'delete_all_shares', { confirm: true });
    expect(out.isError).toBe(false);
    expect(await store.get(id.blobId)).toBeUndefined();
    expect((await tool(app, auth, 'list_shares', {})).text).toBe('No shares yet.');
  });

  it('does nothing without confirm=true', async () => {
    const { app, store, id } = await seeded();
    const auth = await bearer(id);
    const out = await tool(app, auth, 'delete_all_shares', { confirm: false });
    expect(out.text).toContain('Nothing was deleted');
    expect((await tool(app, auth, 'delete_all_shares', {})).isError).toBe(true);
    expect(await store.get(id.blobId)).toBeDefined();
  });

  it('requires the manage scope', async () => {
    const { app, store, id } = await seeded();
    const out = await tool(app, await bearer(id, [SCOPE_READ]), 'delete_all_shares', {
      confirm: true,
    });
    expect(out.isError).toBe(true);
    expect(out.text).toContain(SCOPE_MANAGE);
    expect(await store.get(id.blobId)).toBeDefined();
  });
});

describe('DELETE /shares/api/blob', () => {
  async function seededSession(): Promise<
    Awaited<ReturnType<typeof setupSession>> & { store: MemoryVaultStore }
  > {
    return setupSession();
  }
  async function setupSession(): Promise<{
    app: ReturnType<typeof createApp>;
    store: MemoryVaultStore;
    s: Awaited<ReturnType<typeof login>>;
  }> {
    const { app, store } = setup();
    const s = await login(app);
    await updateShares(store, s.blob.blobId, s.blob.blobKey, () => [entry('a')]);
    return { app, store, s };
  }

  it('deletes the vault, ends the session and leaves old tokens with an empty list', async () => {
    const { app, store, s } = await seededSession();
    const res = await request(app)
      .delete('/shares/api/blob')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({ confirm: true })
      .expect(200);
    expect(res.body).toEqual({ deleted: true });
    expect(String(res.headers['set-cookie'])).toContain('1970');
    expect(await store.get(s.blob.blobId)).toBeUndefined();
    expect((await tool(app, await bearer(s.blob), 'list_shares', {})).text).toBe('No shares yet.');
  });

  it('needs a session, a CSRF token, JSON and an explicit confirmation', async () => {
    const { app, store, s } = await seededSession();
    await request(app).delete('/shares/api/blob').send({ confirm: true }).expect(401);
    await request(app)
      .delete('/shares/api/blob')
      .set('Cookie', s.cookie)
      .send({ confirm: true })
      .expect(403);
    await request(app)
      .delete('/shares/api/blob')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .type('form')
      .send('confirm=true')
      .expect(415);
    await request(app)
      .delete('/shares/api/blob')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({ confirm: 'yes' })
      .expect(400);
    expect(await store.get(s.blob.blobId)).toBeDefined();
  });

  it('answers 500 generically when the store fails', async () => {
    const { app, store, s } = await seededSession();
    vi.spyOn(store, 'delete').mockRejectedValue(new Error('disk'));
    await request(app)
      .delete('/shares/api/blob')
      .set('Cookie', s.cookie)
      .set('X-CSRF-Token', s.csrf)
      .send({ confirm: true })
      .expect(500);
  });

  it('shows a clear warning and a confirmation step on the page', async () => {
    const { app } = setup();
    const res = await request(app).get('/shares/add').expect(200);
    expect(res.text).toContain('this cannot be undone');
    expect(res.text).toContain('id="delete-ack"');
    expect(res.text).toContain('id="delete-button" type="submit" disabled');
    expect(res.text).toContain("api('DELETE', '/shares/api/blob'");
  });
});
