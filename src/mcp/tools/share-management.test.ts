import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../../app.js';
import { bearer, newVaultIdentity } from '../../__tests__/auth.js';
import { SCOPE_MANAGE, SCOPE_READ } from '../../oauth/scopes.js';
import { MemoryVaultStore } from '../../vault/memory-vault-store.js';
import { updateShares } from '../../vault/update-shares.js';
import type { ShareEntry } from '../../vault/share-entry.js';

const SECRET_KEY = 'SECRETKEYSECRETKEYSECRETKEY';

function setup(): { app: ReturnType<typeof createApp>; store: MemoryVaultStore } {
  const store = new MemoryVaultStore();
  return { app: createApp({ vaultStore: store }), store };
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

async function listTools(app: ReturnType<typeof createApp>): Promise<string> {
  const res = await request(app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('Authorization', await bearer())
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    .expect(200);
  return res.text;
}

describe('adding shares', () => {
  it('offers no tool that takes an invite link and points to the friends link', async () => {
    const { app } = setup();
    const tools = await listTools(app);
    expect(tools).not.toContain('add_share');
    expect(tools).not.toContain('inviteUrl');
    expect(tools).not.toContain('/shares/add');
    expect(tools).toContain('http://localhost:3000/friend');
  });
});

describe('remove_share and habits_share_list', () => {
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
    const out = await call(app, await bearer(id, [SCOPE_READ]), 'habits_share_list', {
      fields: ['shareId', 'label', 'serverHost', 'key', 'readerToken'],
    });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('other.example.com');
    expect(out.text).toContain('Anna');
    // Asking for them as columns gives empty cells.
    expect(out.text).toContain('a\tAnna\tother.example.com\t\t\n');
  });

  it('lists with manage scope only, and rejects a token with neither', async () => {
    const { app, id } = await seeded();
    expect(
      (await call(app, await bearer(id, [SCOPE_MANAGE]), 'habits_share_list', {})).isError,
    ).toBe(false);
    const none = await call(app, await bearer(id, []), 'habits_share_list', {});
    expect(none.text).toContain('Missing scope');
  });

  it('lists an empty vault', async () => {
    const { app } = setup();
    const out = await call(app, await bearer(), 'habits_share_list', {});
    expect(out.text).toContain('Nothing is shared with you yet.');
    expect(out.text).toContain('http://localhost:3000/friend');
  });

  it('removes by id and by label', async () => {
    const { app, auth } = await seeded();
    expect((await call(app, auth, 'remove_share', { share: 'a' })).text).toContain('Share removed');
    const out = await call(app, auth, 'habits_share_list', {});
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
    const out = await call(app, auth, 'remove_share', { share: 'a' });
    expect(out.isError).toBe(true);
    expect(out.text).toBe('Unexpected error.');
    expect(id).toBeDefined();
  });
});
