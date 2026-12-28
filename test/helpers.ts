// A fake Telegram at the HTTP level, with the payload shapes of the Bot API
// documentation (https://core.telegram.org/bots/api), and a fake bb.
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createBbSide } from "../src/bb.ts";
import { createInbox, type Memory, type Owner, type PairCode } from "../src/inbox.ts";
import { MIGRATIONS, createStore } from "../src/store.ts";
import { createTelegram, updateSchema } from "../src/telegram.ts";

export const TOKEN = "123456:TEST-token_value";
export const BOT_ID = 123456;
export const OWNER = { id: 1001, is_bot: false, first_name: "Pat", last_name: "Owner" };
export const CLIENT = { id: 2002, is_bot: false, first_name: "Anna", last_name: "Client" };
/** 25 December 2026, 11:00 UTC. */
export const T0 = 1798196400;

export interface Card {
  id: number;
  text: string;
  buttons: { text: string; callback_data?: string; url?: string }[];
}

export function fakeTelegram() {
  const calls: { method: string; body: any }[] = [];
  const files = new Map<string, Uint8Array | { status: number; description: string }>();
  const failures: { method: string; status: number; body: object | null }[] = [];
  const chat = new Map<number, Card>();
  const queue: unknown[] = [];
  let waiting: (() => void) | null = null;
  let nextId = 9000;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const ok = (result: unknown) => reply(200, { ok: true, result });
  const error = (code: number, description: string, extra = {}) => reply(code, { ok: false, error_code: code, description, ...extra });
  const settings = { webhook: "", badToken: false };

  const fetchStub = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const fileMatch = /\/file\/bot[^/]+\/files\/(.+)$/.exec(url);
    if (fileMatch) {
      const failure = failures.findIndex((f) => f.method === "file");
      if (failure >= 0) return new Response("", { status: failures.splice(failure, 1)[0]!.status });
      return new Response(new Uint8Array(files.get(fileMatch[1]!) as Uint8Array));
    }
    const method = url.split("/").at(-1)!;
    const body = JSON.parse(String(init.body));
    calls.push({ method, body });
    const failure = failures.findIndex((f) => f.method === method);
    if (failure >= 0) {
      const [f] = failures.splice(failure, 1);
      if (f!.body === null) throw new TypeError(`fetch failed for ${url}`);
      return reply(f!.status, f!.body);
    }
    if (settings.badToken) return error(401, "Unauthorized");
    switch (method) {
      case "getMe":
        return ok({ id: BOT_ID, is_bot: true, first_name: "Inbox", username: "test_inbox_bot" });
      case "getWebhookInfo":
        return ok({ url: settings.webhook, has_custom_certificate: false, pending_update_count: 0 });
      case "getUpdates": {
        const pending = () => queue.filter((u: any) => u.update_id >= (body.offset ?? 0));
        if (pending().length === 0) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, body.timeout * 1000);
            waiting = () => (clearTimeout(timer), resolve());
            init.signal?.addEventListener("abort", () => (clearTimeout(timer), reject(new Error("aborted"))), { once: true });
          });
        }
        return ok(pending());
      }
      case "sendMessage": {
        const id = nextId++;
        chat.set(id, { id, text: body.text, buttons: (body.reply_markup?.inline_keyboard ?? []).flat() });
        return ok({ message_id: id, date: T0, chat: { id: body.chat_id, type: "private" }, text: body.text });
      }
      case "editMessageText": {
        if (!chat.has(body.message_id)) return error(400, "Bad Request: message to edit not found");
        chat.set(body.message_id, { id: body.message_id, text: body.text, buttons: (body.reply_markup?.inline_keyboard ?? []).flat() });
        return ok(true);
      }
      case "deleteMessage":
        chat.delete(body.message_id);
        return ok(true);
      case "getFile": {
        const file = files.get(body.file_id);
        if (file === undefined) return error(400, "Bad Request: invalid file_id");
        if (!(file instanceof Uint8Array)) return error(file.status, file.description);
        return ok({ file_id: body.file_id, file_unique_id: "u", file_size: file.byteLength, file_path: `files/${body.file_id}` });
      }
      default:
        return ok(true);
    }
  }) as typeof fetch;

  return {
    fetch: fetchStub,
    calls,
    files,
    failures,
    settings,
    chat,
    /** The newest message in the chat. */
    card: () => [...chat.values()].at(-1)!,
    push(...updates: unknown[]) {
      queue.push(...updates);
      waiting?.();
    },
    answers: () => calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.body.text),
  };
}

let sequence = 100;
const privateChat = (id: number) => ({ id, type: "private", first_name: "Pat" });

/** A message update from the owner, unless `from` says otherwise. */
export function message(content: Record<string, unknown>, options: { from?: typeof OWNER; date?: number; chat?: object } = {}) {
  const id = sequence++;
  const from = options.from ?? OWNER;
  return {
    update_id: 500000 + id,
    message: { message_id: id, from, chat: options.chat ?? privateChat(from.id), date: options.date ?? T0, ...content },
  };
}

export function forward(content: Record<string, unknown>, options: { origin?: object; date?: number } = {}) {
  return message(
    { forward_origin: options.origin ?? { type: "user", sender_user: CLIENT, date: T0 - 3600 }, ...content },
    { date: options.date },
  );
}

export const photo = (id: string, bytes = 100) => ({
  photo: [
    { file_id: `${id}-small`, file_unique_id: "s", width: 90, height: 60, file_size: 10 },
    { file_id: id, file_unique_id: "l", width: 1280, height: 960, file_size: bytes },
  ],
});

