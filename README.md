# habits-mcp-server

Multi-tenant remote MCP server (OAuth) for reading end-to-end encrypted
[Improvemess Habits](https://github.com/improvemess/habits) shares.

A user connects Claude.ai (or any MCP client) to one public instance via OAuth and adds the shares
(invite links) that friends gave them. Each user sees only the shares they added.

## Documentation

- [User guide](docs/user-guide.md): connect Claude.ai or Claude Code, the connect code, add and
  remove shares.
- [Privacy statement](docs/privacy.md): what is stored, retention and deletion.
- [Deployment](docs/deployment.md): Docker with a persistent volume, reverse proxy, backups,
  secret rotation.
- [Threat model](docs/threat-model.md).
- [The MCP server as a friend](docs/mcp-as-friend.md): proposal for link-less sharing with a friends link.

## Architecture and trust model

- `habits-server` stays end-to-end encrypted and blind: it only ever sees ciphertext.
- This server acts like a **friend** of the sharer. It holds the share keys and decrypts a share
  while a request is processed, using
  [`@improvemess/lib-habits-share`](https://github.com/improvemess/lib-habits-share). The operator
  of an instance can therefore read your habits during a request; `habits-server` cannot.
- There is **no user database.** A random 128-bit _connect code_ (shown once) is turned via HKDF
  into a `blobId` and a `blobKey`. The server stores only the `blobId` and the ciphertext of the
  user's share list; the `blobKey` lives only inside the user's OAuth tokens.

## Tools

| Tool                | Scope                               | Purpose                                                                 |
| ------------------- | ----------------------------------- | ----------------------------------------------------------------------- |
| `add_share`         | `habits-share:manage`               | Redeem an invite link; adds the share, or updates it if already listed  |
| `remove_share`      | `habits-share:manage`               | Remove a share by share id or exact label                               |
| `list_shares`       | `habits-share:read` or `...:manage` | List share id, label, habits-server host and date added                 |
| `delete_all_shares` | `habits-share:manage`               | Delete your whole share list from the server (`confirm: true` required) |

`add_share` order: parse the link, check the host (SSRF guard), decrypt your share list, check the
share cap, redeem the invite, write the list. If the redeemed share is already in your list (for
example after the sharer rotated its key), the entry is **updated** (key, reader token, server and
date; the label is kept unless you give a new name) instead of rejected, and an update never counts
against the share cap. This is safe because only someone holding a fresh invite from the sharer can
do it, and only in their own list; end-to-end encryption does not change. A wrong connect code therefore never burns an
invite. If saving fails after the redeem, the invite is used up and the sharer must create a new
one; the error says so. Keys and reader tokens are never returned or logged. **Pasting an invite
link into the chat sends its share key to the LLM provider**; the tool description points to the
web page `/shares/add` as the safer path.

### Read tools

Both read tools need the `habits-share:read` scope, aggregate over all shares in your vault and answer
as TSV with a header row. Both take an optional `fields` array; without it only a small default
set of columns is returned.

- `habits_share_list`: one row per share (default `shareId,label,status,name,currentStatus,currentStreakDays`).
  A share that is revoked or unreachable is listed with status `error` and does not fail the list.
  An empty vault yields only the header row.
- `habits_share_get_entries` (`habit` = share id or label, optional `since` revision): a one-row
  summary plus a table of entries (`date,state,value`). Unknown shares answer `Unknown share`.

## Security

Outbound requests to share servers are guarded against SSRF (https only, no private or metadata
addresses, validated redirects, pinned connections, timeout and size cap). Set
`ALLOWED_SHARE_HOSTS` (comma-separated host names, `*.example.com` allowed; empty = any public
host) to restrict an instance to known habits-servers. See the
[threat model](docs/threat-model.md) for assets, actors, mitigations and residual risks.

### Limits, privacy and data deletion

- `add_share` is limited to `ADD_SHARE_MAX_PER_HOUR` attempts per vault and hour (default 10),
  for the tool and the web page together. A vault holds at most `MAX_SHARES_PER_BLOB` shares
  (default 50) and `MAX_BLOB_BYTES` bytes (default 131072). Caps are checked before an invite is
  redeemed, so hitting one never burns an invite.
- **Delete your data:** call the `delete_all_shares` tool with `confirm: true`, or sign in on
  `/shares/add` and use "Delete all my data" (a warning and a confirmation checkbox guard it).
  The vault file with all share keys and reader tokens is removed; existing tokens then simply see
  an empty list. This cannot be undone. If this server is registered as a friend on a
  habits-server, the friendships and the device key are removed there first (best effort; the
  response says what is left).
- **Retention:** a vault that has not been used (listing, reading, adding or removing shares) for
  `BLOB_RETENTION_DAYS` days (default 365; `0` disables) is deleted automatically. The cleanup runs
  at startup and every `CLEANUP_INTERVAL_HOURS` hours (default 24) and logs only a count. It
  cannot deregister a friend identity (it has no key); habits-server expires unused identities
  after 12 months, which is why the default is 365 days.
- OAuth clients are not capped: registration is stateless (the `client_id` is an encrypted token),
  so it stores nothing; `/register` is rate limited per IP. See the
  [threat model](docs/threat-model.md).

## OAuth flow

The MCP endpoint `/mcp` (Streamable HTTP, stateless) is protected by OAuth 2.1 with PKCE (S256
only):

1. An MCP client discovers `/.well-known/oauth-protected-resource/mcp` and
   `/.well-known/oauth-authorization-server`, and registers itself at `/register` (Dynamic Client
   Registration).
2. It sends the user to `/authorize`. The consent page lets the user _create a new connect code_
   (shown once, with a required "I stored it" confirmation) or _enter an existing one_. The code is
   never stored, logged or put into a URL; it is turned via HKDF into `blobId` + `blobKey`.
3. The client exchanges the authorization code at `/token` and later refreshes tokens
   (`refresh_token` grant; every exchange issues a new pair).

Scopes: `habits-share:read` and `habits-share:manage` (all granted when none is requested).

Design notes:

- **Stateless clients.** The `client_id` is an encrypted token carrying the registered redirect URIs
  and name, so there is no client table. Redirect URIs must be `https` or `http` on a loopback host,
  at most 5 per client. All clients are public (PKCE, no secret).
- **Tokens.** Access (1 hour) and refresh (30 days) tokens are encrypted JWTs (JWE `dir`/`A256GCM`,
  key derived from `JWT_SECRET` via HKDF, one key per token kind) carrying `blobId`, `blobKey`,
  client id and scopes. There is no server-side token state, hence no revocation list: a refresh
  token stays valid until it expires; rotating `JWT_SECRET` invalidates everything.
- **Authorization codes** live in memory only (5 minutes, single use, bound to client, redirect URI
  and PKCE challenge) because they carry the `blobKey`. A restart drops pending logins.
- **Consent page.** Server-rendered HTML without scripts, a per-response CSP nonce,
  `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and CSRF protection (double submit: a
  `SameSite=Strict` cookie must match the nonce inside the encrypted request token). `/authorize`,
  `/authorize/consent`, `/token` and `/register` are rate limited. Access logs omit query strings.
- A wrong or malformed connect code always yields the same generic error; the vault is not
  consulted, so the page never reveals whether a vault exists.

## Web page to add shares

`<PUBLIC_BASE_URL>/shares/add` adds an invite link without passing its key through a chat (the
key sits in the invite's `#k=` fragment, which browsers never send to a server).

- **Deep link** (for the Habits app): `<PUBLIC_BASE_URL>/shares/add#<invite-url>`, where
  `<invite-url>` is the complete invite link including its own `#k=...&v=1`. A percent-encoded
  form and `#invite=<url-encoded invite url>` are also accepted. An inline script (CSP nonce)
  reads the fragment, removes it at once with `history.replaceState`, and keeps it only in a
  JavaScript variable (never in storage or the DOM) until the user is signed in.
- **Sign in** with the connect code. The server derives the vault and sets a 15 minute session: an
  encrypted JWE (own HKDF key) with `blobId` and `blobKey` in an `HttpOnly`, `SameSite=Strict`
  cookie (`Secure` over https, path `/shares`). Wrong or malformed codes give the identical
  generic error; the vault is not consulted.
- **CSRF.** `SameSite=Strict` cookie, JSON-only bodies (no CORS headers are sent, so cross-site
  pages cannot send them) and a double-submit `X-CSRF-Token` header that must equal the nonce
  inside the session.
- **Headers.** CSP with nonce and no `unsafe-inline` (`default-src 'none'`, `connect-src 'self'`,
  `frame-ancestors 'none'`), `Referrer-Policy: no-referrer`, `Cache-Control: no-store`,
  `X-Frame-Options: DENY`. Login (10 per 15 minutes) and write requests (30) are rate limited.
- **API** (`/shares/api/*`): `POST login`, `POST logout`, `GET session`, `GET shares`,
  `POST shares` (`inviteUrl`, `displayName?`; answers `{share, outcome}` with 201 for `added`, 200 for `updated`), `DELETE shares/:shareId`, `DELETE blob` (body
  `{"confirm": true}`; deletes the whole vault and ends the session). Errors: rate limited 429,
  consumed or expired invite 410 (ask the sharer for a new one), unsafe host or invalid invite
  400, share limit 422, saved-after-redeem failure 500 (the invite is used up, ask for a new one).
  The list shows label, server host and date, never keys or tokens.

## Configuration

Copy `.env.example` to `.env`.

| Variable                 | Required | Description                                                                        |
| ------------------------ | -------- | ---------------------------------------------------------------------------------- |
| `JWT_SECRET`             | yes      | Source of the key that encrypts all tokens (HKDF)                                  |
| `PUBLIC_BASE_URL`        | yes      | Public origin, e.g. `https://habits-mcp.example.com` (https, or http on localhost) |
| `DATA_DIR`               | no       | Directory for the encrypted vault files (default `./data`)                         |
| `PORT`                   | no       | Listen port (default `3000`)                                                       |
| `TRUST_PROXY`            | no       | Number of reverse proxies in front (default `0`), for per-client rate limits       |
| `ALLOWED_SHARE_HOSTS`    | no       | Comma-separated habits-server hosts invites may point to (empty = any public host) |
| `MAX_SHARES_PER_BLOB`    | no       | Most shares per vault (default `50`)                                               |
| `MAX_BLOB_BYTES`         | no       | Largest sealed vault in bytes (default `131072`)                                   |
| `ADD_SHARE_MAX_PER_HOUR` | no       | `add_share` attempts per vault and hour (default `10`)                             |
| `BLOB_RETENTION_DAYS`    | no       | Delete vaults unused this many days (default `365`, `0` disables)                  |
| `CLEANUP_INTERVAL_HOURS` | no       | Hours between cleanup runs (default `24`)                                          |
| `INBOX_THROTTLE_SECONDS` | no       | Minimum seconds between two inbox runs per vault (default `60`)                    |
| `DEFAULT_HABITS_SERVER`  | no       | habits-server pre-filled on `/friend` (default `https://habits.improvemess.com`)   |

The Docker image sets `DATA_DIR=/data` and declares it a volume; see [Deployment](docs/deployment.md).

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
