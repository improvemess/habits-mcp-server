import { ShareSyncError } from '@improvemess/lib-habits-share';
import type { Request, Response, Router } from 'express';
import {
  IdentityGoneError,
  IdentityPersistError,
  IdentityRegistrationError,
  InvalidIdentityServerError,
  MAX_ASSISTANT_NAME_LENGTH,
  NoIdentityError,
} from '../identity/identity-service.js';
import {
  FingerprintMismatchError,
  FriendNotFoundError,
  FriendPinFailedError,
  FriendRequestClosedError,
  FriendServerError,
  VerificationRefusedError,
  type FriendService,
} from '../friends/friend-service.js';
import { UnsafeShareHostError } from '../security/unsafe-share-host-error.js';
import { VaultLimitError } from '../vault/seal.js';
import { texts } from './i18n/language.js';
import type { Texts } from './i18n/en.js';
import { authed, authedWithCsrf, limiter, requireJson, stringField } from './web-common.js';

const MAX_URL_LENGTH = 300;
const MAX_ID_LENGTH = 200;

interface ApiError {
  status: number;
  error: string;
  message: keyof Texts['api'];
}

function mapFriendError(error: unknown): ApiError {
  const answer = (status: number, code: string, message: keyof Texts['api']): ApiError => ({
    status,
    error: code,
    message,
  });
  if (error instanceof UnsafeShareHostError) {
    // One message for "unknown" and "internal" hosts: it must not tell which names resolve here.
    return answer(
      400,
      'unsafe_host',
      error.reason === 'host-not-allowed' ? 'serverNotAllowed' : 'serverUnreachable',
    );
  }
  if (error instanceof InvalidIdentityServerError) {
    return answer(400, 'invalid_server', 'invalidServer');
  }
  if (error instanceof IdentityRegistrationError) {
    const messages = {
      'invalid-key': 'identityInvalidKey',
      'identity-exists': 'identityExists',
      'identity-limit': 'identityLimit',
      unreachable: 'identityUnreachable',
    } as const;
    return answer(502, `identity_${error.reason.replace('-', '_')}`, messages[error.reason]);
  }
  if (error instanceof IdentityGoneError) {
    return answer(409, 'identity_gone', 'identityGone');
  }
  if (error instanceof NoIdentityError) {
    return answer(404, 'no_identity', 'noIdentity');
  }
  if (error instanceof FingerprintMismatchError) {
    return answer(409, 'fingerprint_mismatch', 'fingerprintMismatch');
  }
  if (error instanceof VerificationRefusedError) {
    return answer(409, 'verification_refused', 'verificationRefused');
  }
  if (error instanceof FriendNotFoundError) {
    return answer(404, 'not_found', 'notFound');
  }
  if (error instanceof FriendRequestClosedError) {
    return answer(410, 'request_closed', 'requestClosed');
  }
  if (error instanceof FriendPinFailedError || error instanceof IdentityPersistError) {
    return answer(
      500,
      'persist_failed',
      error instanceof FriendPinFailedError ? 'persistFailed' : 'internal',
    );
  }
  if (error instanceof FriendServerError) {
    return answer(
      502,
      'friend_server',
      error.code === 'rate_limited' ? 'friendRateLimited' : 'friendServer',
    );
  }
  if (error instanceof ShareSyncError) {
    // Signing in with an existing identity failed: network error or an unexpected answer.
    return answer(502, 'friend_server', 'friendServerUnreachable');
  }
  if (error instanceof VaultLimitError) {
    return answer(422, 'vault_full', 'friendsFull');
  }
  return answer(500, 'internal', 'internal');
}

function sendError(res: Response, error: unknown): void {
  const mapped = mapFriendError(error);
  res
    .status(mapped.status)
    .json({ error: mapped.error, message: texts(res.req).api[mapped.message] });
}

/** The optional name of the link form: undefined when left empty, null when unusable. */
function assistantName(req: Request): string | undefined | null {
  const raw = (req.body as Record<string, unknown> | undefined)?.['name'];
  if (raw === undefined) {
    return undefined;
  }
  const name = typeof raw === 'string' ? raw.trim() : undefined;
  if (name === undefined || name.length > MAX_ASSISTANT_NAME_LENGTH) {
    return null;
  }
  return name === '' ? undefined : name;
}

