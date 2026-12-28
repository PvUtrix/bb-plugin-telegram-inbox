// The bundle being collected and its items, in the plugin's own SQLite.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { ItemFile, NewItem } from "./messages.ts";

export type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** Append-only: never edit a shipped statement, only add new ones. */
export const MIGRATIONS = [
  `CREATE TABLE bundles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id INTEGER NOT NULL,
    status TEXT NOT NULL,
    target_kind TEXT,
    target_id TEXT,
    target_title TEXT,
    query TEXT,
    query_message_id INTEGER,
    query_at INTEGER,
    view TEXT NOT NULL DEFAULT 'threads',
    page INTEGER NOT NULL DEFAULT 0,
    collecting INTEGER NOT NULL DEFAULT 1,
    card_message_id INTEGER,
    card_due_at INTEGER,
    problem TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX one_open_bundle ON bundles (bot_id) WHERE status IN ('open', 'preparing', 'posting')`,
  `CREATE TABLE items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bundle_id INTEGER NOT NULL REFERENCES bundles (id),
    message_id INTEGER NOT NULL,
    sent_at INTEGER NOT NULL,
    author TEXT NOT NULL,
    sender TEXT NOT NULL,
    text TEXT NOT NULL,
    file TEXT,
    album TEXT,
    transcript TEXT,
    UNIQUE (bundle_id, message_id)
  )`,
];

/**
 * - `open`: collecting, or waiting for the owner.
 * - `preparing`: downloading and uploading; nothing has reached a thread.
 * - `posting`: the message is being handed to bb; a crash here leaves the outcome unknown.
 */
export type BundleStatus = "open" | "preparing" | "posting" | "sent" | "discarded";

export interface Target {
  kind: "thread" | "project";
  id: string;
  title: string;
}

export interface Bundle {
  id: number;
  status: BundleStatus;
  target: Target | null;
  query: string | null;
  queryMessageId: number | null;
  queryAt: number | null;
  view: "threads" | "projects";
  page: number;
  /** True while forwarded messages may still be arriving. */
  collecting: boolean;
  cardMessageId: number | null;
  /** When the card must be (re)posted, in ms; null when it is up to date. */
  cardDueAt: number | null;
  problem: string | null;
}

export interface Item extends NewItem {
  id: number;
  transcript: string | null;
}

interface BundleRow {
  id: number;
  status: BundleStatus;
  target_kind: "thread" | "project" | null;
  target_id: string | null;
  target_title: string | null;
  query: string | null;
  query_message_id: number | null;
  query_at: number | null;
  view: "threads" | "projects";
  page: number;
  collecting: number;
  card_message_id: number | null;
  card_due_at: number | null;
  problem: string | null;
}

interface ItemRow {
  id: number;
  message_id: number;
  sent_at: number;
  author: "me" | "other";
  sender: string;
  text: string;
  file: string | null;
  album: string | null;
  transcript: string | null;
}

export type BundlePatch = Partial<Omit<Bundle, "id">>;

const KEEP_CLOSED_MS = 30 * 24 * 60 * 60 * 1000;

