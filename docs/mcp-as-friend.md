# The MCP server as a friend: link-less sharing with a friends link

Status: **implemented** (the design below, with implementation notes where the code decided a
detail). It follows the spec for link-less sharing,
[habits-server#25](https://github.com/improvemess/habits-server/issues/25), and belongs to the epic
[habits#36](https://github.com/improvemess/habits/issues/36). It is the only way to share with this
server: invite links were removed
([habits-mcp-server#32](https://github.com/improvemess/habits-mcp-server/issues/32)). See the
[user guide](user-guide.md), the [threat model](threat-model.md) and the
[privacy statement](privacy.md).

## Why

With **invite links** a user added a habit to this server by pasting a link that carries the share
key (`#k=…`). Pasting it into the chat sent the key to the LLM provider, and one invite shared
exactly one habit.

The project _Friends: link-less sharing_ lets a user share a habit by picking a friend; the app
seals the share key to the friend's public key and uploads it as a _grant_. If this server takes
part as a friend, the user connects it **once** and afterwards shares habits to "AI assistant" like to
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
https://<instance>/friend#s=<habits-server base URL>&c=<friend code>&fp=<fingerprint>&v=1&kind=mcp&sas=1
```

- `s`: the habits-server the identity is registered on. Friends only work within one server, and
  sharers can be on different servers, so the user picks it when creating the link (default
  `https://uhabits.oliverlorenz.com`).
- `c`: a single-use, expiring friend code issued by habits-server
  ([habits-server#27](https://github.com/improvemess/habits-server/issues/27)).
- `fp`: the fingerprint (safety number) of this server's public key for that user. The app pins the
  key from the link, so a server that later swaps the key is detected.
- `kind=mcp`: tells the app that the friend it adds is an MCP server.
- `sas=1`: this server offers the emoji comparison for the code. Only added if habits-server echoed
  the commitment (`friends-sas-v1`).
- The link can be opened as an app link, scanned as a QR code or pasted. Because it holds no
  secret, pasting it into a chat is harmless. The fragment is still used so that nothing reaches
  server logs.

The exact format is decided in the spec,
[habits-server#25](https://github.com/improvemess/habits-server/issues/25). This document is the
MCP side's requirement list, not the final format.

## Flow

1. The user opens `/friend` on this server (signed in with the connect code),
   picks the habits-server and gets a friends link and a QR code.
2. The Habits app opens the link and, after confirmation, sends a friend request. The page shows it
   with seven emojis (see below), the app shows them too, and the user answers on both.
3. The user shares a habit in the app and picks the friend. The app uploads a sealed grant.
4. On the next request of that user (a tool call of a client with `habits-share:manage`), this server fetches the inbox, unseals the
   grant with the identity key from the user's vault, redeems it for a per-friend reader token and
   stores the new share. The tools report what was added.

## Implementation notes: the `/friend` page

- `GET /friend` (page) and `/shares/api/friend/*` (JSON) use a web session (connect code,
  15-minute cookie, CSRF double submit, rate limits); link creation has an extra per-IP limit. The
  API sits under `/shares/api` because the cookie is scoped to `/shares`. The page also lists and
  removes shares and deletes all data.
- The user may name the server when creating the link (at most 40 characters, default
  "AI assistant"). The name goes to habits-server with the friend code, which is what the app shows
  for the friend; it is also the reader name of redeemed grants. It is stored with the identity in
  the vault. habits-server cannot rename a friendship, so a new name applies to new links only.
  Identities registered earlier as "Claude" stay as they are: that name was only visible in the
  device list of the identity itself (and as the reader name of earlier redemptions).
- The link is form B of the spec (`<instance>/friend#s=&c=&fp=&v=1&kind=mcp&sas=1`, built with `URLSearchParams`).
  The same page is its landing page: it reads the fragment client-side and offers
  `improvemess-habits://friend?...`. The fragment is never sent to the server.
- The fingerprint in the link is the one recomputed locally from the stored keys; a friend code
  response that names another fingerprint is refused. The QR code is computed server-side as one SVG
  path and drawn with DOM calls (no markup injection, no client-side library).
- Friend requests are confirmed on this page. The page sends back the safety number and, if shown,
  the emojis, and the server accepts only if both still belong to the request at that moment. After
  the accept the keys are recomputed once more and only then pinned in the vault `friends`, marked
  as checked or (after "Later") not checked. Removing a friend ends the friendship on habits-server
  and drops the pin.

## Emoji comparison

This server is always the **issuer** of habits-server
`docs/link-less-sharing.md`, section 3.8; the protocol rules are implemented in
`@improvemess/lib-habits-share`.

1. With every friend code it draws a new random value, sends the commitment to it and its own keys
   to habits-server, and stores the record in the vault **before** the link is shown. If
   habits-server does not echo the commitment there is no `sas=1` and only digits can be compared;
   if that server offered the comparison before, the page warns.
2. On every load of the page, for each pending request: the record is locked to that requester
   (compare-and-set in the vault; an existing lock is never replaced, and a failed write reveals
   nothing), then the value is revealed, then the emojis are shown.
3. Another requester or value for a locked record, or a request from an own identity, shows a
   warning and cannot be accepted.
4. Records are dropped when the request is declined, the friend is removed, or once no request can
   use them any more (code expiry plus 7 days). At most 20 are kept.

## Vault format v2

The vault document is today a list of shares (`ShareEntry[]`). It becomes a versioned document:

```text
{ version: 2, identities: [...], friends: [...], shares: [...] }
{ version: 3, identities: [...], friends: [...], shares: [...], verifications: [...] }
```

Version 3 is written only while the vault holds emoji verification records, so a vault without them
stays readable by earlier releases. Friend entries carry `verified` and the indices of the emojis
(`sasIndices`); entries without `verified` come from earlier releases and count as checked.

- `identities`: per habits-server an X25519 key pair (private key included), the registered key id
  and the server URL.
- `friends`: pinned peers where this server is the receiving side, if needed.
- `shares`: as today, plus a `source` (`grant`, or `invite` for entries from the removed invite links) and a `keyId`/revision for rotation.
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
- Redeeming a grant issues a reader token. Keep this order: **open the vault
  first, then redeem, then write**, and report clearly if the write fails after the redeem.
- Grants wait on habits-server until the next request. Its retention for unredeemed grants must be
  long enough for typical gaps between uses, or the user shares again.

Implemented in `src/inbox/inbox-service.ts` (`InboxService`), called at the start of
`habits_share_list`, `habits_share_get_entries` and `list_shares`, only if the token has the
`habits-share:manage` scope:

- Throttled to one run per vault per `INBOX_THROTTLE_SECONDS` (default 60); concurrent calls for a
  vault wait for the running one, so a grant is never redeemed twice. Per grant: the friend must be
  pinned in the vault (confirmed on `/friend`), the sender device must verify against the pinned
  root, the grant must open (sender signature first), the caps must allow it; only then it is
  redeemed and written. A grant for a known share with a key revision lower than the stored one is
  skipped; an equal or higher one replaces key, token and revision and keeps the label.
- Broken, unverifiable, unknown or duplicate grants and unreachable servers are skipped and
  summarised per host in the tool output (host and label only, never keys or tokens). They are
  not discarded on habits-server.
- Decision: redeeming writes to the vault, so it needs `habits-share:manage`. A read-only token
  redeems nothing; its calls show the shares already stored, and the grants wait on habits-server
  until a client with `habits-share:manage` makes a call.

## Revocation and key rotation

- A reader of a revoked share fails with a machine-readable code
  ([lib-habits-share#23](https://github.com/improvemess/lib-habits-share/issues/23)). The read tools
  must show it as status `revoked` with the advice to remove the share, instead of a generic
  error.
- After a rotation the old key is stale. A fresh grant for the same share **replaces** the entry's
  key and token, also for an entry that came from an invite link.
- A stale key without a new grant shows as status `stale-key` ("ask the sharer to share again").

## Implications

| Topic                             | Implication                                                                                                                                                                                           |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| End-to-end encryption             | Unchanged. habits-server stays blind; the grant is sealed to the identity's public key.                                                                                                               |
| Operator trust                    | Unchanged: the operator can read habits while a request is processed. At rest, the identity key is protected by `blobKey`.                                                                            |
| Metadata                          | habits-server learns who is friends with whom and who received which share. Documented in the privacy statement.                                                                                      |
| Key swap at first contact         | A malicious habits-server could present a wrong public key. Mitigations: fingerprint in the link, pinning in the app, comparing emojis or safety number.                                              |
| Lost connect code                 | The identity key is lost with the vault. Friendships and pending grants on habits-server are orphaned and expire there; the user connects again with a new link. Shares must be shared again.         |
| Retention cleanup                 | Deleting an unused vault also deletes the identity. The cleanup has no `blobKey` and cannot deregister the key; habits-server must expire unused device keys on its own.                              |
| Data deletion by the user         | The user can deregister the key and remove friendships first (they hold `blobKey`), then delete the vault. `delete_all_shares` and the web page do this (best effort, partial failures are reported). |
| Several clients, one connect code | One vault means one identity. All clients see the same shares and friends.                                                                                                                            |
| Secret rotation                   | Rotating `JWT_SECRET` only invalidates tokens. The connect code derives the vault key, so identity and friendships survive.                                                                           |
| Other habits-servers              | Every habits-server a sharer uses needs its own registered identity. The SSRF guard and limits apply to every call.                                                                                   |
| Abuse                             | Friend codes are single-use and expiring, and the user confirms friend requests in the app. Rate limits apply on this side too.                                                                       |

## Invite links

Removed: `add_share`, the web page `/shares/add` and the endpoint behind it no longer exist. Vault
entries with `source: 'invite'` are still read and can be removed. The deep link of the Habits app,
`<instance>/shares/add#<invite-url>`
([habits#320](https://github.com/improvemess/habits/issues/320)), answers 404; the app has to open
the friends link instead.

## Work breakdown

The work is tracked as issues in this repository and in the _Friends: link-less sharing_ project;
this document is the shared reference. Server and library pieces come from the project (identity
registration, friends, inbox, revocation, `ShareIdentityService`, `FriendGrantService`, inbox
calls in `ShareSyncService`).
