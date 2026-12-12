import type { HabitOverviewService } from '@improvemess/lib-habits-share';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { parseConnectCode } from '../connect-code/connect-code.js';
import { texts } from './i18n/language.js';
import type { Texts } from './i18n/en.js';
import {
  UnknownShareError,
  AmbiguousShareError,
  type ShareManagementService,
} from '../shares/share-management.js';
import { deriveFromConnectCode } from '../vault/derive.js';
import {
  authed,
  authedWithCsrf,
  limiter,
  noStore,
  requireJson,
  stringField,
} from './web-common.js';
import { endSession, extendSession, lifetimeOf, readSession, startSession } from './session.js';
import type { InboxService } from '../inbox/inbox-service.js';
import { describeDeregistration } from '../identity/describe-deregistration.js';
import type { FriendService } from '../friends/friend-service.js';
import { registerFriendRoutes } from './friend-routes.js';
import { renderFriendPage } from './friend/page.js';

interface ApiError {
  status: number;
  error: string;
  message: keyof Texts['api'];
}

function mapError(error: unknown): ApiError {
  if (error instanceof UnknownShareError) {
    return { status: 404, error: 'unknown_share', message: 'unknownShare' };
  }
  if (error instanceof AmbiguousShareError) {
    return { status: 409, error: 'ambiguous_share', message: 'ambiguousShare' };
  }
  return { status: 500, error: 'internal', message: 'internal' };
}

function sendError(res: Response, error: unknown): void {
  const mapped = mapError(error);
  res
    .status(mapped.status)
    .json({ error: mapped.error, message: texts(res.req).api[mapped.message] });
}

export interface SharesRouterOptions {
  shares: ShareManagementService;
  secureCookies: boolean;
  friends: { service: FriendService; defaultServer: string };
  habits: HabitOverviewService;
  inbox: InboxService;
}

/** Grants that stay unhandled for a reason the user can do nothing about on this page. */
const QUIET_PROBLEMS = new Set(['server-unavailable', 'older-grant']);

/** The `/friend` page and its JSON API: friends, listing and removing shares, deleting all data. */
export function createSharesRouter(options: SharesRouterOptions): Router {
  const { shares, secureCookies, friends, habits, inbox } = options;
  const router = Router();
  router.get('/friend', limiter(120), (_req, res) => {
    renderFriendPage(res, friends.defaultServer);
  });

  router.use('/shares/api', noStore, express.json({ limit: '8kb' }));
  router.use('/shares/api/login', limiter(10));
  router.use('/shares/api', limiter(120, true), limiter(30, false, '/inbox'));

  router.post('/shares/api/login', requireJson, (req, res) => {
    const bytes = parseConnectCode(stringField(req, 'code', 200) ?? '');
    if (bytes === undefined) {
      res.status(401).json({ error: 'invalid_code', message: texts(req).codeError });
      return;
    }
    // The vault is not consulted, so a login cannot reveal whether a vault exists.
    void startSession(res, deriveFromConnectCode(bytes), secureCookies).then(
      (session) => res.json(session),
      (error: unknown) => sendError(res, error),
    );
  });

  router.post('/shares/api/logout', requireJson, async (req, res) => {
    if ((await authedWithCsrf(req, res)) === undefined) {
      return;
    }
    endSession(res, secureCookies);
    res.json({ ok: true });
  });

  router.get('/shares/api/session', async (req, res) => {
    const session = await readSession(req, secureCookies);
    res.json(
      session === undefined
        ? { loggedIn: false }
        : { loggedIn: true, csrf: session.csrf, ...lifetimeOf(session) },
    );
  });

  // Sent while the page is in use, never by its automatic checks.
  router.post('/shares/api/session/extend', requireJson, async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    res.json(await extendSession(res, session, secureCookies));
  });

  // Fetches habits shared since the last look, like a tool call does (same throttle).
  router.post('/shares/api/inbox', limiter(30), requireJson, async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    try {
      const report = await inbox.process(session.blob);
      const failed = report.problems
        .filter((p) => !QUIET_PROBLEMS.has(p.reason))
        .reduce((sum, p) => sum + p.count, 0);
      res.json({ added: report.added.length, failed });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get('/shares/api/shares', async (req, res) => {
    const session = await authed(req, res);
    if (session === undefined) {
      return;
    }
    try {
      res.json({ shares: await shares.describeShares(session.blob, habits) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete('/shares/api/shares/:shareId', async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    try {
      res.json({ removed: await shares.removeShare(session.blob, String(req.params['shareId'])) });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete('/shares/api/blob', requireJson, async (req, res) => {
    const session = await authedWithCsrf(req, res);
    if (session === undefined) {
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    if (body?.['confirm'] !== true) {
      res.status(400).json({ error: 'confirm_required', message: texts(req).api.confirmRequired });
      return;
    }
    try {
      const report = await shares.deleteAll(session.blob);
      endSession(res, secureCookies);
      const notes = describeDeregistration(report, texts(req).deregistration);
      res.json({ deleted: true, ...(notes.length > 0 ? { notes } : {}) });
    } catch (error) {
      sendError(res, error);
    }
  });

  registerFriendRoutes(router, friends.service);

  router.use(
    '/shares/api',
    (error: unknown, req: Request, res: Response, _next: NextFunction): void => {
      // Malformed or oversized JSON: answer generically, never echo or log the body.
      void error;
      res.status(400).json({ error: 'bad_request', message: texts(req).api.badRequest });
    },
  );

  return router;
}
