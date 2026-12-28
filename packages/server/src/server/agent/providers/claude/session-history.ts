import * as fs from "node:fs";

import {
  createWholeHistorySource,
  type AgentHistory,
  type AgentHistorySource,
} from "../../agent-history-source.js";
import type { AgentTimelineItem } from "../../agent-sdk-types.js";
import type { ProviderSubagentInputEvent } from "../../provider-subagents/store.js";
import {
  ClaudeParentFactsCollector,
  findClaudeSidechainFiles,
  isClaudeSidechainEntry,
  isSkippedRecord,
  parseHistoryLine,
  readClaudeHistoryEntries,
  readTranscriptLines,
  type ClaudeHistoryEntry,
  type ClaudeSidechainFiles,
} from "./history-reader.js";
import { foldSubagentObservations } from "./subagents/observation.js";
import {
  observeReplaySubagents,
  type ClaudeReplayParentFacts,
  type ClaudeReplaySubagentInput,
} from "./subagents/replay-source.js";
import {
  ClaudeWorkflowLinkCollector,
  observeReplayWorkflows,
} from "./subagents/workflow-replay-source.js";
import { readTaskNotificationToolUseIdFromHistoryRecord } from "./task-notification-tool-call.js";
import { ClaudeTaskState } from "./task-state.js";
import {
  ClaudeTranscriptHistory,
  toolUseIds,
  type ClaudeRecordSpan,
  type ClaudeTranscriptRecord,
} from "./transcript-history.js";

export interface ClaudeRewindTurnAnchor {
  userMessageId: string;
  assistantMessageId: string | null;
}

/** Turns records into items, remembering the tool calls that have no result yet. */
export interface ClaudeHistoryConverter<ToolCall> {
  convert: (entry: ClaudeHistoryEntry) => AgentTimelineItem[];
  openToolCalls: ReadonlyMap<string, ToolCall>;
}

export interface ClaudeSessionHistoryOptions<ToolCall = unknown> {
  transcriptPath: string;
  size: number;
  createConverter: () => ClaudeHistoryConverter<ToolCall>;
  /** Told what is still open whenever the end of the conversation has been converted. */
  onEndConverted: (openToolCalls: ReadonlyMap<string, ToolCall>) => void;
  /** Whether a user record is something a person sent, rather than a result or bookkeeping. */
  isPrompt: (entry: ClaudeHistoryEntry) => boolean;
  isToolResult: (entry: ClaudeHistoryEntry) => boolean;
  labelSubagentCard: (
    item: AgentTimelineItem,
    toolCalls: ClaudeReplayParentFacts["toolCalls"],
  ) => AgentTimelineItem;
}

/**
 * What the rest of a transcript can say about a page of it. Gathered in one pass that parses only
 * the few records it needs, and holds ids and task lists rather than conversation.
 */
interface ClaudeTranscriptFacts {
  parent: ClaudeParentFactsCollector;
  workflows: ClaudeWorkflowLinkCollector;
  taskRecords: Array<{ start: number; entry: ClaudeHistoryEntry }>;
  notifications: Array<{ start: number; toolUseId: string }>;
  /** Records that may be prompts. The converter decides. */
  promptRecords: ClaudeRecordSpan[];
  /** Tools named in a notification that the parent never called, so a subagent must have. */
  foreignToolUseIds: Set<string>;
  anchors: Array<ClaudeRewindTurnAnchor & { notifiedToolUseId?: string }>;
  /** Old Claude Code releases wrote subagents into the parent transcript. */
  inlineEntriesByAgentId: Map<string, ClaudeHistoryEntry[]>;
}

