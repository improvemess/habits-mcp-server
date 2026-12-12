# Privacy statement

This statement describes what the software habits-mcp-server does with personal data. An
instance is run by an _operator_, who is responsible for that instance. This document describes
the software; the operator may add to it. Ask the operator who they are and how to reach them.

## Who can see what

- **You** decide which friends you connect and which habits you share with this server.
- **The operator** can read the shared habits in plain text while a request of yours is
  processed, because the server holds the share keys in memory for that moment. The operator
  could also change the software. This is the nature of the service ("friend model").
- **habits-server** (the Improvemess Habits sync server) cannot read habits. It only holds
  ciphertext and sees that this server fetches a share. If you connect this server as a friend
  (link-less sharing), it additionally learns **who is friends with whom**: a public identity key
  of this server for you, your friendships with the people who share with you, which shares they
  grant to this identity and when it signs in. It does not learn share keys: grants are sealed to
  the identity key, which only you (and, while a request runs, the operator) can open. It also
  stores the name of this server that you chose (default "AI assistant").
- **The AI provider and client** you connect receive the data the assistant
  reads for you and the text you type.
  Their own privacy terms apply.

**Shares arrive only through the friends path; end-to-end encryption holds.** habits-server stays blind and never
sees a share key in the clear. The key arrives sealed to this server's identity, and
habits-server knows the friend graph. The operator
can still read your habits while a request is processed.

## Data processed

| Data                              | Purpose                         | Where, how long                                                                                                        |
| --------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Encrypted list of shares          | Remember which shares you added | One file per user in the data directory, encrypted, until deleted or expired                                           |
| Id derived from the connect code  | Name of that file               | Same file name                                                                                                         |
| Access and refresh tokens         | Keep a client signed in         | Held by your client only; the server keeps no copy. Expire after 1 hour / 30 days                                      |
| Authorization codes               | Complete the sign-in            | Server memory, 5 minutes, then discarded                                                                               |
| Web session for the friends page  | Keep you signed in on `/friend` | An encrypted cookie in your browser, 15 minutes, renewed up to 1 hour while you use it; also set when you allow an app |
| Friend link on the friends page   | Survive a reload of the page    | In your browser (`sessionStorage`) until you sign out or close the tab                                                 |
| Identity keys (friends path)      | Receive grants as a friend      | Inside the encrypted list: private and public keys of one identity per habits-server                                   |
| Pinned friends (friends path)     | Verify who sends you grants     | Inside the encrypted list: the public keys and fingerprint of each friend, a label, whether you checked them           |
| Emoji comparison values           | Compare emojis with your phone  | Inside the encrypted list: one random value per friend link, until no request can use it (about 8 days)                |
| Friend sessions and pending lists | Confirm requests, fetch grants  | Server memory only, a few minutes; the page asks habits-server each time                                               |
| Habit data of your shares         | Answer your request             | Server memory while the request is processed; not written to disk                                                      |
| Access logs                       | Operation, abuse defence        | Method, path without query, status, time and client address, as the operator keeps them                                |

The list of shares contains for each share: the label you chose, the habits-server address, the
share key, a reader token and the date added.

If you use the friends path, the list also holds the private key of this server's identity for
you (one per habits-server) and the pinned public keys of your friends. A share that arrived as a
grant is stored with share key, reader token and which pinned friend it came from. Shares that an earlier version added from
invite links are stored the same way.

**Not stored:** the connect code, the key that decrypts your list (it is only inside your
tokens), the habit data, conversations.

Share keys, connect codes and tokens are never written to logs or error messages.

## Legal basis and recipients

The processing is needed to provide the service you request. Data is passed on only as follows:
requests to the habits-server named in each share (to fetch the ciphertext of that share) and
responses to your connected client. There is no analytics and no advertising.

## Retention

- The encrypted list stays until you or the operator delete it. An operator can configure removal
  of lists that have not been used for a number of days.
- Tokens expire as stated above; rotating the server secret ends all of them at once.
- Habit data is not retained.
- A vault removed by the retention rule has no key to deregister its identity. The identity and
  its friendships then expire on the habits-server after its own retention for unused identities
  (12 months); grants that were never fetched expire there after 90 days.
- Backups of the data directory made by the operator contain only ciphertext and are subject to
  the operator's backup rotation.

## Your rights and deletion

- **Access and overview:** the web page `/friend` lists your shares (habit name, friend, host,
  date), never keys or tokens.
- **Removal of shares and friends:** remove shares on `/friend` or with the `remove_share` tool,
  and friends on `/friend`.
- **Deletion of everything:** use the deletion function of your instance if it offers one (it
  first ends your friendships and removes the identity key on the habits-server), or ask
  the operator to delete your data. Because the server stores no identity, the file can only be
  found with your connect code. If you no longer have the connect code the file cannot be
  attributed to you and will be removed by the retention rule, if the operator uses one.
- **Revoking access to a habit:** ask the friend who shared it to stop sharing in the Improvemess
  Habits app. Friends links expire after 24
  hours and can be used once.
- For other questions and complaints contact the operator of your instance.

## Security

The list of shares is encrypted with AES-256-GCM using a key derived from your connect code.
Connections to habits-servers are checked against server-side request forgery. Tokens are
encrypted. The [threat model](threat-model.md) describes assets, actors and residual risks.
