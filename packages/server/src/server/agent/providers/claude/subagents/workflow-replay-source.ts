import { z } from "zod";

import type { AgentTimelineItem } from "../../../agent-sdk-types.js";
import { normalizeProviderReplayTimestamp } from "../../../provider-history-timestamps.js";
import type { ProviderSubagentStatus } from "../../../provider-subagents/store.js";
import type { SubagentObservation } from "./observation.js";
import { buildClaudeSubagentSubtitle } from "./presentation.js";
import type { ClaudeReplayEntry } from "./replay-source.js";
import { formatClaudeWorkflowResult } from "./workflow-output.js";

const ClaudeWorkflowRunSchema = z.object({
  runId: z.string(),
  timestamp: z.string().optional().catch(undefined),
  summary: z.string().optional().catch(undefined),
  workflowName: z.string().optional().catch(undefined),
  status: z.string().optional().catch(undefined),
  startTime: z.number().optional().catch(undefined),
  defaultModel: z.string().optional().catch(undefined),
  totalTokens: z.number().optional().catch(undefined),
  result: z.unknown().optional(),
});

export type ClaudeWorkflowRun = z.infer<typeof ClaudeWorkflowRunSchema>;

export interface ClaudeWorkflowParentEntry {
  message?: { content?: unknown };
}

export function parseClaudeWorkflowRun(contents: string): ClaudeWorkflowRun | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return null;
  }
  const result = ClaudeWorkflowRunSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

/**
 * Rebuild workflow rows from Claude's persisted run summaries.
 *
 * The parent tool result links a Workflow tool-use id to a run id. The run summary owns the
 * terminal outcome and presentation facts. A nonterminal summary cannot still be live after the
 * provider runtime was recreated, so replay terminalizes it as failed instead of resurrecting a
 * row that can never receive another update.
 */
export async function observeReplayWorkflows(input: {
  workflows: readonly ClaudeWorkflowRun[];
  links: ClaudeWorkflowLinkCollector;
  /** Read once per run, and only for a run the parent declared. */
  readEntries?: (runId: string) => Iterable<ClaudeReplayEntry> | AsyncIterable<ClaudeReplayEntry>;
  convertEntry?: (entry: ClaudeReplayEntry) => AgentTimelineItem[];
}): Promise<SubagentObservation[]> {
  const observations: SubagentObservation[] = [];

  for (const workflow of input.workflows) {
    const id = input.links.toolCallIdByRunId.get(workflow.runId);
    if (!id) continue;
    const description = readString(workflow.summary) ?? readString(workflow.workflowName);
    const startedAt = normalizeEpochTimestamp(workflow.startTime);
    const finishedAt = normalizeIsoTimestamp(workflow.timestamp);

    observations.push({
      kind: "declared",
      id,
      toolCallId: id,
      title: "Workflow",
      ...(description ? { description } : {}),
      ...(startedAt ? { timestamp: startedAt } : {}),
    });
    if (description) {
      observations.push({
        kind: "timeline",
        id,
        item: { type: "user_message", text: description },
        ...(startedAt ? { timestamp: startedAt } : {}),
      });
    }

    const timeline = await observeWorkflowTimeline({
      id,
      result: workflow.result,
      entries: input.readEntries?.(workflow.runId) ?? [],
      convertEntry: input.convertEntry,
      finishedAt,
    });
    for (const observation of timeline) observations.push(observation);

    const subtitle = buildClaudeSubagentSubtitle({
      title: "Workflow",
      ...(readString(workflow.defaultModel) ? { model: workflow.defaultModel } : {}),
      ...(typeof workflow.totalTokens === "number"
        ? { usage: { totalTokens: workflow.totalTokens } }
        : {}),
    });
    if (subtitle) {
      observations.push({
        kind: "subtitle",
        id,
        subtitle,
        ...(finishedAt ? { timestamp: finishedAt } : {}),
      });
    }
    observations.push({
      kind: "status",
      id,
      status: replayWorkflowStatus(workflow.status),
      ...(finishedAt ? { timestamp: finishedAt } : {}),
    });
  }

  return observations;
}