const TASK_TOOL = /^(?:TodoWrite|TaskCreate|TaskUpdate|TaskList)$/;
/** Claude Code writes compact JSON, and text inside a string has its quotes escaped. */
const DECLARATION_MARKERS = [
  '"name":"Agent"',
  '"name":"Task',
  '"name":"TodoWrite"',
  '"name":"Workflow"',
].map((marker) => Buffer.from(marker));
const TOOL_USE_MARKER = Buffer.from('"tool_use"');
const ID_MARKER = Buffer.from('"id":"');
const TOOL_RESULT_MARKER = Buffer.from('"tool_use_id":"');
const USER_MARKER = Buffer.from('"type":"user"');
const ASSISTANT_MARKER = Buffer.from('"type":"assistant"');
const SIDECHAIN_MARKER = Buffer.from('"isSidechain":true');
const QUEUED_MARKER = Buffer.from('"queued_command"');
const NOTIFICATION_MARKER = Buffer.from("task-notification>");
const SYSTEM_NOTIFICATION_MARKER = Buffer.from('"task_notification"');
const QUOTE = 0x22;
/** Claude Code writes a record's flags before its message. */
const HEAD_BYTES = 4096;

/** The strings that follow `marker` in a line, read without parsing it. */
function* valuesAfter(line: Buffer, marker: Buffer): Generator<string> {
  for (let at = line.indexOf(marker); at !== -1; ) {
    const start = at + marker.length;
    const end = line.indexOf(QUOTE, start);
    if (end === -1) return;
    yield line.toString("latin1", start, end);
    at = line.indexOf(marker, end);
  }
}

function answersWatchedCall(line: Buffer, watched: ReadonlySet<string>): boolean {
  if (watched.size === 0) return false;
  for (const id of valuesAfter(line, TOOL_RESULT_MARKER)) if (watched.has(id)) return true;
  return false;
}

function taskToolIds(entry: ClaudeHistoryEntry): string[] {
  const content = entry.message?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    block?.type === "tool_use" && TASK_TOOL.test(String(block.name)) && typeof block.id === "string"
      ? [block.id]
      : [],
  );
}

/** What can be told about a line without parsing it. */
function classifyLine(line: Buffer, watched: ReadonlySet<string>) {
  // Results make up most of a transcript, screenshots above all, so they are ruled out first.
  const isResult = line.includes(USER_MARKER) && line.includes(TOOL_RESULT_MARKER);
  const isWatched = isResult && answersWatchedCall(line, watched);
  const isSidechain = line.subarray(0, HEAD_BYTES).includes(SIDECHAIN_MARKER);
  if (isResult && !isWatched && !isSidechain) return null;
  const mayBeReply = !isResult && line.includes(ASSISTANT_MARKER);
  const isDeclaration = mayBeReply && DECLARATION_MARKERS.some((marker) => line.includes(marker));
  const mustParse =
    isWatched ||
    isSidechain ||
    isDeclaration ||
    [USER_MARKER, QUEUED_MARKER, NOTIFICATION_MARKER, SYSTEM_NOTIFICATION_MARKER].some((marker) =>
      line.includes(marker),
    );
  return { isWatched, isDeclaration, mayBeReply, mustParse };
}

class TranscriptFactsScan {
  private readonly facts: ClaudeTranscriptFacts = {
    parent: new ClaudeParentFactsCollector(),
    workflows: new ClaudeWorkflowLinkCollector(),
    taskRecords: [],
    notifications: [],
    promptRecords: [],
    foreignToolUseIds: new Set(),
    anchors: [],
    inlineEntriesByAgentId: new Map(),
  };
  /** Calls whose results matter. */
  private readonly watched = new Set<string>();
  private readonly taskCalls = new Set<string>();
  private readonly anchoredPromptIds = new Set<string>();
  /** Dropped with the scan: a long conversation makes thousands of calls. */
  private readonly calledIds = new Set<string>();
  /** A prompt sent while Claude worked is recorded when queued and again when read. */
  private readonly queuedPrompts = new Map<ClaudeRecordSpan, unknown>();
  private readonly promptIds = new Set<unknown>();
  /** Only the last reply before a prompt becomes an anchor, so the others are never parsed. */
  private lastReply: { line: Buffer } | { uuid: string } | null = null;

