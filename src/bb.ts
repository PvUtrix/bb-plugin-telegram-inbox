// Everything this plugin asks of bb, behind one small interface.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Target } from "./store.ts";

export interface Choice {
  id: string;
  title: string;
  project: string;
  pinned: boolean;
}

export interface Attachment {
  type: "localImage" | "localFile";
  path: string;
  name: string;
  mime: string;
  size: number;
}

export interface Delivery {
  threadId: string;
  title: string;
  /** Null when the agent has the message; otherwise why it is still waiting. */
  waiting: string | null;
}

/** `sure` is false when bb may have taken the message even though the call failed. */
export class DeliveryError extends Error {
  readonly sure: boolean;
  constructor(message: string, sure: boolean) {
    super(message);
    this.name = "DeliveryError";
    this.sure = sure;
  }
}

export interface BbSide {
  recentThreads(firstId: string | null): Promise<Choice[]>;
  searchThreads(query: string): Promise<Choice[]>;
  projects(): Promise<{ id: string; name: string }[]>;
  /** Null when the thread is gone or archived. */
  thread(id: string): Promise<{ title: string; projectId: string } | null>;
  transcribe(bytes: Uint8Array, mime: string): Promise<string>;
  upload(projectId: string, name: string, mime: string, bytes: Uint8Array): Promise<Attachment>;
  post(target: Target, text: string, attachments: Attachment[]): Promise<Delivery>;
  threadUrl(threadId: string): Promise<string | null>;
}

/** Photos the agent sees at once. The rest are attached as files it can open, which keeps a big album from filling its context. */
export const INLINE_IMAGES = 10;

const PAGE = 200;
const SEARCH_LIMIT = 50;

type Sdk = BbPluginApi["sdk"];
type ThreadRow = Awaited<ReturnType<Sdk["threads"]["list"]>>[number];

export function httpStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

export function toInput(text: string, attachments: Attachment[]) {
  let images = 0;
  return [
    { type: "text" as const, text, mentions: [] },
    ...attachments.map((a) =>
      a.type === "localImage" && ++images <= INLINE_IMAGES
        ? { type: "localImage" as const, path: a.path }
        : { type: "localFile" as const, path: a.path, name: a.name, mimeType: a.mime, sizeBytes: a.size },
    ),
  ];
}

function titleOf(thread: { title: string | null; titleFallback?: string | null; id: string }): string {
  return (thread.title ?? thread.titleFallback ?? thread.id).replace(/\s+/g, " ").trim() || thread.id;
}

export function createBbSide(bb: Pick<BbPluginApi, "sdk" | "server">): BbSide {
  async function projectNames(): Promise<Map<string, string>> {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    return new Map(projects.map((p) => [p.id, p.name]));
  }

  async function rootThreads(): Promise<ThreadRow[]> {
    const all: ThreadRow[] = [];
    // The list is not in order of activity, so the newest can be on any page.
    for (let offset = 0; ; offset += PAGE) {
      const page = await bb.sdk.threads.list({ archived: false, hasParent: false, limit: PAGE, offset });
      all.push(...page);
      if (page.length < PAGE) return all;
    }
  }

  return {
    async recentThreads(firstId) {
      const [threads, names] = await Promise.all([rootThreads(), projectNames()]);
      const rank = (t: ThreadRow) => (t.id === firstId ? 2 : t.pinnedAt !== null ? 1 : 0);
      return threads
        .sort((a, b) => rank(b) - rank(a) || b.latestAttentionAt - a.latestAttentionAt)
        .map((t) => ({ id: t.id, title: titleOf(t), project: names.get(t.projectId) ?? "", pinned: t.pinnedAt !== null }));
    },
    async searchThreads(query) {
      const [found, names] = await Promise.all([
        bb.sdk.threads.search({ query, limitPerGroup: SEARCH_LIMIT }),
        projectNames(),
      ]);
      const inTitle = (r: (typeof found.active.results)[number]) =>
        r.matches.some((m) => m.sourceKind === "title" || m.sourceKind === "title_fallback") ? 1 : 0;
      return found.active.results
        .filter((r) => r.thread.visibility === "visible")
        .sort((a, b) => inTitle(b) - inTitle(a) || b.thread.latestAttentionAt - a.thread.latestAttentionAt)
        .map((r) => ({
          id: r.thread.id,
          title: titleOf(r.thread),
          project: names.get(r.thread.projectId) ?? "",
          pinned: r.thread.pinnedAt !== null,
        }));
    },
    async projects() {
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      return projects.map((p) => ({ id: p.id, name: p.name }));
    },
    async thread(id) {
      try {
        const t = await bb.sdk.threads.get({ threadId: id });
        if (t.archivedAt !== null || t.deletedAt !== null) return null;
        return { title: titleOf(t), projectId: t.projectId };
      } catch (error) {
        if (httpStatus(error) === 404) return null;
        throw error;
      }
    },
    async transcribe(bytes, mime) {
      const { text } = await bb.sdk.system.transcribeVoice({ file: new Blob([new Uint8Array(bytes)], { type: mime }) });
      return text.trim();
    },
    async upload(projectId, name, mime, bytes) {
      const up = await bb.sdk.projects.attachments.upload({ projectId, clientFile: bytes, filename: name, mimeType: mime });
      return { type: up.type, path: up.path, name, mime: up.mimeType ?? mime, size: up.sizeBytes };
    },
    async post(target, text, attachments) {
      const input = toInput(text, attachments);
      try {
        if (target.kind === "project") {
          const thread = await bb.sdk.threads.spawn({
            projectId: target.id,
            environment: { type: "project-default" },
            input,
          });
          return { threadId: thread.id, title: `new thread in ${target.title}`, waiting: null };
        }
        // Starts an idle agent; behind a busy one the message waits for its turn.
        const result = await bb.sdk.threads.send({ threadId: target.id, mode: "queue-if-active", input });
        return {
          threadId: target.id,
          title: target.title,
          waiting: result.delivery === "queued" ? "bb delivers it when the agent is free" : null,
        };
      } catch (error) {
        const status = httpStatus(error);
        const message = error instanceof Error ? error.message : String(error);
        throw new DeliveryError(message, status !== null && status < 500);
      }
    },
    async threadUrl(threadId) {
      const config = await bb.sdk.system.config();
      const candidates = [config.serverAccess.effectiveUrl, ...config.routes.map((r) => r.url), bb.server.experimental_appUrl];
      const base = candidates.find((url) => url?.startsWith("https://"));
      return base ? new URL(`/threads/${encodeURIComponent(threadId)}`, base).href : null;
    },
  };
}
