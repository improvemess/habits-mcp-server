import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertSafeShareHost, createSafeFetch, type HostResolver } from './safe-fetch.js';
import { UnsafeShareHostError } from './unsafe-share-host-error.js';

const PUBLIC_IP = '93.184.216.34';

function resolverFor(map: Record<string, string[]>): HostResolver {
  return vi.fn((host: string) => {
    const result = map[host];
    return result === undefined ? Promise.reject(new Error('ENOTFOUND')) : Promise.resolve(result);
  });
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof UnsafeShareHostError) {
      return error.reason;
    }
    throw error;
  }
  throw new Error('expected rejection');
}

describe('assertSafeShareHost', () => {
  const resolver = resolverFor({
    'habits.example': [PUBLIC_IP],
    'internal.example': ['10.0.0.5'],
    'mixed.example': [PUBLIC_IP, '192.168.0.1'],
    'v6.example': ['2606:4700:4700::1111'],
    'v6-private.example': ['fd00::1'],
    'mapped.example': ['::ffff:127.0.0.1'],
    'empty.example': [],
  });

  it('accepts a public https host and returns the pinned address without fragment', async () => {
    const result = await assertSafeShareHost('https://habits.example/base#k=SECRETKEY', {
      resolver,
    });
    expect(result.address).toBe(PUBLIC_IP);
    expect(result.family).toBe(4);
    expect(result.url.hash).toBe('');
  });

  it('accepts IPv6 results', async () => {
    const result = await assertSafeShareHost('https://v6.example', { resolver });
    expect(result.family).toBe(6);
  });

  it('allows non-default ports', async () => {
    const result = await assertSafeShareHost('https://habits.example:8443/x', { resolver });
    expect(result.url.port).toBe('8443');
  });

  it('accepts public IP literals without resolving', async () => {
    const spy = vi.fn(() => Promise.resolve([]));
    await assertSafeShareHost('https://1.1.1.1/', { resolver: spy });
    await assertSafeShareHost('https://[2606:4700:4700::1111]/', { resolver: spy });
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    ['http://habits.example/', 'insecure-scheme'],
    ['ftp://habits.example/', 'insecure-scheme'],
    ['file:///etc/passwd', 'insecure-scheme'],
    ['not a url', 'invalid-url'],
    ['', 'invalid-url'],
    ['https://user:pw@habits.example/', 'credentials-in-url'],
    ['https://user@habits.example/', 'credentials-in-url'],
    ['https://localhost/', 'private-address'],
    ['https://foo.localhost/', 'private-address'],
    ['https://internal.example/', 'private-address'],
    ['https://mixed.example/', 'private-address'],
    ['https://v6-private.example/', 'private-address'],
    ['https://mapped.example/', 'private-address'],
    ['https://empty.example/', 'unresolvable'],
    ['https://nxdomain.example/', 'unresolvable'],
    ['https://127.0.0.1/', 'private-address'],
    ['https://169.254.169.254/latest/meta-data/', 'private-address'],
    ['https://10.1.2.3:8443/', 'private-address'],
    ['https://100.64.0.1/', 'private-address'],
    ['https://2130706433/', 'private-address'],
    ['https://0x7f.1/', 'private-address'],
    ['https://0177.0.0.1/', 'private-address'],
    ['https://[::1]/', 'private-address'],
    ['https://[fd00::1]/', 'private-address'],
    ['https://[fe80::1]/', 'private-address'],
    ['https://[::ffff:169.254.169.254]/', 'private-address'],
    ['https://[ff02::1]/', 'private-address'],
  ])('rejects %s (%s)', async (url, reason) => {
    expect(await reasonOf(assertSafeShareHost(url, { resolver }))).toBe(reason);
  });

  it('allows http only with allowInsecureHttp', async () => {
    const ok = await assertSafeShareHost('http://habits.example/', {
      resolver,
      allowInsecureHttp: true,
    });
    expect(ok.url.protocol).toBe('http:');
    expect(
      await reasonOf(
        assertSafeShareHost('ftp://habits.example/', { resolver, allowInsecureHttp: true }),
      ),
    ).toBe('insecure-scheme');
  });

  it('still rejects private addresses over http', async () => {
    expect(
      await reasonOf(
        assertSafeShareHost('http://internal.example/', { resolver, allowInsecureHttp: true }),
      ),
    ).toBe('private-address');
  });

  describe('allow-list', () => {
    it('accepts hosts on the list and wildcard matches', async () => {
      await assertSafeShareHost('https://habits.example/', {
        resolver,
        allowedHosts: ['habits.example'],
      });
      await assertSafeShareHost('https://habits.example/', {
        resolver,
        allowedHosts: ['*.example'],
      });
    });

    it('rejects hosts that are not on the list without resolving them', async () => {
      const spy = vi.fn(resolver);
      expect(
        await reasonOf(
          assertSafeShareHost('https://habits.example/', {
            resolver: spy,
            allowedHosts: ['other.example'],
          }),
        ),
      ).toBe('host-not-allowed');
      expect(spy).not.toHaveBeenCalled();
    });

    it('does not let the allow-list override the private range check', async () => {
      expect(
        await reasonOf(
          assertSafeShareHost('https://internal.example/', {
            resolver,
            allowedHosts: ['internal.example'],
          }),
        ),
      ).toBe('private-address');
    });
  });

  it('never puts path, query or fragment into error messages', async () => {
    for (const url of [
      'http://habits.example/invite?token=QUERYSECRET#k=FRAGSECRET',
      'https://u:PASSWORD@habits.example/p#k=FRAGSECRET',
      'https://127.0.0.1/p?x=QUERYSECRET#k=FRAGSECRET',
      'https://internal.example/p?x=QUERYSECRET#k=FRAGSECRET',
    ]) {
      const message = await assertSafeShareHost(url, { resolver }).then(
        () => '',
        (error: Error) => error.message,
      );
      expect(message).not.toMatch(/SECRET|PASSWORD|token|invite/);
    }
  });

  it('error carries a typed reason and name', () => {
    const error = new UnsafeShareHostError('timeout');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('UnsafeShareHostError');
    expect(error.message).toBe('Share host rejected: timeout');
  });
});

