import { z } from "zod";
import type { CursorPage } from "../../cursor-history-source.js";
import {
  CodexAppServerRpcError,
  CodexResponseTooLargeError,
  MAX_RESPONSE_BYTES,
} from "./app-server-transport.js";

export const THREAD_PAGE_ITEMS = 100;
/** A page is halved until it fits. One item on its own may be as large as any response. */
const MAX_PAGE_BYTES = 32 * 1024 * 1024;
const TURN_PAGE = 100;
const HISTORY_SERVER_IDLE_MS = 30_000;

const ItemsPageSchema = z.object({
  data: z.array(
    z.object({
      turnId: z.string(),
      item: z.unknown(),
      startedAtMs: z.number().nullish(),
      completedAtMs: z.number().nullish(),
    }),
  ),
  nextCursor: z.string().nullish(),
});
const TurnsPageSchema = z.object({
  data: z.array(z.object({ id: z.string() }).passthrough()),
  nextCursor: z.string().nullish(),
});

const ThreadOriginSchema = z.object({
  thread: z.object({
    parentThreadId: z.string().nullish(),
    forkedFromId: z.string().nullish(),
  }),
});
type ThreadOrigin = z.infer<typeof ThreadOriginSchema>["thread"];

export type CodexTurnHeader = z.infer<typeof TurnsPageSchema>["data"][number];
export type CodexThreadItemEntry = z.infer<typeof ItemsPageSchema>["data"][number] & {
  /** Only looked up when the item doesn't say when it ran. */
  turn?: CodexTurnHeader;
  /** Contact with a subagent that another thread started, so no other row shows it. */
  isForeignActivity?: boolean;
};

export type CodexHistoryRequest = (
  method: string,
  params: unknown,
  options: { maxResponseBytes: number },
) => Promise<unknown>;

/** "Invalid request" is how an app-server answers a method it doesn't know. */
function isUnsupported(error: unknown): boolean {
  if (error instanceof z.ZodError) return true;
  return (
    error instanceof CodexAppServerRpcError && (error.code === -32600 || error.code === -32601)
  );
}

/** Reads a thread's items newest first, however large single items or turns are. */
export class CodexThreadItems {
  private pageItems = THREAD_PAGE_ITEMS;
  private readonly turns = new Map<string, CodexTurnHeader>();
  private olderTurns: string | null | undefined;
  private readonly origins = new Map<string, Promise<ThreadOrigin | null>>();

  constructor(
    private readonly request: CodexHistoryRequest,
    private readonly threadId: string,
  ) {}

  /**
   * An app-server or thread from before paging answers with an error. So does a thread Codex has
   * not indexed yet, which resuming it does.
   */
  async isSupported(): Promise<boolean> {
    for (let isRetry = false; ; isRetry = true) {
      try {
        await this.list({ cursor: null, limit: 1 });
        return true;
      } catch (error) {
        if (error instanceof CodexResponseTooLargeError) return true;
        if (isRetry || isUnsupported(error)) return false;
      }
    }
  }

  async readPage(input: {
    cursor: string | null;
    limit: number;
  }): Promise<CursorPage<CodexThreadItemEntry>> {
    for (;;) {
      const limit = Math.min(input.limit, this.pageItems);
      try {
        const page = await this.list({ cursor: input.cursor, limit });
        const entries: CodexThreadItemEntry[] = page.data;
        for (const entry of entries)
          if (entry.startedAtMs == null && entry.completedAtMs == null)
            entry.turn = await this.findTurn(entry.turnId);
        return { entries, older: page.nextCursor ?? null };
      } catch (error) {
        if (!(error instanceof CodexResponseTooLargeError) || limit <= 1) throw error;
        this.pageItems = Math.floor(limit / 2);
      }
    }
  }

  /**
   * Whether this thread has the item that started a subagent. It may only be in contact with one,
   * such as its own parent, and finding out from the items could mean reading them all.
   */
  async startedSubagent(subagentThreadId: string): Promise<boolean> {
    const own = await this.origin(this.threadId);
    if (own?.parentThreadId === subagentThreadId) return false;
    const parentId = (await this.origin(subagentThreadId))?.parentThreadId;
    if (!parentId || parentId === this.threadId) return Boolean(parentId);
    // A rewind forks the thread, and its subagents still name the one they were started in. A
    // subagent may be a fork of its parent, but doesn't have the parent's items.
    if (own?.parentThreadId) return false;
    const seen = new Set<string>();
    let id = own?.forkedFromId;
    while (id && id !== parentId && !seen.has(id)) {
      seen.add(id);
      id = (await this.origin(id))?.forkedFromId;
    }
    return id === parentId;
  }

  private origin(threadId: string): Promise<ThreadOrigin | null> {
    const known = this.origins.get(threadId);
    if (known) return known;
    const origin = this.request(
      "thread/read",
      { threadId, includeTurns: false },
      { maxResponseBytes: MAX_RESPONSE_BYTES },
    )
      .then((response) => ThreadOriginSchema.parse(response).thread)
      // The thread may be gone.
      .catch(() => null);
    this.origins.set(threadId, origin);
    return origin;
  }

  private async list(input: { cursor: string | null; limit: number }) {
    const response = await this.request(
      "thread/items/list",
      { threadId: this.threadId, sortDirection: "desc", ...input },
      { maxResponseBytes: input.limit > 1 ? MAX_PAGE_BYTES : MAX_RESPONSE_BYTES },
    );
    return ItemsPageSchema.parse(response);
  }

  private async findTurn(turnId: string): Promise<CodexTurnHeader | undefined> {
    while (!this.turns.has(turnId) && this.olderTurns !== null) {
      const response = await this.request(
        "thread/turns/list",
        {
          threadId: this.threadId,
          sortDirection: "desc",
          itemsView: "notLoaded",
          limit: TURN_PAGE,
          cursor: this.olderTurns ?? null,
        },
        { maxResponseBytes: MAX_RESPONSE_BYTES },
      );
      const page = TurnsPageSchema.parse(response);
      for (const turn of page.data) this.turns.set(turn.id, turn);
      this.olderTurns = page.nextCursor ?? null;
    }
    return this.turns.get(turnId);
  }
}

/** An app-server that only reads history, for a session that has none of its own running. */
export class CodexHistoryServer<Client extends { dispose(): Promise<void> }> {
  private opening: Promise<Client> | null = null;
  private users = 0;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly open: () => Promise<Client>,
    private readonly reportError: (error: unknown) => void,
  ) {}

  async use<Result>(run: (client: Client) => Promise<Result>): Promise<Result> {
    this.stopIdleTimer();
    this.users += 1;
    this.opening ??= this.open();
    const { opening } = this;
    try {
      return await run(await opening);
    } catch (error) {
      // An answer, even a refusal, means it works. Otherwise it is gone, and the next read starts
      // a new one.
      const isAnswer =
        error instanceof CodexAppServerRpcError || error instanceof CodexResponseTooLargeError;
      if (!isAnswer && this.opening === opening) await this.close();
      throw error;
    } finally {
      this.users -= 1;
      if (this.users === 0 && this.opening !== null) {
        this.idleTimer = setTimeout(() => void this.close(), HISTORY_SERVER_IDLE_MS);
        this.idleTimer.unref();
      }
    }
  }

  async close(): Promise<void> {
    this.stopIdleTimer();
    const { opening } = this;
    this.opening = null;
    const client = await opening?.catch(() => null);
    await client?.dispose().catch(this.reportError);
  }

  private stopIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
