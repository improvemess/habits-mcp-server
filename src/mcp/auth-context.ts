import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';

interface AuthContext {
  scopes: string[];
  blobId: string;
  blobKey: Uint8Array;
}

const authStorage = new AsyncLocalStorage<AuthContext>();

/**
 * Express middleware (mount after `requireBearerAuth`): exposes the verified token's scopes and
 * vault credentials to MCP tool handlers, which do not receive `req`.
 */
export function authContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const extra = req.auth?.extra;
  const blobId = extra?.['blobId'];
  const blobKey = extra?.['blobKey'];
  if (req.auth === undefined || typeof blobId !== 'string' || !(blobKey instanceof Uint8Array)) {
    res.status(401).json({ error: 'invalid_token' });
    return;
  }
  authStorage.run({ scopes: req.auth.scopes, blobId, blobKey }, next);
}

/** Whether the current request's token carries `scope`. */
export function hasMcpScope(scope: string): boolean {
  return authStorage.getStore()?.scopes.includes(scope) ?? false;
}

/** Throws an MCP error unless the current request's token carries `scope`. */
export function requireMcpScope(scope: string): void {
  if (!hasMcpScope(scope)) {
    throw new McpError(ErrorCode.InvalidRequest, `Missing scope: ${scope}`);
  }
}

/** The caller's vault id and key (from the access token), or throws if there is no auth context. */
export function requireMcpBlob(): { blobId: string; blobKey: Uint8Array } {
  const store = authStorage.getStore();
  if (store === undefined) {
    throw new McpError(ErrorCode.InvalidRequest, 'Not authenticated');
  }
  return { blobId: store.blobId, blobKey: store.blobKey };
}
