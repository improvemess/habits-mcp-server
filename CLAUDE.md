# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev                         # Run with tsx (no build needed)
npm run build                       # Compile TypeScript to dist/
npx vitest run                      # All tests
npx vitest run src/app              # Single file
npm test                            # build + tests with coverage (80% threshold)
npm run lint                        # ESLint + Prettier + tsc --noEmit + knip + markdownlint
```

The package is **ESM-only**: relative imports need explicit `.js` extensions. It needs Node ≥ 22.

## Architecture

A public, **multi-tenant** remote MCP server for reading end-to-end encrypted
[Improvemess Habits](https://github.com/improvemess/habits) shares. All decryption and sync logic
lives in [`@improvemess/lib-habits-share`](https://github.com/improvemess/lib-habits-share); this
repository wires OAuth, per-user storage and HTTP/MCP transport around it. The read logic
(listing/reading shares, `fields` handling, TSV output) lives in the lib's `habit-overview`
domain.

### Trust model and storage

- habits-server is blind; this server is a _friend_ that holds the share keys. The operator can
  read habits while a request is processed. Keep every doc and UI text honest about that.
- **No user database.** A random 128-bit connect code (shown once) is turned via HKDF into
  `blobId` + `blobKey`. The server stores only `blobId` + the AES-256-GCM ciphertext of the user's
  `ShareEntry[]`; `blobKey` lives only inside the user's OAuth tokens (JWE).
- **Never log** share keys, connect codes or tokens, and never put them in error messages.
- Shares are added **only** by grants from friends (`InboxService`). There are no invite links;
  do not add a tool, page or endpoint that redeems them. Entries with `source: 'invite'` from
  earlier versions must stay readable and removable.
- Limits and retention come from `config.ts` env vars (`MAX_SHARES_PER_BLOB`, `MAX_BLOB_BYTES`,
  `BLOB_RETENTION_DAYS`, `CLEANUP_INTERVAL_HOURS`); `createApp()` takes `limits` for tests. Every
  cap must be checked **before** a grant is redeemed. Anything that reads or writes a vault must
  `touch` it (retention cleanup in `src/vault/cleanup.ts`, started from `index.ts`, not from
  `createApp`).
- Users can delete their vault (`delete_all_shares` tool, `DELETE /shares/api/blob`). OAuth clients
  are deliberately not capped (stateless registration); see `docs/threat-model.md`.
- `src/logging.test.ts` drives every route and tool with sentinel secrets; when you add a route or
  tool, add it there. The final error handler in `app.ts` must never echo or log error messages.
- The vault is a versioned document `{ version: 2, identities, friends, shares }`
  (`src/vault/vault-document.ts`); with emoji verification records it is version 3 with
  `verifications`, otherwise still written as 2 so that earlier releases can read it. v1
  (`{ shares }`, envelope byte 1) is read too; unknown versions fail closed. Use `updateVault` to
  change identities/friends and `updateShares` to change only shares. Keep new fields optional and
  count new data against the size budget in `src/vault/seal.ts`.
- Redeeming a grant is the irreversible step: decrypt the blob first, then redeem, then write.

### Outbound requests (SSRF guard)

All requests to habits-servers must go through `createSafeFetch` from `src/security/` (pass it
as `fetchImpl` to `ShareSyncService.createInstance`), and habits-server hosts are checked with
`assertSafeShareHost`. Errors are `UnsafeShareHostError` (typed `reason`, message never contains
paths, queries or fragments). `ALLOWED_SHARE_HOSTS` (comma-separated, `*.example.com` allowed,
empty = any public host) is parsed into `config.allowedShareHosts`. See
[docs/threat-model.md](docs/threat-model.md).

### OAuth and MCP

- [src/oauth/](src/oauth) implements the SDK's `OAuthServerProvider`
  ([provider.ts](src/oauth/provider.ts)); `mcpAuthRouter` + `requireBearerAuth` are wired in
  [src/app.ts](src/app.ts). Clients are stateless (the `client_id` is a JWE), tokens are JWEs
  ([token-codec.ts](src/oauth/token-codec.ts), one HKDF key per purpose), authorization codes are
  in-memory only ([auth-code-store.ts](src/oauth/auth-code-store.ts)).
- The consent page ([consent-page.ts](src/oauth/consent-page.ts),
  [consent-router.ts](src/oauth/consent-router.ts)) carries its state in an encrypted hidden field
  and a double-submit CSRF cookie; CSP with nonce. Wrong connect codes must always give
  the same generic error. Never log request bodies or query strings (the access log prints paths
  only).
- MCP tools get the caller's vault from [src/mcp/auth-context.ts](src/mcp/auth-context.ts):
  `requireMcpScope(scope)` and `requireMcpBlob()` -> `{ blobId, blobKey }`. Add tools in
  [src/mcp/tools/index.ts](src/mcp/tools/index.ts) (`registerTools(server, deps)`).
- Share management lives in [src/shares/share-management.ts](src/shares/share-management.ts)
  (`ShareManagementService`: `removeShare`, `listShares`, `deleteAll`, typed errors), independent
  of transport; the MCP tools are in
  [src/mcp/tools/share-management.ts](src/mcp/tools/share-management.ts) (`remove_share` and
  `delete_all_shares` need `habits-share:manage`). `habits_share_list` is the only list tool; renamed or
  merged tools keep their old name in [aliases.ts](src/mcp/tools/aliases.ts). Tool texts use the
  words of the design's `WORDS.md` (no "grant" or "stale key"); shared ones are in
  [wording.ts](src/mcp/tools/wording.ts).
- The habit card ([src/mcp/apps/](src/mcp/apps), MCP Apps) is a self-contained page without
  dependencies (the official SDK needs the MCP SDK v2). Its data goes into the result's `_meta`,
  not `structuredContent`: some clients give the model that instead of the text answer. It never
  contains ids, keys, tokens or fingerprints.
  `createApp({ syncService, shareHostOptions })` injects the `ShareSyncService` and SSRF options.
- The web pages: the consent page and `/friend` ([src/web/](src/web)). `/friend` is static HTML per
  view ([page.ts](src/web/friend/page.ts)) plus a nonced client script
  ([script.ts](src/web/friend/script.ts) and `client-*.ts`, `String.raw` browser JavaScript that is
  not type-checked; `friend-router.test.ts` checks that it parses and finds its element ids). The
  consent page has a small script of its own ([consent-script.ts](src/oauth/consent-script.ts)).
  Texts are in `src/web/i18n/{en,de}.ts` (parity is tested), styles in `src/web/ui/styles.ts`,
  headers in `src/web/security.ts`; design and word list are in improvemess/habits
  `docs/design/friends/`.
  Session = JWE cookie (`session` token purpose, 15 min, blobId + blobKey + csrf), CSRF =
  JSON-only + `X-CSRF-Token` double submit. Reuses `applyPageSecurity`/`layout` from the consent
  page.
- Link-less sharing: `IdentityService` (`src/identity/`) registers and signs in the vault's device
  identity per habits-server; `FriendService` (`src/friends/`) and the `/friend` page
  (API in `src/web/friend-routes.ts`, router in `src/web/shares-router.ts`, under `/shares/api/*`)
  issue friends links and confirm requests. This server is always the issuer of the emoji
  verification (habits-server `docs/link-less-sharing.md` 3.8): the record is stored before the link
  gets `sas=1`, and locked (`src/friends/verification-store.ts`) before anything is revealed;
   `InboxService` (`src/inbox/`) applies grants at the start of read tools (throttled, only with
  `habits-share:manage`).
  See `docs/mcp-as-friend.md`.
- Tests get a bearer for any vault identity with `bearer(identity?, scopes?)` from
  `src/__tests__/auth.ts`, or run the whole flow with `completeFlow(app)` from
  `src/__tests__/oauth-flow.ts`. Create a fresh `createApp()` per test (rate-limit counters).

### Test conventions

- Tests use `supertest` against a real Express app (`createApp()`); inject collaborators as
  parameters with `vi.fn()` instead of module-level `vi.mock`.
- `src/__tests__/setup.ts` sets `JWT_SECRET`, `PUBLIC_BASE_URL` and `DATA_DIR` for tests.
- Coverage threshold is 80% on all metrics. No `test.only`/`describe.only`.

### ESLint rules worth knowing

Explicit return types, explicit member accessibility (constructors excluded), no `any`, no
non-null assertions outside tests, strict boolean expressions, exhaustive `switch`, kebab-case
filenames, static members before the constructor before instance methods.

## CI / Release process

PR titles follow Conventional Commits and drive `semantic-release` on `main` (`feat` = minor,
`fix`/`perf` = patch, `!` = major). A release builds and pushes
`ghcr.io/improvemess/habits-mcp-server`. Never bump versions by hand. Because
`@improvemess/lib-habits-share` is published to GitHub Packages, every `npm ci` (CI jobs, the
Docker build) needs an authenticated token — see [.npmrc](.npmrc) and the `secrets: npmtoken=...`
build-secret mount in [Dockerfile](Dockerfile).