  constructor(private readonly isPrompt: ClaudeSessionHistoryOptions["isPrompt"]) {}

  read({ start, end }: ClaudeRecordSpan, line: Buffer): void {
    if (isSkippedRecord(line)) return;
    const kind = classifyLine(line, this.watched);
    if (!kind) return;
    if (kind.mayBeReply && line.includes(TOOL_USE_MARKER)) {
      for (const id of valuesAfter(line, ID_MARKER)) this.calledIds.add(id);
    }
    if (!kind.mustParse) {
      // Copied, so that one reply does not keep the whole chunk it was read with.
      if (kind.mayBeReply) this.lastReply = { line: Buffer.from(line) };
      return;
    }
    const entry = parseHistoryLine(line);
    if (!entry) return;
    if (entry.isSidechain) {
      this.keepInlineEntry(entry);
      return;
    }

    this.facts.parent.observe(entry);
    this.facts.workflows.observe(entry);
    if (kind.isDeclaration) for (const id of toolUseIds(entry)) this.watched.add(id);
    const taskIds = taskToolIds(entry);
    for (const id of taskIds) this.taskCalls.add(id);
    const answersTask = kind.isWatched && [...this.taskCalls].some((id) => line.includes(id));
    if (taskIds.length > 0 || answersTask) this.facts.taskRecords.push({ start, entry });
    const toolUseId = readTaskNotificationToolUseIdFromHistoryRecord(entry);
    if (toolUseId) this.facts.notifications.push({ start, toolUseId });
    this.trackAnchor(entry, toolUseId);
    if (entry.type === "user") this.keepPromptRecord({ start, end }, entry);
  }

  finish(): ClaudeTranscriptFacts {
    this.anchorLastReply();
    for (const { toolUseId } of this.facts.notifications) {
      if (!this.calledIds.has(toolUseId)) this.facts.foreignToolUseIds.add(toolUseId);
    }
    this.facts.promptRecords = this.facts.promptRecords.filter(
      (record) => !this.promptIds.has(this.queuedPrompts.get(record)),
    );
    return this.facts;
  }

  private keepPromptRecord(record: ClaudeRecordSpan, entry: ClaudeHistoryEntry): void {
    if (entry.isQueuedPrompt) this.queuedPrompts.set(record, entry.uuid);
    else if (entry.uuid !== undefined) this.promptIds.add(entry.uuid);
    this.facts.promptRecords.push(record);
  }

  private keepInlineEntry(entry: ClaudeHistoryEntry): void {
    if (!isClaudeSidechainEntry(entry)) return;
    // Replay only asks whether the result is there; its body repeats the tool_result block.
    const kept = entry.toolUseResult ? { ...entry, toolUseResult: true } : entry;
    const entries = this.facts.inlineEntriesByAgentId.get(entry.agentId);
    if (entries) entries.push(kept);
    else this.facts.inlineEntriesByAgentId.set(entry.agentId, [kept]);
  }

  private trackAnchor(entry: ClaudeHistoryEntry, notifiedToolUseId: string | null): void {
    if (typeof entry.uuid !== "string" || !entry.uuid) return;
    if (entry.type === "assistant") {
      this.lastReply = { uuid: entry.uuid };
      return;
    }
    if (!this.isPrompt(entry) || this.anchoredPromptIds.has(entry.uuid)) return;
    this.anchoredPromptIds.add(entry.uuid);
    this.anchorLastReply();
    this.lastReply = null;
    this.facts.anchors.push({
      userMessageId: entry.uuid,
      assistantMessageId: null,
      ...(notifiedToolUseId ? { notifiedToolUseId } : {}),
    });
  }

