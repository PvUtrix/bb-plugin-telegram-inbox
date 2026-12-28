// Fetches a bundle's files from Telegram, stores them in bb and composes the message.
import type { Attachment, BbSide } from "./bb.ts";
import { compose, type ComposeItem } from "./compose.ts";
import { tooBig } from "./messages.ts";
import type { Item } from "./store.ts";
import { TelegramError, type Telegram } from "./telegram.ts";

export interface Prepared {
  text: string;
  attachments: Attachment[];
  /** Names of files that could not be taken, with the reason. */
  missing: string[];
}

export async function prepare(options: {
  items: Item[];
  projectId: string;
  timeZone: string;
  telegram: Pick<Telegram, "download">;
  bbSide: Pick<BbSide, "transcribe" | "upload">;
  onTranscript: (itemId: number, text: string) => void;
  signal?: AbortSignal;
}): Promise<Prepared> {
  const { items, projectId, telegram, bbSide, signal } = options;
  const attachments: Attachment[] = [];
  const missing: string[] = [];
  const composed: ComposeItem[] = [];

  for (const item of items) {
    const out: ComposeItem = {
      author: item.author,
      sender: item.sender,
      sentAt: item.sentAt,
      text: item.text,
      album: item.album,
      attachment: null,
      transcript: item.transcript,
      note: null,
    };
    composed.push(out);
    const { file } = item;
    if (file === null || item.transcript !== null) continue;

    const skip = (reason: string) => {
      out.note = `${file.name} did not arrive: ${reason}`;
      missing.push(`${file.name} (${reason})`);
    };
    if (tooBig(file)) {
      skip("over Telegram's 20 MB limit for bots");
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await telegram.download(file.id, signal);
    } catch (error) {
      // Only a final refusal is skipped. Anything temporary stops the delivery, so it can be tried again whole.
      if (!(error instanceof TelegramError) || error.kind !== "rejected") throw error;
      skip(/too big/i.test(error.message) ? "over Telegram's 20 MB limit for bots" : error.message);
      continue;
    }
    if (file.kind === "voice") {
      const said = await bbSide.transcribe(bytes, file.mime).catch(() => "");
      if (said !== "") {
        options.onTranscript(item.id, said);
        out.transcript = said;
        continue;
      }
      out.note = "voice note, could not be transcribed; the recording is attached";
    }
    // The number ties each file to its place in the text, even when names repeat.
    const name = `${String(attachments.length + 1).padStart(2, "0")}-${file.name}`;
    attachments.push(await bbSide.upload(projectId, name, file.mime, bytes));
    out.attachment = name;
  }
  return { text: compose(composed, options.timeZone), attachments, missing };
}
