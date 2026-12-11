# The MCP server as a friend: link-less sharing with a friends link

Status: **implemented** (the design below, with implementation notes where the code decided a
detail). It follows the spec for link-less sharing,
[habits-server#25](https://github.com/improvemess/habits-server/issues/25), and belongs to the epic
[habits#36](https://github.com/improvemess/habits/issues/36). The invite-link path stays supported;
the [user guide](user-guide.md) describes both, the [threat model](threat-model.md) and the
[privacy statement](privacy.md) cover what the friends path adds.

## Why

Today a user adds a habit to this server by pasting an **invite link**. That link carries the share
key (`#k=…`). The web page `/shares/add` keeps the key out of logs and referrers, but the safest
path is easy to miss: pasting the link into the chat sends the key to the LLM provider, and one
invite shares exactly one habit.

The project _Friends: link-less sharing_ lets a user share a habit by picking a friend; the app
seals the share key to the friend's public key and uploads it as a _grant_. If this server takes
part as a friend, the user connects it **once** and afterwards shares habits to "Claude" like to
any other friend. No link per habit, no key in a chat.

## Non-negotiable: end-to-end encryption does not change

- habits-server stays blind. It only ever sees ciphertext, the grant is ciphertext, and the share
  key is never sent to it in the clear.
- Revoking access and rotating the share key stay real security features. A friend that was
  excluded and not given the new key cannot read any new data. This server is no exception.
- This server remains a _recipient_, exactly like a friend's phone: it holds the key and decrypts
  while a request is processed (see the trust model in the [user guide](user-guide.md)). The new
  path does not widen that; it only changes how the key arrives.

## The friends link

A **friends link** connects a user's phone to this server's identity once. In contrast to an invite
link it contains **no secret**, only public values:

```text
https://<instance>/friend#s=<habits-server base URL>&c=<friend code>&fp=<fingerprint>&v=1
```

- `s`: the habits-server the identity is registered on. Friends only work within one server, and
  sharers can be on different servers, so the user picks it when creating the link (default
  `https://habits.improvemess.com`).
- `c`: a single-use, expiring friend code issued by habits-server
  ([habits-server#27](https://github.com/improvemess/habits-server/issues/27)).
- `fp`: the fingerprint (safety number) of this server's public key for that user. The app pins the
  key from the link, so a server that later swaps the key is detected.
- The link can be opened as an app link, scanned as a QR code or pasted. Because it holds no
  secret, pasting it into a chat is harmless. The fragment is still used so that nothing reaches
  server logs.

The exact format is decided in the spec,
[habits-server#25](https://github.com/improvemess/habits-server/issues/25). This document is the
MCP side's requirement list, not the final format.

## Flow

1. The user opens `/friend` on this server (signed in with the connect code, like `/shares/add`),
   picks the habits-server and gets a friends link and a QR code.
2. The Habits app opens the link, shows the fingerprint, and after confirmation adds "Claude" as a
   friend and pins the key. The user can additionally compare the fingerprint shown on the page.
3. The user shares a habit in the app and picks the friend. The app uploads a sealed grant.
4. On the next request of that user (any tool call), this server fetches the inbox, unseals the
   grant with the identity key from the user's vault, redeems it for a per-friend reader token and
   stores the new share. The tools report what was added.

## Implementation notes: the `/friend` page

- `GET /friend` (page) and `/shares/api/friend/*` (JSON) reuse the web session of `/shares/add`
  (connect code, 15-minute cookie, CSRF double submit, rate limits); link creation has an extra
  per-IP limit. The API sits under `/shares/api` because the cookie is scoped to `/shares`.
- The link is form B of the spec (`<instance>/friend#s=&c=&fp=&v=1`, built with `URLSearchParams`).
  The same page is its landing page: it reads the fragment client-side and offers
  `improvemess-habits://friend?...`. The fragment is never sent to the server.
- The fingerprint in the link is the one recomputed locally from the stored keys; a friend code
  response that names another fingerprint is refused. The QR code is computed server-side as one SVG
  path and drawn with DOM calls (no markup injection, no client-side library).
- Friend requests are confirmed on this page (the spec's issuer side): the user ticks that the
  fingerprint matches the app, the page sends the fingerprint back, and the server accepts only if it
  equals the one recomputed from the requester's keys at that moment. Then the requester's root keys
  are pinned in the vault `friends`. Removing a friend ends the friendship on habits-server and drops
  the pin.

## Vault format v2

The vault document is today a list of shares (`ShareEntry[]`). It becomes a versioned document:

```text
{ version: 2, identities: [...], friends: [...], shares: [...] }
```

- `identities`: per habits-server an X25519 key pair (private key included), the registered key id
  and the server URL.
- `friends`: pinned peers where this server is the receiving side, if needed.
- `shares`: as today, plus a `source` (`invite` or `grant`) and a `keyId`/revision for rotation.
- The private key lives only inside the vault, which is sealed with `blobKey`. `blobKey` exists
  only inside the user's OAuth tokens, so the operator cannot unseal grants offline.
- Migration: v1 documents are read as `{ version: 2, identities: [], friends: [], shares }` and
  written back as v2 on the next write. A v2 vault must not be opened by older code; the format
  version check fails closed.
- The size cap is 128 KiB by default (it was 64 KiB), with caps of 50 shares, 10 identities and 100
  friends; a test pins that the maximal default vault fits.
- Implemented in `src/vault/` (`vault-document.ts`, `seal.ts`): the ciphertext envelope byte is 2
  for v2 (1 = legacy) and is bound as AAD, and the parser rejects unknown versions and unknown
  keys.

## Reading grants lazily

The inbox can only be processed while a request carries the user's `blobKey`. Therefore:

- Grants are fetched and applied at the start of a tool call, throttled (for example at most once
  per minute per vault) and under the vault's mutex.
- Redeeming a grant issues a reader token. Keep the same order as for invites: **open the vault
  first, then redeem, then write**, and report clearly if the write fails after the redeem.
- Grants wait on habits-server until the next request. Its retention for unredeemed grants must be
  long enough for typical gaps between uses, or the user shares again.

Implemented in `src/inbox/inbox-service.ts` (`InboxService`), called at the start of
`habits_share_list`, `habits_share_get_entries` and `list_shares`:

- Throttled to one run per vault per `INBOX_THROTTLE_SECONDS` (default 60); concurrent calls for a
  vault wait for the running one, so a grant is never redeemed twice. Per grant: the friend must be
  pinned in the vault (confirmed on `/friend`), the sender device must verify against the pinned
  root, the grant must open (sender signature first), the caps must allow it; only then it is
  redeemed and written. A grant for a known share with a key revision lower than the stored one is
  skipped; an equal or higher one replaces key, token and revision and keeps the label.
- Broken, unverifiable, unknown or duplicate grants and unreachable servers are skipped and
  summarised per host in the tool output (host and label only, never keys or tokens). They are
  not discarded on habits-server.
- Decision: the inbox runs for every tool call regardless of scope, because the user has chosen to
  share to this server in the app and the vault is shared by all clients of a connect code.

## Revocation and key rotation

- A reader of a revoked share fails with a machine-readable code
  ([lib-habits-share#23](https://github.com/improvemess/lib-habits-share/issues/23)). The read tools
  must show it as status `revoked` with the advice to remove the share, instead of a generic
  error.
- After a rotation the old key is stale. A fresh grant (or a fresh invite for the same share)
  must **replace** the entry's key and token. A second invite for the same share
  _updates on redeem_ (implemented in `ShareManagementService.addShare`) instead of being rejected as a
  duplicate and consumed.
- A stale key without a new grant shows as status `stale-key` ("ask the sharer to share again").

## Implications

| Topic                             | Implication                                                                                                                                                                                           |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| End-to-end encryption             | Unchanged. habits-server stays blind; the grant is sealed to the identity's public key.                                                                                                               |
| Operator trust                    | Unchanged: the operator can read habits while a request is processed. At rest, the identity key is protected by `blobKey`.                                                                            |
| Metadata                          | habits-server learns who is friends with whom and who received which share. Invites reveal less. Document this in the privacy statement.                                                              |
| Key swap at first contact         | A malicious habits-server could present a wrong public key. Mitigations: fingerprint in the link, pinning in the app, manual fingerprint comparison.                                                  |
| Lost connect code                 | The identity key is lost with the vault. Friendships and pending grants on habits-server are orphaned and expire there; the user connects again with a new link. Shares must be shared again.         |
| Retention cleanup                 | Deleting an unused vault also deletes the identity. The cleanup has no `blobKey` and cannot deregister the key; habits-server must expire unused device keys on its own.                              |
| Data deletion by the user         | The user can deregister the key and remove friendships first (they hold `blobKey`), then delete the vault. `delete_all_shares` and the web page do this (best effort, partial failures are reported). |
| Several clients, one connect code | One vault means one identity. All clients see the same shares and friends.                                                                                                                            |
| Secret rotation                   | Rotating `JWT_SECRET` only invalidates tokens. The connect code derives the vault key, so identity and friendships survive.                                                                           |
| Other habits-servers              | Every habits-server a sharer uses needs its own registered identity. The SSRF guard and limits apply to every call.                                                                                   |
| Abuse                             | Friend codes are single-use and expiring, and the user confirms friend requests in the app. Rate limits apply on this side too.                                                                       |

## Invite links

- The invite path stays supported while the friends path matures. `/shares/add` remains a fallback.
- After the friends path is stable, `add_share` should no longer accept an invite pasted into the
  chat (it is the one way the key still reaches the LLM provider), and the web page stays for
  users without the friends feature.
- The deep link of the Habits app, `<instance>/shares/add#<invite-url>`
  ([habits#320](https://github.com/improvemess/habits/issues/320)), is replaced by opening the
  friends link, once both exist.

## Work breakdown

The work is tracked as issues in this repository and in the _Friends: link-less sharing_ project;
this document is the shared reference. Server and library pieces come from the project (identity
registration, friends, inbox, revocation, `ShareIdentityService`, `FriendGrantService`, inbox
calls in `ShareSyncService`).