  private anchorLastReply(): void {
    const anchor = this.facts.anchors.at(-1);
    if (!anchor || !this.lastReply) return;
    const uuid =
      "uuid" in this.lastReply ? this.lastReply.uuid : parseHistoryLine(this.lastReply.line)?.uuid;
    if (typeof uuid === "string" && uuid) anchor.assistantMessageId = uuid;
  }
}

async function scanTranscriptFacts(
  transcriptPath: string,
  size: number,
  isPrompt: ClaudeSessionHistoryOptions["isPrompt"],
): Promise<ClaudeTranscriptFacts> {
  const scan = new TranscriptFactsScan(isPrompt);
  for await (const { start, line } of readTranscriptLines(transcriptPath, { end: size })) {
    scan.read({ start, end: Math.min(start + line.length + 1, size) }, line);
  }
  return scan.finish();
}

type SubagentConversation =
  | { kind: "transcript"; transcriptPath: string; size: number }
  | { kind: "merged"; agentId: string }
  | { kind: "workflow"; runId: string };

interface ClaudeSidechains {
  files: ClaudeSidechainFiles;
  events: ProviderSubagentInputEvent[];
  conversations: Map<string, SubagentConversation>;
}

/**
 * Finds which subagent made a call. Subagent transcripts can add up to far more than the parent's,
 * so they are searched one at a time, starting with the ones written around the time in question.
 */
class ToolOwnerSearch {
  private readonly owners = new Map<string, string>();
  private readonly transcripts: Array<{ subagentId: string; path: string; writtenAt: number }> = [];
  private searching: Promise<void> = Promise.resolve();

  constructor(private readonly wanted: ReadonlySet<string>) {}

  async addTranscript(subagentId: string, path: string): Promise<void> {
    this.transcripts.push({ subagentId, path, writtenAt: (await fs.promises.stat(path)).mtimeMs });
  }

  claim(subagentId: string, entry: ClaudeHistoryEntry): void {
    for (const id of toolUseIds(entry)) {
      if (this.wanted.has(id) && !this.owners.has(id)) this.owners.set(id, subagentId);
    }
  }

  async find(toolUseId: string, around: number): Promise<string | null> {
    const search = this.searching.then(() => this.searchUntilFound(toolUseId, around));
    this.searching = search.catch(() => undefined);
    await search;
    return this.owners.get(toolUseId) ?? null;
  }

  private async searchUntilFound(toolUseId: string, around: number): Promise<void> {
    if (!Number.isNaN(around)) {
      const distance = ({ writtenAt }: { writtenAt: number }) => Math.abs(writtenAt - around);
      this.transcripts.sort((left, right) => distance(right) - distance(left));
    }
    while (!this.owners.has(toolUseId)) {
      const next = this.transcripts.pop();
      if (!next) return;
      for await (const { line } of readTranscriptLines(next.path)) {
        if (!line.includes(TOOL_USE_MARKER)) continue;
        for (const id of valuesAfter(line, ID_MARKER)) {
          if (!this.wanted.has(id)) continue;
          const entry = parseHistoryLine(line);
          if (entry) this.claim(next.subagentId, entry);
          break;
        }
      }
    }
  }
}

/** Shares one read between everybody who asks. One that failed is tried again by the next. */
function readOnce<T>(read: () => Promise<T>): () => Promise<T> {
  let shared: Promise<T> | null = null;
  return () => {
    shared ??= read().catch((error: unknown) => {
      shared = null;
      throw error;
    });
    return shared;
  };
}

/**
 * A saved Claude session, read as it is looked at. Opening it reads the end of the parent
 * transcript; everything else is read when something asks for it.
 */
export class ClaudeSessionHistory<ToolCall = unknown> implements AgentHistory {
  readonly conversation: AgentHistorySource;
  private readonly facts: () => Promise<ClaudeTranscriptFacts>;
  private readonly sidechains = readOnce(() => this.readSidechains());
  private readonly toolOwnerSearch = readOnce(() => this.startToolOwnerSearch());

