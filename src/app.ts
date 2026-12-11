import { ShareSyncService, type HabitOverviewService } from '@improvemess/lib-habits-share';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { config } from './config.js';
import { createMcpRouter } from './mcp/mcp-router.js';
import { registerTools as defaultRegisterTools, type RegisterTools } from './mcp/tools/index.js';
import { createConsentRouter } from './oauth/consent-router.js';
import { HabitsOAuthProvider } from './oauth/provider.js';
import { SUPPORTED_SCOPES } from './oauth/scopes.js';
import { createHabitOverview } from './habits/overview.js';
import { AddShareRateLimiter } from './shares/add-share-rate-limit.js';
import type { VaultLimits } from './vault/seal.js';
import { createSafeFetch, type SafeShareOptions } from './security/safe-fetch.js';
import { ShareManagementService } from './shares/share-management.js';
import { FileVaultStore } from './vault/file-vault-store.js';
import type { VaultStore } from './vault/vault-store.js';
import { IdentityService, type DeregistrationReport } from './identity/identity-service.js';
import { InboxService } from './inbox/inbox-service.js';
import { FriendService } from './friends/friend-service.js';
import { createSharesRouter } from './web/shares-router.js';

export interface AppOptions {
  vaultStore?: VaultStore;
  registerTools?: RegisterTools;
  /** Talks to habits-servers (redeems invites). Defaults to one behind the SSRF-safe fetch. */
  syncService?: ShareSyncService;
  /** SSRF guard options (allow-list, test resolver). Defaults to `ALLOWED_SHARE_HOSTS`. */
  shareHostOptions?: SafeShareOptions;
  /** Reads shares for the read tools. Defaults to one behind the SSRF-safe fetch. */
  habitOverview?: HabitOverviewService;
  /** Vault size and share-count limits. Defaults to `MAX_BLOB_BYTES` / `MAX_SHARES_PER_BLOB`. */
  limits?: VaultLimits;
  /** `add_share` attempts per vault and window. Defaults to `ADD_SHARE_MAX_PER_HOUR` per hour. */
  addShareLimiter?: AddShareRateLimiter;
}

// Never log query strings (OAuth state and PKCE values), the Referer header or share ids in paths.
morgan.token('path', (req) =>
  ((req as Request).originalUrl.split('?')[0] ?? '').replace(
    /^(\/shares\/api\/shares\/).+$/,
    '$1:shareId',
  ),
);
const ACCESS_LOG_FORMAT =
  ':remote-addr - :remote-user [:date[clf]] ":method :path HTTP/:http-version" :status :res[content-length] ":user-agent"';

export function createApp(options: AppOptions = {}): express.Application {
  const app = express();
  const vaultStore = options.vaultStore ?? new FileVaultStore(config.dataDir);
  const shareHostOptions = options.shareHostOptions ?? { allowedHosts: config.allowedShareHosts };
  const limits: VaultLimits = options.limits ?? {
    maxShares: config.maxSharesPerBlob,
    maxBytes: config.maxBlobBytes,
  };
  const syncService =
    options.syncService ?? ShareSyncService.createInstance(createSafeFetch(shareHostOptions));
  const identities = new IdentityService({
    vaultStore,
    syncService,
    hostOptions: shareHostOptions,
    limits,
  });
  const shares = new ShareManagementService({
    beforeDelete: (blob): Promise<DeregistrationReport> => identities.deregisterAll(blob),
    vaultStore,
    limits,
    addShareLimiter:
      options.addShareLimiter ?? new AddShareRateLimiter({ max: config.addShareMaxPerHour }),
    syncService,
    hostOptions: shareHostOptions,
  });
  const friends = new FriendService({
    vaultStore,
    syncService,
    identities,
    publicBaseUrl: config.publicBaseUrl,
    limits,
  });
  const inbox = new InboxService({
    vaultStore,
    syncService,
    identities,
    limits,
    throttleMs: config.inboxThrottleSeconds * 1000,
  });
  const habitOverview =
    options.habitOverview ?? createHabitOverview(createSafeFetch(shareHostOptions));
  const baseUrl = config.publicBaseUrl;
  const resourceUrl = new URL('/mcp', baseUrl);
  const provider = new HabitsOAuthProvider(resourceUrl, baseUrl.protocol === 'https:');

  app.set('trust proxy', config.trustProxy);
  app.use(helmet({ referrerPolicy: { policy: 'no-referrer' } }));
  app.use(morgan(ACCESS_LOG_FORMAT));

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', uptime: process.uptime() });
  });

  app.get('/version', (_req: Request, res: Response) => {
    res.json({ version: process.env['APP_VERSION'] ?? 'dev' });
  });

  // Consent submit + privacy page must precede the SDK router (which owns /authorize).
  app.use(createConsentRouter(provider));
  app.use(
    createSharesRouter(shares, baseUrl.protocol === 'https:', {
      service: friends,
      defaultServer: config.defaultHabitsServer,
    }),
  );
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: baseUrl,
      resourceServerUrl: resourceUrl,
      scopesSupported: [...SUPPORTED_SCOPES],
      resourceName: 'Improvemess Habits shares',
      serviceDocumentationUrl: new URL('/docs/privacy', baseUrl),
      clientRegistrationOptions: { clientIdGeneration: false },
    }),
  );

  app.use(
    '/mcp',
    express.json({ limit: '1mb' }),
    createMcpRouter({
      deps: { vaultStore, shares, habitOverview, inbox, limits },
      registerTools: options.registerTools ?? defaultRegisterTools,
      verifier: provider,
      resourceUrl,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
    }),
  );

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Last resort. Never echo or log the message: parser errors can quote the request body.
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction): void => {
    const status = errorStatus(error);
    console.error(`Request failed (${status})`);
    res.status(status).json({
      error: status < 500 ? 'bad_request' : 'internal',
      message: status < 500 ? 'The request could not be read.' : 'Something went wrong.',
    });
  });

  return app;
}

function errorStatus(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 ? status : 500;
}
