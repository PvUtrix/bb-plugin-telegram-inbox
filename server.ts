// bb-plugin-telegram-inbox: forward messages, photos, files and voice notes to a
// private Telegram bot; they arrive in the bb thread you pick as one message.
//
// Rules this plugin keeps:
//   1. Input only. Agent replies are not sent to Telegram.
//   2. One owner, linked once with a one-time code. Nobody else gets an answer.
//   3. Nothing reaches a thread until the owner picks it and presses Send.
//
// The bot token is a secret setting and never reaches an agent, a log or an error.
import { randomBytes } from "node:crypto";
import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { createBbSide } from "./src/bb.ts";
import { createInbox, type Memory, type Owner, type PairCode } from "./src/inbox.ts";
import { checkBot, poll, type PollState } from "./src/poll.ts";
import { MIGRATIONS, createStore } from "./src/store.ts";
import { TelegramError, createTelegram, sleep } from "./src/telegram.ts";

const NO_TOKEN =
  "Create a bot in @BotFather and paste its token into Settings → Plugins → Telegram Inbox. Never paste it into a chat.";
const PAIR_MINUTES = 15;

function validTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    botToken: {
      type: "string",
      label: "Bot token",
      description:
        "From @BotFather. Use a new bot that nothing else uses. Agents never see the token. Never paste it into a chat.",
      secret: true,
    },
    waitSeconds: {
      type: "number",
      label: "Seconds to wait for more messages",
      description: "How long the bot waits after the last forwarded message before it asks where the bundle goes.",
      experimental_schema: z.number().int().min(1).max(60),
      default: 4,
    },
    timeZone: {
      type: "string",
      label: "Time zone",
      description: "For the times shown next to forwarded messages.",
      experimental_schema: z.string().refine(validTimeZone, "Use a name such as Europe/Paris"),
      default: "UTC",
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const { kv } = bb.storage;
  const state: PollState = { lastPollAt: null, lastError: null };
  let current = await settings.get();
  let session = new AbortController();
  settings.onChange((next) => {
    const reconnect = next.botToken !== current.botToken;
    current = next;
    if (reconnect) session.abort();
  });

  const token = () => (current.botToken ?? "").trim();
  if (token() === "") bb.status.needsConfiguration(NO_TOKEN);

  // Everything is kept per bot, so a new token starts unlinked.
  const memoryFor = (botId: number): Memory => ({
    owner: async () => (await kv.get<Owner>(`owner:${botId}`)) ?? null,
    setOwner: async (owner) => (owner === null ? void (await kv.delete(`owner:${botId}`)) : kv.set(`owner:${botId}`, { ...owner })),
    pairCode: async () => (await kv.get<PairCode>(`pair:${botId}`)) ?? null,
    clearPairCode: async () => void (await kv.delete(`pair:${botId}`)),
    lastThread: async () => (await kv.get<string>("last-thread")) ?? null,
    setLastThread: (id) => kv.set("last-thread", id),
  });

  async function connect(signal: AbortSignal) {
    const telegram = createTelegram({ token: token() });
    for (let attempt = 1; ; attempt++) {
      try {
        const bot = await checkBot(telegram, signal);
        state.lastError = null;
        return { telegram, bot };
      } catch (error) {
        if (!(error instanceof TelegramError) || signal.aborted) throw error;
        state.lastError = error.message;
        await sleep(Math.min(1000 * 2 ** attempt, 60_000), signal);
      }
    }
  }

  bb.background.service("telegram", {
    async start(stop) {
      while (!stop.aborted) {
        session = new AbortController();
        const signal = AbortSignal.any([stop, session.signal]);
        try {
          if (token() === "") throw Object.assign(new Error(NO_TOKEN), { name: "NeedsConfigurationError" });
          const { telegram, bot } = await connect(signal);
          await telegram
            .setCommands(
              [
                { command: "help", description: "How this works" },
                { command: "cancel", description: "Drop what I have collected" },
                { command: "unlink", description: "Disconnect your account" },
              ],
              signal,
            )
            .catch(() => {});
          const inbox = createInbox({
            telegram,
            bbSide: createBbSide(bb),
            store: createStore(db, bot.id, Date.now),
            memory: memoryFor(bot.id),
            waitMs: () => current.waitSeconds * 1000,
            timeZone: () => current.timeZone,
            log: (message) => bb.log.info(message),
            signal,
          });
          inbox.recover();
          bb.log.info(`listening as @${bot.username}`);
          await poll({
            telegram,
            inbox,
            offset: {
              get: async () => (await kv.get<number>(`offset:${bot.id}`)) ?? null,
              set: (value) => kv.set(`offset:${bot.id}`, value),
            },
            state,
            signal,
            log: (message) => bb.log.warn(message),
          });
        } catch (error) {
          if (stop.aborted) return;
          if (session.signal.aborted) continue; // The token changed: connect again with the new one.
          throw error; // A NeedsConfigurationError shows its message in bb; anything else restarts the service.
        }
      }
    },
  });

  /** The bot behind the current token, for the command line. */
  async function requireBot(signal?: AbortSignal) {
    if (token() === "") throw new PluginCliError("no bot token is set", { code: "not_configured", hint: NO_TOKEN });
    try {
      return await checkBot(createTelegram({ token: token() }), signal);
    } catch (error) {
      throw new PluginCliError((error as Error).message, { code: "telegram_unavailable" });
    }
  }

  const json = { type: "boolean", description: "Print machine-readable JSON" } as const;
  bb.cli.register(
    defineCli({
      name: "telegram-inbox",
      summary: "Check and link the private Telegram bot that forwards messages into bb threads",
      commands: {
        status: cliCommand({
          summary: "Show the bot, whether it is linked, and what is waiting",
          options: { json },
          async run(input, ctx) {
            const bot = await requireBot(ctx.signal);
            const owner = await memoryFor(bot.id).owner();
            const store = createStore(db, bot.id, Date.now);
            const bundle = store.current();
            const waiting = bundle === null ? 0 : store.items(bundle.id).length;
            const report = {
              bot: `@${bot.username}`,
              linkedTo: owner?.name ?? null,
              lastCheck: state.lastPollAt === null ? null : new Date(state.lastPollAt).toISOString(),
              problem: state.lastError,
              messagesWaiting: waiting,
            };
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(report) };
            return {
              exitCode: 0,
              stdout: [
                `Bot: ${report.bot}`,
                `Linked to: ${report.linkedTo ?? "nobody yet (run `bb telegram-inbox pair`)"}`,
                `Last answer from Telegram: ${report.lastCheck ?? "none since the plugin started"}`,
                ...(report.problem === null ? [] : [`Problem: ${report.problem}`]),
                `Waiting for the owner in Telegram: ${waiting} message(s)`,
              ].join("\n"),
            };
          },
        }),
        pair: cliCommand({
          summary: `Print a one-time link that connects a Telegram account (valid ${PAIR_MINUTES} minutes)`,
          options: { json },
          async run(input, ctx) {
            const bot = await requireBot(ctx.signal);
            const owner = await memoryFor(bot.id).owner();
            if (owner !== null) {
              throw new PluginCliError(`the bot is already linked to ${owner.name}`, {
                code: "already_linked",
                hint: "Only that person can unlink it, by sending /unlink to the bot.",
              });
            }
            const code = randomBytes(24).toString("base64url");
            const expiresAt = Date.now() + PAIR_MINUTES * 60_000;
            await kv.set(`pair:${bot.id}`, { code, expiresAt });
            const link = `https://t.me/${bot.username}?start=${code}`;
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify({ link, expiresAt: new Date(expiresAt).toISOString() }) };
            return { exitCode: 0, stdout: `Open this on the phone or computer with your Telegram and press Start:\n${link}\nIt works once, for ${PAIR_MINUTES} minutes.` };
          },
        }),
      },
    }),
  );
}