  constructor(private readonly options: ClaudeSessionHistoryOptions<ToolCall>) {
    const { transcriptPath, size, isPrompt } = options;
    this.facts = readOnce(() => scanTranscriptFacts(transcriptPath, size, isPrompt));
    this.conversation = new ClaudeTranscriptHistory({
      transcriptPath: options.transcriptPath,
      size: options.size,
      mapRecords: (records) => this.mapConversation(records),
      findPromptRecords: async () => (await this.facts()).promptRecords,
    });
  }

  /** The prompts in order, each with the last reply before the next one. */
  async rewindAnchors(): Promise<ClaudeRewindTurnAnchor[]> {
    const anchors: ClaudeRewindTurnAnchor[] = [];
    for (const anchor of (await this.facts()).anchors) {
      const { notifiedToolUseId: notified, userMessageId, assistantMessageId } = anchor;
      const previous = anchors.at(-1);
      if (notified && (await this.belongsToSubagent(notified))) {
        // Not a prompt in this conversation, so what follows still answers the one before.
        if (previous && assistantMessageId) previous.assistantMessageId = assistantMessageId;
        continue;
      }
      anchors.push({ userMessageId, assistantMessageId });
    }
    return anchors;
  }

  /** The task list as it stood at the end of the saved conversation. */
  async replayTasks(tasks: ClaudeTaskState): Promise<void> {
    await this.replayTasksBefore(tasks, this.options.size);
  }

  async listSubagents(): Promise<ProviderSubagentInputEvent[]> {
    return (await this.sidechains()).events;
  }

  async subagentConversation(subagentId: string): Promise<AgentHistorySource | null> {
    const { files, conversations } = await this.sidechains();
    const conversation = conversations.get(subagentId);
    if (!conversation) return null;
    if (conversation.kind === "workflow") {
      return this.workflowConversation(files, subagentId, conversation.runId);
    }
    const trailingEntries = await this.notificationsFor(subagentId);
    if (conversation.kind === "merged") {
      return this.mergedConversation(files, conversation.agentId, trailingEntries);
    }
    const { transcriptPath, size } = conversation;
    return new ClaudeTranscriptHistory({
      transcriptPath,
      size,
      trailingEntries,
      mapRecords: async (records) => {
        const { convert } = this.options.createConverter();
        return records.map(({ entry }) =>
          isClaudeSidechainEntry(entry) || trailingEntries.includes(entry) ? convert(entry) : [],
        );
      },
    });
  }

  private async mapConversation(
    records: readonly ClaudeTranscriptRecord[],
  ): Promise<AgentTimelineItem[][]> {
    const { convert, openToolCalls } = this.options.createConverter();
    const calls = new ClaudeParentFactsCollector();
    const userRecordIds = new Set<unknown>();
    for (const { entry } of records) {
      if (entry.isSidechain) continue;
      calls.observe(entry);
      if (entry.type === "user" && !entry.isQueuedPrompt) userRecordIds.add(entry.uuid);
    }
    const tasks = await this.tasksFor(records);

    let openAtLastPrompt: ReadonlySet<string> = new Set();
    const mapped: AgentTimelineItem[][] = [];
    for (const { entry } of records) {
      if (!entry.isSidechain && !entry.isQueuedPrompt && this.options.isPrompt(entry)) {
        openAtLastPrompt = new Set(openToolCalls.keys());
      }
      if (entry.isSidechain) {
        mapped.push([]);
        continue;
      }
      if (entry.isQueuedPrompt) {
        if (userRecordIds.has(entry.uuid)) {
          mapped.push([]);
          continue;
        }
        userRecordIds.add(entry.uuid);
      }
      const notifiedToolId = readTaskNotificationToolUseIdFromHistoryRecord(entry);
      if (notifiedToolId && (await this.belongsToSubagent(notifiedToolId, entry.timestamp))) {
        mapped.push([]);
        continue;
      }
      const taskSnapshot = tasks?.observe(entry);
      mapped.push([
        ...(taskSnapshot ? [taskSnapshot] : []),
        ...convert(entry).map((item) => this.options.labelSubagentCard(item, calls.toolCalls)),
      ]);
    }
    const reachesEnd = records.at(-1)?.end === this.options.size;
    if (reachesEnd) this.options.onEndConverted(openToolCalls);
    // The conversation went on without a result for these, so none is coming.
    const isAbandoned = (id: string) =>
      openToolCalls.has(id) && (!reachesEnd || openAtLastPrompt.has(id));
    return mapped.map((items) => items.map((item) => cancelAbandoned(item, isAbandoned)));
  }