export function press(card: Card, label: string | RegExp, from = OWNER) {
  const button = card.buttons.find((b) => (typeof label === "string" ? b.text.includes(label) : label.test(b.text)));
  if (button?.callback_data === undefined) throw new Error(`no button ${label} on: ${card.buttons.map((b) => b.text).join(" | ")}`);
  return {
    update_id: 500000 + sequence++,
    callback_query: { id: `cb${sequence}`, from, chat_instance: "1", data: button.callback_data, message: { message_id: card.id, date: T0, chat: privateChat(from.id) } },
  };
}

export const THREADS = [
  makeThreadResponse({ id: "thr_maps", title: "Update riverside map names", projectId: "proj_a", latestAttentionAt: 300 }),
  makeThreadResponse({ id: "thr_new", title: "Newest thread", projectId: "proj_b", latestAttentionAt: 900 }),
  makeThreadResponse({ id: "thr_pin", title: "Pinned thread", projectId: "proj_a", latestAttentionAt: 100, pinnedAt: 5 }),
  makeThreadResponse({ id: "thr_gone", title: "Archived thread", projectId: "proj_a", latestAttentionAt: 50, archivedAt: 7 }),
];

export function fakeSdk() {
  const posted: { threadId?: string; projectId?: string; input: any[]; mode?: string }[] = [];
  const uploads: { projectId: string; filename: string; bytes: number }[] = [];
  const behaviour = { send: null as null | (() => unknown), said: "please fix floor two" as string | Error };
  const sdk = {
    threads: {
      list: async ({ offset = 0 }: { offset?: number }) => (offset > 0 ? [] : THREADS.filter((t) => t.archivedAt === null)),
      get: async ({ threadId }: { threadId: string }) => {
        const found = THREADS.find((t) => t.id === threadId);
        if (!found) throw Object.assign(new Error("thread not found"), { status: 404 });
        return found;
      },
      search: async ({ query }: { query: string }) => ({
        active: {
          total: 1,
          totalCapped: false,
          results: THREADS.filter((t) => t.title!.toLowerCase().includes(query.toLowerCase())).map((thread) => ({
            thread,
            matches: [{ sourceKind: "title", text: thread.title, highlightRanges: [], sourceSeq: null }],
          })),
        },
        archived: { total: 0, totalCapped: false, results: [] },
      }),
      send: async (args: any) => {
        if (behaviour.send) return behaviour.send();
        posted.push(args);
        return { ok: true, delivery: "sent", messageSequence: 1 };
      },
      spawn: async (args: any) => {
        posted.push(args);
        return makeThreadResponse({ id: "thr_spawned", projectId: args.projectId });
      },
    },
    projects: {
      list: async () => [
        { id: "proj_a", name: "website" },
        { id: "proj_b", name: "personal" },
      ],
      attachments: {
        upload: async ({ projectId, clientFile, filename, mimeType }: any) => {
          uploads.push({ projectId, filename, bytes: clientFile.byteLength });
          return {
            type: String(mimeType).startsWith("image/") ? "localImage" : "localFile",
            path: `att/${filename}`,
            name: filename,
            mimeType,
            sizeBytes: clientFile.byteLength,
          };
        },
      },
    },
    system: {
      config: async () => ({ serverAccess: { effectiveUrl: "https://my-bb.example" }, routes: [] }),
      transcribeVoice: async () => {
        if (behaviour.said instanceof Error) throw behaviour.said;
        return { text: behaviour.said };
      },
    },
  };
  return { sdk, posted, uploads, behaviour };
}

/** The inbox with a clock the test controls. */
export function setup(options: { owner?: Owner | null } = {}) {
  const telegram = fakeTelegram();
  const fake = fakeSdk();
  const { bb, harness } = createFakePluginHost({ pluginId: "telegram-inbox", sdk: fake.sdk as never });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const clock = { ms: T0 * 1000 };
  const kept = {
    owner: (options.owner === undefined ? { id: OWNER.id, name: "Pat Owner" } : options.owner) as Owner | null,
    code: null as PairCode | null,
    last: null as string | null,
  };
  const memory: Memory = {
    owner: async () => kept.owner,
    setOwner: async (owner) => void (kept.owner = owner),
    pairCode: async () => kept.code,
    clearPairCode: async () => void (kept.code = null),
    lastThread: async () => kept.last,
    setLastThread: async (id) => void (kept.last = id),
  };
  const logs: string[] = [];
  const store = createStore(db, BOT_ID, () => clock.ms);
  const build = () =>
    createInbox({
      telegram: createTelegram({ token: TOKEN, fetch: telegram.fetch, retryDelayMs: 1 }),
      bbSide: createBbSide(bb),
      store,
      memory,
      waitMs: () => 4000,
      timeZone: () => "Europe/Paris",
      now: () => clock.ms,
      log: (m) => void logs.push(m),
    });
  const inbox = build();
  return {
    telegram,
    ...fake,
    store,
    kept,
    logs,
    clock,
    inbox,
    /** The same data in a new process. */
    restart: build,
    /** Deliver updates as Telegram would, then let the waiting time pass. */
    async receive(...updates: unknown[]) {
      for (const update of updates) await inbox.handle(updateSchema.parse(update));
      await inbox.tick();
    },
    async settle(ms = 4000) {
      clock.ms += ms;
      await inbox.tick();
    },
    dispose: () => harness.lifecycle.dispose(),
  };
}
