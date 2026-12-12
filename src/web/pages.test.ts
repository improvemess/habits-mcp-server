import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { openConsent, pkcePair, registerClient, submitConsent } from '../__tests__/oauth-flow.js';
import { MemoryVaultStore } from '../vault/memory-vault-store.js';
import { de } from './i18n/de.js';
import { en } from './i18n/en.js';

const GERMAN = 'de-DE,de;q=0.9,en;q=0.8';

function app(): ReturnType<typeof createApp> {
  return createApp({ vaultStore: new MemoryVaultStore() });
}

/** The keys of a text catalog, nested ones included, with the placeholders of each text. */
function shape(value: unknown, path = ''): string[] {
  if (typeof value === 'string') {
    return [`${path}:${(value.match(/\{\w+\}/g) ?? []).sort().join()}`];
  }
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    shape(child, `${path}.${key}`),
  );
}

describe('web page languages', () => {
  it('has the same texts and placeholders in German as in English', () => {
    expect(shape(de)).toEqual(shape(en));
  });

  it('uses "password", never "connect code", in the UI', () => {
    expect(JSON.stringify([en, de])).not.toMatch(/connect code|Verbindungscode/i);
  });

  it.each([
    ['/friend', 'Dein KI-Assistent', 'Your AI assistant'],
    ['/docs/privacy', 'Datenschutz und Vertrauensmodell', 'Privacy and trust model'],
  ])('serves %s in German or English after Accept-Language', async (path, german, english) => {
    const inGerman = await request(app()).get(path).set('Accept-Language', GERMAN).expect(200);
    expect(inGerman.text).toContain('<html lang="de">');
    expect(inGerman.text).toContain(german);
    expect(inGerman.headers['vary']).toContain('Accept-Language');
    for (const header of ['en-US,en;q=0.9,de;q=0.8', 'fr', '']) {
      const res = await request(app()).get(path).set('Accept-Language', header).expect(200);
      expect(res.text).toContain('<html lang="en">');
      expect(res.text).toContain(english);
    }
  });

  it('keeps every page inside the CSP: nonced styles and scripts, nothing external', async () => {
    for (const path of ['/friend', '/docs/privacy']) {
      const res = await request(app()).get(path).expect(200);
      const nonce = /'nonce-([^']+)'/.exec(res.headers['content-security-policy'] as string)?.[1];
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.text).not.toMatch(/<(style|script)(?![^>]*nonce=)/);
      expect(res.text).not.toContain(' style="');
      expect(res.text).not.toMatch(/(src=|url\()["']?https?:/);
      expect(res.text).toContain(`<style nonce="${nonce ?? 'missing'}">`);
    }
  });

  it('answers the consent page and its errors in German', async () => {
    const server = app();
    const clientId = await registerClient(server);
    const page = await openConsent(server, clientId, pkcePair().challenge);
    const res = await submitConsent(server, page, { mode: 'existing', code: 'nope' })
      .set('Accept-Language', GERMAN)
      .expect(400);
    expect(res.text).toContain('Dieses Passwort hat nicht funktioniert.');
    const expired = await submitConsent(server, { ...page, request: '' }, {})
      .set('Accept-Language', GERMAN)
      .expect(400);
    expect(expired.text).toContain('Anfrage abgelaufen');
  });

  it('answers the web API in German', async () => {
    const res = await request(app())
      .post('/shares/api/login')
      .set('Accept-Language', GERMAN)
      .send({ code: 'nope' })
      .expect(401);
    expect((res.body as { message: string }).message).toBe(de.codeError);
    const unauthenticated = await request(app())
      .get('/shares/api/shares')
      .set('Accept-Language', GERMAN)
      .expect(401);
    expect((unauthenticated.body as { message: string }).message).toBe(de.api.unauthenticated);
  });
});
