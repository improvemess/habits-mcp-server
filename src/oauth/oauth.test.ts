import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type express from 'express';
import request from 'supertest';
import { createApp } from '../app.js';
import { generateConnectCode, parseConnectCode } from '../connect-code/connect-code.js';
import { deriveFromConnectCode } from '../vault/derive.js';
import { MemoryVaultStore } from '../vault/memory-vault-store.js';
import {
  REDIRECT_URI,
  codeFromRedirect,
  completeFlow,
  exchangeCode,
  openConsent,
  pkcePair,
  registerClient,
  submitConsent,
} from '../__tests__/oauth-flow.js';
import { verifyAccessTokenClaims } from './tokens.js';
import { openToken, sealToken } from './token-codec.js';
import { config } from '../config.js';

let app: express.Application;

beforeEach(() => {
  // A fresh app per test also gives every test fresh rate-limit counters.
  app = createApp({ vaultStore: new MemoryVaultStore() });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('metadata', () => {
  it('serves protected-resource and authorization-server metadata', async () => {
    const prm = await request(app).get('/.well-known/oauth-protected-resource/mcp').expect(200);
    expect(prm.body.resource).toBe('http://localhost:3000/mcp');
    expect(prm.body.authorization_servers).toEqual(['http://localhost:3000/']);
    expect(prm.body.scopes_supported).toEqual(['habits-share:read', 'habits-share:manage']);

    const as = await request(app).get('/.well-known/oauth-authorization-server').expect(200);
    expect(as.body.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.body.registration_endpoint).toBe('http://localhost:3000/register');
    expect(as.body.grant_types_supported).toContain('refresh_token');
  });
});

describe('dynamic client registration', () => {
  it('issues a stateless public client and applies rate limiting headers', async () => {
    const res = await request(app)
      .post('/register')
      .send({ redirect_uris: [REDIRECT_URI, 'http://127.0.0.1:8123/cb'], client_name: 'X' })
      .expect(201);
    expect(res.body.client_secret).toBeUndefined();
    expect(res.body.token_endpoint_auth_method).toBe('none');
    expect(res.headers['ratelimit-limit']).toBeDefined();
  });

  it.each([
    ['plain http', ['http://evil.example/cb']],
    ['custom scheme', ['myapp://cb']],
    ['fragment', ['https://client.example/cb#x']],
    ['userinfo', ['https://user:pw@client.example/cb']],
    ['too many', Array.from({ length: 6 }, (_, i) => `https://client.example/${i}`)],
    ['too long', [`https://client.example/${'a'.repeat(600)}`]],
  ])('rejects redirect URIs: %s', async (_name, uris) => {
    const res = await request(app).post('/register').send({ redirect_uris: uris }).expect(400);
    expect(res.body.error).toBe('invalid_client_metadata');
  });
});

describe('authorization request', () => {
  it('renders the consent page with strict security headers', async () => {
    const clientId = await registerClient(app);
    const page = await openConsent(app, clientId, pkcePair().challenge);
    const res = await request(app)
      .get('/authorize')
      .query({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: pkcePair().challenge,
        code_challenge_method: 'S256',
      })
      .expect(200);
    const csp = res.headers['content-security-policy'] as string;
    expect(csp).toMatch(/default-src 'none'/);
    expect(csp).toMatch(/style-src 'nonce-[A-Za-z0-9+/=]+'/);
    expect(csp).toMatch(/form-action 'self' https:\/\/client\.example/);
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(res.text).toContain(`<style nonce="${nonce}">`);
    // The copy button: one nonced script that may not talk to anything.
    expect(csp).toContain(`script-src 'nonce-${nonce}'`);
    expect(csp).not.toMatch(/connect-src/);
    expect(res.text).toContain(`<script nonce="${nonce}">`);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(String(res.headers['set-cookie'])).toMatch(/HttpOnly.*SameSite=Strict/);
    expect(page.html).toContain('can read the shared habits');
    expect(page.html).toContain('Keep it in your password manager');
    expect(page.html).toContain('href="/docs/privacy"');
  });

  it('links the privacy page to the full privacy statement and the user guide', async () => {
    const res = await request(app).get('/docs/privacy');
    expect(res.status).toBe(200);
    expect(res.text).toContain('docs/privacy.md');
    expect(res.text).toContain('docs/user-guide.md');
  });

  it('uses a fresh nonce per response', async () => {
    const clientId = await registerClient(app);
    const nonces = new Set<string | undefined>();
    for (let i = 0; i < 2; i++) {
      const res = await request(app).get('/authorize').query({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: pkcePair().challenge,
        code_challenge_method: 'S256',
      });
      nonces.add(/'nonce-([^']+)'/.exec(res.headers['content-security-policy'] as string)?.[1]);
    }
    expect(nonces.size).toBe(2);
  });

  it('rejects unknown clients and unregistered redirect URIs without rendering the page', async () => {
    const clientId = await registerClient(app);
    const base = {
      response_type: 'code',
      code_challenge: pkcePair().challenge,
      code_challenge_method: 'S256',
    };
    await request(app)
      .get('/authorize')
      .query({ ...base, client_id: 'garbage', redirect_uri: REDIRECT_URI })
      .expect(400);
    await request(app)
      .get('/authorize')
      .query({ ...base, client_id: clientId, redirect_uri: 'https://evil.example/cb' })
      .expect(400);
  });

  it('refuses the plain PKCE method', async () => {
    const clientId = await registerClient(app);
    const res = await request(app).get('/authorize').query({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: 'abc',
      code_challenge_method: 'plain',
    });
    expect(res.status).toBe(302);
    expect(new URL(res.headers['location'] as string).searchParams.get('error')).toBe(
      'invalid_request',
    );
  });

  it('refuses unknown scopes and foreign resources via redirect', async () => {
    const clientId = await registerClient(app);
    for (const extra of [{ scope: 'admin' }, { resource: 'https://other.example/mcp' }]) {
      const res = await request(app)
        .get('/authorize')
        .query({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT_URI,
          code_challenge: pkcePair().challenge,
          code_challenge_method: 'S256',
          ...extra,
        })
        .expect(302);
      expect(new URL(res.headers['location'] as string).searchParams.get('error')).toMatch(
        /invalid_scope|invalid_target/,
      );
    }
  });
});

describe('consent: create a new connect code', () => {
  it('issues a code bound to the derived vault identity and exchanges it with PKCE', async () => {
    const clientId = await registerClient(app);
    const { verifier, challenge } = pkcePair();
    const page = await openConsent(app, clientId, challenge);
    const res = await submitConsent(app, page, { mode: 'create', confirm: 'yes' }).expect(302);
    const location = new URL(res.headers['location'] as string);
    expect(location.origin + location.pathname).toBe(REDIRECT_URI);
    expect(location.searchParams.get('state')).toBe('xyz');
    expect(res.headers['location']).not.toContain(page.newCode);

    const token = await exchangeCode(
      app,
      clientId,
      codeFromRedirect(location.href),
      verifier,
    ).expect(200);
    expect(token.body.token_type).toBe('Bearer');
    expect(token.body.expires_in).toBe(3600);
    expect(token.body.scope).toBe('habits-share:read habits-share:manage');
    const claims = await verifyAccessTokenClaims(token.body.access_token);
    const bytes = parseConnectCode(page.newCode);
    expect(bytes).toBeDefined();
    const expected = deriveFromConnectCode(bytes ?? new Uint8Array());
    expect(claims.blobId).toBe(expected.blobId);
    expect(Buffer.from(claims.blobKey).equals(Buffer.from(expected.blobKey))).toBe(true);
  });

  it('requires the confirmation and keeps showing the same code', async () => {
    const clientId = await registerClient(app);
    const page = await openConsent(app, clientId, pkcePair().challenge);
    const res = await submitConsent(app, page, { mode: 'create' }).expect(400);
    expect(res.text).toContain('Please confirm');
    expect(res.text).toContain(page.newCode);
  });
});

describe('consent: use an existing connect code', () => {
  it('accepts a valid code (also with sloppy formatting) for an empty vault', async () => {
    const clientId = await registerClient(app);
    const code = generateConnectCode();
    const { verifier, challenge } = pkcePair();
    const page = await openConsent(app, clientId, challenge);
    const res = await submitConsent(app, page, {
      mode: 'existing',
      code: ` ${code.toLowerCase()} `,
    }).expect(302);
    const token = await exchangeCode(
      app,
      clientId,
      codeFromRedirect(res.headers['location'] as string),
      verifier,
    ).expect(200);
    const claims = await verifyAccessTokenClaims(token.body.access_token);
    expect(claims.blobId).toBe(
      deriveFromConnectCode(parseConnectCode(code) ?? new Uint8Array()).blobId,
    );
  });

  it('answers every unusable code with the identical generic error', async () => {
    const clientId = await registerClient(app);
    const page = await openConsent(app, clientId, pkcePair().challenge);
    const bodies: string[] = [];
    const valid = generateConnectCode();
    const typo = `${valid.slice(0, -1)}${valid.endsWith('A') ? 'B' : 'A'}`;
    for (const code of ['', 'nonsense', typo, 'x'.repeat(500)]) {
      const res = await submitConsent(app, page, { mode: 'existing', code }).expect(400);
      expect(res.text).not.toContain(code === '' ? '\u0000' : `value="${code}"`);
      bodies.push(
        res.text
          .replace(/nonce="[^"]+"/g, '')
          .replace(/ value="[^"]*"/g, '')
          .replace(/>[A-Z0-9-]+<\/code>/, '>'),
      );
    }
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).toContain('That password did not work. Check it and try again.');
  });

  it('denies on cancel', async () => {
    const clientId = await registerClient(app);
    const page = await openConsent(app, clientId, pkcePair().challenge);
    const res = await submitConsent(app, page, { mode: 'deny' }).expect(302);
    const url = new URL(res.headers['location'] as string);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('state')).toBe('xyz');
  });
});

