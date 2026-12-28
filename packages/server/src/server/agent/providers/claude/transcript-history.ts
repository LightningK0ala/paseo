import * as fs from "node:fs";

import type {
  AgentHistoryPage,
  AgentHistoryPrompt,
  AgentHistoryRow,
  AgentHistorySource,
} from "../../agent-history-source.js";
import { isSystemInjectedEnvelope } from "../../agent-prompt.js";
import type { AgentTimelineItem } from "../../agent-sdk-types.js";
import { normalizeProviderReplayTimestamp } from "../../provider-history-timestamps.js";
import {
  parseHistoryLine,
  readTranscriptLines,
  type ClaudeHistoryEntry,
} from "./history-reader.js";

/**
 * Pages a Claude transcript from disk. A row's number is its place in the file: a record on bytes
 * [start, end) owns the numbers start + 1 to end, and a row also owns the bytes of any records
 * before it that show nothing. So any page can be numbered without reading what comes before it.
 *
 * A page starts where nothing from earlier records can still change it: no tool call is open, and
 * the reply before it is finished.
 */

export interface ClaudeRecordSpan {
  start: number;
  end: number;
}

export interface ClaudeTranscriptRecord extends ClaudeRecordSpan {
  entry: ClaudeHistoryEntry;
}

export interface ClaudeTranscriptHistoryOptions {
  transcriptPath: string;
  size: number;
  /** Items for each record. Called with whole segments, so a result always follows its call. */
  mapRecords: (records: readonly ClaudeTranscriptRecord[]) => Promise<AgentTimelineItem[][]>;
  /** Where the records are that may hold a prompt, in order. Absent when nobody lists them. */
  findPromptRecords?: () => Promise<readonly ClaudeRecordSpan[]>;
  /** Records that belong at the end of this conversation but were written elsewhere. */
  trailingEntries?: readonly ClaudeHistoryEntry[];
}

const NEWLINE = 0x0a;
const MIN_READ_BYTES = 256 * 1024;
const MAX_READ_BYTES = 4 * 1024 * 1024;
/** How far to look for the other half of a tool call. An interrupted call has none. */
const TOOL_CALL_SEARCH_BYTES = 8 * 1024 * 1024;
/** Rows converted at a time when everything is wanted, so that few raw records are held at once. */
const WHOLE_READ_ROWS = 500;
/** Prompt records converted at a time. A pasted picture can make one of them megabytes long. */
const PROMPT_READ_BYTES = 8 * 1024 * 1024;

type Block = Record<string, unknown>;

function contentBlocks(entry: ClaudeHistoryEntry): Block[] {
  const content = entry.message?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((block): block is Block => typeof block === "object" && block !== null);
}

function toolResultIds(entry: ClaudeHistoryEntry): string[] {
  return contentBlocks(entry).flatMap((block) =>
    typeof block.tool_use_id === "string" ? [block.tool_use_id] : [],
  );
}

export function toolUseIds(entry: ClaudeHistoryEntry): string[] {
  return contentBlocks(entry).flatMap((block) =>
    typeof block.type === "string" &&
    block.type.endsWith("tool_use") &&
    typeof block.id === "string"
      ? [block.id]
      : [],
  );
}

/** Roughly how many rows a record shows. Only decides when to stop reading and convert. */
function estimateRows(entry: ClaudeHistoryEntry): number {
  if (entry.type === "assistant") return Math.max(1, contentBlocks(entry).length);
  return entry.type === "user" && toolResultIds(entry).length === 0 ? 1 : 0;
}

function isConversationEntry(entry: ClaudeHistoryEntry): boolean {
  return entry.type === "user" || entry.type === "assistant";
}

/** Whether a page may start at `entry`, given the user or assistant record before it. */
function startsCleanly(entry: ClaudeHistoryEntry, previous: ClaudeHistoryEntry): boolean {
  if (entry.type === "assistant") return previous.type === "user";
  // A prompt sent while Claude worked is recorded when queued and again when read.
  const isCopy = previous.isQueuedPrompt && previous.uuid === entry.uuid;
  return entry.type === "user" && toolResultIds(entry).length === 0 && !isCopy;
}

interface MappedRecord {
  record: ClaudeTranscriptRecord;
  items: AgentTimelineItem[];
  /**
   * Set on a record from outside the page, read for the other half of these calls. Only they are
   * wanted from it, not a picture or a reply beside them.
   */
  only?: ReadonlySet<string>;
}

interface Segment {
  records: ClaudeTranscriptRecord[];
  start: number;
  end: number;
}

export class ClaudeTranscriptHistory implements AgentHistorySource {
  readonly endSeq: number;
  readonly sizeBytes: number;
  readonly readPrompts: AgentHistorySource["readPrompts"];
  private readonly trailing: ClaudeTranscriptRecord[];