export function createStore(db: Database, botId: number, now: () => number) {
  const toBundle = (row: BundleRow): Bundle => ({
    id: row.id,
    status: row.status,
    target:
      row.target_kind === null || row.target_id === null
        ? null
        : { kind: row.target_kind, id: row.target_id, title: row.target_title ?? row.target_id },
    query: row.query,
    queryMessageId: row.query_message_id,
    queryAt: row.query_at,
    view: row.view,
    page: row.page,
    collecting: row.collecting === 1,
    cardMessageId: row.card_message_id,
    cardDueAt: row.card_due_at,
    problem: row.problem,
  });

  const store = {
    bundle(id: number): Bundle | null {
      const row = db.prepare("SELECT * FROM bundles WHERE id = ? AND bot_id = ?").get(id, botId) as BundleRow | undefined;
      return row === undefined ? null : toBundle(row);
    },
    /** The one bundle that is not finished yet, whatever stage it is in. */
    current(): Bundle | null {
      const row = db
        .prepare("SELECT * FROM bundles WHERE bot_id = ? AND status IN ('open', 'preparing', 'posting')")
        .get(botId) as BundleRow | undefined;
      return row === undefined ? null : toBundle(row);
    },
    create(): Bundle {
      const result = db.prepare("INSERT INTO bundles (bot_id, status, updated_at) VALUES (?, 'open', ?)").run(botId, now());
      return store.bundle(Number(result.lastInsertRowid))!;
    },
    update(id: number, patch: BundlePatch): Bundle {
      const columns: Record<string, string | number | null> = { updated_at: now() };
      if (patch.status !== undefined) columns.status = patch.status;
      if (patch.target !== undefined) {
        columns.target_kind = patch.target?.kind ?? null;
        columns.target_id = patch.target?.id ?? null;
        columns.target_title = patch.target?.title ?? null;
      }
      if (patch.query !== undefined) columns.query = patch.query;
      if (patch.queryMessageId !== undefined) columns.query_message_id = patch.queryMessageId;
      if (patch.queryAt !== undefined) columns.query_at = patch.queryAt;
      if (patch.view !== undefined) columns.view = patch.view;
      if (patch.page !== undefined) columns.page = patch.page;
      if (patch.collecting !== undefined) columns.collecting = patch.collecting ? 1 : 0;
      if (patch.cardMessageId !== undefined) columns.card_message_id = patch.cardMessageId;
      if (patch.cardDueAt !== undefined) columns.card_due_at = patch.cardDueAt;
      if (patch.problem !== undefined) columns.problem = patch.problem;
      const names = Object.keys(columns);
      db.prepare(`UPDATE bundles SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(columns), id);
      return store.bundle(id)!;
    },
    /** Close a bundle and drop the messages: once delivered, the thread holds them. */
    close(id: number, status: "sent" | "discarded"): void {
      db.transaction(() => {
        store.update(id, { status, query: null, cardDueAt: null, problem: null });
        db.prepare("DELETE FROM items WHERE bundle_id = ?").run(id);
        db.prepare("DELETE FROM bundles WHERE status IN ('sent', 'discarded') AND updated_at < ?").run(now() - KEEP_CLOSED_MS);
      })();
    },
    /** Telegram can repeat an update after a crash; the same message is stored once. */
    addItem(bundleId: number, item: NewItem): number {
      db.prepare(
        `INSERT INTO items (bundle_id, message_id, sent_at, author, sender, text, file, album)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (bundle_id, message_id) DO NOTHING`,
      ).run(
        bundleId,
        item.messageId,
        item.sentAt,
        item.author,
        item.sender,
        item.text,
        item.file === null ? null : JSON.stringify(item.file),
        item.album,
      );
      const row = db.prepare("SELECT id FROM items WHERE bundle_id = ? AND message_id = ?").get(bundleId, item.messageId) as { id: number };
      return row.id;
    },
    items(bundleId: number): Item[] {
      const rows = db.prepare("SELECT * FROM items WHERE bundle_id = ? ORDER BY message_id").all(bundleId) as ItemRow[];
      return rows.map((row) => ({
        id: row.id,
        messageId: row.message_id,
        sentAt: row.sent_at,
        author: row.author,
        sender: row.sender,
        text: row.text,
        file: row.file === null ? null : (JSON.parse(row.file) as ItemFile),
        album: row.album,
        transcript: row.transcript,
      }));
    },
    setTranscript(itemId: number, transcript: string): void {
      db.prepare("UPDATE items SET transcript = ? WHERE id = ?").run(transcript, itemId);
    },
    /** True when the edited message belongs to this bundle. */
    editText(bundleId: number, messageId: number, text: string): boolean {
      return db.prepare("UPDATE items SET text = ? WHERE bundle_id = ? AND message_id = ?").run(text, bundleId, messageId).changes > 0;
    },
  };
  return store;
}

export type Store = ReturnType<typeof createStore>;
