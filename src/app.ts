import { ShareSyncService, type HabitOverviewService } from '@improvemess/lib-habits-share';
import express, { type Request, type Response } from 'express';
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
import { createSafeFetch, type SafeShareOptions } from './security/safe-fetch.js';
import { ShareManagementService } from './shares/share-management.js';
import { FileVaultStore } from './vault/file-vault-store.js';
import type { VaultStore } from './vault/vault-store.js';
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
}

// Never log query strings: OAuth requests carry state and PKCE values there.
morgan.token('path', (req) => (req as Request).originalUrl.split('?')[0]);
const ACCESS_LOG_FORMAT =
  ':remote-addr - :remote-user [:date[clf]] ":method :path HTTP/:http-version" :status :res[content-length] ":referrer" ":user-agent"';

export function createApp(options: AppOptions = {}): express.Application {
  const app = express();
  const vaultStore = options.vaultStore ?? new FileVaultStore(config.dataDir);
  const shareHostOptions = options.shareHostOptions ?? { allowedHosts: config.allowedShareHosts };
  const shares = new ShareManagementService({
    vaultStore,
    syncService:
      options.syncService ?? ShareSyncService.createInstance(createSafeFetch(shareHostOptions)),
    hostOptions: shareHostOptions,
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
  app.use(createSharesRouter(shares, baseUrl.protocol === 'https:'));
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
      deps: { vaultStore, shares, habitOverview },
      registerTools: options.registerTools ?? defaultRegisterTools,
      verifier: provider,
      resourceUrl,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
    }),
  );

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  return app;
}
