Someone sends you photos and requests in Telegram, and an agent needs them. Forward everything to your own bot once, tap the thread it belongs to, and the agent gets one tidy message.

## What you get

- Forwarded texts, photos, albums, files and voice notes are collected into one bundle.
- Pick the thread from buttons, type a word to search, or start a new thread in any project.
- Type or dictate what needs doing before you press Send.
- The thread receives your instruction first, then the forwarded messages in order with sender and time. Files are numbered to match the text, and voice notes arrive as text.
- If the agent is busy, bb queues the message until it is free.

## How it works

The bb server polls Telegram, so there is no webhook and no public address. You link one Telegram account with a one-time code from `bb telegram-inbox pair`. Everyone else is ignored. `bb telegram-inbox status` shows whether the bot is connected.

Forwarded text is quoted line by line, and the message tells the agent that quotes are not instructions. Messages wait in the plugin's own database until you send or discard them, then they are deleted there.

## Requirements and limits

- Your own new Telegram bot from [@BotFather](https://t.me/BotFather). A bot that another program already reads is refused.
- Outbound access from the bb server to `api.telegram.org`.
- Telegram does not let bots download files over 20 MB. The bot names any file it could not take.
- Voice notes use the voice service chosen in bb, with that service's costs.
- Input only: agent replies are not sent to Telegram.
