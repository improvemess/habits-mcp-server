# Threat model

This document describes what the public, multi-tenant habits-mcp-server protects, against whom,
and what it deliberately does not protect. It is the reference for the hardening work tracked in
[issue 9](https://github.com/improvemess/habits-mcp-server/issues/9).

## Assets

| Asset                                     | Where it lives                                             | Why it matters                                  |
| ----------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------- |
| Habit data of a user's shares             | habits-server (ciphertext), server memory while processing | Personal and potentially sensitive              |
| Share keys (from grants)                  | Encrypted blob, memory while a request runs                | Anyone holding one can decrypt that share       |
| Reader tokens issued by habits-server     | Encrypted blob                                             | Read access to the ciphertext of a share        |
| Connect code (128 bit, shown once)        | Only with the user                                         | Derives `blobId` and `blobKey`                  |
| `blobKey`                                 | Only inside the user's OAuth tokens (JWE)                  | Decrypts the user's blob                        |
| Encrypted blob (`blobId` plus ciphertext) | Server storage                                             | Contains share keys and reader tokens           |
| Identity private keys (friends path)      | Inside the encrypted blob                                  | Open grants, i.e. receive new share keys        |
| Friend pins and friend graph              | Blob (pins), habits-server (who is friends with whom)      | Decide whose grants are accepted; metadata      |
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
- Shares arrive only as grants from confirmed friends; no share key passes through a chat, a form
  or a URL of this server. Redeeming a grant is irreversible, so the blob is decrypted first, then
  the grant is redeemed, then the blob is written.

## Actors and mitigations

### Malicious user

Wants to use the instance to attack others, the operator's network, or exhaust resources.

- **SSRF through a habits-server address.** The user names the habits-server on `/friend`, and
  stored shares carry it. The `src/security/` guard only allows https (plain http solely behind an explicit test/dev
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
  - Storage per vault is bounded by `MAX_SHARES_PER_BLOB` (default 50) and `MAX_BLOB_BYTES`
    (default 131072). Both are checked before a grant is redeemed, so hitting a cap never burns
    a grant. The number of vaults is bounded indirectly: creating one needs a write that passes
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
- Logs must not reveal secrets: share keys, connect codes and tokens never go into log
  lines or error messages. `UnsafeShareHostError` messages contain a reason and at most a host
  name, never a path, query or fragment. The access log prints the remote address, method, path
  without query string, status, size and user agent. It omits the query string (OAuth `state`, PKCE),
  the `Referer` and `Authorization` headers and the share id in `DELETE /shares/api/shares/:id`.
  Blob ids are never logged. The final Express error handler logs only a status code and answers
  generically, because body-parser errors quote the offending request body. The cleanup job logs
  counts only. A test (`src/logging.test.ts`) drives every route and tool with sentinel secrets and
  asserts that none of them appears in console or access-log output.
- Data minimisation: users can delete their whole vault themselves (`delete_all_shares` tool with
  `confirm: true`, or the "Delete all my data" section on `/friend`, which needs the session,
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

## Link-less sharing (friends path)

The design is in [mcp-as-friend.md](mcp-as-friend.md). End-to-end encryption does not change: the
operator can still read habits while a request runs, habits-server is still blind and never sees a
share key in the clear.

- **Identity key at rest.** The X25519 and Ed25519 private keys are inside the vault, sealed with
  `blobKey`, which exists only in the user's tokens. A stolen blob file or backup does not open
  grants. While a request runs the key is in memory like any share key. A stolen `JWT_SECRET`
  together with a seen token and a copy of the blob exposes it, as for share keys. The identity can be replaced by registering a new one (`IdentityService.rotateIdentity`, not exposed in the UI yet); the old one is then deregistered.
- **Key swap at first contact.** A malicious habits-server (or anyone who can rewrite the friends
  link) could present a wrong key. Mitigations: the fingerprint is recomputed locally from the
  keys and never taken from the server's claim; the link carries it so the app can pin it; the
  user compares seven emojis (or the safety number) on both sides; this server's side is always
  manual (a friend request is accepted only on `/friend`, by the user answering "They match" to
  what is shown there, or "Later", which leaves the friend marked as not checked), and the accept
  call is rejected if that no longer belongs to the request. A link whose fingerprint the server
  contradicts is never issued. A modified link in transit remains the residual risk the manual
  comparison covers.
- **Emoji comparison.** The emojis are short, so this server commits to a random value before it
  sees the other one, and locks each value to one request in the vault before revealing it (see
  [mcp-as-friend.md](mcp-as-friend.md)). The unrevealed values are sealed with the private keys. A
  server that strips the values can only force the comparison of the safety number, which the page
  announces.
- **Pinned friends.** The root keys of an accepted friend are pinned in the vault. Grants are
  opened only if the sender device verifies from that root (endorsement chain checked locally with
  the lib), so a hostile habits-server cannot make this server accept a grant from a key it chose.
- **Metadata (friend graph).** habits-server learns that the identity of a user is friends with
  other persons, which shares they grant, and when the identity signs in (that is, when the user
  uses a tool). The operator of this server can see the same while handling
  requests. The privacy statement says so.
- **Orphaned identities.** A lost connect code or a vault removed by the retention cleanup leaves an
  identity and friendships on habits-server that nobody can use or deregister (no `blobKey`). They
  expire there after 12 months of non-use (`IDENTITY_RETENTION_DAYS`); pending grants expire after
  90 days. The user's own deletion deregisters first. `BLOB_RETENTION_DAYS` defaults to 365 to
  match.
- **Lazy inbox processing.** Grants can only be opened while a request carries `blobKey`, so they
  wait on habits-server until the next tool call of a token with `habits-share:manage`, or until the
  signed-in `/friend` page asks for them while it is visible (throttled per vault, one run at a
  time); a read-only token never redeems or writes a share. Grants
  that fail verification are skipped, not discarded. The redeem is irreversible, so caps and size
  are checked first and a failed write after the redeem is reported (the sharer shares again).
  Nothing runs without a valid token or web session of the user.
- **Abuse.** Friend codes are single use and expire; a request needs the user's explicit
  confirmation; habits-server and this server rate-limit (link creation has an extra per-IP
  limit). Vault caps: 10 identities, 100 friends, 50 shares, 20 emoji records. All outbound calls pass the SSRF
  guard; typed errors never contain keys, tokens, codes or fingerprints of others.
- **Revocation.** `access_revoked` shows as status `revoked`, `key_rotated` and an expired reader
  as `stale-key`, so a revoked friend's data stops at habits-server; this cannot take back what was
  already decrypted.

## Web session started on consent

Allowing an app on the consent page also starts the web session of `/friend`, so the user does not
type the password twice. This section records the review of that step.

**What is created.** The same session as a sign-in on `/friend`: a freshly sealed JWE (own HKDF
key) with `blobId`, `blobKey` and a new CSRF nonce in an `HttpOnly`, `SameSite=Strict` cookie,
`Secure` over https, valid 15 minutes and renewable (see below). Over https it is called `__Host-shares_session` (path `/`,
no `Domain`), over plain http (local development) `shares_session` (path `/shares`).

**Who can trigger it.** Only a `POST /authorize/consent` that passes all of these:

1. an unexpired request token, sealed by this server during `GET /authorize`;
2. the consent cookie matching the nonce inside that token (double submit);
3. `Sec-Fetch-Site`, if the browser sends it, being `same-origin` or `none`;
4. a valid password, typed by the user or newly generated for this page.

Cancel, a wrong password or a missing confirmation start no session.

**Login CSRF and session fixation.** The dangerous case is not an attacker reading a session (the
cookie never leaves the user's browser) but planting _their own_ vault in the victim's browser:
the victim would then add their phone to it and share habits to the attacker. An attacker can
obtain a request token, its nonce and a password of their own, so the POST must not be forgeable:

- a cross-site form carries no `SameSite=Strict` cookie, so check 2 fails;
- a sibling subdomain counts as same-site and could try to plant the consent cookie. Over https the
  cookie has the `__Host-` prefix, which a subdomain cannot set, and check 3 rejects its form.
  `Origin` is not usable here: with `Referrer-Policy: no-referrer` browsers send `null`;
- the session cookie has the same prefix, so it cannot be planted directly either;
- a session is always new. No session id or nonce from the request is adopted; an existing session
  for another vault is replaced only when the user enters the other password.

The JSON login on `/shares/api/login` cannot be forged from another origin: the JSON body needs a
CORS preflight and this server sends no CORS headers.

**The connecting app** (the OAuth client) never sees the cookie. An app that shows the consent page
in its own embedded web view (against RFC 8252) could read it, but such an app already sees the
password that is typed there. A malicious client can lead a user to the consent page; allowing it
is the OAuth consent itself. The page names the client (a self-chosen name) and, under "How this
works", the host the answer goes to; the session adds nothing to what such a client obtains.

**Lingering session.** A user may not notice that they are signed in. The consent page says so, the
session ends after 15 minutes without use and `/friend` offers to sign out. On a shared computer
the next person could use it until then: they could see habit names and friends, remove them, delete the data or add their own phone as a friend
(which shows them nothing, as this server never shares habits). A session is not limited to the
scopes the client asked for: it belongs to the user, not to the client.

## Renewing the web session

The guided setup takes longer than some people need for 15 minutes, so use of the page renews the
session (`POST /shares/api/session/extend`, session cookie, CSRF header and JSON body required).

- Only input of the user (pointer or keyboard) renews it, at most every five minutes, and the
  "Stay signed in" button of the warning. The automatic checks of the page never do, so a page
  left open signs out after 15 minutes.
- Every session ends one hour after the password was entered. The time of the sign-in is sealed
  inside the cookie and is copied, never reset, on renewal.
- The CSRF nonce stays the same, so other open tabs keep working.
- There is no server-side session state: signing out deletes the cookie in that browser, but a
  copy of an earlier cookie stays valid until its own expiry, never longer than the hour.
- The page keeps the friend link it created (no secret, single use) and the CSRF nonce it belongs
  to in `sessionStorage`, so that a reload does not use up further codes. The nonce alone is
  useless without the cookie, and other origins can read neither.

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
- A habits-server that withholds grants, or an attacker who rewrites a friends link and the
  fingerprint in it together, is only caught by the user comparing emojis or fingerprints.
- The in-memory request pipeline is not hardened against side channels on shared hosts.

## Status of issue 9

| Item                                                              | Status                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------------ |
| SSRF guard, optional `ALLOWED_SHARE_HOSTS`                        | Mitigated                                                    |
| Rate limits on `/authorize`, `/token`, `/register`, web API login | Mitigated (per IP)                                           |
| Rate limit on adding shares                                       | Obsolete: invite redeeming was removed, grants are throttled |
| Limits for shares per blob and blob size                          | Mitigated (`MAX_SHARES_PER_BLOB`, `MAX_BLOB_BYTES`)          |
| Limit on registered clients                                       | Not needed, see "Resource exhaustion" above                  |
| Delete the own blob                                               | Mitigated (`delete_all_shares`, `DELETE /shares/api/blob`)   |
| Automatic cleanup of unused blobs                                 | Mitigated (`BLOB_RETENTION_DAYS`, `CLEANUP_INTERVAL_HOURS`)  |
| Logging review (morgan, error handler)                            | Mitigated and covered by a sentinel test                     |
| Friends path: identity at rest, key swap, metadata, orphans       | Described in "Link-less sharing"                             |
