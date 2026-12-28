import type {
  AgentHistoryPage,
  AgentHistoryPrompt,
  AgentHistoryRow,
  AgentHistorySource,
} from "./agent-history-source.js";
import { isSystemInjectedEnvelope } from "./agent-prompt.js";

/**
 * The provider doesn't say how long a conversation is, so rows are numbered back from here as they
 * are read. It only has to be more than any conversation has rows.
 */
const LAST_SEQ = 1_000_000_000;

export type SavedRow = Pick<AgentHistoryRow, "item" | "timestamp">;
/** A row Paseo keeps itself, shown before the first saved row that isn't older. */
export type HistoryNotice = SavedRow & { timestamp: string };

export interface CursorPage<Entry> {
  /** Newest first. */
  entries: Entry[];
  /** Continues with older entries, and still does after new ones are added. */
  older: string | null;
}

/** A provider's list of messages or items, which can only be paged from its newest end. */
export interface CursorHistoryReader<Entry> {
  readonly pageSize: number;
  /** May return fewer than `limit` entries before the start is reached. */
  readPage(input: { cursor: string | null; limit: number }): Promise<CursorPage<Entry>>;
  /** Oldest first, and as many for the same entries every time. */
  toRows(newestFirst: Entry[]): SavedRow[];
  /** Whether the oldest of these entries can't be converted without the ones before them. */
  needsOlder?(newestFirst: Entry[]): boolean;
  /** Told once about every entry, newest first, before it is converted. */
  onWalked?(newestFirst: Entry[]): void;
}

interface WalkedPage {
  /** Null for the newest page, whose rows are kept: what it holds may still be changing. */
  cursor: string | null;
  entryCount: number;
  rowCount: number;
  firstSeq: number;
  lastSeq: number;
  prompts: AgentHistoryPrompt[];
  notices: HistoryNotice[];
}

function withNotices(rows: SavedRow[], notices: HistoryNotice[]): SavedRow[] {
  const result = [...rows];
  for (const notice of notices) {
    const next = result.findIndex(({ timestamp }) => timestamp && timestamp >= notice.timestamp);
    result.splice(next === -1 ? result.length : next, 0, notice);
  }
  return result;
}

function numberRows(page: WalkedPage, contents: SavedRow[]): AgentHistoryRow[] {
  const beforeFirst = page.lastSeq - contents.length;
  return contents.map((content, index) => ({
    ...content,
    seqStart: index === 0 ? page.firstSeq : beforeFirst + index + 1,
    seqEnd: beforeFirst + index + 1,
  }));
}

/**
 * A saved conversation that can only be paged by cursor. Pages are only reachable from their newer
 * neighbour, so it remembers where each one it has walked past begins, and reads the entries again
 * when asked.
 */
export class CursorHistorySource<Entry> implements AgentHistorySource {
  readonly endSeq = LAST_SEQ;
  /** Newest first. */
  private readonly pages: WalkedPage[] = [];
  private readonly heldRows = new Map<WalkedPage, AgentHistoryRow[]>();
  private older: string | null = null;
  private reachedStart = false;
  private pendingNotices: HistoryNotice[];
  private walking: Promise<void> = Promise.resolve();

  constructor(
    private readonly reader: CursorHistoryReader<Entry>,
    private readonly options: {
      /** Finds the newest entry that belongs to it. Left out, it is the newest at the first read. */
      isNewest?: (entry: Entry) => boolean;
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

  async readPrompts(input: { endSeq: number }): Promise<AgentHistoryPrompt[]> {
    await this.walkToStart();
    return this.pages
      .toReversed()
      .flatMap((page) => page.prompts)
      .filter((prompt) => prompt.seq <= input.endSeq);
  }

  /** Settles where it ends, so that nothing added from now on belongs to it. */
  async fixEnd(): Promise<void> {
    if (this.older !== null || this.reachedStart) return;
    await this.walkUntil(() => this.pages.length > 0);
  }

  /** Goes through the whole conversation a page at a time and keeps only its prompts. */
  walkToStart(): Promise<void> {
    return this.walkUntil(() => false);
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
    const { reader } = this;
    const start = this.older;
    const found: Entry[] = [];
    let cursor = start;
    let isWhole: boolean;
    do {
      const page = await reader.readPage({ cursor, limit: reader.pageSize });
      found.push(...page.entries);
      if (start === null) this.dropNewer(found);
      cursor = page.older;
      isWhole = found.length > 0 && !reader.needsOlder?.(found);
    } while (cursor && !isWhole);
    // The oldest row has to be known as such when it is numbered.
    if (cursor && !(await this.hasRowsFrom(cursor))) cursor = null;

    reader.onWalked?.(found);
    const rowsFound = this.toRows(found);
    const oldest = cursor ? rowsFound[0]?.timestamp : "";
    const isHere = (notice: HistoryNotice) => oldest !== undefined && notice.timestamp > oldest;
    const notices = this.pendingNotices.filter(isHere);
    const contents = withNotices(rowsFound, notices);
    if (contents.length > 0) {
      const lastSeq = (this.pages.at(-1)?.firstSeq ?? LAST_SEQ + 1) - 1;
      const page: WalkedPage = {
        cursor: start,
        entryCount: found.length,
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

  private toRows(newestFirst: Entry[]): SavedRow[] {
    return this.reader
      .toRows(newestFirst)
      .filter(({ item }) => item.type !== "user_message" || !isSystemInjectedEnvelope(item.text));
  }

  private dropNewer(found: Entry[]): void {
    const { isNewest } = this.options;
    if (!isNewest) return;
    const newest = found.findIndex(isNewest);
    found.splice(0, newest === -1 ? found.length : newest);
  }

  private async hasRowsFrom(cursor: string): Promise<boolean> {
    let next: string | null = cursor;
    while (next) {
      const page: CursorPage<Entry> = await this.reader.readPage({ cursor: next, limit: 1 });
      if (this.toRows(page.entries).length > 0) return true;
      next = page.older;
    }
    return false;
  }

  private async readPage(page: WalkedPage): Promise<AgentHistoryRow[]> {
    const held = this.heldRows.get(page);
    if (held) return held;
    const found: Entry[] = [];
    let cursor = page.cursor;
    while (cursor && found.length < page.entryCount) {
      const read: CursorPage<Entry> = await this.reader.readPage({
        cursor,
        limit: Math.min(this.reader.pageSize, page.entryCount - found.length),
      });
      found.push(...read.entries);
      cursor = read.older;
    }
    const contents = withNotices(this.toRows(found), page.notices);
    if (contents.length !== page.rowCount)
      throw new Error("The saved conversation changed after it was opened; reload the agent");
    return numberRows(page, contents);
  }
}