describe('consent: CSRF and request integrity', () => {
  it('rejects a missing or mismatching CSRF cookie', async () => {
    const clientId = await registerClient(app);
    const page = await openConsent(app, clientId, pkcePair().challenge);
    const form = { mode: 'create', confirm: 'yes' };
    await request(app)
      .post('/authorize/consent')
      .type('form')
      .send({ request: page.request, ...form })
      .expect(403);
    await submitConsent(app, page, form, 'consent_csrf=wrong').expect(403);
    await submitConsent(app, page, form, 'other=1').expect(403);
  });

  it('rejects tampered, foreign and expired request tokens', async () => {
    const clientId = await registerClient(app);
    const page = await openConsent(app, clientId, pkcePair().challenge);
    const form = { mode: 'create', confirm: 'yes' };
    await submitConsent(app, { ...page, request: `${page.request}x` }, form).expect(400);
    await submitConsent(app, { ...page, request: '' }, form).expect(400);
    const foreign = await sealToken('access', { csrf: 'a'.repeat(20) }, 60);
    await submitConsent(app, { ...page, request: foreign }, form).expect(400);
    await submitConsent(app, page, { mode: 'bogus' }).expect(400);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 16 * 60 * 1000);
    await submitConsent(app, page, form).expect(400);
  });
});

