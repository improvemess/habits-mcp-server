import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RegisterTools, ToolDeps } from './tools/index.js';

export function createMcpServer(deps: ToolDeps, registerTools: RegisterTools): McpServer {
  const server = new McpServer({
    name: 'habits-mcp-server',
    version: process.env['APP_VERSION'] ?? 'dev',
  });
  registerTools(server, deps);
  return server;
}
