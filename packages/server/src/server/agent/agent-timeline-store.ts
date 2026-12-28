import { randomUUID } from "node:crypto";
import {
  TimelineProjection,
  selectProjectedTimelinePage,
  type ProjectedTimelineRow,
} from "./timeline-projection.js";
import type {
  AgentHistoryPage,
  AgentHistoryRow,
  AgentHistorySource,
} from "./agent-history-source.js";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import { limitAgentTimelineItemContent } from "./agent-timeline-content.js";
import type {
  AgentTimelineCursor,
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "./agent-timeline-store-types.js";

const DEFAULT_TIMELINE_FETCH_LIMIT = 200;

export interface SeedAgentTimelineOptions {
  items?: readonly AgentTimelineItem[];
  rows?: readonly AgentTimelineRow[];
  epoch?: string;
  nextSeq?: number;
  timestamp?: string;
}

export interface SavedTimelinePage {
  source: AgentHistorySource;
  page: AgentHistoryPage;
}

/** The page a chat opens with. */
export async function readLatestSavedPage(source: AgentHistorySource): Promise<SavedTimelinePage> {
  const page = await source.readBackward({
    endSeq: source.endSeq,
    limit: DEFAULT_TIMELINE_FETCH_LIMIT,
  });
  return { source, page };
}

interface AgentTimelineState {
  epoch: string;
  projection: TimelineProjection;
  minSeq: number;
  nextSeq: number;
  saved: SavedRows | null;
}

/** The saved conversation that the first held row continues. Older rows are read from it. */
interface SavedRows {
  source: AgentHistorySource;
  heldFrom: number;
  timestamp: string;
}
function cloneRow<T extends AgentTimelineRow>(row: T): T {
  return { ...row };
}

function savedRow(row: AgentHistoryRow, fallbackTimestamp: string): ProjectedTimelineRow {
  const { seqStart, seqEnd } = row;
  return {
    seq: seqEnd,
    seqStart,
    seqEnd,
    sourceSeqRanges: [{ startSeq: seqStart, endSeq: seqEnd }],
    collapsed: [],
    timestamp: row.timestamp ?? fallbackTimestamp,
    item: limitAgentTimelineItemContent(row.item),
  };
}

function selectPage(
  state: AgentTimelineState,
  rows: readonly ProjectedTimelineRow[],
  minSeq: number,
  options: AgentTimelineFetchOptions | undefined,
): AgentTimelineFetchResult {
  const direction = options?.direction ?? "tail";
  const cursor = options?.cursor;
  const window = { minSeq: state.minSeq, maxSeq: state.nextSeq - 1, nextSeq: state.nextSeq };
  const staleCursor = cursor !== undefined && cursor.epoch !== state.epoch;
  const gap =
    !staleCursor &&
    direction === "after" &&
    cursor !== undefined &&
    rows.length > 0 &&
    cursor.seq < minSeq - 1;
  const reset = staleCursor || gap;
  const page = selectProjectedTimelinePage({
    rows,
    bounds: window,
    direction: reset ? "tail" : direction,
    cursorSeq: cursor?.seq,
    limit: options?.limit ?? DEFAULT_TIMELINE_FETCH_LIMIT,
  });
  return {
    epoch: state.epoch,
    direction,
    reset,
    staleCursor,
    gap,
    window,
    hasOlder: page.hasOlder || (state.saved !== null && (page.startSeq ?? 1) > 1),
    hasNewer: page.hasNewer,
    startSeq: page.startSeq,
    endSeq: page.endSeq,
    rows: page.entries.map((entry) => Object.assign({ seq: entry.seqEnd }, entry)),
  };
}

function joinSaved(
  state: AgentTimelineState,
  saved: SavedRows,
  rows: readonly AgentHistoryRow[],
  withHeld: boolean,
): ProjectedTimelineRow[] {
  const projection = new TimelineProjection();
  for (const row of rows) {
    if (!withHeld || row.seqStart < saved.heldFrom) {
      projection.append(savedRow(row, saved.timestamp));
    }
  }
  if (withHeld) for (const row of state.projection.getRows()) projection.append(row);
  return projection.getRows();
}

async function readSavedAfter(
  state: AgentTimelineState,
  saved: SavedRows,
  cursorSeq: number,
  limit: number,
): Promise<ProjectedTimelineRow[] | null> {
  const startSeq = Math.max(1, cursorSeq + 1);
  if (startSeq >= saved.heldFrom) return null;
  const page = await saved.source.readForward({ startSeq, limit });
  const meetsHeld = page.reachedEnd || (page.rows.at(-1)?.seqEnd ?? 0) >= saved.heldFrom - 1;
  return joinSaved(state, saved, page.rows, meetsHeld);
}

async function readSavedBefore(
  state: AgentTimelineState,
  saved: SavedRows,
  cursorSeq: number,
  limit: number,
): Promise<ProjectedTimelineRow[] | null> {
  if (cursorSeq <= 1) return null;
  const held = state.projection.getRows().filter((row) => row.seqStart < cursorSeq).length;
  if (limit > 0 && held >= limit) return null;
  const page = await saved.source.readBackward({
    endSeq: Math.min(cursorSeq, saved.heldFrom) - 1,
    limit: limit === 0 ? 0 : limit - held,
  });
  return joinSaved(state, saved, page.rows, cursorSeq > saved.heldFrom);
}

export class InMemoryAgentTimelineStore {
  private readonly states = new Map<string, AgentTimelineState>();

  has(agentId: string): boolean {
    return this.states.has(agentId);
  }

  initialize(agentId: string, options?: SeedAgentTimelineOptions): void {
    const timestamp = options?.timestamp ?? new Date().toISOString();
    const rows = options?.rows?.length
      ? options.rows.map(cloneRow)
      : this.buildRowsFromItems(options?.items ?? [], options?.nextSeq ?? 1, timestamp);
    const nextSeq = rows.reduce((next, row) => Math.max(next, row.seq + 1), options?.nextSeq ?? 1);
    const projection = new TimelineProjection();
    for (const row of rows) projection.append(row);
    this.states.set(agentId, {
      epoch: options?.epoch ?? randomUUID(),
      projection,
      minSeq: projection.getRows()[0]?.seqStart ?? 0,
      nextSeq,
      saved: null,
    });
  }

  /**
   * Starts a timeline from the last page of a saved conversation. Only that page and the live rows
   * after it are held; `read` fetches older rows each time somebody asks for them.
   */
  openSaved(
    agentId: string,
    saved: SavedTimelinePage,
    options?: { keepRecordedRows?: boolean },
  ): void {
    const { source, page } = saved;
    const recorded = options?.keepRecordedRows
      ? (this.states.get(agentId)?.projection.getRows() ?? [])
      : [];
    const first = page.rows[0];
    const timestamp = new Date().toISOString();
    this.initialize(agentId, {
      timestamp,
      rows: page.rows.map((row) => savedRow(row, timestamp)),
      ...(first ? { nextSeq: source.endSeq + 1 } : {}),
    });
    if (first) {
      const state = this.requireState(agentId);
      state.minSeq = 1;
      state.saved = { source, heldFrom: first.seqStart, timestamp };
    }
    for (const { item, timestamp: recordedAt, providerMessageId, turnId } of recorded) {
      this.append(agentId, item, { timestamp: recordedAt, providerMessageId, turnId });
    }
  }

  delete(agentId: string): void {
    this.states.delete(agentId);
  }

  getItems(agentId: string): AgentTimelineItem[] {
    return this.requireState(agentId)
      .projection.getRows()
      .map((row) => row.item);
  }

  getRows(agentId: string): ProjectedTimelineRow[] {
    return this.requireState(agentId).projection.getRows().map(cloneRow);
  }

  getSubmittedUserMessage(agentId: string, clientMessageId: string): AgentTimelineRow | null {
    const row = this.requireState(agentId)
      .projection.getRows()
      .find(
        (candidate) =>
          candidate.item.type === "user_message" &&
          candidate.item.clientMessageId === clientMessageId,
      );
    return row ? cloneRow(row) : null;
  }

  enrichSubmittedUserMessage(
    agentId: string,
    clientMessageId: string,
    providerMessageId: string,
  ): AgentTimelineRow | null {
    return this.requireState(agentId).projection.enrichSubmittedUserMessage(
      clientMessageId,
      providerMessageId,
    );
  }

  getEpoch(agentId: string): string {
    return this.requireState(agentId).epoch;
  }

  /** Whether a saved conversation has rows before the ones in memory. */
  hasUnheldRows(agentId: string): boolean {
    return (this.requireState(agentId).saved?.heldFrom ?? 1) > 1;
  }

  /** A page of the rows in memory. `read` also reaches the saved rows before them. */
  fetch(agentId: string, options?: AgentTimelineFetchOptions): AgentTimelineFetchResult {
    const state = this.requireState(agentId);
    const heldFrom = state.saved?.heldFrom ?? state.minSeq;
    return selectPage(state, state.projection.getRows(), heldFrom, options);
  }

  /** A page of the whole timeline, reading what is not in memory from the saved conversation. */
  async read(
    agentId: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    const state = this.requireState(agentId);
    const older = state.saved && (await this.readSavedFor(state, state.saved, options));
    // A rewind or reload replaced the timeline while the page was being read.
    if (this.requireState(agentId) !== state) return this.read(agentId, options);
    if (!older) return this.fetch(agentId, options);
    return selectPage(state, older, state.minSeq, options);
  }

  /**
   * The rows around a prompt. Clients ask for them as the `limit` rows before
   * `prompt.seq + limit / 2 + 1`, as if every row had one number. A saved row has as many as it
   * has bytes, so the rows after the prompt are counted here instead.
   */
  async readWindow(
    agentId: string,
    options: { cursor: AgentTimelineCursor; limit: number },
  ): Promise<AgentTimelineFetchResult> {
    const { limit } = options;
    let { cursor } = options;
    const newerRows = Math.floor(limit / 2);
    if (newerRows > 0) {
      const promptSeq = Math.max(0, cursor.seq - newerRows - 1);
      const newer = await this.read(agentId, {
        direction: "after",
        cursor: { epoch: cursor.epoch, seq: promptSeq },
        limit: newerRows,
      });
      if (!newer.reset) cursor = { ...cursor, seq: (newer.endSeq ?? promptSeq) + 1 };
    }
    return this.read(agentId, { direction: "before", cursor, limit });
  }

  /** The rows a request needs when the held ones cannot answer it, or null when they can. */
  private async readSavedFor(
    state: AgentTimelineState,
    saved: SavedRows,
    options: AgentTimelineFetchOptions = {},
  ): Promise<ProjectedTimelineRow[] | null> {
    if (saved.heldFrom <= 1) return null;
    const { cursor, direction = "tail", limit = DEFAULT_TIMELINE_FETCH_LIMIT } = options;
    const isTail = direction === "tail" || (cursor !== undefined && cursor.epoch !== state.epoch);
    if (!isTail && direction === "after") {
      return readSavedAfter(state, saved, cursor?.seq ?? 0, limit);
    }
    const end =
      isTail || cursor === undefined ? state.nextSeq : Math.min(cursor.seq, state.nextSeq);
    return readSavedBefore(state, saved, end, limit);
  }

  append(
    agentId: string,
    item: AgentTimelineItem,
    options?: { timestamp?: string; providerMessageId?: string; turnId?: string },
  ): AgentTimelineRow {
    const state = this.requireState(agentId);
    const row: AgentTimelineRow = {
      seq: state.nextSeq,
      timestamp: options?.timestamp ?? new Date().toISOString(),
      item,
      ...(options?.turnId ? { turnId: options.turnId } : {}),
      ...(options?.providerMessageId ? { providerMessageId: options.providerMessageId } : {}),
    };
    state.nextSeq += 1;
    if (state.minSeq === 0) state.minSeq = row.seq;
    state.projection.append(row);
    return cloneRow(row);
  }

  getLastItem(agentId: string): AgentTimelineItem | null {
    const state = this.requireState(agentId);
    return state.projection.getRows().find((row) => row.seqEnd === state.nextSeq - 1)?.item ?? null;
  }

  getLastAssistantMessage(agentId: string): string | null {
    const row = this.requireState(agentId)
      .projection.getRows()
      .findLast((candidate) => candidate.item.type === "assistant_message");
    return row?.item.type === "assistant_message" ? row.item.text : null;
  }

  private requireState(agentId: string): AgentTimelineState {
    const state = this.states.get(agentId);
    if (!state) {
      throw new Error(`Unknown agent '${agentId}'`);
    }
    return state;
  }

  private buildRowsFromItems(
    items: readonly AgentTimelineItem[],
    startSeq: number,
    timestamp: string,
  ): AgentTimelineRow[] {
    let nextSeq = startSeq;
    return items.map((item) => {
      const row: AgentTimelineRow = {
        seq: nextSeq,
        timestamp,
        item,
      };
      nextSeq += 1;
      return row;
    });
  }
}