  constructor(private readonly options: ClaudeTranscriptHistoryOptions) {
    this.trailing = (options.trailingEntries ?? []).map((entry, index) => ({
      start: options.size + index,
      end: options.size + index + 1,
      entry,
    }));
    this.endSeq = options.size + this.trailing.length;
    this.sizeBytes = options.size;
    const { findPromptRecords } = options;
    if (findPromptRecords) {
      this.readPrompts = ({ endSeq }) => this.readPromptRecords(findPromptRecords, endSeq);
    }
  }

  async readBackward(input: { endSeq: number; limit: number }): Promise<AgentHistoryPage> {
    return this.withFile(async (file) => {
      const end = await this.recordEnd(file, Math.min(input.endSeq, this.endSeq));
      const groups: MappedRecord[][] = [];
      let start = end;
      let rows = 0;
      while (start > 0 && (input.limit === 0 || rows < input.limit || rows === 0)) {
        const segment = await this.segmentBefore(
          file,
          start,
          (input.limit || rows + WHOLE_READ_ROWS) - rows,
        );
        const unfinished = start === end ? unansweredCalls(segment) : new Set<string>();
        const completions = await this.completions(segment, unfinished);
        const mapped = await this.map([...segment.records, ...completions]);
        for (const later of mapped.slice(segment.records.length)) later.only = unfinished;
        rows += countRows(mapped);
        groups.push(mapped);
        start = segment.start;
      }
      const firstSeq = (await this.previousRowEnd(file, start)) + 1;
      return this.toPage(groups.toReversed().flat(), firstSeq, end);
    });
  }

  async readForward(input: { startSeq: number; limit: number }): Promise<AgentHistoryPage> {
    return this.withFile(async (file) => {
      const target = await this.recordEnd(file, Math.max(1, Math.min(input.startSeq, this.endSeq)));
      const start = input.startSeq <= 1 ? 0 : (await this.segmentBefore(file, target, 1)).start;
      const firstSeq = (await this.previousRowEnd(file, start)) + 1;
      const mapped: MappedRecord[] = [];
      let end = start;
      let rows = 0;
      while (end < this.endSeq && (input.limit === 0 || rows < input.limit || rows === 0)) {
        const segment = await this.segmentAfter(
          end,
          (input.limit || rows + WHOLE_READ_ROWS) - rows,
        );
        const uncalled = uncalledResults(segment);
        const calls = await this.callsBefore(file, segment, uncalled);
        const part = await this.map([...calls, ...segment.records]);
        for (const earlier of part.slice(0, calls.length)) earlier.only = uncalled;
        mapped.push(...part);
        rows += countRows(part.filter(({ record }) => record.end >= input.startSeq));
        end = segment.end;
      }
      return this.toPage(mapped, firstSeq, end);
    });
  }

  private async readPromptRecords(
    findPromptRecords: () => Promise<readonly ClaudeRecordSpan[]>,
    endSeq: number,
  ): Promise<AgentHistoryPrompt[]> {
    const spans = (await findPromptRecords()).filter(({ end }) => end <= endSeq);
    return this.withFile(async (file) => {
      const prompts: AgentHistoryPrompt[] = [];
      let records: ClaudeTranscriptRecord[] = [];
      let bytes = 0;
      for (const [index, { start, end }] of spans.entries()) {
        const line = Buffer.allocUnsafe(end - start);
        const { bytesRead } = await file.read(line, 0, line.length, start);
        const entry = parseHistoryLine(line.subarray(0, bytesRead));
        if (entry) records.push({ start, end, entry });
        bytes += bytesRead;
        if (bytes < PROMPT_READ_BYTES && index < spans.length - 1) continue;
        for (const mapped of await this.map(records)) prompts.push(...promptsOf(mapped));
        records = [];
        bytes = 0;
      }
      return prompts;
    });
  }

  private async withFile<T>(read: (file: fs.promises.FileHandle) => Promise<T>): Promise<T> {
    const file = await fs.promises.open(this.options.transcriptPath, "r");
    try {
      return await read(file);
    } finally {
      await file.close();
    }
  }

  private async map(records: ClaudeTranscriptRecord[]): Promise<MappedRecord[]> {
    const items = await this.options.mapRecords(records);
    return records.map((record, index) => ({
      record,
      items: (items[index] ?? []).filter(
        (item) => item.type !== "user_message" || !isSystemInjectedEnvelope(item.text),
      ),
    }));
  }

