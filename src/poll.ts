// The long-polling loop: one outbound connection to Telegram, no public address.
import type { Inbox } from "./inbox.ts";
import { TelegramError, sleep, updateSchema, type Telegram } from "./telegram.ts";

const LONG_POLL_S = 50;
const MAX_BACKOFF_MS = 60_000;
/** A reload can overlap with the previous poll for a moment, so one conflict means nothing. */
const CONFLICT_LIMIT = 5;
const CONFLICT_WINDOW_MS = 5 * 60_000;

/** The plugin cannot work until the owner changes the token. */
export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NeedsConfigurationError"; // The name bb recognises.
  }
}

export const REJECTED_TOKEN = "Telegram does not accept the bot token. Copy it again from @BotFather.";
export const BOT_IN_USE =
  "Another program already reads this bot's messages. Create a separate bot in @BotFather for Telegram Inbox and use its token.";

export interface PollState {
  lastPollAt: number | null;
  lastError: string | null;
}

/** Check the token, and refuse a bot that already works for something else. */
export async function checkBot(telegram: Telegram, signal?: AbortSignal): Promise<{ id: number; username: string }> {
  try {
    const bot = await telegram.getMe(signal);
    // Never remove a webhook: it means a live service depends on this bot.
    if ((await telegram.webhookUrl(signal)) !== "") throw new SetupError(BOT_IN_USE);
    return bot;
  } catch (error) {
    if (error instanceof TelegramError && error.kind === "unauthorized") throw new SetupError(REJECTED_TOKEN);
    throw error;
  }
}

export async function poll(options: {
  telegram: Pick<Telegram, "getUpdates">;
  inbox: Inbox;
  offset: { get(): Promise<number | null>; set(value: number): Promise<void> };
  state: PollState;
  signal: AbortSignal;
  log: (message: string) => void;
  now?: () => number;
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  const { telegram, inbox, offset, state, signal, log } = options;
  const now = options.now ?? Date.now;
  const pause = options.pause ?? sleep;
  let failures = 0;
  let conflicts: number[] = [];

  while (!signal.aborted) {
    const due = inbox.dueIn();
    const timeout = due === null ? LONG_POLL_S : Math.min(LONG_POLL_S, Math.ceil(due / 1000));
    let updates: unknown[];
    try {
      updates = await telegram.getUpdates(await offset.get(), timeout, signal);
      failures = 0;
      state.lastPollAt = now();
      state.lastError = null;
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof TelegramError)) throw error;
      state.lastError = error.message;
      if (error.kind === "unauthorized") throw new SetupError(REJECTED_TOKEN);
      if (error.kind === "conflict") {
        conflicts = [...conflicts.filter((at) => at > now() - CONFLICT_WINDOW_MS), now()];
        if (conflicts.length >= CONFLICT_LIMIT) throw new SetupError(BOT_IN_USE);
      }
      failures += 1;
      if (failures === 1) log(`Telegram is not answering, trying again: ${error.message}`);
      await pause(error.retryAfterMs ?? Math.min(1000 * 2 ** failures, MAX_BACKOFF_MS), signal);
      continue;
    }

    for (const raw of updates) {
      if (signal.aborted) return;
      const parsed = updateSchema.safeParse(raw);
      if (!parsed.success) {
        const id = (raw as { update_id?: unknown } | null)?.update_id;
        log("skipped an update the plugin does not understand");
        if (typeof id === "number") await offset.set(id + 1);
        continue;
      }
      const update = parsed.data;
      // A button must act at most once: after a crash, a repeated Send could deliver twice.
      // A message must arrive at least once: a repeat is recognised by its message id.
      if (update.callback_query !== undefined) {
        await offset.set(update.update_id + 1);
        await inbox.handle(update);
      } else {
        await inbox.handle(update);
        await offset.set(update.update_id + 1);
      }
    }
    await inbox.tick();
  }
}