async function observeWorkflowTimeline(input: {
  id: string;
  result: unknown;
  entries: Iterable<ClaudeReplayEntry> | AsyncIterable<ClaudeReplayEntry>;
  convertEntry?: (entry: ClaudeReplayEntry) => AgentTimelineItem[];
  finishedAt?: string;
}): Promise<SubagentObservation[]> {
  const observations: SubagentObservation[] = [];
  const replayedAssistantText = new Set<string>();
  // A run's agents each have their own transcript. Convert as they are read and interleave the
  // results by time afterwards, so no transcript has to be held for the sort.
  const converted: Array<{ timestamp?: string; items: AgentTimelineItem[] }> = [];
  for await (const entry of input.entries) {
    const items = input.convertEntry?.(entry) ?? [];
    const timestamp = normalizeProviderReplayTimestamp(entry.timestamp) ?? undefined;
    if (items.length > 0) converted.push({ timestamp, items });
  }

  for (const { timestamp, items } of converted.sort(compareReplayTimestamps)) {
    for (const item of items) {
      if (item.type === "assistant_message") replayedAssistantText.add(item.text.trim());
      observations.push({
        kind: "timeline",
        id: input.id,
        item,
        ...(timestamp ? { timestamp } : {}),
      });
    }
  }

  const resultText = formatClaudeWorkflowResult(input.result);
  if (!resultText || replayedAssistantText.has(resultText.trim())) return observations;
  observations.push({
    kind: "timeline",
    id: input.id,
    item: { type: "assistant_message", text: resultText },
    ...(input.finishedAt ? { timestamp: input.finishedAt } : {}),
  });
  return observations;
}

function compareReplayTimestamps(a: { timestamp?: string }, b: { timestamp?: string }): number {
  if (!a.timestamp && !b.timestamp) return 0;
  if (!a.timestamp) return 1;
  if (!b.timestamp) return -1;
  return Date.parse(a.timestamp) - Date.parse(b.timestamp);
}

/** Links each run id to the parent's Workflow call, one parent entry at a time. */
export class ClaudeWorkflowLinkCollector {
  readonly toolCallIdByRunId = new Map<string, string>();
  private readonly workflowToolCallIds = new Set<string>();

  observe(entry: ClaudeWorkflowParentEntry): void {
    const content = entry.message?.content;
    if (!Array.isArray(content)) return;
    for (const value of content) {
      const block = toRecord(value);
      if (block?.type === "tool_use" && block.name === "Workflow") {
        const id = readString(block.id);
        if (id) this.workflowToolCallIds.add(id);
      }
      if (block?.type !== "tool_result") continue;
      const toolCallId = readString(block.tool_use_id);
      if (!toolCallId || !this.workflowToolCallIds.has(toolCallId)) continue;
      const runId = readRunId(block.content);
      if (runId) this.toolCallIdByRunId.set(runId, toolCallId);
    }
  }
}

function readRunId(content: unknown): string | undefined {
  const text = readResultText(content);
  if (!text) return undefined;
  return /(?:^|\n)Run ID:\s*(wf_[A-Za-z0-9-]+)/u.exec(text)?.[1];
}

function readResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;

  const text = content
    .map((value) => {
      const block = toRecord(value);
      return block?.type === "text" && typeof block.text === "string" ? block.text : undefined;
    })
    .filter((value): value is string => value !== undefined)
    .join("\n");
  return text || undefined;
}

function replayWorkflowStatus(status: string | undefined): ProviderSubagentStatus {
  switch (status?.trim().toLowerCase()) {
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "canceled":
    case "cancelled":
    case "killed":
    case "stopped":
      return "canceled";
    default:
      return "failed";
  }
}

function normalizeEpochTimestamp(value: number | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function normalizeIsoTimestamp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
