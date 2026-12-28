# Telegram Inbox

Forward client messages, photos, files and voice notes to a private Telegram
bot, pick a bb thread from buttons, and everything arrives there as **one**
message. Input only: agent replies are not sent to Telegram.

![Left: the bot asks which thread the forwarded messages are for. Right: the bundle is ready, with Send, Change thread and Discard buttons.](./screenshots/bot-menu.png)

*Illustration with invented messages. The bot's text and buttons are the real ones.*

## Use

1. Forward the messages to the bot. Add a comment while forwarding if you
   already know what needs doing.
2. A few seconds after the last message the bot shows what it collected and
   lists threads: the last one you used, pinned ones, then the most recently
   active. Type a word to search titles and messages, or choose **New thread**
   and a project.
3. Type or dictate what needs doing. Forward more if you like.
4. Press **Send**. The bot answers with a link to the thread.

`/cancel` drops the bundle, `/unlink` disconnects your Telegram account.

## What the thread receives

- Your instruction first, as plain text. Without one, the message asks the
  agent to read everything and wait.
- The forwarded messages in order, each with its sender and original time. Every
  line is marked as a quote, and the message says that quotes are not
  instructions.
- Files, numbered to match their place in the text (`01-photo.jpg`). The first
  10 photos are shown to the agent directly; further ones are attached as files.
- Voice notes as text. If one cannot be transcribed, the recording is attached.

An idle agent starts at once. If the agent is busy, bb queues the message and
delivers it when the agent is free.

## Limits

- **20 MB per file.** Telegram does not let bots download more. Oversized files
  are named in the bot, in its confirmation and in the thread.
- **Photos arrive compressed** unless they were sent as files.
- **Keep the sender's name visible.** Telegram's "hide sender's name" option
  makes a forwarded message look typed by you, so it would count as your
  instruction.
- **24 hours.** Telegram keeps undelivered messages for a day. If the bb server
  is off for longer, forward them again.
- Edits count only until you press Send, and only for what you typed yourself.

## Install

```sh
bb plugin install git:https://github.com/PvUtrix/bb-plugin-telegram-inbox.git
```

Needs bb 0.52 or newer, outbound access from the bb server to
`api.telegram.org`, and your own Telegram bot.

## Set up

1. In Telegram, open @BotFather, send `/newbot` and follow the steps. Use a
   **new** bot: the plugin refuses one that another program already reads.
2. Paste the token into Settings → Plugins → Telegram Inbox. Never into a chat.
3. Run `bb telegram-inbox pair` and open the printed link in Telegram. It works
   once, for 15 minutes.
4. Check with `bb telegram-inbox status`.

| Setting | Default | Meaning |
| --- | --- | --- |
| Bot token | none | Stored as a secret on the bb server |
| Seconds to wait for more messages | 4 | Pause after the last forward before the bot asks for a thread |
| Time zone | UTC | For the times next to forwarded messages |

## Data and access

- The bb server polls `api.telegram.org`. There is no webhook and no public
  address.
- One Telegram account is linked. Everyone else is ignored without an answer,
  and so are groups. Only the linked person can unlink, from Telegram; a new
  bot token also starts unlinked.
- Messages wait in the plugin's database until you press Send or Discard, then
  they are deleted from it. The thread keeps its copy. Files are never written
  to disk by the plugin; bb stores the ones attached to the thread.
- Voice notes go to the voice service chosen in bb (`bb settings ai-services`).
- Logs hold thread ids, counts and errors: no message text, names or token.
- If bb restarts while sending, the bundle returns to the bot with a note. The
  plugin never sends it again by itself.

## Develop

Node 24+, bb 0.52 with SDK 0.6.255.

```sh
npm ci
npm run typecheck && npm test
bb plugin build
```

The tests fake Telegram at the HTTP level with the payload shapes from the
[Bot API documentation](https://core.telegram.org/bots/api).

## License

[MIT](LICENSE)