  private async tasksFor(
    records: readonly ClaudeTranscriptRecord[],
  ): Promise<ClaudeTaskState | null> {
    const first = records.find(({ entry }) => taskToolIds(entry).length > 0);
    if (!first) return null;
    const tasks = new ClaudeTaskState();
    await this.replayTasksBefore(tasks, first.start);
    return tasks;
  }

  private async replayTasksBefore(tasks: ClaudeTaskState, end: number): Promise<void> {
    for (const { start, entry } of (await this.facts()).taskRecords) {
      if (start >= end) break;
      tasks.observe(entry);
    }
  }

  /**
   * A notification about a subagent, or about something a subagent started, is not shown in the
   * parent. One about the parent's own background command is.
   */
  private async belongsToSubagent(toolUseId: string, notifiedAt?: unknown): Promise<boolean> {
    const { conversations } = await this.sidechains();
    if (conversations.has(toolUseId)) return true;
    const { foreignToolUseIds } = await this.facts();
    return (
      foreignToolUseIds.has(toolUseId) &&
      (await this.toolOwner(toolUseId, Date.parse(String(notifiedAt)))) !== null
    );
  }

  /** Notifications in the parent transcript about calls that this subagent made. */
  private async notificationsFor(subagentId: string): Promise<ClaudeHistoryEntry[]> {
    const { conversations } = await this.sidechains();
    const { notifications, foreignToolUseIds } = await this.facts();
    if (foreignToolUseIds.size === 0) return [];
    const entries: ClaudeHistoryEntry[] = [];
    for (const { start, toolUseId } of notifications) {
      if (conversations.has(toolUseId) || (await this.toolOwner(toolUseId)) !== subagentId) {
        continue;
      }
      for await (const { line } of readTranscriptLines(this.options.transcriptPath, { start })) {
        const entry = parseHistoryLine(line);
        if (entry) entries.push(entry);
        break;
      }
    }
    return entries;
  }

  private async readSidechains(): Promise<ClaudeSidechains> {
    const { transcriptPath, isPrompt } = this.options;
    const facts = await this.facts();
    const files = await findClaudeSidechainFiles(transcriptPath);
    // Only a subagent's own subagents need the calls it made.
    const isNested = [...files.metaByAgentId.values()].some(
      ({ spawnDepth, toolUseId }) =>
        (spawnDepth ?? 1) > 1 || (toolUseId && !facts.parent.toolCalls.has(toolUseId)),
    );
    const agentIds = new Set([
      ...facts.inlineEntriesByAgentId.keys(),
      ...files.transcriptPathsByAgentId.keys(),
    ]);
    const conversations = new Map<string, SubagentConversation>();
    // Measured now: a subagent that is resumed later writes to the same file.
    const sizes = new Map<string, number>();
    for (const path of [...files.transcriptPathsByAgentId.values()].flat()) {
      sizes.set(path, (await fs.promises.stat(path)).size);
    }
    const subagents = [...agentIds].map((agentId): ClaudeReplaySubagentInput => {
      const parentFacts = new ClaudeParentFactsCollector();
      const inline = facts.inlineEntriesByAgentId.get(agentId) ?? [];
      const paths = files.transcriptPathsByAgentId.get(agentId) ?? [];
      return {
        agentId,
        meta: files.metaByAgentId.get(agentId) ?? null,
        entries: readSubagentOutline({ inline, paths, isNested, parentFacts, isPrompt }),
        parentFacts,
        onAdmitted: (id) => {
          const [only, ...others] = paths;
          conversations.set(
            id,
            only && others.length === 0 && inline.length === 0
              ? { kind: "transcript", transcriptPath: only, size: sizes.get(only) ?? 0 }
              : { kind: "merged", agentId },
          );
        },
      };
    });
    const { observations } = await observeReplaySubagents({
      subagents,
      parent: facts.parent,
      convertEntry: () => [],
    });
    const workflows = await observeReplayWorkflows({
      workflows: files.workflows,
      links: facts.workflows,
    });
    for (const { runId } of files.workflows) {
      const id = facts.workflows.toolCallIdByRunId.get(runId);
      if (id) conversations.set(id, { kind: "workflow", runId });
    }
    const events = foldSubagentObservations(
      [...observations, ...workflows].filter((observation) => observation.kind !== "timeline"),
    );
    return { files, events, conversations };
  }

