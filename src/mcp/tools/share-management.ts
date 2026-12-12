import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { SCOPE_MANAGE } from '../../oauth/scopes.js';
import {
  AmbiguousShareError,
  UnknownShareError,
  type ShareSummary,
} from '../../shares/share-management.js';
import { sharedByText } from '../../shares/shared-by.js';
import { VaultDecryptError, VaultLimitError } from '../../vault/seal.js';
import { requireMcpBlob, requireMcpScope } from '../auth-context.js';
import { describeDeregistration } from '../../identity/describe-deregistration.js';
import type { ToolDeps } from './index.js';

interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

function text(value: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) };
}

/** User-facing message for an expected failure. Never includes keys or tokens. */
function describeError(error: unknown): string {
  if (error instanceof UnknownShareError || error instanceof AmbiguousShareError) {
    return error.message;
  }
  if (error instanceof VaultDecryptError) {
    return 'The list of what is shared with you could not be decrypted. Connect again with your password.';
  }
  if (error instanceof VaultLimitError) {
    return 'Your list of shared habits is full. Remove one first.';
  }
  return 'Unexpected error.';
}

/** The share as the assistant sees it: the friend by name, not by friendship id. */
function toolShare({ friend, ...share }: ShareSummary): object {
  const sharedBy = sharedByText(friend);
  return sharedBy === undefined ? share : { ...share, sharedBy };
}

async function guarded(run: () => Promise<string>): Promise<ToolResult> {
  try {
    return text(await run());
  } catch (error) {
    if (error instanceof McpError) {
      throw error;
    }
    return text(describeError(error), true);
  }
}

/** `remove_share` and `delete_all_shares`. Shares are added by grants from friends. */
export function registerShareManagementTools(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    'remove_share',
    {
      title: 'Remove a shared habit',
      description:
        'Stop reading one shared habit: removes it from your list by share id or label and ' +
        'forgets its key on this server. To see it again it has to be shared again. Requires ' +
        'the habits-share:manage scope.',
      inputSchema: {
        share: z
          .string()
          .min(1)
          .max(200)
          .describe('Share id (see habits_share_list) or exact label'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ share }) =>
      guarded(async () => {
        requireMcpScope(SCOPE_MANAGE);
        const removed = await deps.shares.removeShare(requireMcpBlob(), share);
        return `Share removed.\n${JSON.stringify(toolShare(removed))}`;
      }),
  );

  server.registerTool(
    'delete_all_shares',
    {
      title: 'Delete all shared data',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      description:
        'Permanently delete everything shared with you from this server, with every key. If ' +
        "this assistant is somebody's friend, those friendships end and its key is removed " +
        'there first. This cannot be undone; friends would have to share their habits again. ' +
        'Your password and tokens keep working but find an empty list. You must pass ' +
        'confirm=true. Requires the habits-share:manage scope.',
      inputSchema: {
        confirm: z.boolean().describe('Must be true to confirm the irreversible deletion'),
      },
    },
    ({ confirm }) =>
      guarded(async () => {
        requireMcpScope(SCOPE_MANAGE);
        if (!confirm) {
          return 'Nothing was deleted. Pass confirm=true to delete all your shares permanently.';
        }
        const report = await deps.shares.deleteAll(requireMcpBlob());
        return [
          'All your shares were deleted from this server.',
          ...describeDeregistration(report),
        ].join('\n');
      }),
  );
}
