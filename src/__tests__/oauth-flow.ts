import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import type express from 'express';

export const REDIRECT_URI = 'https://client.example/callback';

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export async function registerClient(
  app: express.Application,
  redirectUris: string[] = [REDIRECT_URI],
): Promise<string> {
  const res = await request(app)
    .post('/register')
    .send({
      redirect_uris: redirectUris,
      client_name: 'Test Client',
      token_endpoint_auth_method: 'none',
    })
    .expect(201);
  return (res.body as { client_id: string }).client_id;
}

export interface ConsentPage {
  html: string;
  request: string;
  newCode: string;
  cookie: string;
}

/** Performs GET /authorize and scrapes the consent page. */
export async function openConsent(
  app: express.Application,
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
): Promise<ConsentPage> {
  const res = await request(app)
    .get('/authorize')
    .query({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      ...extra,
    })
    .expect(200);
  const html = res.text;
  const requestToken = /name="request" value="([^"]+)"/.exec(html)?.[1];
  const newCode = /<code class="code"[^>]*>([^<]+)<\/code>/.exec(html)?.[1];
  const setCookie = (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0];
  if (requestToken === undefined || newCode === undefined || setCookie === undefined) {
    throw new Error('consent page incomplete');
  }
  return { html, request: requestToken, newCode, cookie: setCookie.split(';')[0] ?? '' };
}

export function submitConsent(
  app: express.Application,
  page: ConsentPage,
  form: Record<string, string>,
  cookie: string = page.cookie,
): request.Test {
  return request(app)
    .post('/authorize/consent')
    .set('Cookie', cookie)
    .type('form')
    .send({ request: page.request, ...form });
}

export function codeFromRedirect(location: string): string {
  const code = new URL(location).searchParams.get('code');
  if (code === null) {
    throw new Error(`no code in ${location}`);
  }
  return code;
}

export function exchangeCode(
  app: express.Application,
  clientId: string,
  code: string,
  verifier: string,
  extra: Record<string, string> = {},
): request.Test {
  return request(app)
    .post('/token')
    .type('form')
    .send({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      ...extra,
    });
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
}

/** Runs the whole flow with "create new code"; returns tokens plus the connect code used. */
export async function completeFlow(
  app: express.Application,
  clientId?: string,
): Promise<{ tokens: Tokens; connectCode: string; clientId: string }> {
  const id = clientId ?? (await registerClient(app));
  const { verifier, challenge } = pkcePair();
  const page = await openConsent(app, id, challenge);
  const res = await submitConsent(app, page, { mode: 'create', confirm: 'yes' }).expect(302);
  const token = await exchangeCode(
    app,
    id,
    codeFromRedirect(res.headers['location'] as string),
    verifier,
  ).expect(200);
  return { tokens: token.body as Tokens, connectCode: page.newCode, clientId: id };
}
