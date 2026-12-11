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
- **Resource exhaustion and abuse of OAuth endpoints.** Rate limits, blob caps and a limit on
  registered clients: planned, see below.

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
  name, never a path, query or fragment.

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
- The in-memory request pipeline is not hardened against side channels on shared hosts.

## Remaining work for issue 9

| Item                                                            | Addresses                                             |
| --------------------------------------------------------------- | ----------------------------------------------------- |
| Rate limits on `/authorize`, `/token`, `/register`, `add_share` | Malicious user: brute force, resource exhaustion      |
| Limits for shares per blob, blob size, registered clients       | Malicious user: storage exhaustion                    |
| Endpoint to delete the own blob                                 | Stolen blob file, curious operator: data minimisation |
| Automatic cleanup of blobs unused for N days                    | Stolen blob file: shrinks the exposed set             |
| Review of logging (morgan) for invite URLs, keys and codes      | Curious operator, log leaks                           |
