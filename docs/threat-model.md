# Threat model

This document describes what the public, multi-tenant habits-mcp-server protects, against whom,
and what it deliberately does not protect. It is the reference for the hardening work tracked in
[issue 9](https://github.com/improvemess/habits-mcp-server/issues/9).

## Assets

| Asset                                     | Where it lives                                             | Why it matters                                  |
| ----------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------- |
| Habit data of a user's shares             | habits-server (ciphertext), server memory while processing | Personal and potentially sensitive              |
| Share keys (`#k=` of invite links)        | Encrypted blob, memory while a request runs                | Anyone holding one can decrypt that share       |
| Reader tokens issued by habits-server     | Encrypted blob                                             | Read access to the ciphertext of a share        |
| Connect code (128 bit, shown once)        | Only with the user                                         | Derives `blobId` and `blobKey`                  |
| `blobKey`                                 | Only inside the user's OAuth tokens (JWE)                  | Decrypts the user's blob                        |
| Encrypted blob (`blobId` plus ciphertext) | Server storage                                             | Contains share keys and reader tokens           |
| `JWT_SECRET`                              | Server environment                                         | Source of the keys that protect OAuth tokens    |
| Availability and the operator's network   | The instance and its internal network                      | Must not be usable as a proxy into the intranet |

## Trust model

- habits-server is blind. It stores ciphertext only and never learns share keys.
- This server acts like a friend of the sharer: it holds the share keys and decrypts a share while
  a request is processed. **The operator can read habits while a request is processed;
  habits-server cannot.** A user who does not accept this should run the stateless single-user
  [habits-share-server](https://github.com/improvemess/habits-share-server) themselves.
- There is no user database. The server stores only `blobId` and ciphertext, so a copy of the
  storage alone reveals nothing without the per-user `blobKey`.
- Redeeming an invite is irreversible, so the blob is decrypted first, then the invite is
  redeemed, then the blob is written.

## Actors and mitigations

### Malicious user

Wants to use the instance to attack others, the operator's network, or exhaust resources.

- **SSRF through an invite link.** The invite link names the habits-server the instance contacts.
  The `src/security/` guard only allows https (plain http solely behind an explicit test/dev
  option), resolves the host and rejects private, loopback, link-local, CGNAT, multicast,
  unique-local, reserved, IPv4-mapped IPv6, NAT64, 6to4 and metadata addresses (including IP
  literals and decimal/hex/octal forms, which are normalised by the URL parser). A single bad
  address in a DNS answer rejects the host. Redirects are handled manually (at most 3), every hop is
  validated again and credentials are dropped when a redirect leaves the origin. The connection is
  pinned to the validated address, so a second DNS answer (DNS rebinding) cannot redirect it. A
  timeout and a response size cap bound each request. An optional `ALLOWED_SHARE_HOSTS` allow-list
  restricts the instance to known habits-servers.
- **Resource exhaustion and abuse of OAuth endpoints.**
  - `/authorize`, `/authorize/consent`, `/token` and `/register` and the `/shares/api` login and
    write requests are rate limited per client IP (`TRUST_PROXY` must match the deployment).
  - `add_share` (MCP tool and web API share one counter) is limited per vault:
    `ADD_SHARE_MAX_PER_HOUR`, default 10, in memory. Every attempt whose link parses counts,
    successful or not, because each one costs DNS and a request to a habits-server. Counters
    reset on restart, which is acceptable because the limit only bounds abuse.
  - **Update on redeem.** An invite for a share id already in the vault replaces that entry's key,
    reader token, server URL and date (the label stays). This adds no new power: only someone
    holding a fresh invite from the sharer can do it, only in their own vault, and
    end-to-end encryption is unchanged (habits-server never sees the key). The share id is only
    known after redeeming, so the pre-redeem cap check stays conservative; an update never counts
    against the cap when the list is written.
  - Storage per vault is bounded by `MAX_SHARES_PER_BLOB` (default 50) and `MAX_BLOB_BYTES`
    (default 131072). Both are checked before an invite is redeemed, so hitting a cap never burns
    an invite. The number of vaults is bounded indirectly: creating one needs a write that passes
    the per-IP limits, each vault is at most 128 KiB by default and the retention cleanup removes
    unused ones.
  - **Registered OAuth clients are not capped, deliberately.** Client registration is stateless:
    the `client_id` is an encrypted token that carries the redirect URIs and name, and the server
    stores nothing per client. A registration therefore consumes no server storage or memory, so a
    global counter would only add state and let one attacker lock everybody else out of
    registering. Abuse is bounded per IP by the `/register` rate limit, per client by at most 5
    redirect URIs, and by the body size limit.

### Malicious sharer or habits-server

Controls the response to every request the instance makes for a share.

- Responses are size-capped and time-limited, redirects cannot reach internal hosts, and the guard
  runs for every request made by `@improvemess/lib-habits-share`.
- Content is end-to-end encrypted and authenticated by the library; a hostile server can withhold
  or replay data but cannot forge habits.
- A hostile server learns that the instance's IP address reads the share and when. It never
  learns who the user is.

### Network attacker

- All outbound share requests require TLS with certificate validation; there is no way to disable
  it from a request.
- Inbound TLS is terminated by the operator's reverse proxy; the deployment documentation must
  require it.
- OAuth tokens are JWEs, so intercepted tokens are opaque but replayable until they expire.

### Curious operator

- Can read habits and share keys while a request is processed, and can change the code. This is
  inherent to the friend model and is stated in the README and on the consent page.
- Cannot read stored blobs at rest without the `blobKey`, which is never stored.
- Logs must not reveal secrets: invite URLs, share keys, connect codes and tokens never go into log
  lines or error messages. `UnsafeShareHostError` messages contain a reason and at most a host
  name, never a path, query or fragment. The access log prints the remote address, method, path
  without query string, status, size and user agent. It omits the query string (OAuth `state`, PKCE),
  the `Referer` and `Authorization` headers and the share id in `DELETE /shares/api/shares/:id`.
  Blob ids are never logged. The final Express error handler logs only a status code and answers
  generically, because body-parser errors quote the offending request body. The cleanup job logs
  counts only. A test (`src/logging.test.ts`) drives every route and tool with sentinel secrets and
  asserts that none of them appears in console or access-log output.
- Data minimisation: users can delete their whole vault themselves (`delete_all_shares` tool with
  `confirm: true`, or the "Delete all my data" section on `/shares/add`, which needs the session,
  the CSRF token and an explicit confirmation). If this server was connected as a friend, both
  first end the friendships, decline pending requests and remove the device key on every
  habits-server (the user still holds `blobKey`, which the cleanup does not); this is best effort,
  the vault is deleted either way and the response lists what could not be removed, which then
  expires on habits-server on its own. Vaults not used for `BLOB_RETENTION_DAYS` (default
  365, 0 disables) are deleted automatically at startup and every `CLEANUP_INTERVAL_HOURS` (default
  24). Listing shares, reading habits and adding or removing shares count as use. The cleanup has
  no `blobKey`, so it deletes the vault and with it the identity key without telling habits-server;
  the orphaned identity and its friendships expire there after habits-server's own retention for
  unused device keys (12 months, `IDENTITY_RETENTION_DAYS`). The default `BLOB_RETENTION_DAYS=365`
  matches it on purpose, so a vault is not deleted long before its identity would expire.

### Stolen blob file

- Without the `blobKey` (held only in the user's tokens, derived from the connect code), blobs are
  AES-256-GCM ciphertext. An attacker cannot read share keys, but can delete or roll back blobs
  (an availability concern). A blob is only protected as strongly as the 128-bit connect code, so
  offline guessing is infeasible.

### Stolen JWT_SECRET

- Allows forging and decrypting OAuth tokens, and therefore obtaining `blobKey`s of anyone whose
  token the attacker also sees. Combined with a stolen blob file, all shares of all users are
  exposed. Mitigations: keep the secret out of the image and logs, rotate it (which invalidates
  every session; users reconnect with their connect code), and keep the blob store separate from
  the secret.

## Residual risks

- The operator is trusted while a request runs (by design).
- A compromised instance exposes the share keys of everyone who made a request during the
  compromise.
- DNS and the system resolver are trusted to return honest answers for allowed hosts; pinning
  prevents rebinding but not a poisoned first answer. The allow-list is the strong control.
- IP-range lists are static. New special-purpose ranges need a code change.
- Streaming responses are capped by size and total time, not by transfer rate.
- OAuth tokens are replayable until they expire; they cannot be revoked individually.
- Deleting a vault does not invalidate tokens (there is no token state); they simply find an empty
  vault and, if the user adds shares again, a new one is created under the same connect code.
- Deletion is a plain unlink of the vault file. Backups and copy-on-write file systems may keep
  old ciphertext; it stays useless without the `blobKey`, which is never stored.
- The `add_share` counter is per process and in memory: with several instances the effective limit
  is multiplied, and a restart resets it.
- The in-memory request pipeline is not hardened against side channels on shared hosts.

## Status of issue 9

| Item                                                              | Status                                                      |
| ----------------------------------------------------------------- | ----------------------------------------------------------- |
| SSRF guard, optional `ALLOWED_SHARE_HOSTS`                        | Mitigated                                                   |
| Rate limits on `/authorize`, `/token`, `/register`, web API login | Mitigated (per IP)                                          |
| Rate limit on `add_share` (tool and web API)                      | Mitigated (per vault, `ADD_SHARE_MAX_PER_HOUR`)             |
| Limits for shares per blob and blob size                          | Mitigated (`MAX_SHARES_PER_BLOB`, `MAX_BLOB_BYTES`)         |
| Limit on registered clients                                       | Not needed, see "Resource exhaustion" above                 |
| Delete the own blob                                               | Mitigated (`delete_all_shares`, `DELETE /shares/api/blob`)  |
| Automatic cleanup of unused blobs                                 | Mitigated (`BLOB_RETENTION_DAYS`, `CLEANUP_INTERVAL_HOURS`) |
| Logging review (morgan, error handler)                            | Mitigated and covered by a sentinel test                    |