describe('token endpoint', () => {
  async function authorize(): Promise<{ clientId: string; code: string; verifier: string }> {
    const clientId = await registerClient(app);
    const { verifier, challenge } = pkcePair();
    const page = await openConsent(app, clientId, challenge);
    const res = await submitConsent(app, page, { mode: 'create', confirm: 'yes' }).expect(302);
    return { clientId, code: codeFromRedirect(res.headers['location'] as string), verifier };
  }

  it('authorization codes are single use', async () => {
    const { clientId, code, verifier } = await authorize();
    await exchangeCode(app, clientId, code, verifier).expect(200);
    const again = await exchangeCode(app, clientId, code, verifier).expect(400);
    expect(again.body.error).toBe('invalid_grant');
  });

  it('a wrong PKCE verifier fails and burns the code', async () => {
    const { clientId, code, verifier } = await authorize();
    const bad = await exchangeCode(app, clientId, code, pkcePair().verifier).expect(400);
    expect(bad.body.error).toBe('invalid_grant');
    await exchangeCode(app, clientId, code, verifier).expect(400);
  });

  it('binds the code to the client and the redirect URI', async () => {
    const first = await authorize();
    const otherClient = await registerClient(app);
    await exchangeCode(app, otherClient, first.code, first.verifier).expect(400);
    await exchangeCode(app, first.clientId, first.code, first.verifier).expect(400);

    const second = await authorize();
    const res = await exchangeCode(app, second.clientId, second.code, second.verifier, {
      redirect_uri: 'https://client.example/other',
    }).expect(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('expires authorization codes after five minutes', async () => {
    const { clientId, code, verifier } = await authorize();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 6 * 60 * 1000);
    await exchangeCode(app, clientId, code, verifier).expect(400);
  });

  it('rejects an unknown code and a missing verifier', async () => {
    const clientId = await registerClient(app);
    await exchangeCode(app, clientId, 'nope', pkcePair().verifier).expect(400);
    await request(app)
      .post('/token')
      .type('form')
      .send({ grant_type: 'authorization_code', client_id: clientId, code: 'x' })
      .expect(400);
  });

  it('rejects a foreign resource', async () => {
    const { clientId, code, verifier } = await authorize();
    const res = await exchangeCode(app, clientId, code, verifier, {
      resource: 'https://other.example/mcp',
    }).expect(400);
    expect(res.body.error).toBe('invalid_target');
  });

  it('is rate limited', async () => {
    const res = await request(app).post('/token').type('form').send({ grant_type: 'x' });
    expect(res.headers['ratelimit-limit']).toBeDefined();
  });
});

describe('refresh tokens', () => {
  function refresh(
    clientId: string,
    token: string,
    extra: Record<string, string> = {},
  ): request.Test {
    return request(app)
      .post('/token')
      .type('form')
      .send({ grant_type: 'refresh_token', client_id: clientId, refresh_token: token, ...extra });
  }

  it('rotates: returns a new working pair that keeps the vault identity', async () => {
    const { tokens, clientId } = await completeFlow(app);
    const res = await refresh(clientId, tokens.refresh_token).expect(200);
    expect(res.body.refresh_token).not.toBe(tokens.refresh_token);
    expect(res.body.access_token).not.toBe(tokens.access_token);
    const before = await verifyAccessTokenClaims(tokens.access_token);
    const after = await verifyAccessTokenClaims(res.body.access_token);
    expect(after.blobId).toBe(before.blobId);
    await refresh(clientId, res.body.refresh_token).expect(200);
  });

  it('can narrow but not widen scopes', async () => {
    const { tokens, clientId } = await completeFlow(app);
    const narrow = await refresh(clientId, tokens.refresh_token, {
      scope: 'habits-share:read',
    }).expect(200);
    expect(narrow.body.scope).toBe('habits-share:read');
    const widen = await refresh(clientId, narrow.body.refresh_token, {
      scope: 'habits-share:manage',
    }).expect(400);
    expect(widen.body.error).toBe('invalid_scope');
  });

  it('rejects garbage, access tokens, other clients and expired tokens', async () => {
    const { tokens, clientId } = await completeFlow(app);
    expect((await refresh(clientId, 'garbage').expect(400)).body.error).toBe('invalid_grant');
    await refresh(clientId, tokens.access_token).expect(400);
    await refresh(await registerClient(app), tokens.refresh_token).expect(400);
    await refresh(clientId, tokens.refresh_token, { resource: 'https://other.example/mcp' }).expect(
      400,
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 24 * 60 * 60 * 1000);
    await refresh(clientId, tokens.refresh_token).expect(400);
  });
});

describe('connect code hygiene', () => {
  it('never logs the connect code or puts it into a URL', async () => {
    const written: string[] = [];
    const capture = (chunk: unknown): boolean => {
      written.push(String(chunk));
      return true;
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        written.push(args.map(String).join(' '));
      });
    }
    const existing = generateConnectCode();

    const clientId = await registerClient(app);
    const { verifier, challenge } = pkcePair();
    const created = await openConsent(app, clientId, challenge);
    const res = await submitConsent(app, created, { mode: 'create', confirm: 'yes' }).expect(302);
    const viaExisting = await openConsent(app, clientId, challenge);
    const res2 = await submitConsent(app, viaExisting, { mode: 'existing', code: existing }).expect(
      302,
    );
    await exchangeCode(
      app,
      clientId,
      codeFromRedirect(res.headers['location'] as string),
      verifier,
    );
    await submitConsent(app, created, { mode: 'existing', code: 'garbage-input' });

    const output = written.join('\n');
    expect(output).toContain('POST /authorize/consent');
    for (const secret of [existing, created.newCode, created.request, 'garbage-input']) {
      expect(output).not.toContain(secret);
    }
    expect(output).not.toContain('code_challenge');
    expect(String(res.headers['location'])).not.toContain(created.newCode);
    expect(String(res2.headers['location'])).not.toContain(existing);
  });
});

