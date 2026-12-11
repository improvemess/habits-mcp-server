# User guide

This guide is for people who use an instance of habits-mcp-server that someone else (the
_operator_) runs. Ask the operator for the address of the instance; below it is written as
`<instance>`, for example `https://habits-mcp.example.com`.

## What this is

Friends can share habits with you from the Improvemess Habits app. This server lets an AI
assistant such as Claude read those shared habits for you: "How is Anna doing with her running
habit this week?"

You connect your assistant to the instance once and add the shares (invite links) your friends
gave you. Each user sees only the shares they added themselves.

## The trust model, plainly

The habits are end-to-end encrypted. The Improvemess Habits sync server (habits-server) only ever
sees ciphertext. This server works like a **friend of the person who shared**: it holds the key
to your shares so that it can decrypt them for you.

- **The operator of the instance can read your habits while a request is processed.**
- **habits-server cannot.**
- The AI provider you use (for example Anthropic for Claude) receives whatever the assistant reads
  for you, because it is part of the conversation.

If you do not accept that the operator could read your shared habits, run your own instance or use
the single-user [habits-share-server](https://github.com/improvemess/habits-share-server) yourself.

## Connect your assistant

### Claude.ai

1. Open the settings for connectors and add a **custom connector**.
2. As the URL enter `<instance>/mcp`.
3. Start the connection. Your browser opens the consent page of the instance (see below).

### Claude Code

```bash
claude mcp add --transport http habits <instance>/mcp
```

Then run `/mcp` inside Claude Code and sign in to `habits`. A browser window opens with the
consent page.

### Other MCP clients

Any client that supports remote MCP servers over Streamable HTTP with OAuth works. Use
`<instance>/mcp` as the server URL.

## The consent page and your connect code

The consent page names the application that wants access and the permissions it requests. It asks
for a **connect code**.

The connect code is a long random code that is the only key to your list of shares. The server
does not know it, and it is not stored. It is not a password you can reset.

- **Create a new code** if this is your first connection. The code is shown **once**. Store it in
  your password manager, then tick "I have stored this code" and continue.
- **Use an existing code** if you already have one. Several clients can share one code and
  therefore see the same shares: use the same code for Claude.ai on the web and for Claude Code on
  your laptop.

You will have to enter the code again whenever you connect another client, and after access
expires (refresh tokens last 30 days when unused, and the operator may rotate the server secret,
which also asks everyone to reconnect). Your shares are not affected by that.

### If you lose the connect code

There is no recovery, by design: nobody, including the operator, can open your list of shares
without the code. Create a new code and add your shares again with **new invite links** from your
friends. The old, orphaned list stays unreachable until the operator's retention period removes
it.

## Add shares

An invite link gives access to **one habit** that a friend shares. Links are **single use** and
**expire after 7 days**. If a link was already used or is too old, ask your friend for a new one.

There are three ways to add a share. Prefer the first two.

1. **Web page.** Open `<instance>/shares/add`, sign in with your connect code, paste the invite
   link and give it a label. The key inside the link (the part after `#k=`) stays in your browser
   and is sent only to the instance, never to a chat.
2. **From the app.** In the Improvemess Habits app choose "Share with Claude / MCP" on a share
   you received. The app opens the web page above with the link already filled in.
3. **In the chat** with the `add_share` tool. **Warning:** if you paste an invite link into the
   chat, its key is sent to the AI provider and may be stored in your conversation history. Use
   the web page instead whenever you can.

**Key rotated or share renewed?** If your friend rotated the share key, the old one stops
working. Redeem the new invite link for the same share the same way: the existing entry is
**updated** with the new key (you see "Share updated with the new key."), it keeps its label unless
you give a new name, and it does not count as an extra share.

After adding, ask the assistant to list your shares, or just ask about the habit.

## Remove shares

On the web page `<instance>/shares/add` use the remove button next to a share, or ask the
assistant to remove a share with the `remove_share` tool (by share id or exact label). Removing
a share deletes its key and reader token from your list on the instance. To revoke the access
altogether, ask your friend to stop sharing in the Habits app.

## What is stored, and for how long

On the instance:

- one encrypted file per user, named by an id derived from the connect code. It contains your list
  of shares (label, habits-server address, share key, reader token, date added);
- standard access logs of the web server without query strings.

Not stored: your connect code, the decryption key (it lives only inside the tokens in your
client), the habits themselves, and your conversations.

Retention and deletion:

- The file stays until you remove it or the operator deletes it. Operators can delete files that
  have not been used for a number of days; ask your operator for the period.
- Removing all shares empties the list. To have the whole file deleted, use the deletion
  function your instance offers, or ask the operator and tell them nothing but that you want
  your data deleted: they can only identify the file through your connect code, so give it to
  them or accept that unused files expire.
- Tokens in your clients expire by themselves (access tokens after 1 hour, refresh tokens after
  30 days) and cannot be revoked individually.

The full description is in the [privacy statement](privacy.md).
