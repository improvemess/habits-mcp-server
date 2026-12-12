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
  type FriendService,
} from '../friends/friend-service.js';
import { UnsafeShareHostError } from '../security/unsafe-share-host-error.js';
import { VaultLimitError } from '../vault/seal.js';
import { authed, authedWithCsrf, limiter, requireJson, stringField } from './web-common.js';

const MAX_URL_LENGTH = 300;
const MAX_ID_LENGTH = 200;

interface ApiError {
  status: number;
  error: string;
  message: string;
}

function mapFriendError(error: unknown): ApiError {
  if (error instanceof UnsafeShareHostError) {
    // One message for "unknown" and "internal" hosts: it must not tell which names resolve here.
    return {
      status: 400,
      error: 'unsafe_host',
      message:
        error.reason === 'host-not-allowed'
          ? 'This server does not connect to that habits-server.'
          : 'The habits-server could not be reached or is not allowed. Check the address.',
    };
  }
  if (error instanceof InvalidIdentityServerError) {
    return {
      status: 400,
      error: 'invalid_server',
      message:
        'Enter the address of a habits-server, for example https://uhabits.oliverlorenz.com.',
    };
  }
  if (error instanceof IdentityRegistrationError) {
    return {
      status: 502,
      error: `identity_${error.reason.replace('-', '_')}`,
      message:
        error.reason === 'unreachable'
          ? 'The habits-server could not be reached or refused the registration. Check the address and try again later.'
          : 'The habits-server did not accept this identity. Try again later.',
    };
  }
  if (error instanceof IdentityGoneError) {
    return {
      status: 409,
      error: 'identity_gone',
      message:
        'This identity is no longer known to the habits-server. Create a new friends link to register again.',
    };
  }
  if (error instanceof NoIdentityError) {
    return { status: 404, error: 'no_identity', message: 'Create a friends link first.' };
  }
  if (error instanceof FingerprintMismatchError) {
    return { status: 409, error: 'fingerprint_mismatch', message: error.message };
  }
  if (error instanceof FriendNotFoundError) {
    return { status: 404, error: 'not_found', message: error.message };
  }
  if (error instanceof FriendRequestClosedError) {
    return { status: 410, error: 'request_closed', message: error.message };
  }
  if (error instanceof FriendPinFailedError || error instanceof IdentityPersistError) {
    return { status: 500, error: 'persist_failed', message: error.message };
  }
  if (error instanceof FriendServerError) {
    return {
      status: 502,
      error: 'friend_server',
      message: 'The habits-server did not accept the request or could not be reached.',
    };
  }
  if (error instanceof ShareSyncError) {
    // Signing in with an existing identity failed: network error or an unexpected answer.
    return {
      status: 502,
      error: 'friend_server',
      message: 'The habits-server could not be reached. Try again later.',
    };
  }
  if (error instanceof VaultLimitError) {
    return { status: 422, error: 'vault_full', message: 'Your friends list is full.' };
  }
  return { status: 500, error: 'internal', message: 'Something went wrong. Try again.' };
}

function sendError(res: Response, error: unknown): void {
  const mapped = mapFriendError(error);
  res.status(mapped.status).json({ error: mapped.error, message: mapped.message });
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
      res.status(400).json({ error: 'bad_request', message: 'The request is incomplete.' });
      return;
    }
    const name = assistantName(req);
    if (name === null) {
      res.status(400).json({
        error: 'invalid_name',
        message: `The name can have at most ${MAX_ASSISTANT_NAME_LENGTH} characters.`,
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
    if (server === undefined || requestId === undefined || fingerprint === undefined) {
      res.status(400).json({ error: 'bad_request', message: 'The request is incomplete.' });
      return;
    }
    try {
      res.json({ friend: await friends.accept(session.blob, server, requestId, fingerprint) });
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
      res.status(400).json({ error: 'bad_request', message: 'The request is incomplete.' });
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
      res.status(400).json({ error: 'bad_request', message: 'The request is incomplete.' });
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
