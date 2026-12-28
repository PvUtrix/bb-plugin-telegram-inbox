// Turns one Telegram message into one bundle item. Pure functions, no I/O.
import { MAX_DOWNLOAD_BYTES, type TgMessage, type TgUser } from "./telegram.ts";

export interface ItemFile {
  id: string;
  kind: "photo" | "voice" | "file";
  name: string;
  mime: string;
  /** Telegram may leave the size out. */
  size: number | null;
  /** Seconds, for voice notes. */
  duration: number | null;
}

export interface NewItem {
  messageId: number;
  /** Unix seconds: when the original was written, for a forwarded message. */
  sentAt: number;
  /** `me`: typed, dictated or uploaded by the bot's owner. `other`: forwarded material. */
  author: "me" | "other";
  sender: string;
  text: string;
  file: ItemFile | null;
  album: string | null;
}

/** Collapse a name or title to one safe line. */
export function oneLine(value: string, max: number): string {
  const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

export function personName(user: TgUser): string {
  const name = oneLine([user.first_name, user.last_name].filter(Boolean).join(" "), 80);
  return name || (user.username ? `@${user.username}` : "Unknown sender");
}

function senderOf(message: TgMessage, ownerId: number): string {
  const origin = message.forward_origin;
  if (origin === undefined) return "Me";
  if (origin.sender_user !== undefined) {
    const name = personName(origin.sender_user);
    return origin.sender_user.id === ownerId ? `${name} (me)` : name;
  }
  if (origin.sender_user_name) return oneLine(origin.sender_user_name, 80);
  const place = origin.sender_chat ?? origin.chat;
  const title = oneLine(place?.title ?? place?.username ?? "", 80) || "Unknown sender";
  const signature = oneLine(origin.author_signature ?? "", 80);
  return signature ? `${title} (${signature})` : title;
}

/** Spell out links hidden behind words, so the agent sees the address. */
export function withLinks(text: string, entities: TgMessage["entities"]): string {
  let result = text;
  // Offsets count UTF-16 units, as JavaScript strings do. Go backwards so earlier offsets stay true.
  for (const e of [...(entities ?? [])].sort((a, b) => b.offset - a.offset)) {
    if (e.type !== "text_link" || !e.url) continue;
    const end = e.offset + e.length;
    result = `${result.slice(0, end)} (${e.url})${result.slice(end)}`;
  }
  return result;
}

/** A file name that is safe as a path segment and in one line of text. */
export function safeFileName(name: string): string {
  const flat = oneLine(name.replace(/[\\/:*?"<>|]/g, "_"), 400).replace(/^\.+/, "");
  if (flat.length <= 100) return flat || "file";
  const dot = flat.lastIndexOf(".");
  const extension = dot > 0 && flat.length - dot <= 10 ? flat.slice(dot) : "";
  return flat.slice(0, 100 - extension.length) + extension;
}

const EXTENSIONS: Record<string, string> = {
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "video/mp4": ".mp4",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "application/pdf": ".pdf",
};

function fileOf(message: TgMessage): ItemFile | null {
  if (message.photo !== undefined && message.photo.length > 0) {
    const largest = message.photo.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
    return { id: largest.file_id, kind: "photo", name: "photo.jpg", mime: "image/jpeg", size: largest.file_size ?? null, duration: null };
  }
  if (message.voice !== undefined) {
    const v = message.voice;
    return { id: v.file_id, kind: "voice", name: "voice.ogg", mime: v.mime_type ?? "audio/ogg", size: v.file_size ?? null, duration: v.duration ?? null };
  }
  // An animation also carries `document` for old clients; either one is the same file.
  const others: [string, TgMessage["document"], string][] = [
    ["video", message.video, "video/mp4"],
    ["video-message", message.video_note, "video/mp4"],
    ["animation", message.animation, "video/mp4"],
    ["audio", message.audio, "audio/mpeg"],
    ["file", message.document, "application/octet-stream"],
  ];
  for (const [label, f, fallback] of others) {
    if (f === undefined) continue;
    const mime = f.mime_type ?? fallback;
    return {
      id: f.file_id,
      kind: "file",
      name: safeFileName(f.file_name ?? `${label}${EXTENSIONS[mime] ?? ""}`),
      mime,
      size: f.file_size ?? null,
      duration: f.duration ?? null,
    };
  }
  return null;
}

function describeOther(message: TgMessage): string {
  if (message.venue !== undefined) {
    const { location, title, address } = message.venue;
    return `[place: ${title}, ${address} (${location.latitude}, ${location.longitude})]`;
  }
  if (message.location !== undefined) return `[location: ${message.location.latitude}, ${message.location.longitude}]`;
  if (message.contact !== undefined) {
    const { first_name, last_name, phone_number } = message.contact;
    return `[contact: ${[first_name, last_name].filter(Boolean).join(" ")}, ${phone_number}]`;
  }
  if (message.poll !== undefined) {
    return `[poll: ${message.poll.question} — ${message.poll.options.map((o) => o.text).join(" / ")}]`;
  }
  if (message.sticker !== undefined) return `[sticker${message.sticker.emoji ? ` ${message.sticker.emoji}` : ""}]`;
  return "";
}

/** Null for a message with nothing to deliver, such as "message pinned". */
export function readMessage(message: TgMessage, ownerId: number): NewItem | null {
  const forwarded = message.forward_origin !== undefined;
  const file = fileOf(message);
  let text = withLinks(message.text ?? message.caption ?? "", message.entities ?? message.caption_entities).trim();
  if (text === "" && file === null) text = describeOther(message);
  if (text === "" && file === null) {
    if (!forwarded || message.pinned_message !== undefined) return null;
    text = "[a kind of message the bot cannot read]";
  }
  return {
    messageId: message.message_id,
    sentAt: message.forward_origin?.date ?? message.date,
    author: forwarded ? "other" : "me",
    sender: senderOf(message, ownerId),
    text,
    file,
    album: message.media_group_id ?? null,
  };
}

export function tooBig(file: ItemFile): boolean {
  return file.size !== null && file.size > MAX_DOWNLOAD_BYTES;
}
