import type { SessionMessageInfo } from "@opencode/client";
import type {
  AgentHistoryPage,
  AgentHistoryPrompt,
  AgentHistoryRow,
  AgentHistorySource,
} from "../../../agent-history-source.js";
import { isSystemInjectedEnvelope } from "../../../agent-prompt.js";
import type { V2Api } from "./api.js";
import { STRUCTURED_OUTPUT_TOOL } from "./structured-output.js";
import { isFinished, V2Timeline } from "./timeline.js";

const HISTORY_PAGE_MESSAGES = 40;
const REFRESH_PAGE_MESSAGES = 10;

/**
 * OpenCode doesn't say how long a conversation is, so rows are numbered back from here as they are
 * read. It only has to be more than any conversation has rows.
 */
const LAST_SEQ = 1_000_000_000;

interface NewestFirstPage {
  messages: SessionMessageInfo[];
  /** Continues with older messages. It names a message, so new ones don't move it. */
  older: string | null;
}

async function newestFirst(
  client: V2Api,
  sessionID: string,
  input: { cursor: string | null; limit: number },
): Promise<NewestFirstPage> {
  const page = await client.message.list({
    sessionID,
    ...(input.cursor ? { cursor: input.cursor } : { order: "desc" }),
    limit: input.limit,
  });
  return { messages: page.data, older: page.cursor.next ?? null };
}

export async function messages(client: V2Api, sessionID: string): Promise<SessionMessageInfo[]> {
  const result: SessionMessageInfo[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.message.list({
      sessionID,
      ...(cursor ? { cursor } : { order: "asc" }),
      limit: 100,
    });
    result.push(...page.data);
    cursor = page.cursor.next ?? undefined;
  } while (cursor);
  return result;
}

/**
 * What a session that is being opened may still add to: its last turn, unless that has ended. A
 * prompt sent to steer a turn doesn't start another, so it goes back past one that follows
 * unfinished work.
 */
export async function lastTurn(client: V2Api, sessionID: string): Promise<SessionMessageInfo[]> {
  const result: SessionMessageInfo[] = [];
  let cursor: string | null = null;
  do {
    const page = await newestFirst(client, sessionID, { cursor, limit: REFRESH_PAGE_MESSAGES });
    result.push(...page.messages);
    cursor = page.older;
    const start = result.findIndex(({ type }, index) => {
      const before = result[index + 1];
      if (type !== "user") return type === "idle";
      return before ? isFinished(before) : !cursor;
    });
    if (start !== -1) return result.slice(0, start + 1).toReversed();
  } while (cursor);
  return result.toReversed();
}

/** The messages that can have changed since `timeline` last saw them, and the one before them. */
export async function unsettledMessages(
  client: V2Api,
  sessionID: string,
  timeline: V2Timeline,
): Promise<{ messages: SessionMessageInfo[]; after: string | null }> {
  const result: SessionMessageInfo[] = [];
  let cursor: string | null = null;
  do {
    const page = await newestFirst(client, sessionID, { cursor, limit: REFRESH_PAGE_MESSAGES });
    const settled = page.messages.findIndex((message) => timeline.isSettled(message));
    if (settled !== -1) {
      result.push(...page.messages.slice(0, settled));
      return { messages: result.toReversed(), after: page.messages[settled].id };
    }
    result.push(...page.messages);
    cursor = page.older;
  } while (cursor);
  return { messages: result.toReversed(), after: null };
}

export async function newestMessageId(client: V2Api, sessionID: string): Promise<string | null> {
  const page = await newestFirst(client, sessionID, { cursor: null, limit: 1 });
  return page.messages[0]?.id ?? null;
}

type SavedRow = Pick<AgentHistoryRow, "item" | "timestamp">;
/** A row Paseo keeps itself, shown before the first message that isn't older. */
export type HistoryNotice = SavedRow & { timestamp: string };

function withNotices(rows: SavedRow[], notices: HistoryNotice[]): SavedRow[] {
  const result = [...rows];
  for (const notice of notices) {
    const next = result.findIndex(({ timestamp }) => timestamp && timestamp >= notice.timestamp);
    result.splice(next === -1 ? result.length : next, 0, notice);
  }
  return result;
}