describe('consent page: password managers and the next step', () => {
  it('offers both passwords to a password manager and points to /friend', async () => {
    const clientId = await registerClient(app);
    const { html, newCode } = await openConsent(app, clientId, pkcePair().challenge);
    expect(html).toContain(`name="password" autocomplete="new-password" value="${newCode}"`);
    expect(html).toContain('autocomplete="current-password"');
    expect(html.match(/autocomplete="username"/g)).toHaveLength(2);
    expect(html).not.toContain('autocomplete="off"');
    expect(html).toContain('id="copy"');
    expect(html).toContain('http://localhost:3000/friend');
    expect(html).toContain('sent back to client.example');
    expect(html).not.toContain('habits-share:');
  });
});

describe('consent: web session', () => {
  async function submit(
    form: Record<string, string>,
    headers: Record<string, string> = {},
  ): Promise<{ res: request.Response; newCode: string }> {
    const clientId = await registerClient(app);
    const page = await openConsent(app, clientId, pkcePair().challenge);
    const res = await submitConsent(app, page, form).set(headers);
    return { res, newCode: page.newCode };
  }

  const setCookies = (res: request.Response): string[] =>
    (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];

  async function sharesStatus(res: request.Response): Promise<number> {
    const cookie = setCookies(res)[0]?.split(';')[0] ?? '';
    return (await request(app).get('/shares/api/shares').set('Cookie', cookie)).status;
  }

  it.each([['same-origin'], ['none']])('signs /friend in on allow (%s)', async (site) => {
    const { res } = await submit({ mode: 'create', confirm: 'yes' }, { 'Sec-Fetch-Site': site });
    expect(res.status).toBe(302);
    expect(setCookies(res)).toHaveLength(1);
    expect(setCookies(res)[0]).toMatch(
      /^shares_session=.+; Max-Age=900; Path=\/shares; .*HttpOnly; SameSite=Strict/,
    );
    expect(await sharesStatus(res)).toBe(200);
    expect(String(res.headers['location'])).not.toContain('session');
  });

  it('signs in to the vault of the entered password', async () => {
    const code = generateConnectCode();
    const { res } = await submit({ mode: 'existing', code });
    const cookie = setCookies(res)[0]?.split(';')[0] ?? '';
    const login = await request(app).post('/shares/api/login').send({ code }).expect(200);
    expect(login.body).toHaveProperty('csrf');
    await request(app).get('/shares/api/session').set('Cookie', cookie).expect(200);
    const claims = await openToken('session', cookie.split('=')[1] ?? '');
    expect(claims['blobId']).toBe(
      deriveFromConnectCode(parseConnectCode(code) ?? new Uint8Array()).blobId,
    );
  });

  it.each([
    ['cancel', { mode: 'deny' }],
    ['a wrong password', { mode: 'existing', code: 'nope' }],
    ['a missing confirmation', { mode: 'create' }],
  ])('starts no session on %s', async (_name, form) => {
    const { res } = await submit(form);
    expect(setCookies(res)).toEqual([]);
  });

  it.each([['same-site'], ['cross-site']])(
    'refuses a submit from another origin (%s), without session or code',
    async (site) => {
      const { res } = await submit(
        { mode: 'existing', code: generateConnectCode() },
        { 'Sec-Fetch-Site': site },
      );
      expect(res.status).toBe(403);
      expect(setCookies(res)).toEqual([]);
      expect(res.headers['location']).toBeUndefined();
    },
  );

  it('uses __Host- cookies over https, and accepts no unprefixed one', async () => {
    const { protocol } = config.publicBaseUrl;
    config.publicBaseUrl.protocol = 'https:';
    try {
      app = createApp({ vaultStore: new MemoryVaultStore() });
      const clientId = await registerClient(app);
      const { challenge } = pkcePair();
      const page = await openConsent(app, clientId, challenge);
      expect(page.cookie).toMatch(/^__Host-consent_csrf=/);
      const value = page.cookie.split('=')[1] ?? '';
      await submitConsent(app, page, { mode: 'deny' }, `consent_csrf=${value}`).expect(403);
      const res = await submitConsent(app, page, { mode: 'create', confirm: 'yes' }).expect(302);
      const session = setCookies(res)[0] ?? '';
      expect(session).toMatch(/^__Host-shares_session=.+; Path=\/; .*Secure; SameSite=Strict/);
      expect(session).not.toContain('Domain');
    } finally {
      config.publicBaseUrl.protocol = protocol;
    }
  });
});
