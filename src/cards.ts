// The text and buttons the owner sees in Telegram. Pure functions, no I/O.
import type { Choice } from "./bb.ts";
import { plural } from "./compose.ts";
import { oneLine, tooBig } from "./messages.ts";
import type { Bundle, Item } from "./store.ts";
import { MAX_TEXT, type Button, type Keyboard } from "./telegram.ts";

export const PAGE_SIZE = 8;

export type Action =
  | { do: "thread" | "project"; id: string }
  | { do: "page"; page: number }
  | { do: "new" | "back" | "keep" | "send" | "change" | "discard" };

/** Fits Telegram's 64-byte limit: ids are short and ASCII. */
export function encodeAction(bundleId: number, action: Action): string {
  const argument = "id" in action ? `:${action.id}` : "page" in action ? `:${action.page}` : "";
  return `${bundleId}:${action.do}${argument}`;
}

export function decodeAction(data: string): { bundleId: number; action: Action } | null {
  const match = /^(\d{1,12}):([a-z]+)(?::([\w-]{1,48}))?$/.exec(data);
  if (match === null) return null;
  const bundleId = Number(match[1]);
  const name = match[2]!;
  const argument = match[3];
  if ((name === "thread" || name === "project") && argument !== undefined) return { bundleId, action: { do: name, id: argument } };
  if (name === "page" && argument !== undefined && /^\d{1,4}$/.test(argument)) {
    return { bundleId, action: { do: "page", page: Number(argument) } };
  }
  if (argument === undefined && ["new", "back", "keep", "send", "change", "discard"].includes(name)) {
    return { bundleId, action: { do: name as "new" | "back" | "keep" | "send" | "change" | "discard" } };
  }
  return null;
}

export const HELP = [
  "Forward me messages, photos, files or voice notes. I collect them, ask which bb thread they belong to, and send them there as one message.",
  "",
  "• Say what needs doing in the comment you add while forwarding, or after you pick the thread. A voice note works too.",
  "• Leave the sender's name visible when you forward. Without it I take the text for your own words.",
  "",
  "/cancel drops what I have collected",
  "/unlink disconnects your Telegram account",
].join("\n");

function count(items: Item[]): string {
  const of = (kind: string) => items.filter((i) => i.file?.kind === kind).length;
  const parts = [
    [items.filter((i) => i.author === "other" && i.file === null).length, "forwarded text"],
    [of("photo"), "photo"],
    [of("file"), "file"],
    [items.filter((i) => i.author === "other" && i.file?.kind === "voice").length, "voice note"],
  ] as const;
  const found = parts.filter(([n]) => n > 0).map(([n, name]) => plural(n, name));
  return found.length > 0 ? found.join(", ") : "Your message";
}

