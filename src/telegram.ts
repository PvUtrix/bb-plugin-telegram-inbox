// A small Telegram Bot API client: only the calls this plugin makes.
//
// The bot token is part of every request URL, so no error raised here ever
// carries a URL or the text of a network error, only Telegram's own
// description or a short code.
import { z } from "zod";

/** Telegram refuses bot downloads above this size (Bot API, "getFile"). */
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_TEXT = 4096;

const user = z.object({
  id: z.number(),
  is_bot: z.boolean().optional(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  username: z.string().optional(),
});
const chat = z.object({
  id: z.number(),
  type: z.string(),
  title: z.string().optional(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  username: z.string().optional(),
});
const file = z.object({
  file_id: z.string(),
  file_unique_id: z.string().optional(),
  file_size: z.number().optional(),
  file_name: z.string().optional(),
  mime_type: z.string().optional(),
  duration: z.number().optional(),
});
const photoSize = z.object({
  file_id: z.string(),
  width: z.number(),
  height: z.number(),
  file_size: z.number().optional(),
});
const entity = z.object({
  type: z.string(),
  offset: z.number(),
  length: z.number(),
  url: z.string().optional(),
});
const origin = z.object({
  type: z.string(),
  date: z.number(),
  sender_user: user.optional(),
  sender_user_name: z.string().optional(),
  sender_chat: chat.optional(),
  chat: chat.optional(),
  author_signature: z.string().optional(),
});
const place = z.object({ latitude: z.number(), longitude: z.number() });

export const messageSchema = z.object({
  message_id: z.number(),
  date: z.number(),
  from: user.optional(),
  chat,
  media_group_id: z.string().optional(),
  forward_origin: origin.optional(),
  text: z.string().optional(),
  entities: z.array(entity).optional(),
  caption: z.string().optional(),
  caption_entities: z.array(entity).optional(),
  photo: z.array(photoSize).optional(),
  document: file.optional(),
  voice: file.optional(),
  audio: file.optional(),
  video: file.optional(),
  video_note: file.optional(),
  animation: file.optional(),
  sticker: z.object({ emoji: z.string().optional() }).optional(),
  location: place.optional(),
  venue: z.object({ location: place, title: z.string(), address: z.string() }).optional(),
  contact: z
    .object({ phone_number: z.string(), first_name: z.string(), last_name: z.string().optional() })
    .optional(),
  poll: z.object({ question: z.string(), options: z.array(z.object({ text: z.string() })) }).optional(),
  pinned_message: z.unknown().optional(),
});
const callbackSchema = z.object({
  id: z.string(),
  from: user,
  data: z.string().optional(),
  message: z.object({ message_id: z.number(), chat }).optional(),
});
export const updateSchema = z.object({
  update_id: z.number(),
  message: messageSchema.optional(),
  edited_message: messageSchema.optional(),
  callback_query: callbackSchema.optional(),
});

export type TgMessage = z.infer<typeof messageSchema>;
export type TgUpdate = z.infer<typeof updateSchema>;
export type TgUser = z.infer<typeof user>;

export interface Button {
  text: string;
  /** 1-64 bytes. */
  data?: string;
  url?: string;
}
export type Keyboard = Button[][];

/**
 * - `unauthorized`: the token is wrong or revoked.
 * - `conflict`: something else is reading this bot's messages.
 * - `rejected`: Telegram understood the request and refused it; retrying is pointless.
 * - `temporary`: network trouble, a Telegram outage, or a rate limit.
 */
export type TelegramErrorKind = "unauthorized" | "conflict" | "rejected" | "temporary";

export class TelegramError extends Error {
  readonly kind: TelegramErrorKind;
  readonly retryAfterMs: number | null;
  constructor(kind: TelegramErrorKind, message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "TelegramError";
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface Telegram {
  getMe(signal?: AbortSignal): Promise<{ id: number; username: string }>;
  webhookUrl(signal?: AbortSignal): Promise<string>;
  setCommands(commands: { command: string; description: string }[], signal?: AbortSignal): Promise<void>;
  getUpdates(offset: number | null, timeoutSeconds: number, signal?: AbortSignal): Promise<unknown[]>;
  send(chatId: number, text: string, keyboard?: Keyboard): Promise<number>;
  edit(chatId: number, messageId: number, text: string, keyboard?: Keyboard): Promise<void>;
  remove(chatId: number, messageId: number): Promise<void>;
  answer(callbackId: string, text?: string): Promise<void>;
  download(fileId: string, signal?: AbortSignal): Promise<Uint8Array>;
}

const envelope = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  description: z.string().optional(),
  error_code: z.number().optional(),
  parameters: z.object({ retry_after: z.number().optional() }).optional(),
});

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function toKeyboard(keyboard: Keyboard | undefined) {
  if (keyboard === undefined) return undefined;
  return {
    inline_keyboard: keyboard.map((row) =>
      row.map((b) => (b.url === undefined ? { text: b.text, callback_data: b.data } : { text: b.text, url: b.url })),
    ),
  };
}

export function createTelegram(options: {
  token: string;
  fetch?: typeof fetch;
  /** Wait between attempts of a request that failed for a temporary reason. */
  retryDelayMs?: number;
}): Telegram {
  const { token, retryDelayMs = 1000 } = options;
  const doFetch: typeof fetch = (...args) => (options.fetch ?? globalThis.fetch)(...args);
  const base = "https://api.telegram.org";

  async function request(url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
    const limits = [AbortSignal.timeout(timeoutMs), ...(signal === undefined ? [] : [signal])];
    try {
      return await doFetch(url, { ...init, signal: AbortSignal.any(limits) });
    } catch {
      // The original error can name the URL, and the URL holds the token.
      throw new TelegramError("temporary", signal?.aborted ? "stopped" : "could not reach Telegram");
    }
  }

  async function call(method: string, body: object, signal?: AbortSignal, timeoutMs = 20_000): Promise<unknown> {
    const response = await request(
      `${base}/bot${token}/${method}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      timeoutMs,
      signal,
    );
    const parsed = envelope.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new TelegramError("temporary", `Telegram answered ${response.status} without a result`);
    const { ok, result, description, error_code, parameters } = parsed.data;
    if (ok) return result;
    const code = error_code ?? response.status;
    const text = description ?? `error ${code}`;
    if (code === 401 || (code === 404 && method === "getMe")) throw new TelegramError("unauthorized", text);
    if (code === 409) throw new TelegramError("conflict", text);
    if (code === 429) throw new TelegramError("temporary", text, (parameters?.retry_after ?? 1) * 1000);
    if (code >= 500) throw new TelegramError("temporary", text);
    throw new TelegramError("rejected", text);
  }

  /** Three attempts for temporary failures, honouring Telegram's own wait time up to a minute. */
  async function persist<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        const again = error instanceof TelegramError && error.kind === "temporary" && attempt < 3 && !signal?.aborted;
        if (!again) throw error;
        await sleep(Math.min(error.retryAfterMs ?? retryDelayMs * attempt, 60_000), signal);
      }
    }
  }

  return {
    async getMe(signal) {
      return z.object({ id: z.number(), username: z.string() }).parse(await call("getMe", {}, signal));
    },
    async webhookUrl(signal) {
      return z.object({ url: z.string() }).parse(await call("getWebhookInfo", {}, signal)).url;
    },
    async setCommands(commands, signal) {
      await call("setMyCommands", { commands }, signal);
    },
    async getUpdates(offset, timeoutSeconds, signal) {
      const result = await call(
        "getUpdates",
        {
          ...(offset === null ? {} : { offset }),
          timeout: timeoutSeconds,
          allowed_updates: ["message", "edited_message", "callback_query"],
        },
        signal,
        (timeoutSeconds + 15) * 1000,
      );
      return z.array(z.unknown()).parse(result);
    },
    async send(chatId, text, keyboard) {
      const body = {
        chat_id: chatId,
        text: text.slice(0, MAX_TEXT),
        link_preview_options: { is_disabled: true },
        reply_markup: toKeyboard(keyboard),
      };
      const result = await persist(() => call("sendMessage", body));
      return z.object({ message_id: z.number() }).parse(result).message_id;
    },
    async edit(chatId, messageId, text, keyboard) {
      const body = {
        chat_id: chatId,
        message_id: messageId,
        text: text.slice(0, MAX_TEXT),
        link_preview_options: { is_disabled: true },
        reply_markup: toKeyboard(keyboard ?? []),
      };
      try {
        await persist(() => call("editMessageText", body));
      } catch (error) {
        if (error instanceof TelegramError && /message is not modified/i.test(error.message)) return;
        throw error;
      }
    },
    async remove(chatId, messageId) {
      await call("deleteMessage", { chat_id: chatId, message_id: messageId });
    },
    async answer(callbackId, text) {
      await call("answerCallbackQuery", { callback_query_id: callbackId, ...(text ? { text: text.slice(0, 190) } : {}) });
    },
    async download(fileId, signal) {
      return persist(async () => {
        const info = z
          .object({ file_path: z.string().optional(), file_size: z.number().optional() })
          .parse(await call("getFile", { file_id: fileId }, signal));
        if (info.file_path === undefined) throw new TelegramError("rejected", "Telegram no longer has this file");
        if ((info.file_size ?? 0) > MAX_DOWNLOAD_BYTES) throw new TelegramError("rejected", "file is too big");
        const response = await request(`${base}/file/bot${token}/${info.file_path}`, {}, 120_000, signal);
        if (!response.ok) {
          throw new TelegramError(
            response.status >= 500 || response.status === 429 ? "temporary" : "rejected",
            `Telegram answered ${response.status} for the file`,
          );
        }
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(await response.arrayBuffer());
        } catch {
          throw new TelegramError("temporary", "the download was cut off");
        }
        if (bytes.byteLength > MAX_DOWNLOAD_BYTES) throw new TelegramError("rejected", "file is too big");
        return bytes;
      }, signal);
    },
  };
}
