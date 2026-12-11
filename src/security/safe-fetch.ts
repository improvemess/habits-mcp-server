import { lookup as dnsLookup } from 'node:dns/promises';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { Readable, Transform } from 'node:stream';
import { isHostAllowed } from './allowed-hosts.js';
import { isBlockedAddress } from './ip-ranges.js';
import { UnsafeShareHostError } from './unsafe-share-host-error.js';

export type HostResolver = (hostname: string) => Promise<string[]>;

export interface SafeShareOptions {
  /** Exact host names (or `*.example.com`) that may be contacted. Empty/omitted = any public host. */
  allowedHosts?: readonly string[];
  /** Permit plain http. For tests and local development only. */
  allowInsecureHttp?: boolean;
  /** Addresses that are exempt from the private-range check. For tests only (e.g. `127.0.0.1`). */
  allowAddresses?: readonly string[];
  /** DNS resolver returning every address of a host. Defaults to the system resolver. */
  resolver?: HostResolver;
  /** Maximum number of redirects that are followed (default 3). */
  maxRedirects?: number;
  /** Overall timeout for request plus response body in milliseconds (default 10000). */
  timeoutMs?: number;
  /** Maximum response body size in bytes (default 5 MiB). */
  maxResponseBytes?: number;
}

export interface ResolvedShareHost {
  /** The validated URL without its fragment. */
  url: URL;
  /** The address the connection has to be pinned to. */
  address: string;
  family: 4 | 6;
}

const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const defaultResolver: HostResolver = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

function bareHostname(url: URL): string {
  return url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
}

/**
 * Validates a share server base URL (or any URL derived from it) and resolves it to the address the
 * connection must be pinned to. Throws {@link UnsafeShareHostError} on every violation.
 */
export async function assertSafeShareHost(
  serverBaseUrl: string,
  options: SafeShareOptions = {},
): Promise<ResolvedShareHost> {
  let url: URL;
  try {
    url = new URL(serverBaseUrl);
  } catch {
    throw new UnsafeShareHostError('invalid-url');
  }
  url.hash = '';
  if (
    url.protocol !== 'https:' &&
    !(options.allowInsecureHttp === true && url.protocol === 'http:')
  ) {
    throw new UnsafeShareHostError('insecure-scheme');
  }
  const host = bareHostname(url);
  if (url.username !== '' || url.password !== '') {
    throw new UnsafeShareHostError('credentials-in-url', host);
  }
  if (host === '') {
    throw new UnsafeShareHostError('invalid-url');
  }
  if (!isHostAllowed(host, options.allowedHosts ?? [])) {
    throw new UnsafeShareHostError('host-not-allowed', host);
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new UnsafeShareHostError('private-address', host);
  }

  const exempt = new Set(options.allowAddresses ?? []);
  const literal = isIP(host);
  let addresses: string[];
  if (literal === 0) {
    try {
      addresses = await (options.resolver ?? defaultResolver)(host);
    } catch {
      throw new UnsafeShareHostError('unresolvable', host);
    }
    if (addresses.length === 0) {
      throw new UnsafeShareHostError('unresolvable', host);
    }
  } else {
    addresses = [host];
  }
  // Reject if ANY resolved address is internal: a mixed answer is a rebinding/SSRF signal.
  if (addresses.some((address) => !exempt.has(address) && isBlockedAddress(address))) {
    throw new UnsafeShareHostError('private-address', host);
  }
  const address = addresses[0] as string;
  return { url, address, family: isIP(address) === 6 ? 6 : 4 };
}

class SizeLimit extends Transform {
  constructor(
    private readonly limit: number,
    private readonly host: string,
  ) {
    super();
  }

  private seen = 0;

  public override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null, data?: Buffer) => void,
  ): void {
    this.seen += chunk.length;
    if (this.seen > this.limit) {
      callback(new UnsafeShareHostError('response-too-large', this.host));
      return;
    }
    callback(null, chunk);
  }
}

interface OutgoingRequest {
  method: string;
  headers: Headers;
  body: Buffer | undefined;
}

function pinnedLookup(target: ResolvedShareHost): LookupFunction {
  return (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all === true) {
      callback(null, [{ address: target.address, family: target.family }]);
    } else {
      callback(null, target.address, target.family);
    }
  };
}

function sendRequest(
  target: ResolvedShareHost,
  outgoing: OutgoingRequest,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const { url } = target;
    const headers: Record<string, string> = {};
    outgoing.headers.forEach((value, key) => {
      if (key !== 'host' && key !== 'content-length') {
        headers[key] = value;
      }
    });
    if (outgoing.body !== undefined) {
      headers['content-length'] = String(outgoing.body.length);
    }
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port === '' ? undefined : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: outgoing.method,
        headers,
        agent: false,
        // The connection goes to the address validated above, never to a second DNS answer.
        lookup: pinnedLookup(target),
      },
      resolve,
    );
    req.once('error', reject);
    const onAbort = (): void => {
      req.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => signal.removeEventListener('abort', onAbort));
    }
    req.end(outgoing.body);
  });
}

