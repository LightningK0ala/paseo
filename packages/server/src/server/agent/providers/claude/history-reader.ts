import * as fs from "node:fs";
import * as path from "node:path";

import {
  parseClaudeSubagentMeta,
  type ClaudeReplayParentFacts,
  type ClaudeSubagentMeta,
} from "./subagents/replay-source.js";
import {
  parseClaudeWorkflowRun,
  type ClaudeWorkflowRun,
} from "./subagents/workflow-replay-source.js";

/**
 * Reads persisted Claude transcripts without holding them.
 *
 * A long session's transcripts add up to more than the daemon's heap: base64 screenshots, each
 * stored twice, and recorded API requests make most of it. So a transcript is read a chunk at a
 * time, one record is alive at a time, and callers keep only what they derive from it.
 */

export interface ClaudeHistoryEntry {
  type?: unknown;
  subtype?: unknown;
  isCompactSummary?: unknown;
  isSidechain?: unknown;
  agentId?: unknown;
  timestamp?: unknown;
  uuid?: unknown;
  message?: { content?: unknown; [key: string]: unknown };
  /** A prompt sent while Claude was working, which has no user record of its own. */
  isQueuedPrompt?: boolean;
  [key: string]: unknown;
}

const READ_CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;

/**
 * Bulky bookkeeping records that carry no conversation. Claude Code writes `type` first in them,
 * so they are recognized from the line's first bytes and never decoded. Any other record is
 * parsed: an unknown type must reach the converter as it always has.
 */
const SKIPPED_RECORD_PREFIXES = [
  "api-request-blob",
  "api-request-shape",
  "api-request",
  "file-history-snapshot",
].map((type) => Buffer.from(`{"type":"${type}"`));

