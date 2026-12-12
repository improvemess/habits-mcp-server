import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { RegisterTools, ToolDeps } from './tools/index.js';
import { INSTRUCTIONS } from './tools/wording.js';

export function createMcpServer(deps: ToolDeps, registerTools: RegisterTools): McpServer {
  const server = new McpServer(
    {
      name: 'habits-mcp-server',
      title: 'Improvemess Habits shares',
      version: process.env['APP_VERSION'] ?? 'dev',
    },
    { instructions: INSTRUCTIONS },
  );
  registerTools(server, deps);
  return server;
}