function savedRows(newestFirstMessages: SessionMessageInfo[]): SavedRow[] {
  const rows: SavedRow[] = [];
  for (const event of new V2Timeline(false).messages(newestFirstMessages.toReversed())) {
    if (event.type !== "timeline") continue;
    if (event.item.type === "user_message" && isSystemInjectedEnvelope(event.item.text)) continue;
    rows.push({ item: event.item, timestamp: event.timestamp });
  }
  return rows;
}

/** Whether the prompt that decides how the oldest of these messages are shown is still missing. */
function startsInStructuredTurn(newestFirstMessages: SessionMessageInfo[]): boolean {
  const prompt = newestFirstMessages.findLastIndex((message) => message.type === "user");
  return newestFirstMessages
    .slice(prompt + 1)
    .some(
      (message) =>
        message.type === "assistant" &&
        message.content.some(
          (part) => part.type === "tool" && part.name === STRUCTURED_OUTPUT_TOOL,
        ),
    );
}

interface WalkedPage {
  /** Null for the newest page, whose rows are kept: what it holds may still be changing. */
  cursor: string | null;
  messageCount: number;
  rowCount: number;
  firstSeq: number;
  lastSeq: number;
  prompts: AgentHistoryPrompt[];
  notices: HistoryNotice[];
}

/**
 * A saved OpenCode conversation. Pages are only reachable from their newer neighbour, so it
 * remembers where each one it has walked past begins, and reads the messages again when asked.
 */
export class OpenCodeHistorySource implements AgentHistorySource {
  readonly endSeq = LAST_SEQ;
  /** Newest first. */
  private readonly pages: WalkedPage[] = [];
  private readonly heldRows = new Map<WalkedPage, AgentHistoryRow[]>();
  private older: string | null = null;
  private reachedStart = false;
  private pendingNotices: HistoryNotice[];
  private walking: Promise<void> = Promise.resolve();

  constructor(
    private readonly connect: () => Promise<V2Api>,
    private readonly sessionID: string,
    private readonly options: {
      /** The newest message that belongs to it. Left out, it is the newest at the first read. */
      newestId?: string;
      /** Oldest first. */
      notices?: HistoryNotice[];
    } = {},
  ) {
    this.pendingNotices = [...(options.notices ?? [])];
  }

  async readBackward(input: { endSeq: number; limit: number }): Promise<AgentHistoryPage> {
    let rows: AgentHistoryRow[] = [];
    for (let index = 0; input.limit === 0 || rows.length < input.limit; index += 1) {
      await this.walkUntil(() => this.pages.length > index);
      const page = this.pages[index];
      if (!page) break;
      if (page.firstSeq > input.endSeq) continue;
      const read = await this.readPage(page);
      rows = read.filter((row) => row.seqStart <= input.endSeq).concat(rows);
    }
    return this.toPage(rows);
  }

  async readForward(input: { startSeq: number; limit: number }): Promise<AgentHistoryPage> {
    const holdsStart = (page: WalkedPage) => page.firstSeq <= input.startSeq;
    await this.walkUntil(() => this.pages.some(holdsStart));
    const rows: AgentHistoryRow[] = [];
    for (let index = this.pages.findIndex(holdsStart); index >= 0; index -= 1) {
      const read = await this.readPage(this.pages[index]);
      rows.push(...read.filter((row) => row.seqEnd >= input.startSeq));
      if (input.limit !== 0 && rows.length >= input.limit) break;
    }
    return this.toPage(rows);
  }

  /** Goes through the conversation a page at a time and keeps only the prompts. */
  async readPrompts(input: { endSeq: number }): Promise<AgentHistoryPrompt[]> {
    await this.walkUntil(() => false);
    return this.pages
      .toReversed()
      .flatMap((page) => page.prompts)
      .filter((prompt) => prompt.seq <= input.endSeq);
  }

  private toPage(rows: AgentHistoryRow[]): AgentHistoryPage {
    const isEmpty = this.reachedStart && this.pages.length === 0;
    return {
      rows,
      reachedStart: isEmpty || rows[0]?.seqStart === 1,
      reachedEnd: isEmpty || rows.at(-1)?.seqEnd === LAST_SEQ,
    };
  }

