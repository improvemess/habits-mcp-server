import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ShareManagementService } from '../../shares/share-management.js';
import type { VaultStore } from '../../vault/vault-store.js';
import { registerShareManagementTools } from './share-management.js';

export interface ToolDeps {
  vaultStore: VaultStore;
  shares: ShareManagementService;
}

/** Seam for the MCP tools. Tools read the caller's vault via `requireMcpBlob()` from auth-context. */
export type RegisterTools = (server: McpServer, deps: ToolDeps) => void;

export const registerTools: RegisterTools = (server, deps) => {
  registerShareManagementTools(server, deps);
};
