import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { HabitOverviewService } from '@improvemess/lib-habits-share';
import type { InboxService } from '../../inbox/inbox-service.js';
import type { ShareManagementService } from '../../shares/share-management.js';
import type { VaultLimits } from '../../vault/seal.js';
import type { VaultStore } from '../../vault/vault-store.js';
import { registerReadTools } from './habits-share-read.js';
import { registerShareManagementTools } from './share-management.js';

export interface ToolDeps {
  vaultStore: VaultStore;
  shares: ShareManagementService;
  habitOverview: HabitOverviewService;
  /** Applies grants from friends at the start of a tool call (throttled). */
  inbox: InboxService;
  /** Size and share-count limits of the vault (needed to open it). */
  limits?: VaultLimits;
}

/** Seam for the MCP tools. Tools read the caller's vault via `requireMcpBlob()` from auth-context. */
export type RegisterTools = (server: McpServer, deps: ToolDeps) => void;

export const registerTools: RegisterTools = (server, deps) => {
  registerShareManagementTools(server, deps);
  registerReadTools(server, deps);
};