  /** The subagent that made a call the parent was notified about but did not make. */
  private async toolOwner(toolUseId: string, notifiedAt = Number.NaN): Promise<string | null> {
    return (await this.toolOwnerSearch()).find(toolUseId, notifiedAt);
  }

  private async startToolOwnerSearch(): Promise<ToolOwnerSearch> {
    const { foreignToolUseIds, inlineEntriesByAgentId } = await this.facts();
    const { files, conversations } = await this.sidechains();
    const search = new ToolOwnerSearch(foreignToolUseIds);
    for (const [subagentId, conversation] of conversations) {
      if (conversation.kind === "transcript") {
        await search.addTranscript(subagentId, conversation.transcriptPath);
      } else if (conversation.kind === "merged") {
        for (const entry of inlineEntriesByAgentId.get(conversation.agentId) ?? []) {
          search.claim(subagentId, entry);
        }
        for (const path of files.transcriptPathsByAgentId.get(conversation.agentId) ?? []) {
          await search.addTranscript(subagentId, path);
        }
      }
    }
    return search;
  }

  private async mergedConversation(
    files: ClaudeSidechainFiles,
    agentId: string,
    trailing: readonly ClaudeHistoryEntry[],
  ): Promise<AgentHistorySource> {
    const paths = files.transcriptPathsByAgentId.get(agentId) ?? [];
    const inline = (await this.facts()).inlineEntriesByAgentId.get(agentId) ?? [];
    return createWholeHistorySource({
      endSeq: this.options.size + (await totalSize(paths)),
      load: async () => {
        const { convert } = this.options.createConverter();
        const rows: Array<{ item: AgentTimelineItem; timestamp?: string }> = [];
        const add = (entry: ClaudeHistoryEntry) => {
          for (const item of convert(entry)) rows.push({ item, ...timestampOf(entry) });
        };
        inline.forEach(add);
        for (const transcriptPath of paths) {
          for await (const entry of readClaudeHistoryEntries(transcriptPath)) {
            if (isClaudeSidechainEntry(entry)) add(entry);
          }
        }
        trailing.forEach(add);
        return rows;
      },
    });
  }