  private walkUntil(done: () => boolean): Promise<void> {
    const walk = async () => {
      while (!this.reachedStart && !done()) await this.walkPage();
    };
    this.walking = this.walking.then(walk, walk);
    return this.walking;
  }

  private async walkPage(): Promise<void> {
    const client = await this.connect();
    const start = this.older;
    const found: SessionMessageInfo[] = [];
    let cursor = start;
    do {
      const page = await newestFirst(client, this.sessionID, {
        cursor,
        limit: HISTORY_PAGE_MESSAGES,
      });
      found.push(...page.messages);
      if (start === null) this.dropNewer(found);
      cursor = page.older;
    } while (cursor && (found.length === 0 || startsInStructuredTurn(found)));
    // The oldest row has to be known as such when it is numbered.
    if (cursor && !(await this.hasRowsFrom(client, cursor))) cursor = null;

    const rowsFound = savedRows(found);
    const oldest = cursor ? rowsFound[0]?.timestamp : "";
    const isHere = (notice: HistoryNotice) => oldest !== undefined && notice.timestamp > oldest;
    const notices = this.pendingNotices.filter(isHere);
    const contents = withNotices(rowsFound, notices);
    if (contents.length > 0) {
      const lastSeq = (this.pages.at(-1)?.firstSeq ?? LAST_SEQ + 1) - 1;
      const page: WalkedPage = {
        cursor: start,
        messageCount: found.length,
        rowCount: contents.length,
        firstSeq: cursor ? lastSeq - contents.length + 1 : 1,
        lastSeq,
        prompts: [],
        notices,
      };
      const rows = numberRows(page, contents);
      for (const { item, seqEnd, timestamp } of rows)
        if (item.type === "user_message")
          page.prompts.push({ seq: seqEnd, text: item.text, timestamp });
      const previous = this.pages.at(-1);
      if (previous && previous !== this.pages[0]) this.heldRows.delete(previous);
      this.heldRows.set(page, rows);
      this.pages.push(page);
    }
    this.pendingNotices = this.pendingNotices.filter((notice) => !isHere(notice));
    this.older = cursor;
    this.reachedStart = cursor === null;
  }

  private dropNewer(found: SessionMessageInfo[]): void {
    const { newestId } = this.options;
    if (newestId === undefined) return;
    const newest = found.findIndex((message) => message.id === newestId);
    found.splice(0, newest === -1 ? found.length : newest);
  }

  private async hasRowsFrom(client: V2Api, cursor: string): Promise<boolean> {
    let next: string | null = cursor;
    while (next) {
      const page: NewestFirstPage = await newestFirst(client, this.sessionID, {
        cursor: next,
        limit: 1,
      });
      if (savedRows(page.messages).length > 0) return true;
      next = page.older;
    }
    return false;
  }

  private async readPage(page: WalkedPage): Promise<AgentHistoryRow[]> {
    const held = this.heldRows.get(page);
    if (held) return held;
    const client = await this.connect();
    const found: SessionMessageInfo[] = [];
    let cursor = page.cursor;
    while (cursor && found.length < page.messageCount) {
      const read: NewestFirstPage = await newestFirst(client, this.sessionID, {
        cursor,
        limit: Math.min(HISTORY_PAGE_MESSAGES, page.messageCount - found.length),
      });
      found.push(...read.messages);
      cursor = read.older;
    }
    const contents = withNotices(savedRows(found), page.notices);
    if (contents.length !== page.rowCount)
      throw new Error("The OpenCode conversation changed after it was opened; reload the agent");
    return numberRows(page, contents);
  }
}

function numberRows(page: WalkedPage, contents: SavedRow[]): AgentHistoryRow[] {
  const beforeFirst = page.lastSeq - contents.length;
  return contents.map((content, index) => ({
    ...content,
    seqStart: index === 0 ? page.firstSeq : beforeFirst + index + 1,
    seqEnd: beforeFirst + index + 1,
  }));
}