describe('createSafeFetch', () => {
  interface Seen {
    method: string | undefined;
    url: string | undefined;
    headers: IncomingHttpHeaders;
    body: string;
  }
  let server: http.Server;
  let port: number;
  const seen: Seen[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString(),
        });
        const url = (req.url ?? '').split('?')[0];
        if (url === '/ok') {
          res.setHeader('set-cookie', ['a=1', 'b=2']);
          res.end('hello');
        } else if (url === '/redirect-ok') {
          res.writeHead(302, { location: '/ok' }).end();
        } else if (url === '/redirect-post-307') {
          res.writeHead(307, { location: '/ok' }).end();
        } else if (url === '/redirect-post-303') {
          res.writeHead(303, { location: '/ok' }).end();
        } else if (url === '/redirect-loop') {
          res.writeHead(302, { location: '/redirect-loop' }).end();
        } else if (url === '/redirect-private') {
          res.writeHead(302, { location: 'http://internal.example/secret' }).end();
        } else if (url === '/redirect-metadata') {
          res.writeHead(302, { location: 'http://169.254.169.254/latest' }).end();
        } else if (url === '/redirect-https-downgrade') {
          res.writeHead(302, { location: 'ftp://habits.example/x' }).end();
        } else if (url === '/redirect-rebind') {
          res.writeHead(302, { location: 'http://rebind.example/ok' }).end();
        } else if (url === '/redirect-cross-origin') {
          res.writeHead(302, { location: `http://other.example:${port}/ok` }).end();
        } else if (url === '/redirect-bad') {
          res.writeHead(302, { location: 'http://[bad' }).end();
        } else if (url === '/big') {
          res.end(Buffer.alloc(2000, 1));
        } else if (url === '/big-chunked') {
          res.write(Buffer.alloc(600, 1));
          setTimeout(() => res.end(Buffer.alloc(600, 1)), 20);
        } else if (url === '/empty') {
          res.writeHead(204).end();
        } else if (url === '/slow') {
          // never answers
        } else if (url === '/slow-body') {
          res.write('start');
        } else {
          res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makeFetch(extra: Parameters<typeof createSafeFetch>[0] = {}): typeof fetch {
    return createSafeFetch({
      allowInsecureHttp: true,
      allowAddresses: ['127.0.0.1'],
      resolver: resolverFor({
        'share.example': ['127.0.0.1'],
        'other.example': ['127.0.0.1'],
        'internal.example': ['10.0.0.5'],
        'rebind.example': ['127.0.0.1', '10.0.0.5'],
      }),
      ...extra,
    });
  }

  const base = (): string => `http://share.example:${port}`;

  it('performs a pinned request with the original Host header and returns a Response', async () => {
    seen.length = 0;
    const res = await makeFetch()(`${base()}/ok?x=1`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hello');
    expect(res.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(seen[0]?.headers.host).toBe(`share.example:${port}`);
    expect(seen[0]?.url).toBe('/ok?x=1');
  });

  it('resolves exactly once per hop, so a later private answer cannot hijack the connection', async () => {
    const answers = [['127.0.0.1'], ['10.0.0.5'], ['10.0.0.5']];
    const resolver = vi.fn(() => Promise.resolve(answers.shift() ?? ['10.0.0.5']));
    const res = await makeFetch({ resolver })(`${base()}/ok`);
    expect(await res.text()).toBe('hello');
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  it('sends method, headers and body, and accepts URL and Request inputs', async () => {
    seen.length = 0;
    const f = makeFetch();
    await f(new URL(`${base()}/ok`), {
      method: 'post',
      headers: { 'x-test': 'yes', host: 'evil.example' },
      body: 'payload',
    });
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.body).toBe('payload');
    expect(seen[0]?.headers['x-test']).toBe('yes');
    expect(seen[0]?.headers.host).toBe(`share.example:${port}`);

    await f(new Request(`${base()}/ok`, { method: 'PUT', body: 'req-body' }));
    expect(seen[1]?.method).toBe('PUT');
    expect(seen[1]?.body).toBe('req-body');

    await f(`${base()}/ok`, { method: 'POST', body: new URLSearchParams({ a: 'b' }) });
    expect(seen[2]?.body).toBe('a=b');
    expect(seen[2]?.headers['content-type']).toContain('x-www-form-urlencoded');

    await f(`${base()}/ok`, { method: 'POST', body: new Uint8Array([104, 105]) });
    expect(seen[3]?.body).toBe('hi');
    await f(`${base()}/ok`, { method: 'POST', body: new TextEncoder().encode('ab').buffer });
    expect(seen[4]?.body).toBe('ab');
  });

  it('rejects unsupported body types', async () => {
    expect(
      await reasonOf(makeFetch()(`${base()}/ok`, { method: 'POST', body: new Blob(['x']) })),
    ).toBe('unsupported-body');
  });

  it('handles empty-body statuses and HEAD', async () => {
    const f = makeFetch();
    expect((await f(`${base()}/empty`)).status).toBe(204);
    const head = await f(`${base()}/ok`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  describe('redirects', () => {
    it('follows a same-host redirect', async () => {
      const res = await makeFetch()(`${base()}/redirect-ok`);
      expect(await res.text()).toBe('hello');
    });

    it('keeps method and body on 307 and switches to GET on 303', async () => {
      seen.length = 0;
      const f = makeFetch();
      await f(`${base()}/redirect-post-307`, {
        method: 'POST',
        body: 'data',
        headers: { 'content-type': 'text/plain' },
      });
      expect(seen[1]?.method).toBe('POST');
      expect(seen[1]?.body).toBe('data');
      await f(`${base()}/redirect-post-303`, {
        method: 'POST',
        body: 'data',
        headers: { 'content-type': 'text/plain' },
      });
      expect(seen[3]?.method).toBe('GET');
      expect(seen[3]?.body).toBe('');
      expect(seen[3]?.headers['content-type']).toBeUndefined();
    });

    it('drops credentials when the redirect leaves the origin', async () => {
      seen.length = 0;
      await makeFetch()(`${base()}/redirect-cross-origin`, {
        headers: { authorization: 'Bearer secret', cookie: 'a=b', 'x-keep': '1' },
      });
      expect(seen[0]?.headers.authorization).toBe('Bearer secret');
      expect(seen[1]?.headers.authorization).toBeUndefined();
      expect(seen[1]?.headers.cookie).toBeUndefined();
      expect(seen[1]?.headers['x-keep']).toBe('1');
    });

    it('rejects redirects to hosts resolving to private addresses', async () => {
      expect(await reasonOf(makeFetch()(`${base()}/redirect-private`))).toBe('private-address');
    });

    it('rejects redirects to the metadata IP', async () => {
      expect(await reasonOf(makeFetch()(`${base()}/redirect-metadata`))).toBe('private-address');
    });

    it('rejects redirects to a host with a mixed (rebinding) answer', async () => {
      expect(await reasonOf(makeFetch()(`${base()}/redirect-rebind`))).toBe('private-address');
    });

    it('rejects redirects to other schemes', async () => {
      expect(await reasonOf(makeFetch()(`${base()}/redirect-https-downgrade`))).toBe(
        'insecure-scheme',
      );
    });

    it('rejects redirects to http when http is not allowed', async () => {
      const resolver = resolverFor({ 'share.example': ['127.0.0.1'] });
      // First hop goes through the real server only because http is allowed there; emulate the
      // downgrade check through a validation of the redirect target itself.
      expect(
        await reasonOf(
          assertSafeShareHost('http://share.example/x', {
            resolver,
            allowAddresses: ['127.0.0.1'],
          }),
        ),
      ).toBe('insecure-scheme');
    });

    it('rejects redirect to a host outside the allow-list', async () => {
      expect(
        await reasonOf(
          makeFetch({ allowedHosts: ['share.example'] })(`${base()}/redirect-cross-origin`),
        ),
      ).toBe('host-not-allowed');
    });

    it('stops after the maximum number of redirects', async () => {
      expect(await reasonOf(makeFetch()(`${base()}/redirect-loop`))).toBe('too-many-redirects');
      expect(await reasonOf(makeFetch({ maxRedirects: 0 })(`${base()}/redirect-ok`))).toBe(
        'too-many-redirects',
      );
    });

    it('rejects unparsable Location headers', async () => {
      expect(await reasonOf(makeFetch()(`${base()}/redirect-bad`))).toBe('invalid-redirect');
    });
  });

  it('rejects the initial URL before any connection is made', async () => {
    seen.length = 0;
    const f = makeFetch();
    expect(await reasonOf(f('http://internal.example/x'))).toBe('private-address');
    expect(await reasonOf(createSafeFetch({ allowInsecureHttp: true })('http://127.0.0.1/x'))).toBe(
      'private-address',
    );
    expect(await reasonOf(createSafeFetch()('http://share.example/x'))).toBe('insecure-scheme');
    expect(seen).toHaveLength(0);
  });

  describe('limits', () => {
    it('rejects a declared Content-Length above the cap', async () => {
      expect(await reasonOf(makeFetch({ maxResponseBytes: 1000 })(`${base()}/big`))).toBe(
        'response-too-large',
      );
    });

    it('aborts a streamed body that exceeds the cap', async () => {
      const res = await makeFetch({ maxResponseBytes: 1000 })(`${base()}/big-chunked`);
      expect(await reasonOf(res.text())).toBe('response-too-large');
    });

    it('allows bodies at or below the cap', async () => {
      const res = await makeFetch({ maxResponseBytes: 2000 })(`${base()}/big`);
      expect((await res.arrayBuffer()).byteLength).toBe(2000);
    });

    it('times out when the server never answers', async () => {
      expect(await reasonOf(makeFetch({ timeoutMs: 50 })(`${base()}/slow`))).toBe('timeout');
    });

    it('times out while the body is being read', async () => {
      const res = await makeFetch({ timeoutMs: 100 })(`${base()}/slow-body`);
      expect(await reasonOf(res.text())).toBe('timeout');
    });

    it('honours a caller-provided abort signal', async () => {
      const controller = new AbortController();
      const promise = makeFetch()(`${base()}/slow`, { signal: controller.signal });
      controller.abort(new Error('user abort'));
      await expect(promise).rejects.toThrow('user abort');
      await expect(
        makeFetch()(`${base()}/slow`, { signal: AbortSignal.abort(new Error('already')) }),
      ).rejects.toThrow('already');
    });

    it('reports connection errors', async () => {
      const f = createSafeFetch({
        allowInsecureHttp: true,
        allowAddresses: ['127.0.0.1'],
        resolver: resolverFor({ 'share.example': ['127.0.0.1'] }),
      });
      await expect(f('http://share.example:1/')).rejects.toThrow();
    });
  });
});