/** What the card says about the bundle, whatever comes next. */
export function summary(items: Item[]): string {
  const senders = [...new Set(items.filter((i) => i.author === "other").map((i) => i.sender))];
  const instruction = items
    .filter((i) => i.author === "me")
    .map((i) => [i.text, i.transcript ?? ""].filter(Boolean).join(" "))
    .filter(Boolean)
    .join("\n");
  const unheard = items.filter((i) => i.author === "me" && i.file?.kind === "voice" && i.transcript === null).length;
  const big = items.filter((i) => i.file !== null && tooBig(i.file));
  return [
    `📥 ${count(items)}`,
    senders.length > 0 ? `From: ${oneLine(senders.join(", "), 200)}` : "",
    instruction ? `To do: ${instruction.length > 900 ? `${instruction.slice(0, 900)}…` : instruction}` : "",
    unheard > 0 ? "⚠️ I could not transcribe your voice note. I will try again when you send, or you can type it." : "",
    big.length > 0
      ? `⚠️ Over Telegram's 20 MB limit for bots, so it will not arrive: ${oneLine(big.map((i) => i.file!.name).join(", "), 300)}. Add it in bb.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function label(choice: Choice): string {
  const title = oneLine(choice.title, 44);
  return `${choice.pinned ? "📌 " : ""}${title}${choice.project ? ` · ${oneLine(choice.project, 16)}` : ""}`;
}

function pager(bundleId: number, page: number, total: number): Button[][] {
  const row: Button[] = [];
  if (page > 0) row.push({ text: "◀ Back", data: encodeAction(bundleId, { do: "page", page: page - 1 }) });
  if ((page + 1) * PAGE_SIZE < total) row.push({ text: "More ▶", data: encodeAction(bundleId, { do: "page", page: page + 1 }) });
  return row.length > 0 ? [row] : [];
}

const discard = (bundle: Bundle): Button => ({ text: "🗑 Discard", data: encodeAction(bundle.id, { do: "discard" }) });

export function threadCard(bundle: Bundle, items: Item[], choices: Choice[]): { text: string; keyboard: Keyboard } {
  const shown = choices.slice(bundle.page * PAGE_SIZE, (bundle.page + 1) * PAGE_SIZE);
  const query = bundle.query === null ? null : oneLine(bundle.query, 60);
  const question =
    query === null
      ? "Which thread is this for? Tap one, or type a word to search."
      : choices.length === 0
        ? `No open thread mentions “${query}”. Type another word.`
        : `Threads that mention “${query}”. Tap one, or type another word.`;
  const text = [bundle.problem === null ? "" : `❌ ${bundle.problem}`, summary(items), question].filter(Boolean).join("\n\n");
  const keyboard: Keyboard = [
    ...shown.map((c) => [{ text: label(c), data: encodeAction(bundle.id, { do: "thread", id: c.id }) }]),
    ...pager(bundle.id, bundle.page, choices.length),
    ...(query === null
      ? []
      : [
          [{ text: `✏️ “${oneLine(query, 24)}” is what needs doing`, data: encodeAction(bundle.id, { do: "keep" }) }],
          [{ text: "↩ Recent threads", data: encodeAction(bundle.id, { do: "back" }) }],
        ]),
    [{ text: "➕ New thread", data: encodeAction(bundle.id, { do: "new" }) }, discard(bundle)],
  ];
  return { text: text.slice(0, MAX_TEXT), keyboard };
}

export function projectCard(
  bundle: Bundle,
  items: Item[],
  projects: { id: string; name: string }[],
): { text: string; keyboard: Keyboard } {
  const shown = projects.slice(bundle.page * PAGE_SIZE, (bundle.page + 1) * PAGE_SIZE);
  return {
    text: `${summary(items)}\n\nWhich project should the new thread be in?`.slice(0, MAX_TEXT),
    keyboard: [
      ...shown.map((p) => [{ text: oneLine(p.name, 50), data: encodeAction(bundle.id, { do: "project", id: p.id }) }]),
      ...pager(bundle.id, bundle.page, projects.length),
      [{ text: "↩ Existing threads", data: encodeAction(bundle.id, { do: "back" }) }, discard(bundle)],
    ],
  };
}

export function targetName(bundle: Bundle): string {
  const { target } = bundle;
  if (target === null) return "";
  return target.kind === "project" ? `a new thread in “${oneLine(target.title, 80)}”` : `“${oneLine(target.title, 120)}”`;
}

export function sendCard(bundle: Bundle, items: Item[]): { text: string; keyboard: Keyboard } {
  const instructed = items.some((i) => i.author === "me" && (i.text !== "" || i.transcript !== null));
  const text = [
    bundle.problem === null ? "" : `❌ ${bundle.problem}`,
    summary(items),
    `➡️ To ${targetName(bundle)}`,
    instructed
      ? "Press Send, or add more first."
      : "Type or dictate what needs doing, then press Send. Without it the agent reads everything and waits for you.",
  ];
  return {
    text: text.filter(Boolean).join("\n\n").slice(0, MAX_TEXT),
    keyboard: [
      [{ text: bundle.problem === null ? "✅ Send" : "🔁 Try again", data: encodeAction(bundle.id, { do: "send" }) }],
      [{ text: "Change thread", data: encodeAction(bundle.id, { do: "change" }) }, discard(bundle)],
    ],
  };
}
