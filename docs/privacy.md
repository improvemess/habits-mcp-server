# Privacy statement

This statement describes what the software habits-mcp-server does with personal data. An
instance is run by an _operator_, who is responsible for that instance. This document describes
the software; the operator may add to it. Ask the operator who they are and how to reach them.

## Who can see what

- **You** decide which shares (invite links from friends) you add.
- **The operator** can read the shared habits in plain text while a request of yours is
  processed, because the server holds the share keys in memory for that moment. The operator
  could also change the software. This is the nature of the service ("friend model").
- **habits-server** (the Improvemess Habits sync server) cannot read habits. It only holds
  ciphertext and sees that this server fetches a share.
- **The AI provider and client** you connect (for example Claude) receive the data the assistant
  reads for you and the text you type, including an invite link if you paste it into the chat.
  Their own privacy terms apply.

## Data processed

| Data                             | Purpose                             | Where, how long                                                                         |
| -------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------- |
| Encrypted list of shares         | Remember which shares you added     | One file per user in the data directory, encrypted, until deleted or expired            |
| Id derived from the connect code | Name of that file                   | Same file name                                                                          |
| Access and refresh tokens        | Keep a client signed in             | Held by your client only; the server keeps no copy. Expire after 1 hour / 30 days       |
| Authorization codes              | Complete the sign-in                | Server memory, 5 minutes, then discarded                                                |
| Web session for the add page     | Keep you signed in on `/shares/add` | An encrypted cookie in your browser, 15 minutes                                         |
| Habit data of your shares        | Answer your request                 | Server memory while the request is processed; not written to disk                       |
| Access logs                      | Operation, abuse defence            | Method, path without query, status, time and client address, as the operator keeps them |

The list of shares contains for each share: the label you chose, the habits-server address, the
share key, a reader token and the date added.

**Not stored:** the connect code, the key that decrypts your list (it is only inside your
tokens), the habit data, invite links, conversations.

Invite links, share keys, connect codes and tokens are never written to logs or error messages.

## Legal basis and recipients

The processing is needed to provide the service you request. Data is passed on only as follows:
requests to the habits-server named in each share (to fetch the ciphertext of that share) and
responses to your connected client. There is no analytics and no advertising.

## Retention

- The encrypted list stays until you or the operator delete it. An operator can configure removal
  of lists that have not been used for a number of days.
- Tokens expire as stated above; rotating the server secret ends all of them at once.
- Habit data is not retained.
- Backups of the data directory made by the operator contain only ciphertext and are subject to
  the operator's backup rotation.

## Your rights and deletion

- **Access and overview:** the web page `/shares/add` lists your shares (label, host, date), never
  keys or tokens.
- **Removal of shares:** remove them on that page or with the `remove_share` tool.
- **Deletion of everything:** use the deletion function of your instance if it offers one, or ask
  the operator to delete your data. Because the server stores no identity, the file can only be
  found with your connect code. If you no longer have the connect code the file cannot be
  attributed to you and will be removed by the retention rule, if the operator uses one.
- **Revoking access to a habit:** ask the friend who shared it to stop sharing in the Improvemess
  Habits app. Invite links are single use and expire after 7 days.
- For other questions and complaints contact the operator of your instance.

## Security

The list of shares is encrypted with AES-256-GCM using a key derived from your connect code.
Connections to habits-servers are checked against server-side request forgery. Tokens are
encrypted. The [threat model](threat-model.md) describes assets, actors and residual risks.
