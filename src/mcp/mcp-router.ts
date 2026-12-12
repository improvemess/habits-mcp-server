import { Router, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { authContextMiddleware } from './auth-context.js';
import { createMcpServer } from './mcp-server.js';
import { resolveToolAliases } from './tools/aliases.js';
import type { RegisterTools, ToolDeps } from './tools/index.js';

export interface McpRouterOptions {
  deps: ToolDeps;
  registerTools: RegisterTools;
  verifier: OAuthTokenVerifier;
  /** The URL of this MCP endpoint (the OAuth resource). */
  resourceUrl: URL;
  /** Protected-resource-metadata URL advertised in `WWW-Authenticate` on 401. */
  resourceMetadataUrl: string;
}

export function createMcpRouter(options: McpRouterOptions): Router {
  const router = Router();

  router.use(
    requireBearerAuth({
      verifier: options.verifier,
      resourceMetadataUrl: options.resourceMetadataUrl,
      expectedResource: options.resourceUrl,
    }),
    authContextMiddleware,
  );

  // Stateless: a fresh server + transport per request.
  const handle = async (req: Request, res: Response): Promise<void> => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = createMcpServer(options.deps, options.registerTools);
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, resolveToolAliases(req.body));
  };

  router.post('/', handle);
  // Stateless server: no standalone SSE stream and no sessions to terminate.
  const notAllowed = (_req: Request, res: Response): void => {
    res
      .status(405)
      .set('Allow', 'POST')
      .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  };
  router.get('/', notAllowed);
  router.delete('/', notAllowed);

  return router;
}
