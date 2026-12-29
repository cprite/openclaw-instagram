# openclaw-instagram

Talk to your [OpenClaw](https://github.com/openclaw/openclaw) agent over Instagram DMs. No Business or Creator
account, no Facebook Page, no Meta app review: it works with a **personal** Instagram account.

This plugin is the chat channel: people on your access list message the account, and the agent answers there.
The setup can also give the agent tools to look things up and act on Instagram.

The plugin talks to the same endpoints as instagram.com, signed in with your own browser session. Nothing else has
to run next to the Gateway.

> Unofficial and not affiliated with Instagram or Meta. Instagram may log out, restrict or ban an account that is
> automated. Try it on a spare account first, and use it at your own risk.

## Install

From [ClawHub](https://clawhub.ai):

```bash
openclaw plugins install clawhub:@cprite/openclaw-instagram
```

Or from npm:

```bash
openclaw plugins install npm:openclaw-instagram
```

Needs OpenClaw 2026.12.21 or newer.

OpenClaw asks for your consent to the plugin's capabilities, and for an npm install it also warns that the source
is outside ClawHub. In a script, answer with flags: `--accept-capabilities`, plus `--force` for npm.

## Setup

1. Sign in to instagram.com in a desktop browser with the account the agent should use.
2. Export the site's cookies to a file with a cookie-export extension ("Cookie-Editor" or "Get cookies.txt LOCALLY";
   JSON or the `cookies.txt` format).
3. Run the guided setup and choose **Instagram**:

   ```bash
   openclaw channels add
   ```

   The setup asks for the path of the export, checks the login and shows `Signed in as @name`. The cookies go
   into OpenClaw's secret storage; the config only holds a reference to them. Then it asks who may message the agent. Type usernames; they
   are turned into Instagram's numeric messaging ids, and the ids are shown.

   Last, it asks whether the agent should also get Instagram tools, see
   [Instagram tools for the agent](#instagram-tools-for-the-agent).

4. When the setup asks about administration from chat, choose **Set up my operator account** and enter your id
   from the previous step if the agent should be able to set reminders and scheduled jobs for you.
5. Restart the Gateway. `openclaw channels status --probe` shows `Instagram default: ... running, connected` when
   the session works.

On a machine without a terminal session, use flags:

```bash
openclaw channels add --channel instagram --cookies-file ./instagram-cookies.json
openclaw config set channels.instagram.allowFrom '["123456789012345"]'
```

A file that is not a signed-in instagram.com export is refused with the reason.

## Who the agent answers

`channels.instagram.dmPolicy` decides it:

| Value                 | Behaviour                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| `allowlist` (default) | Only senders in `allowFrom` get an answer. Everyone else gets no reply at all.                      |
| `pairing`             | An unknown sender gets a pairing code; approve it with `openclaw pairing approve instagram <code>`. |
| `open`                | Everyone gets an answer.                                                                            |
| `disabled`            | Nobody does.                                                                                        |

`allowFrom` takes numeric Instagram messaging ids. This id is not the profile id shown by other tools: Instagram
only reveals it inside a chat. So a person can be added by username only after they have a chat with the account.
One message is enough, and it may still be waiting under message requests. Then:

- run `openclaw channels add`, choose Instagram and enter their username under DM access, or
- read the Gateway log: for a sender who is not allowed, the plugin logs `drop DM sender @name (<id>)` together
  with the line to add.

Usernames in `allowFrom` only match with `dangerouslyAllowNameMatching: true`, because a username can be changed and
then claimed by someone else.

Messages from people the account has never talked to arrive in Instagram's **requests** folder. They are ignored
unless `respondToRequests: true`, because answering accepts the request.

## What works

- One-to-one direct messages in real time, with catch-up after a reconnect or Gateway restart. No message is
  answered twice.
- Text replies. Markdown is removed, and replies above 3800 characters are split.
- Incoming photos are downloaded for the agent. Shared posts and reels arrive as a link.
- Outgoing images are sent as photos. Other attachment types are sent as a link.
- Read receipts and progress reactions, see below.

Not supported: group chats, typing indicators, voice messages, more than one Instagram account per Gateway.

## Read receipts and progress reactions

When a message from an allowed sender arrives, the account marks it as seen. While the agent works, its progress is
shown as a reaction on that message, and each new state replaces the previous one:

| Reaction | Meaning                                    |
| -------- | ------------------------------------------ |
| 💭       | Thinking                                   |
| ⚙️       | Running a tool                             |
| 🌐       | Searching or reading the web               |
| ✂️       | Shortening a long conversation so it fits  |
| ⚠️       | The turn failed                            |
| 🚫       | An action was refused or needs an approval |

The reaction is removed when the answer has been sent. ⚠️ and 🚫 stay, so a failed or refused request remains
visible. When a long conversation is shortened, the sender also gets one short notice in the chat.

Each change is one more action on the account. Turn the reactions off with `statusReactions: false`, and the read
receipt with `markSeen: false`.

## Settings

All keys live under `channels.instagram`.

| Key                 | Default                                          | Meaning                                                   |
| ------------------- | ------------------------------------------------ | --------------------------------------------------------- |
| `cookies`           | set by the setup                                 | The account's cookies as a [SecretRef](https://docs.openclaw.ai/gateway/secrets). |
| `cookiesFile`       | none                                             | Alternative: path of a cookie export file you manage yourself. |
| `dmPolicy`          | `allowlist`                                      | See [Who the agent answers](#who-the-agent-answers).      |
| `allowFrom`         | empty                                            | Numeric messaging ids that may talk to the agent.         |
| `respondToRequests` | `false`                                          | Answer message requests.                                  |
| `markSeen`          | `true`                                           | Mark an allowed sender's message as seen when it arrives. |
| `statusReactions`   | `true`                                           | Show the agent's progress as a reaction on the message.   |
| `minSendGapMs`      | `1500`                                           | Minimum pause between two outgoing messages.              |
| `catchUpMinutes`    | `10`                                             | At start, also answer messages from the last N minutes.   |

## Where the login is kept

The setup puts the cookies into OpenClaw's secret storage as a write-only entry and leaves a reference in
`channels.instagram.cookies`. No copy stays in the state folder, the config holds no cookie values, and
`openclaw secrets audit` covers the field. You can point the reference at another secret provider
(1Password, Vault, an environment variable) like any other OpenClaw credential.

OpenClaw's own store is protected by file permissions, not encrypted; see its secrets documentation.

The plugin writes `credentials/instagram/session.json` next to it: a device id and the cookie values Instagram
changes while the session runs. The login cookie itself is never written there.

Upgrading from 0.2: run the setup again with a cookie export. The old copy in `credentials/instagram/cookies.json`
is removed the first time the Gateway starts with the stored login. Until then the old file keeps working.

## Session lifetime

When Instagram ends the session, the channel reports `Instagram session is not logged in` and stops answering.
Export the cookies again and run `openclaw channels add --channel instagram --cookies-file <path>`. Sessions that
only read and reply have lasted for weeks in testing, while bursts of account changes have ended them within a day.

## Limit what the agent can do

Anyone on the access list can instruct this agent from Instagram, so give it as little power as the job needs.

On a CLI runtime such as `claude-cli`, the `tools.allow` / `tools.deny` lists do **not** stop the CLI's own shell,
file and web tools. The exec policy does:

```json5
agents: { entries: { main: { tools: {
  profile: "messaging",
  deny: ["group:fs", "group:runtime", "browser", "gateway", "nodes"],
  exec: { security: "deny" },
} } } }
```

After changing it, ask the agent over a direct message to run a command and to read a file, and check that both
are refused.

## Instagram tools for the agent

The channel itself only lets the agent chat. The setup can also give it Instagram tools (profiles, posts,
comments, followers, search, and optionally likes, follows, publishing and chats). It asks:

```
Also give the agent Instagram tools? (Chatting works without them.)
  No, chat only
  Lookups only     profiles, posts, comments, followers, search
  Everything       also reads all chats, likes, follows, comments, publishes and deletes
```

With flags: `openclaw channels add --channel instagram --instagram-tools read` (`off`, `read` or `all`).

The tools come from [Open Instagram API](https://github.com/cprite/open-instagram-api), which needs
[uv](https://docs.astral.sh/uv/) (`uvx`) or an installed `open-instagram-api` on the Gateway host. What the setup
changes:

- `channels.instagram.tools.enabled: true`. The Gateway then runs Open Instagram API as its own child process on
  `127.0.0.1:8791` and hands it the stored login over a pipe. The cookies are not copied to a second place, and the
  process ends with the Gateway.
- an entry `mcp.servers.instagram` that points the agent's tools at that local API. It contains no login. In
  "lookups only" it carries a tool filter with the 11 lookup tools.

Things to know:

- There is no approval step for these tools on most runtimes, so every sender on the access list can make the agent
  use whatever you enabled. "Everything" is for an agent that answers you alone.
- "Lookups only" leaves out the tools that read chats, so one sender cannot ask about another sender's messages.
- The agent needs a tool profile that shows MCP tools: `messaging` or `coding`, not `minimal`.

| Key              | Default                  | Meaning                                              |
| ---------------- | ------------------------ | ---------------------------------------------------- |
| `tools.enabled`  | `false`                  | Run Open Instagram API with the stored login.        |
| `tools.port`     | `8791`                   | Port of the local API on 127.0.0.1.                  |
| `tools.command`  | `uvx open-instagram-api` | Program to run instead, for example a venv install.  |

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
openclaw --profile dev plugins install --link .
```

MIT
