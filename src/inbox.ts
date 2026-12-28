// The conversation with the owner: linking, collecting, choosing a thread, sending.
//
// Updates are handled one at a time, in order. Cards are drawn by tick(), a few
// seconds after the last forwarded message, so one batch of forwards gets one card.
import { DeliveryError, type BbSide } from "./bb.ts";
import { HELP, decodeAction, projectCard, sendCard, targetName, threadCard, type Action } from "./cards.ts";
import { plural } from "./compose.ts";
import { prepare } from "./deliver.ts";
import { personName, readMessage, withLinks } from "./messages.ts";
import type { Bundle, BundlePatch, Store } from "./store.ts";
import { TelegramError, type Keyboard, type Telegram, type TgMessage, type TgUpdate } from "./telegram.ts";

export interface Owner {
  id: number;
  name: string;
}
export interface PairCode {
  code: string;
  expiresAt: number;
}

/** Small values that outlive a bundle. */
export interface Memory {
  owner(): Promise<Owner | null>;
  setOwner(owner: Owner | null): Promise<void>;
  pairCode(): Promise<PairCode | null>;
  clearPairCode(): Promise<void>;
  lastThread(): Promise<string | null>;
  setLastThread(id: string): Promise<void>;
}

export interface InboxOptions {
  telegram: Telegram;
  bbSide: BbSide;
  store: Store;
  memory: Memory;
  waitMs: () => number;
  timeZone: () => string;
  now?: () => number;
  log: (message: string) => void;
  signal?: AbortSignal;
}

