# im-relay-mcp

An MCP server that lets coding agents (Claude Code and the like) reach a human
over instant messaging: report progress, send files, and ask a question and
block until the human replies. Telegram and Slack are supported; each project
picks where its messages go.

## Tools

| Tool | What the agent gets |
|---|---|
| `petition_majesty(question)` | Blocks until you reply to the question, then returns your reply. |
| `report_to_majesty(message)` | One-way message. |
| `send_file(filePath, caption?)` | Sends a file. Relative paths resolve against the agent's working directory. |

Messages and questions are limited to 400 characters, captions to 100, and
files to 50 MB, and each session may send at most 5 messages per minute, on
every platform. A call over a limit fails before anything is sent, with an
error saying what to do instead.

A question is posted as `#needs_reply` followed by the text. Only a reply to
that message answers it: Telegram's **Reply**, or a reply in the message's
**thread** on Slack (direct messages have threads too). Anyone in the chat may
answer, so others can handle questions while you are away. Other messages are
ignored. Once the agent has your answer, your reply gets a 👌.

## Setup

```sh
git clone https://github.com/WhymustIhaveaname/im-relay-mcp.git
cd im-relay-mcp
npm install
npm run build
cp .env.example .env    # then fill it in; keep it chmod 600
```

All bot credentials live in this one `.env`. Projects only say where to send.

### Telegram

Create a bot with [@BotFather](https://t.me/botfather) and put its token in
`TELEGRAM_TOKEN`. To find a chat id, message the bot and run `npm run ids`.

### Slack

Create an app at <https://api.slack.com/apps> → **Create an App** → **Paste a
manifest**, with:

```yaml
display_information:
  name: IM Relay
features:
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: IM Relay
    always_online: true
oauth_config:
  scopes:
    bot:
      - chat:write
      - files:write
      - reactions:write
      - im:history
      - im:read
      - im:write
      - channels:history
      - groups:history
      - users:read
settings:
  event_subscriptions:
    bot_events:
      - message.im
      - message.channels
      - message.groups
  socket_mode_enabled: true
```

Then:

1. **Install App** → install to the workspace; copy the Bot User OAuth Token
   (`xoxb-…`) into `SLACK_BOT_TOKEN`.
2. **Basic Information** → **App-Level Tokens** → generate one with the
   `connections:write` scope; copy it (`xapp-…`) into `SLACK_APP_TOKEN`.
3. Run `npm run ids` to list destinations: the bot's direct message with each member,
   and every channel the bot was invited to (`/invite @IM Relay`).

Socket Mode needs no public URL.

## Using it in a project

In the project's `.mcp.json`:

```json
{
  "mcpServers": {
    "im-relay": {
      "type": "stdio",
      "command": "/path/to/im-relay-mcp/bin/im-relay",
      "args": ["--to", "slack:D0123456789"]
    }
  }
}
```

`--to` is `telegram:<chat_id>` or `slack:<channel_id>`. Without it the project
uses `DEFAULT_TO` from `.env`.

## How it runs

Each agent session starts its own `bin/im-relay`, which forwards to one shared
daemon per install, starting it on first use. Only the daemon talks to the bots:
Telegram allows one poller per bot token, and Slack spreads events across all
open Socket Mode connections, so per-session connections would lose replies.

- Sessions reach the daemon through `run/daemon.sock`; `run/` is accessible to
  its owner only.
- Log: `daemon.log` in the install directory.
- Editing `.env` stops the daemon; the next request starts it with the new
  settings. Unanswered petitions are lost when it stops.
- `bin/im-relay stop` stops it by hand, e.g. after `npm run build`.

## Credits

Started from [qpd-v/mcp-communicator-telegram](https://github.com/qpd-v/mcp-communicator-telegram) (ISC).
