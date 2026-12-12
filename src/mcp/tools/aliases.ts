/**
 * Former tool names that still work but are no longer listed, so that existing clients, prompts
 * and allow-lists do not break.
 */
const ALIASES = new Map([['list_shares', 'habits_share_list']]);

function rename(message: unknown): unknown {
  if (typeof message !== 'object' || message === null) {
    return message;
  }
  const { method, params } = message as { method?: unknown; params?: { name?: unknown } };
  const name = typeof params?.name === 'string' ? ALIASES.get(params.name) : undefined;
  return method === 'tools/call' && name !== undefined
    ? { ...message, params: { ...params, name } }
    : message;
}

/** Applies the aliases to a JSON-RPC request body (one message or a batch). */
export function resolveToolAliases(body: unknown): unknown {
  return Array.isArray(body) ? body.map(rename) : rename(body);
}