  private toPage(mapped: MappedRecord[], firstSeq: number, end: number): AgentHistoryPage {
    const rows: AgentHistoryRow[] = [];
    let previousSeq = firstSeq - 1;
    for (const { record, items, only } of mapped) {
      const timestamp = timestampOf(record);
      let seqStart = (only ? record.start : previousSeq) + 1;
      items.forEach((item, index) => {
        const seqEnd = rowEnd(record, items, index);
        if (!only || (item.type === "tool_call" && only.has(item.callId))) {
          rows.push({ seqStart, seqEnd, item, ...(timestamp ? { timestamp } : {}) });
        }
        seqStart = seqEnd + 1;
      });
      if (!only) previousSeq = seqStart - 1;
    }
    const reachedEnd = end >= this.endSeq;
    const last = rows.at(-1);
    if (reachedEnd && last) last.seqEnd = this.endSeq;
    return { rows, reachedStart: firstSeq === 1, reachedEnd };
  }

  /** Where the last row before `start` ends. What lies between belongs to the row at `start`. */
  private async previousRowEnd(file: fs.promises.FileHandle, start: number): Promise<number> {
    let end = start;
    while (end > 0) {
      const segment = await this.segmentBefore(file, end, 1);
      const last = (await this.map(segment.records)).findLast(({ items }) => items.length > 0);
      if (last) return last.record.end;
      end = segment.start;
    }
    return 0;
  }

  /** The end of the record that number `seq` falls in. */
  private async recordEnd(file: fs.promises.FileHandle, seq: number): Promise<number> {
    if (seq >= this.options.size) return seq;
    const buffer = Buffer.allocUnsafe(MIN_READ_BYTES);
    for (let position = seq - 1; position < this.options.size; ) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      const newline = buffer.subarray(0, bytesRead).indexOf(NEWLINE);
      if (newline !== -1) return Math.min(position + newline + 1, this.options.size);
      position += bytesRead;
    }
    return this.options.size;
  }

  /** The records that end at `end`, back to the nearest clean start with about `rows` rows. */
  private async segmentBefore(
    file: fs.promises.FileHandle,
    end: number,
    rows: number,
  ): Promise<Segment> {
    const records: ClaudeTranscriptRecord[] = [];
    const unanswered = new Set<string>();
    let estimated = 0;
    let oldest: ClaudeTranscriptRecord | null = null;
    let enoughAt: number | null = null;
    for await (const record of this.recordsBefore(file, end)) {
      const { entry } = record;
      if (isConversationEntry(entry)) {
        const enough = estimated >= Math.max(1, rows);
        if (enough) enoughAt ??= record.end;
        const closed =
          unanswered.size === 0 || (enoughAt ?? 0) - record.end > TOOL_CALL_SEARCH_BYTES;
        if (oldest && enough && closed && startsCleanly(oldest.entry, entry)) {
          const start: number = oldest.start;
          return {
            records: records.toReversed().filter((kept) => kept.start >= start),
            start,
            end,
          };
        }
        for (const id of toolResultIds(entry)) unanswered.add(id);
        for (const id of toolUseIds(entry)) unanswered.delete(id);
        estimated += estimateRows(entry);
        oldest = record;
      }
      records.push(record);
    }
    return { records: records.toReversed(), start: 0, end };
  }

  private async segmentAfter(start: number, rows: number): Promise<Segment> {
    const records: ClaudeTranscriptRecord[] = [];
    const open = new Set<string>();
    let estimated = 0;
    let previous: ClaudeHistoryEntry | null = null;
    let enoughAt: number | null = null;
    for await (const record of this.recordsAfter(start)) {
      const { entry } = record;
      if (isConversationEntry(entry)) {
        const enough = estimated >= Math.max(1, rows);
        if (enough) enoughAt ??= record.start;
        const closed =
          open.size === 0 || record.start - (enoughAt ?? record.start) > TOOL_CALL_SEARCH_BYTES;
        if (previous && enough && closed && startsCleanly(entry, previous)) {
          return { records, start, end: record.start };
        }
        for (const id of toolUseIds(entry)) open.add(id);
        for (const id of toolResultIds(entry)) open.delete(id);
        estimated += estimateRows(entry);
        previous = entry;
      }
      records.push(record);
    }
    return { records, start, end: this.endSeq };
  }

  /** Results that come after `segment` for calls made in it, when a reader stops mid-call. */
  private async completions(
    segment: Segment,
    calls: ReadonlySet<string>,
  ): Promise<ClaudeTranscriptRecord[]> {
    const open = new Set(calls);
    const found: ClaudeTranscriptRecord[] = [];
    if (segment.end >= this.options.size || open.size === 0) return found;
    const end = Math.min(this.options.size, segment.end + TOOL_CALL_SEARCH_BYTES);
    for await (const { start, line } of readTranscriptLines(this.options.transcriptPath, {
      start: segment.end,
      end,
    })) {
      if (![...open].some((id) => line.includes(`"tool_use_id":"${id}"`))) continue;
      const entry = parseHistoryLine(line);
      if (!entry) continue;
      found.push({ start, end: start + line.length + 1, entry });
      for (const id of toolResultIds(entry)) open.delete(id);
      if (open.size === 0) break;
    }
    return found;
  }

  /** Calls that come before `segment` for results in it, when a reader starts mid-call. */
  private async callsBefore(
    file: fs.promises.FileHandle,
    segment: Segment,
    results: ReadonlySet<string>,
  ): Promise<ClaudeTranscriptRecord[]> {
    const wanted = new Set(results);
    const found: ClaudeTranscriptRecord[] = [];
    if (wanted.size === 0) return found;
    for await (const record of this.recordsBefore(file, segment.start)) {
      if (segment.start - record.end > TOOL_CALL_SEARCH_BYTES) break;
      const ids = toolUseIds(record.entry).filter((id) => wanted.delete(id));
      if (ids.length > 0) found.unshift(record);
      if (wanted.size === 0) break;
    }
    return found;
  }

  private async *recordsAfter(start: number): AsyncGenerator<ClaudeTranscriptRecord> {
    const { transcriptPath, size } = this.options;
    if (start < size) {
      for await (const { start: at, line } of readTranscriptLines(transcriptPath, {
        start,
        end: size,
      })) {
        const entry = parseHistoryLine(line);
        if (entry) yield { start: at, end: Math.min(at + line.length + 1, size), entry };
      }
    }
    for (const record of this.trailing) if (record.start >= start) yield record;
  }

  /** Newest first. Holds one read and the line it cuts through. */
  private async *recordsBefore(
    file: fs.promises.FileHandle,
    end: number,
  ): AsyncGenerator<ClaudeTranscriptRecord> {
    for (const record of this.trailing.toReversed()) if (record.end <= end) yield record;

    let position = Math.min(end, this.options.size);
    let lineEnd = position;
    let laterParts: Buffer[] = [];
    let readBytes = MIN_READ_BYTES;
    const take = (start: number, first: Buffer): ClaudeTranscriptRecord | null => {
      const line = laterParts.length > 0 ? Buffer.concat([first, ...laterParts]) : first;
      const record = { start, end: lineEnd, entry: parseHistoryLine(line) };
      laterParts = [];
      lineEnd = start;
      return record.entry ? { ...record, entry: record.entry } : null;
    };
    while (position > 0) {
      const length = Math.min(readBytes, position);
      readBytes = Math.min(readBytes * 2, MAX_READ_BYTES);
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(chunk, 0, length, position - length);
      if (bytesRead < length) throw new Error("Claude transcript shrank while it was being read");
      position -= length;
      let cut = length;
      for (;;) {
        const newline = cut > 0 ? chunk.lastIndexOf(NEWLINE, cut - 1) : -1;
        if (newline === -1) break;
        // A newline at the very end closes this line; it does not start another.
        if (position + newline + 1 < lineEnd) {
          const record = take(position + newline + 1, chunk.subarray(newline + 1, cut));
          if (record) yield record;
        }
        cut = newline;
      }
      if (cut > 0) laterParts.unshift(chunk.subarray(0, cut));
    }
    if (laterParts.length > 0) {
      const [first, ...rest] = laterParts;
      laterParts = rest;
      const record = first ? take(0, first) : null;
      if (record) yield record;
    }
  }
}