  /** A run's agents each have a transcript, interleaved by time, so a run is read whole. */
  private async workflowConversation(
    files: ClaudeSidechainFiles,
    subagentId: string,
    runId: string,
  ): Promise<AgentHistorySource> {
    const { isToolResult, createConverter } = this.options;
    const paths = files.workflowTranscriptPathsByRunId.get(runId) ?? [];
    const { workflows: links } = await this.facts();
    return createWholeHistorySource({
      endSeq: this.options.size + (await totalSize(paths)),
      load: async () => {
        const observations = await observeReplayWorkflows({
          workflows: files.workflows.filter((run) => run.runId === runId),
          links,
          readEntries: async function* () {
            for (const transcriptPath of paths) {
              for await (const entry of readClaudeHistoryEntries(transcriptPath)) {
                // An agent's prompt is the workflow script's, not something the user wrote.
                if (entry.type !== "user" || isToolResult(entry)) yield entry;
              }
            }
          },
          convertEntry: createConverter().convert,
        });
        return observations.flatMap((observation) =>
          observation.kind === "timeline" && observation.id === subagentId
            ? [{ item: observation.item, timestamp: observation.timestamp }]
            : [],
        );
      },
    });
  }
}

function cancelAbandoned(
  item: AgentTimelineItem,
  isAbandoned: (toolCallId: string) => boolean,
): AgentTimelineItem {
  return item.type === "tool_call" && item.status === "running" && isAbandoned(item.callId)
    ? { ...item, status: "canceled", error: null }
    : item;
}

function timestampOf(entry: ClaudeHistoryEntry): { timestamp?: string } {
  return typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {};
}

async function totalSize(paths: readonly string[]): Promise<number> {
  const stats = await Promise.all(paths.map((file) => fs.promises.stat(file)));
  return stats.reduce((sum, { size }) => sum + size, 0);
}

/**
 * The records that say how a subagent started and ended. Its descriptor needs no more, unless it
 * started subagents itself; then the calls it made admit them.
 */
async function* readSubagentOutline(input: {
  inline: readonly ClaudeHistoryEntry[];
  paths: readonly string[];
  isNested: boolean;
  parentFacts: ClaudeParentFactsCollector;
  isPrompt: ClaudeSessionHistoryOptions["isPrompt"];
}): AsyncGenerator<ClaudeHistoryEntry> {
  for (const entry of input.inline) {
    input.parentFacts.observe(entry);
    yield entry;
  }
  for (const transcriptPath of input.paths) {
    for await (const entry of readClaudeHistoryEntries(transcriptPath)) {
      if (!isClaudeSidechainEntry(entry)) continue;
      yield entry;
      break;
    }
    if (input.isNested) await collectSubagentCalls(transcriptPath, input.parentFacts);
    yield* await readTranscriptEnding(transcriptPath);
  }
}

async function collectSubagentCalls(
  transcriptPath: string,
  facts: ClaudeParentFactsCollector,
): Promise<void> {
  const watched = new Set<string>();
  for await (const { line } of readTranscriptLines(transcriptPath)) {
    const isDeclaration = DECLARATION_MARKERS.some((marker) => line.includes(marker));
    if (!isDeclaration && !answersWatchedCall(line, watched)) continue;
    const entry = parseHistoryLine(line);
    if (!entry || !isClaudeSidechainEntry(entry)) continue;
    facts.observe(entry);
    for (const id of facts.toolCalls.keys()) watched.add(id);
  }
}

/** The last records, back to a reply that carries the model, effort and usage. */
async function readTranscriptEnding(transcriptPath: string): Promise<ClaudeHistoryEntry[]> {
  const { size } = await fs.promises.stat(transcriptPath);
  for (let bytes = 256 * 1024; ; bytes *= 4) {
    const start = Math.max(0, size - bytes);
    const entries: ClaudeHistoryEntry[] = [];
    let isPartial = start > 0;
    for await (const { line } of readTranscriptLines(transcriptPath, { start, end: size })) {
      const entry = isPartial ? null : parseHistoryLine(line);
      isPartial = false;
      if (entry && isClaudeSidechainEntry(entry)) entries.push(entry);
    }
    const isComplete = entries.some(
      (entry) =>
        entry.type === "assistant" &&
        entry.message?.usage !== undefined &&
        entry.message.model !== "<synthetic>" &&
        typeof entry.effort === "string",
    );
    if (start === 0 || isComplete) return entries;
  }
}
