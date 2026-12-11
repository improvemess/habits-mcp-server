import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../app.js';
import { MemoryVaultStore } from '../vault/memory-vault-store.js';
import { bearer, newVaultIdentity } from '../__tests__/auth.js';
import { completeFlow } from '../__tests__/oauth-flow.js';
import { issueRefreshToken } from '../oauth/tokens.js';
import { SCOPE_MANAGE, SCOPE_READ } from '../oauth/scopes.js';
import { requireMcpBlob, requireMcpScope } from './auth-context.js';
import type { RegisterTools } from './tools/index.js';

const registerProbeTools: RegisterTools = (server) => {
  server.registerTool('whoami', { description: 'probe', inputSchema: {} }, () => {
    requireMcpScope(SCOPE_READ);
    const { blobId, blobKey } = requireMcpBlob();
    return {
      content: [{ type: 'text', text: JSON.stringify({ blobId, keyLength: blobKey.length }) }],
    };
  });
  server.registerTool(
    'manage',
    { description: 'probe', inputSchema: { n: z.number().optional() } },
    () => {
      requireMcpScope(SCOPE_MANAGE);
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  );
};

const app = createApp({ vaultStore: new MemoryVaultStore(), registerTools: registerProbeTools });

function rpc(authorization: string | undefined, body: object): request.Test {
  const req = request(app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('Content-Type', 'application/json');
  return authorization === undefined
    ? req.send(body)
    : req.set('Authorization', authorization).send(body);
}

function callTool(authorization: string | undefined, name: string): request.Test {
  return rpc(authorization, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: {} },
  });
}

function parseSse(text: string): {
  result?: { content: { text: string }[]; isError?: boolean };
  error?: { message: string };
} {
  const line = text.split('\n').find((l) => l.startsWith('data:'));
  return JSON.parse(line?.slice(5) ?? text) as never;
}

describe('/mcp authentication', () => {
  it('answers 401 with a resource_metadata challenge when there is no token', async () => {
    const res = await callTool(undefined, 'whoami').expect(401);
    const header = res.headers['www-authenticate'] as string;
    expect(header).toMatch(/^Bearer /);
    expect(header).toContain(
      'resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it('rejects garbage, refresh and foreign-resource tokens', async () => {
    await callTool('Bearer garbage', 'whoami').expect(401);
    await callTool('Basic abc', 'whoami').expect(401);
    const refresh = await issueRefreshToken({
      ...newVaultIdentity(),
      clientId: 'c',
      scopes: [SCOPE_READ],
      resource: 'http://localhost:3000/mcp',
    });
    await callTool(`Bearer ${refresh}`, 'whoami').expect(401);
    const { issueAccessToken } = await import('../oauth/tokens.js');
    const foreign = await issueAccessToken({
      ...newVaultIdentity(),
      clientId: 'c',
      scopes: [SCOPE_READ],
      resource: 'https://other.example/mcp',
    });
    await callTool(`Bearer ${foreign}`, 'whoami').expect(401);
  });
});

describe('/mcp tool context', () => {
  it('gives tools the blob identity and scopes of the bearer token', async () => {
    const identity = newVaultIdentity();
    const res = await callTool(await bearer(identity), 'whoami').expect(200);
    expect(JSON.parse(parseSse(res.text).result?.content[0]?.text ?? '{}')).toEqual({
      blobId: identity.blobId,
      keyLength: 32,
    });
  });

  it('enforces scopes inside tools', async () => {
    const readOnly = await bearer(newVaultIdentity(), [SCOPE_READ]);
    const res = await callTool(readOnly, 'manage').expect(200);
    const body = parseSse(res.text);
    expect(body.result?.isError ?? body.error).toBeTruthy();
    expect(res.text).toContain('Missing scope: habits-share:manage');
  });

  it('works end to end with a token obtained through the OAuth flow', async () => {
    const { tokens } = await completeFlow(app);
    const res = await callTool(`Bearer ${tokens.access_token}`, 'whoami').expect(200);
    expect(res.text).toContain('blobId');
  });

  it('serves an empty tool set by default', async () => {
    const plain = createApp({ vaultStore: new MemoryVaultStore() });
    const res = await request(plain)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', await bearer())
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 't', version: '1' },
        },
      })
      .expect(200);
    expect(res.text).toContain('habits-mcp-server');
  });

  it('does not offer GET or DELETE (stateless)', async () => {
    await request(app)
      .get('/mcp')
      .set('Authorization', await bearer())
      .expect(405);
    await request(app)
      .delete('/mcp')
      .set('Authorization', await bearer())
      .expect(405);
  });
});