async function toOutgoing(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): Promise<{ url: string; outgoing: OutgoingRequest; signal: AbortSignal | undefined }> {
  if (input instanceof Request) {
    const request = new Request(input, init);
    const buffer = Buffer.from(await request.arrayBuffer());
    return {
      url: request.url,
      outgoing: {
        method: request.method,
        headers: request.headers,
        body: buffer.length > 0 ? buffer : undefined,
      },
      signal: request.signal,
    };
  }
  const body = init?.body;
  let buffer: Buffer | undefined;
  if (body === undefined || body === null) {
    buffer = undefined;
  } else if (typeof body === 'string') {
    buffer = Buffer.from(body);
  } else if (body instanceof URLSearchParams) {
    buffer = Buffer.from(body.toString());
  } else if (body instanceof ArrayBuffer) {
    buffer = Buffer.from(body);
  } else if (ArrayBuffer.isView(body)) {
    buffer = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  } else {
    throw new UnsafeShareHostError('unsupported-body');
  }
  const headers = new Headers(init?.headers);
  if (body instanceof URLSearchParams && !headers.has('content-type')) {
    headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
  }
  return {
    url: input instanceof URL ? input.href : input,
    outgoing: { method: (init?.method ?? 'GET').toUpperCase(), headers, body: buffer },
    signal: init?.signal ?? undefined,
  };
}

/**
 * A `fetch` replacement for requests to share servers (habits-server). Every hop (the initial URL
 * and each redirect) is validated with {@link assertSafeShareHost}, the connection is pinned to the
 * validated address (no second DNS lookup, so no DNS rebinding), redirects are limited, and the
 * request has a timeout and a response size cap. Redirects are always followed manually.
 */
export function createSafeFetch(options: SafeShareOptions = {}): typeof fetch {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  return async (input, init) => {
    const first = await toOutgoing(input, init);
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort(new UnsafeShareHostError('timeout'));
    }, timeoutMs);
    const signal =
      first.signal === undefined
        ? deadline.signal
        : AbortSignal.any([deadline.signal, first.signal]);

    try {
      let currentUrl = first.url;
      let outgoing = first.outgoing;
      for (let hop = 0; ; hop++) {
        const target = await assertSafeShareHost(currentUrl, options);
        const host = bareHostname(target.url);
        const res = await sendRequest(target, outgoing, signal);
        const status = res.statusCode ?? 502;
        const location = res.headers.location;

        if (REDIRECT_STATUSES.has(status) && location !== undefined) {
          res.resume();
          if (hop >= maxRedirects) {
            throw new UnsafeShareHostError('too-many-redirects', host);
          }
          let next: URL;
          try {
            next = new URL(location, target.url);
          } catch {
            throw new UnsafeShareHostError('invalid-redirect', host);
          }
          const headers = new Headers(outgoing.headers);
          if (next.origin !== target.url.origin) {
            headers.delete('authorization');
            headers.delete('cookie');
          }
          const toGet =
            status === 303 || ((status === 301 || status === 302) && outgoing.method === 'POST');
          if (toGet) {
            headers.delete('content-type');
          }
          outgoing = {
            method: toGet && outgoing.method !== 'HEAD' ? 'GET' : outgoing.method,
            headers,
            body: toGet ? undefined : outgoing.body,
          };
          currentUrl = next.href;
          continue;
        }

        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          throw new UnsafeShareHostError('response-too-large', host);
        }
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          for (const v of Array.isArray(value) ? value : [value]) {
            if (v !== undefined) {
              headers.append(key, v);
            }
          }
        }
        if (NULL_BODY_STATUSES.has(status) || outgoing.method === 'HEAD') {
          res.resume();
          clearTimeout(timer);
          return new Response(null, { status, headers });
        }
        const limited = new SizeLimit(maxBytes, host);
        res.once('error', (error) => limited.destroy(error));
        res.pipe(limited);
        limited.once('close', () => clearTimeout(timer));
        signal.addEventListener('abort', () => limited.destroy(asError(signal.reason)), {
          once: true,
        });
        return new Response(Readable.toWeb(limited) as unknown as ReadableStream<Uint8Array>, {
          status,
          headers,
        });
      }
    } catch (error) {
      clearTimeout(timer);
      throw deadline.signal.aborted && deadline.signal.reason instanceof UnsafeShareHostError
        ? deadline.signal.reason
        : error;
    }
  };
}

function asError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error('aborted');
}
