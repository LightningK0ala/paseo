import type { AgentTimelineItem } from "./agent-sdk-types.js";
import type { ProviderSubagentInputEvent } from "./provider-subagents/store.js";

/**
 * How a provider hands over a saved conversation a page at a time, so that opening a chat costs
 * the same however long it is.
 *
 * Rows are numbered by the source. Numbers start at 1, never overlap, leave no gaps between
 * neighbouring rows, and are the same however a row is reached, because clients keep them as
 * cursors. That is why the source, not its reader, leaves out rows nobody should see, such as
 * prompts Paseo wrote itself (`isSystemInjectedEnvelope`). A source that can only page by cursor numbers what it has handed out.
 */
export interface AgentHistoryRow {
  seqStart: number;
  seqEnd: number;
  item: AgentTimelineItem;
  timestamp?: string;
}

export interface AgentHistoryPage {
  /** Oldest first. A tool call and its outcome are never split across two pages. */
  rows: AgentHistoryRow[];
  reachedStart: boolean;
  reachedEnd: boolean;
}

export interface AgentHistorySource {
  /** The last number the saved rows use. Live rows are numbered after it. */
  readonly endSeq: number;
  /**
   * At least `limit` rows up to and including `endSeq`, or all of them when `limit` is 0. When
   * `endSeq` falls inside a tool call, the page also carries the rows that complete it.
   */
  readBackward(input: { endSeq: number; limit: number }): Promise<AgentHistoryPage>;
  /** At least `limit` rows from `startSeq` on. The first rows may start before it. */
  readForward(input: { startSeq: number; limit: number }): Promise<AgentHistoryPage>;
}

export interface AgentHistory {
  readonly conversation: AgentHistorySource;
  /** Descriptors only, of what was there when the history was opened. A subagent's conversation is read when somebody opens it. */
  listSubagents(): Promise<ProviderSubagentInputEvent[]>;
  subagentConversation(subagentId: string): Promise<AgentHistorySource | null>;
}

/** Serves a conversation that has to be put together whole, such as several merged transcripts. */
export function createWholeHistorySource(input: {
  endSeq: number;
  load: () => Promise<Array<Pick<AgentHistoryRow, "item" | "timestamp">>>;
}): AgentHistorySource {
  const read = async (): Promise<AgentHistoryPage> => {
    const entries = await input.load();
    const rows = entries.map((entry, index) =>
      Object.assign({ seqStart: index + 1, seqEnd: index + 1 }, entry),
    );
    const last = rows.at(-1);
    if (last) last.seqEnd = input.endSeq;
    return { rows, reachedStart: true, reachedEnd: true };
  };
  return { endSeq: input.endSeq, readBackward: read, readForward: read };
}