const CARD_RETRY_MS = 10_000;
/** A comment typed while forwarding arrives within this many seconds of the forwards. */
const COMMENT_WINDOW_S = 2;

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createInbox(options: InboxOptions) {
  const { telegram, bbSide, store, memory, log, signal } = options;
  const now = options.now ?? Date.now;

  async function say(chatId: number, text: string): Promise<void> {
    await telegram.send(chatId, text).catch((error) => log(`could not reply: ${reasonOf(error)}`));
  }

  async function render(bundle: Bundle): Promise<{ text: string; keyboard: Keyboard }> {
    const items = store.items(bundle.id);
    if (bundle.target !== null) return sendCard(bundle, items);
    if (bundle.view === "projects") return projectCard(bundle, items, await bbSide.projects());
    const choices =
      bundle.query === null ? await bbSide.recentThreads(await memory.lastThread()) : await bbSide.searchThreads(bundle.query);
    return threadCard(bundle, items, choices);
  }

  /** Post the card below everything the owner just sent, and remove the old one. */
  async function repost(chatId: number, bundle: Bundle): Promise<void> {
    try {
      const card = await render(bundle);
      const messageId = await telegram.send(chatId, card.text, card.keyboard);
      store.update(bundle.id, { cardMessageId: messageId, cardDueAt: null, collecting: false });
      if (bundle.cardMessageId !== null) await telegram.remove(chatId, bundle.cardMessageId).catch(() => {});
    } catch (error) {
      const wait = error instanceof TelegramError ? (error.retryAfterMs ?? CARD_RETRY_MS) : CARD_RETRY_MS;
      store.update(bundle.id, { cardDueAt: now() + wait });
      log(`could not show the card, trying again: ${reasonOf(error)}`);
    }
  }

  /** Redraw the card in place after a button press. */
  async function redraw(chatId: number, bundle: Bundle): Promise<void> {
    if (bundle.cardMessageId === null) return repost(chatId, bundle);
    try {
      const card = await render(bundle);
      await telegram.edit(chatId, bundle.cardMessageId, card.text, card.keyboard);
    } catch (error) {
      log(`could not update the card, posting a new one: ${reasonOf(error)}`);
      store.update(bundle.id, { cardDueAt: now() });
    }
  }

  async function finalCard(chatId: number, bundle: Bundle, text: string, keyboard?: Keyboard): Promise<void> {
    try {
      if (bundle.cardMessageId === null) throw new Error("no card");
      await telegram.edit(chatId, bundle.cardMessageId, text, keyboard);
    } catch {
      await telegram.send(chatId, text, keyboard).catch((error) => log(`could not confirm in Telegram: ${reasonOf(error)}`));
    }
  }

  async function send(chatId: number, bundle: Bundle): Promise<void> {
    const { target } = bundle;
    if (target === null) return;
    const items = store.items(bundle.id);
    const fail = async (problem: string) => {
      const next = store.update(bundle.id, { status: "open", problem, cardDueAt: null });
      await redraw(chatId, next);
    };

    store.update(bundle.id, { status: "preparing", problem: null, cardDueAt: null });
    if (bundle.cardMessageId !== null) {
      await telegram.edit(chatId, bundle.cardMessageId, `⏳ Sending to ${targetName(bundle)}…`).catch(() => {});
    }

    let prepared;
    try {
      let projectId = target.id;
      if (target.kind === "thread") {
        const thread = await bbSide.thread(target.id);
        if (thread === null) return await fail("Not sent: that thread is archived or gone. Pick another one.");
        projectId = thread.projectId;
      }
      prepared = await prepare({
        items,
        projectId,
        timeZone: options.timeZone(),
        telegram,
        bbSide,
        onTranscript: (id, text) => store.setTranscript(id, text),
        signal,
      });
    } catch (error) {
      log(`could not prepare a bundle: ${reasonOf(error)}`);
      return await fail(`Not sent, and nothing is lost: ${reasonOf(error)}.`);
    }

    store.update(bundle.id, { status: "posting" });
    let delivery;
    try {
      delivery = await bbSide.post(target, prepared.text, prepared.attachments);
    } catch (error) {
      log(`could not post a bundle: ${reasonOf(error)}`);
      const sure = error instanceof DeliveryError && error.sure;
      return await fail(
        sure
          ? `bb did not accept it, and nothing is lost: ${reasonOf(error)}.`
          : "bb did not confirm the message. Look in the thread before you try again: it may have arrived.",
      );
    }
    store.close(bundle.id, "sent");
    await memory.setLastThread(delivery.threadId);

    const link = await bbSide.threadUrl(delivery.threadId).catch(() => null);
    const files = prepared.attachments.length;
    const text = [
      `${delivery.waiting === null ? "✅ Sent" : "🕓 Queued"}: “${delivery.title}”`,
      `${plural(items.length, "message")}${files > 0 ? `, ${plural(files, "attachment")}` : ""}${delivery.waiting === null ? "" : `. ${delivery.waiting}`}`,
      prepared.missing.length > 0 ? `⚠️ Did not arrive: ${prepared.missing.join("; ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    await finalCard(chatId, bundle, text, link === null ? undefined : [[{ text: "Open in bb", url: link }]]);
    log(`delivered a bundle of ${items.length} to ${delivery.threadId}`);
  }

  async function act(chatId: number, bundle: Bundle, action: Action): Promise<string | undefined> {
    const change = async (patch: BundlePatch) => redraw(chatId, store.update(bundle.id, patch));
    const fresh = { query: null, queryMessageId: null, queryAt: null, page: 0 };
    switch (action.do) {
      case "thread": {
        const thread = await bbSide.thread(action.id);
        if (thread === null) return "That thread is archived or gone.";
        await change({ target: { kind: "thread", id: action.id, title: thread.title }, problem: null, ...fresh });
        return;
      }
      case "project": {
        const project = (await bbSide.projects()).find((p) => p.id === action.id);
        if (project === undefined) return "That project is gone.";
        await change({ target: { kind: "project", id: project.id, title: project.name }, problem: null, ...fresh });
        return;
      }
      case "page":
        await change({ page: action.page });
        return;
      case "new":
        await change({ view: "projects", ...fresh });
        return;
      case "back":
        await change({ view: "threads", ...fresh });
        return;
      case "change":
        await change({ target: null, view: "threads", problem: null, ...fresh });
        return;
      case "keep":
        keepQuery(bundle);
        await change(fresh);
        return;
      case "send":
        await send(chatId, bundle);
        return;
      case "discard":
        store.close(bundle.id, "discarded");
        await finalCard(chatId, bundle, "🗑 Discarded. Nothing was sent.");
        return;
    }
  }

  /** The words typed as a search turn out to be the instruction. */
  function keepQuery(bundle: Bundle): void {
    if (bundle.query === null || bundle.queryMessageId === null) return;
    store.addItem(bundle.id, {
      messageId: bundle.queryMessageId,
      sentAt: bundle.queryAt ?? Math.floor(now() / 1000),
      author: "me",
      sender: "Me",
      text: bundle.query,
      file: null,
      album: null,
    });
  }

  async function onCommand(chatId: number, text: string): Promise<boolean> {
    const command = /^\/([a-z]+)(?:@\w+)?(?:\s|$)/i.exec(text)?.[1]?.toLowerCase();
    if (command === undefined) return false;
    const bundle = store.current();
    if (command === "cancel") {
      if (bundle === null) await say(chatId, "Nothing is waiting.");
      else await act(chatId, bundle, { do: "discard" });
      return true;
    }
    if (command === "unlink") {
      if (bundle !== null) store.close(bundle.id, "discarded");
      await memory.setOwner(null);
      await say(chatId, "Unlinked. I will ignore messages until this bot is linked again from bb.");
      log("the owner unlinked their Telegram account");
      return true;
    }
    if (command === "start" || command === "help") {
      await say(chatId, HELP);
      return true;
    }
    return false; // Any other text that starts with a slash, such as a file path.
  }

  async function onMessage(message: TgMessage, ownerId: number): Promise<void> {
    const chatId = message.chat.id;
    const own = message.forward_origin === undefined;
    if (own && message.text !== undefined && (await onCommand(chatId, message.text))) return;
    const item = readMessage(message, ownerId);
    if (item === null) return;

    let bundle = store.current() ?? store.create();
    const searching =
      item.author === "me" && item.file === null && bundle.target === null && !bundle.collecting && bundle.cardMessageId !== null;
    if (searching) {
      store.update(bundle.id, {
        query: item.text,
        queryMessageId: item.messageId,
        queryAt: item.sentAt,
        view: "threads",
        page: 0,
        cardDueAt: now(),
      });
      return;
    }

    // A comment written while forwarding arrives just before the forwards and looks like a search.
    if (item.author === "other" && bundle.queryAt !== null && message.date - bundle.queryAt <= COMMENT_WINDOW_S) {
      keepQuery(bundle);
      bundle = store.update(bundle.id, { query: null, queryMessageId: null, queryAt: null, page: 0 });
    }

    const itemId = store.addItem(bundle.id, item);
    const instruction = item.author === "me" && (item.file === null || item.file.kind === "voice");
    if (instruction && !bundle.collecting) store.update(bundle.id, { cardDueAt: now() });
    else store.update(bundle.id, { cardDueAt: now() + options.waitMs(), collecting: true });

    // The owner sees what they dictated before it is sent. Forwarded voice notes wait until delivery.
    if (item.author === "me" && item.file?.kind === "voice") {
      try {
        const said = await bbSide.transcribe(await telegram.download(item.file.id, signal), item.file.mime);
        if (said !== "") store.setTranscript(itemId, said);
      } catch (error) {
        log(`could not transcribe the owner's voice note: ${reasonOf(error)}`);
      }
    }
  }

  async function pair(message: TgMessage): Promise<void> {
    const from = message.from;
    const start = /^\/start(?:\s+(\S+))?$/.exec(message.text?.trim() ?? "");
    if (from === undefined || start === null) return;
    const given = start[1];
    if (given === undefined) return say(message.chat.id, "This bot is not linked yet. Ask bb for the link.");
    const expected = await memory.pairCode();
    if (expected === null || expected.expiresAt < now() || expected.code !== given) {
      await say(message.chat.id, "This link does not work or has expired. Ask bb for a new one.");
      return;
    }
    await memory.setOwner({ id: from.id, name: personName(from) });
    await memory.clearPairCode();
    log("linked a Telegram account");
    await say(message.chat.id, `Linked. Only you can use this bot.\n\n${HELP}`);
  }

  return {
    async handle(update: TgUpdate): Promise<void> {
      const owner = await memory.owner();
      const { message, edited_message: edited, callback_query: press } = update;

      if (press !== undefined) {
        const chat = press.message?.chat;
        if (owner === null || press.from.id !== owner.id || chat?.type !== "private") return;
        const decoded = decodeAction(press.data ?? "");
        const bundle = decoded === null ? null : store.bundle(decoded.bundleId);
        let reply: string | undefined;
        if (decoded === null || bundle === null) reply = "This button no longer works.";
        else if (bundle.status === "sent") reply = "This was already sent.";
        else if (bundle.status !== "open") reply = "This was already discarded.";
        else {
          // Answer first: sending can take longer than Telegram waits for an answer.
          if (decoded.action.do === "send") await telegram.answer(press.id).catch(() => {});
          try {
            reply = await act(chat.id, bundle, decoded.action);
          } catch (error) {
            log(`a button failed: ${reasonOf(error)}`);
            reply = "That did not work. Try again.";
          }
          if (decoded.action.do === "send") return;
        }
        await telegram.answer(press.id, reply).catch(() => {});
        return;
      }

      const incoming = message ?? edited;
      if (incoming === undefined || incoming.chat.type !== "private" || incoming.from === undefined) return;
      if (owner === null) return message === undefined ? undefined : pair(message);
      if (incoming.from.id !== owner.id) return; // Strangers get no answer at all.

      if (message !== undefined) return onMessage(message, owner.id);
      const bundle = store.current();
      if (bundle === null || edited === undefined) return;
      const text = withLinks(edited.text ?? edited.caption ?? "", edited.entities ?? edited.caption_entities).trim();
      if (store.editText(bundle.id, edited.message_id, text) && !bundle.collecting) store.update(bundle.id, { cardDueAt: now() });
    },

    /** Draw the card if its time has come. */
    async tick(): Promise<void> {
      const bundle = store.current();
      if (bundle === null || bundle.status !== "open" || bundle.cardDueAt === null || bundle.cardDueAt > now()) return;
      const owner = await memory.owner();
      if (owner !== null) await repost(owner.id, bundle);
    },

    /** Milliseconds until tick() has work, or null. */
    dueIn(): number | null {
      const bundle = store.current();
      if (bundle === null || bundle.status !== "open" || bundle.cardDueAt === null) return null;
      return Math.max(0, bundle.cardDueAt - now());
    },

    /** Call once at start: a delivery cut off by a restart goes back to the owner, never out twice by itself. */
    recover(): void {
      const bundle = store.current();
      if (bundle === null || bundle.status === "open") return;
      store.update(bundle.id, {
        status: "open",
        cardDueAt: now(),
        problem:
          bundle.status === "preparing"
            ? "bb restarted before this was sent. Nothing is lost."
            : "bb restarted while this was being sent. Look in the thread before you try again: it may have arrived.",
      });
    },
  };
}

export type Inbox = ReturnType<typeof createInbox>;
