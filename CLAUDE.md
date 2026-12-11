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
repository wires OAuth, per-user storage and HTTP/MCP transport around it. Its stateless
single-user sibling is [`habits-share-server`](https://github.com/improvemess/habits-share-server);
keep the read tools, `fields` handling and TSV output behaviorally identical (shared code lives in
the lib's `habit-overview` domain).

### Trust model and storage

- habits-server is blind; this server is a *friend* that holds the share keys. The operator can
  read habits while a request is processed. Keep every doc and UI text honest about that.
- **No user database.** A random 128-bit connect code (shown once) is turned via HKDF into
  `blobId` + `blobKey`. The server stores only `blobId` + the AES-256-GCM ciphertext of the user's
  `ShareEntry[]`; `blobKey` lives only inside the user's OAuth tokens (JWE).
- **Never log** invite URLs, share keys, connect codes or tokens, and never put them in error
  messages.
- Redeeming an invite is the irreversible step: decrypt the blob first, then redeem, then write.

### Outbound requests (SSRF guard)

All requests to habits-servers must go through `createSafeFetch` from `src/security/` (pass it
as `fetchImpl` to `ShareSyncService.createInstance`), and invite hosts are checked with
`assertSafeShareHost`. Errors are `UnsafeShareHostError` (typed `reason`, message never contains
paths, queries or fragments). `ALLOWED_SHARE_HOSTS` (comma-separated, `*.example.com` allowed,
empty = any public host) is parsed into `config.allowedShareHosts`. See
[docs/threat-model.md](docs/threat-model.md).

### Test conventions

- Tests use `supertest` against a real Express app (`createApp()`); inject collaborators as
  parameters with `vi.fn()` instead of module-level `vi.mock`.
- `src/__tests__/setup.ts` sets the environment for tests.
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