export function isSkippedRecord(line: Buffer): boolean {
  return SKIPPED_RECORD_PREFIXES.some(
    (prefix) => line.length >= prefix.length && prefix.equals(line.subarray(0, prefix.length)),
  );
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * A prompt sent while Claude is working is delivered between tool calls and recorded as an
 * attachment at that point, not as a user record. Read it as the user record it stands for, under
 * `source_uuid`: the id Paseo sent the prompt with, so a reopened chat names it as the live one
 * did. Task notifications and messages from other agents are queued the same way but are not
 * prompts; Claude Code tells them apart by mode and `isMeta`.
 */
function readQueuedPrompt(record: Record<string, unknown>): ClaudeHistoryEntry | null {
  if (record.type !== "attachment" || record.isMeta) return null;
  const queued = toRecord(record.attachment);
  if (queued?.type !== "queued_command" || queued.commandMode !== "prompt" || queued.isMeta) {
    return null;
  }
  const { attachment: _attachment, ...entry } = record;
  return {
    ...entry,
    type: "user",
    uuid: readNonEmptyString(queued.source_uuid) ?? record.uuid,
    message: { role: "user", content: queued.prompt },
    isQueuedPrompt: true,
  };
}

export function parseHistoryLine(line: Buffer): ClaudeHistoryEntry | null {
  if (isSkippedRecord(line)) return null;
  try {
    const text = line.toString("utf8").trim();
    const record = text ? toRecord(JSON.parse(text)) : null;
    return record && (readQueuedPrompt(record) ?? record);
  } catch {
    // One corrupt row, or one too long for a string, must not lose the rest of the history.
    return null;
  }
}

export interface ClaudeTranscriptLine {
  /** Offset of the line's first byte. */
  start: number;
  line: Buffer;
}

/** The lines on bytes [start, end), without parsing them. Reading a chunk yields to the event loop. */
export async function* readTranscriptLines(
  transcriptPath: string,
  range: { start?: number; end?: number } = {},
): AsyncGenerator<ClaudeTranscriptLine> {
  const file = await fs.promises.open(transcriptPath, "r");
  try {
    const rangeEnd = range.end ?? Number.POSITIVE_INFINITY;
    let position = range.start ?? 0;
    let lineStart = position;
    let partialLine: Buffer[] = [];
    while (position < rangeEnd) {
      const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      const length = Math.min(READ_CHUNK_BYTES, rangeEnd - position);
      const { bytesRead } = await file.read(chunk, 0, length, position);
      if (bytesRead === 0) break;

      let start = 0;
      for (;;) {
        const end = chunk.subarray(0, bytesRead).indexOf(NEWLINE, start);
        if (end === -1) break;
        const rest = chunk.subarray(start, end);
        const line = partialLine.length > 0 ? Buffer.concat([...partialLine, rest]) : rest;
        partialLine = [];
        yield { start: lineStart, line };
        start = end + 1;
        lineStart = position + start;
      }
      if (start < bytesRead) partialLine.push(chunk.subarray(start, bytesRead));
      position += bytesRead;
    }
    if (partialLine.length > 0) yield { start: lineStart, line: Buffer.concat(partialLine) };
  } finally {
    await file.close();
  }
}

/** Every record of a transcript, in file order. */
export async function* readClaudeHistoryEntries(
  transcriptPath: string,
): AsyncGenerator<ClaudeHistoryEntry> {
  for await (const { line } of readTranscriptLines(transcriptPath)) {
    const entry = parseHistoryLine(line);
    if (entry) yield entry;
  }
}

export interface ClaudeSidechainEntry extends ClaudeHistoryEntry {
  agentId: string;
}

export function isClaudeSidechainEntry(entry: ClaudeHistoryEntry): entry is ClaudeSidechainEntry {
  return entry.isSidechain === true && typeof entry.agentId === "string";
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Collects what a transcript knows about the Task calls made in it, record by record, in the
 * shape the shared replay source consumes.
 *
 * Outcomes come straight off the tool_result blocks rather than from the agentId scrape, so a
 * subagent linked through its meta sidecar still gets a status when the scrape missed it. The
 * scrape is kept only as a fallback for sessions recorded before Claude Code wrote the sidecar.
 */
export class ClaudeParentFactsCollector implements ClaudeReplayParentFacts {
  readonly toolCalls = new Map<string, { title?: string; description?: string }>();
  readonly linksByAgentId = new Map<string, { toolCallId: string; failed: boolean }>();
  readonly outcomesByToolCallId = new Map<string, { failed: boolean }>();

  observe(entry: ClaudeHistoryEntry): void {
    const content = toRecord(entry.message)?.content;
    if (!Array.isArray(content)) return;
    for (const value of content) {
      const block = toRecord(value);
      if (block?.type === "tool_use") this.observeToolUse(block);
      else if (block?.type === "tool_result") this.observeToolResult(block);
    }
  }

  private observeToolUse(block: Record<string, unknown>): void {
    if ((block.name !== "Task" && block.name !== "Agent") || typeof block.id !== "string") return;
    const input = toRecord(block.input);
    const title = readNonEmptyString(input?.name) ?? readNonEmptyString(input?.subagent_type);
    const description = readNonEmptyString(input?.description);
    this.toolCalls.set(block.id, {
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
    });
  }

  private observeToolResult(block: Record<string, unknown>): void {
    if (typeof block.tool_use_id !== "string") return;
    const failed = block.is_error === true;
    this.outcomesByToolCallId.set(block.tool_use_id, { failed });
    // Base64 cannot contain the marker, and serializing screenshots to look for it is slow.
    const content = Array.isArray(block.content)
      ? block.content.filter((part) => toRecord(part)?.type !== "image")
      : block.content;
    const agentId = /agentId:\s*([\w-]+)/.exec(JSON.stringify(content) ?? "")?.[1];
    if (agentId) this.linksByAgentId.set(agentId, { toolCallId: block.tool_use_id, failed });
  }
}

function claudeSessionDirectory(historyPath: string): string {
  return path.join(path.dirname(historyPath), path.basename(historyPath, ".jsonl"));
}

/** Bytes of a session's transcripts, its subagents' included. Null when there is no transcript. */
export async function measureClaudeHistory(historyPath: string): Promise<number | null> {
  try {
    let bytes = (await fs.promises.stat(historyPath)).size;
    const directory = path.join(claudeSessionDirectory(historyPath), "subagents");
    if (!fs.existsSync(directory)) return bytes;
    for (const name of await fs.promises.readdir(directory, { recursive: true })) {
      if (!name.endsWith(".jsonl")) continue;
      bytes += (await fs.promises.stat(path.join(directory, name))).size;
    }
    return bytes;
  } catch {
    return null;
  }
}

export interface ClaudeSidechainFiles {
  transcriptPathsByAgentId: Map<string, string[]>;
  /** agentId -> sidecar metadata, when Claude Code wrote one next to the transcript. */
  metaByAgentId: Map<string, ClaudeSubagentMeta>;
  workflows: ClaudeWorkflowRun[];
  workflowTranscriptPathsByRunId: Map<string, string[]>;
}

const CLAUDE_SUBAGENT_META_FILE = /^agent-(.+)\.meta\.json$/;

/** The first sidechain record names the subagent; one transcript file holds one subagent. */
async function readSidechainAgentId(transcriptPath: string): Promise<string | null> {
  for await (const entry of readClaudeHistoryEntries(transcriptPath)) {
    if (isClaudeSidechainEntry(entry)) return entry.agentId;
  }
  return null;
}

function readWorkflowRuns(workflowDirectory: string): ClaudeWorkflowRun[] {
  if (!fs.existsSync(workflowDirectory)) return [];
  const workflows: ClaudeWorkflowRun[] = [];
  for (const entry of fs.readdirSync(workflowDirectory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const run = parseClaudeWorkflowRun(
        fs.readFileSync(path.join(workflowDirectory, entry.name), "utf8"),
      );
      if (run) workflows.push(run);
    } catch {
      // A partial or unreadable run summary must not fail the rest of history ingestion.
    }
  }
  return workflows;
}

function readSubagentMeta(metaPath: string): ClaudeSubagentMeta | null {
  try {
    return parseClaudeSubagentMeta(fs.readFileSync(metaPath, "utf8"));
  } catch {
    // Undocumented internals: a missing or unreadable sidecar must never fail ingestion.
    return null;
  }
}

/** Finds a session's subagent and workflow transcripts, without reading the transcripts. */
export async function findClaudeSidechainFiles(historyPath: string): Promise<ClaudeSidechainFiles> {
  const sessionDirectory = claudeSessionDirectory(historyPath);
  const sidechainDirectory = path.join(sessionDirectory, "subagents");
  const files: ClaudeSidechainFiles = {
    transcriptPathsByAgentId: new Map(),
    metaByAgentId: new Map(),
    workflows: readWorkflowRuns(path.join(sessionDirectory, "workflows")),
    workflowTranscriptPathsByRunId: new Map(),
  };
  if (!fs.existsSync(sidechainDirectory)) return files;

  const directories = [sidechainDirectory];
  while (directories.length > 0) {
    const directory = directories.pop();
    if (!directory) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        directories.push(entryPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".jsonl")) {
        const runId = readWorkflowRunId(sidechainDirectory, entryPath);
        if (runId) {
          appendTo(files.workflowTranscriptPathsByRunId, runId, entryPath);
          continue;
        }
        const agentId = await readSidechainAgentId(entryPath);
        if (agentId) appendTo(files.transcriptPathsByAgentId, agentId, entryPath);
        continue;
      }
      // The sidecar carries the Task tool_use id, which is the same id the live stream keys on.
      // Reading it is what lets replay and live agree instead of each deriving its own link.
      const metaAgentId = CLAUDE_SUBAGENT_META_FILE.exec(entry.name)?.[1];
      const meta = metaAgentId ? readSubagentMeta(entryPath) : null;
      if (metaAgentId && meta) files.metaByAgentId.set(metaAgentId, meta);
    }
  }
  return files;
}

function appendTo(map: Map<string, string[]>, key: string, value: string): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

function readWorkflowRunId(sidechainDirectory: string, entryPath: string): string | undefined {
  const relativeParts = path.relative(sidechainDirectory, entryPath).split(path.sep);
  return relativeParts[0] === "workflows" && relativeParts.length >= 3
    ? relativeParts[1]
    : undefined;
}
