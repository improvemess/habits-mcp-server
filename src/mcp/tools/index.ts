import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { VaultStore } from '../../vault/vault-store.js';

export interface ToolDeps {
  vaultStore: VaultStore;
}

/** Seam for the MCP tools. Tools read the caller's vault via `requireMcpBlob()` from auth-context. */
export type RegisterTools = (server: McpServer, deps: ToolDeps) => void;

export const registerTools: RegisterTools = () => {
  // No tools yet; they are added in follow-up changes.
};