/** The last number of a row: the end of its record, or a byte inside it when more rows follow. */
function rowEnd(record: ClaudeRecordSpan, items: readonly unknown[], index: number): number {
  return index === items.length - 1 ? record.end : record.start + 1 + index;
}

function timestampOf(record: ClaudeTranscriptRecord): string | undefined {
  return normalizeProviderReplayTimestamp(record.entry.timestamp) ?? undefined;
}

function promptsOf({ record, items }: MappedRecord): AgentHistoryPrompt[] {
  const timestamp = timestampOf(record);
  return items.flatMap((item, index) =>
    item.type === "user_message"
      ? [
          {
            seq: rowEnd(record, items, index),
            text: item.text,
            ...(timestamp ? { timestamp } : {}),
          },
        ]
      : [],
  );
}

function unansweredCalls(segment: Segment): Set<string> {
  const open = new Set(segment.records.flatMap(({ entry }) => toolUseIds(entry)));
  for (const { entry } of segment.records) for (const id of toolResultIds(entry)) open.delete(id);
  return open;
}

function uncalledResults(segment: Segment): Set<string> {
  const called = new Set<string>();
  const uncalled = new Set<string>();
  for (const { entry } of segment.records) {
    for (const id of toolUseIds(entry)) called.add(id);
    for (const id of toolResultIds(entry)) if (!called.has(id)) uncalled.add(id);
  }
  return uncalled;
}

function countRows(mapped: readonly MappedRecord[]): number {
  // A result updates the row of its call, so it adds none.
  return mapped.reduce(
    (sum, { record, items }) => sum + (toolResultIds(record.entry).length > 0 ? 0 : items.length),
    0,
  );
}