/** The emoji indices on screen: undefined if none were shown, null when unusable. */
function shownEmojis(req: Request): number[] | undefined | null {
  const raw = (req.body as Record<string, unknown> | undefined)?.['emojis'];
  if (raw === undefined) {
    return undefined;
  }
  const valid =
    Array.isArray(raw) && raw.length <= 7 && raw.every((i) => Number.isInteger(i as number));
  return valid ? (raw as number[]) : null;
}

/** The JSON API behind the `/friend` page. Mounted under `/shares/api` so it shares the session cookie, CSRF check and rate limits. */
export function registerFriendRoutes(router: Router, friends: FriendService): void {
  router.get('/shares/api/friend/overview', async (req, res) => {
    const session = await authed(req, res);
    if (session === undefined) {
      return;
    }
    try {
      res.json(await friends.overview(session.blob));
    } catch (error) {
      sendError(res, error);
    }
  });

  // Registers the identity on first use and costs a request to habits-server: limit it harder.
  router.post('/shares/api/friend/link', limiter(10, false), requireJson, async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    const server = stringField(req, 'serverBaseUrl', MAX_URL_LENGTH);
    if (server === undefined) {
      res.status(400).json({ error: 'bad_request', message: texts(req).api.incomplete });
      return;
    }
    const name = assistantName(req);
    if (name === null) {
      res.status(400).json({
        error: 'invalid_name',
        message: texts(req).api.invalidName.replace('{max}', String(MAX_ASSISTANT_NAME_LENGTH)),
      });
      return;
    }
    try {
      res.status(201).json(await friends.createLink(session.blob, server, name));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/shares/api/friend/accept', requireJson, async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    const server = stringField(req, 'serverBaseUrl', MAX_URL_LENGTH);
    const requestId = stringField(req, 'requestId', MAX_ID_LENGTH);
    const fingerprint = stringField(req, 'fingerprint', MAX_ID_LENGTH);
    const emojis = shownEmojis(req);
    if (
      server === undefined ||
      requestId === undefined ||
      fingerprint === undefined ||
      emojis === null
    ) {
      res.status(400).json({ error: 'bad_request', message: texts(req).api.incomplete });
      return;
    }
    const later = (req.body as Record<string, unknown>)['later'] === true;
    try {
      res.json({
        friend: await friends.accept(session.blob, server, requestId, {
          fingerprint,
          emojis,
          later,
        }),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/shares/api/friend/verify', requireJson, async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    const server = stringField(req, 'serverBaseUrl', MAX_URL_LENGTH);
    const friendshipId = stringField(req, 'friendshipId', MAX_ID_LENGTH);
    const fingerprint = stringField(req, 'fingerprint', MAX_ID_LENGTH);
    const emojis = shownEmojis(req);
    if (
      server === undefined ||
      friendshipId === undefined ||
      fingerprint === undefined ||
      emojis === null
    ) {
      res.status(400).json({ error: 'bad_request', message: texts(req).api.incomplete });
      return;
    }
    try {
      await friends.verify(session.blob, server, friendshipId, { fingerprint, emojis });
      res.json({ checked: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/shares/api/friend/decline', requireJson, async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    const server = stringField(req, 'serverBaseUrl', MAX_URL_LENGTH);
    const requestId = stringField(req, 'requestId', MAX_ID_LENGTH);
    if (server === undefined || requestId === undefined) {
      res.status(400).json({ error: 'bad_request', message: texts(req).api.incomplete });
      return;
    }
    try {
      await friends.decline(session.blob, server, requestId);
      res.json({ declined: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/shares/api/friend/remove', requireJson, async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    const server = stringField(req, 'serverBaseUrl', MAX_URL_LENGTH);
    const friendshipId = stringField(req, 'friendshipId', MAX_ID_LENGTH);
    if (server === undefined || friendshipId === undefined) {
      res.status(400).json({ error: 'bad_request', message: texts(req).api.incomplete });
      return;
    }
    try {
      await friends.remove(session.blob, server, friendshipId);
      res.json({ removed: true });
    } catch (error) {
      sendError(res, error);
    }
  });
}
