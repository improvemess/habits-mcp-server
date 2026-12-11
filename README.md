# habits-mcp-server

Multi-tenant remote MCP server (OAuth) for reading end-to-end encrypted
[Improvemess Habits](https://github.com/improvemess/habits) shares.

A user connects Claude.ai (or any MCP client) to one public instance via OAuth and adds the shares
(invite links) that friends gave them. Each user sees only the shares they added.

> **Status:** under construction. The repository currently contains the project skeleton; the
> features are tracked in the [issues](https://github.com/improvemess/habits-mcp-server/issues).

## Architecture and trust model

- `habits-server` stays end-to-end encrypted and blind: it only ever sees ciphertext.
- This server acts like a **friend** of the sharer. It holds the share keys and decrypts a share
  while a request is processed, using
  [`@improvemess/lib-habits-share`](https://github.com/improvemess/lib-habits-share). The operator
  of an instance can therefore read your habits during a request; `habits-server` cannot.
- There is **no user database.** A random 128-bit *connect code* (shown once) is turned via HKDF
  into a `blobId` and a `blobKey`. The server stores only the `blobId` and the ciphertext of the
  user's share list; the `blobKey` lives only inside the user's OAuth tokens.
- If you would rather run your own stateless single-user server, see
  [`habits-share-server`](https://github.com/improvemess/habits-share-server).

## Security

Outbound requests to share servers are guarded against SSRF (https only, no private or metadata
addresses, validated redirects, pinned connections, timeout and size cap). Set
`ALLOWED_SHARE_HOSTS` (comma-separated host names, `*.example.com` allowed; empty = any public
host) to restrict an instance to known habits-servers. See the
[threat model](docs/threat-model.md) for assets, actors, mitigations and residual risks.

## Development

```bash
npm ci
npm run dev    # run with tsx
npm test       # build + tests with coverage (80% threshold)
npm run lint
```

Requires Node 22 or newer. `@improvemess/lib-habits-share` is published to GitHub Packages, so
`npm ci` needs `NODE_AUTH_TOKEN` set to a token with `read:packages`.

Pull request titles follow [Conventional Commits](https://www.conventionalcommits.org/) and drive
`semantic-release` on `main`; never bump versions by hand. A release builds and pushes
`ghcr.io/improvemess/habits-mcp-server`.
