import { mapOpencodeToolCall } from "../tool-call-mapper.js";
import type { SessionMessageAssistantTool } from "@opencode/client";
import { STRUCTURED_OUTPUT_TOOL } from "./structured-output.js";
import type { SessionMessageInfo } from "@opencode/client";
import type { AgentStreamEvent, AgentTimelineItem } from "../../../agent-sdk-types.js";

function textPartKey(messageID: string, part: "text" | "reasoning", ordinal: number): string {
  return `${messageID}:${part}:${ordinal}`;
}

// Text and reasoning each number parts from zero, independent of snapshot position.
export class V2Timeline {
  private readonly content = new Map<string, string>();
  private readonly streams = new Map<string, string>();
  /** Messages that no longer change, each with the state of its turn after it. */
  private readonly settled = new Map<string, TimelineState>();
  /** Messages from before this belong to the saved history and are never emitted. */
  private startsAt = 0;
  private current = newTurnState(false);

  /** What the latest turn submitted as its structured output. */
  get submittedOutput(): unknown {
    return this.current.submitted;
  }

  isSettled(message: SessionMessageInfo): boolean {
    return this.settled.has(message.id) || message.time.created < this.startsAt;
  }

  /** Starts from a conversation's last messages, which its saved history already shows. */
  startAfter(messages: SessionMessageInfo[]) {
    this.startsAt = messages[0]?.time.created ?? 0;
    this.messages(messages);
  }

  resetStreams() {
    this.streams.clear();
  }

  startPart(part: TextPartIdentity) {
    this.streams.set(textPartKey(part.assistantMessageID, part.type, part.ordinal), "");
  }

  constructor(private readonly includeClientMessageId = true) {}

  delta(event: TextPartDelta): AgentStreamEvent | null {
    const key = textPartKey(event.assistantMessageID, event.type, event.ordinal);
    const streamed = this.streams.get(key);
    // Deltas are ephemeral and have no offset. After reconnect, only stream
    // parts whose start we observed; snapshots recover any interrupted part.
    if (streamed === undefined || event.delta.length === 0) return null;
    const text = streamed + event.delta;
    this.streams.set(key, text);
    const emitted = this.content.get(key) ?? "";
    if (text.length <= emitted.length) return null;
    if (!text.startsWith(emitted))
      throw new Error("OpenCode changed previously emitted message content");
    this.content.set(key, text);
    const suffix = text.slice(emitted.length);
    const item: AgentTimelineItem =
      event.type === "text"
        ? { type: "assistant_message", text: suffix, messageId: event.assistantMessageID }
        : { type: "reasoning", text: suffix };
    return { type: "timeline", provider: "opencode", item, timestamp: new Date().toISOString() };
  }

  /** `after` is the settled message these follow, when they don't start the conversation. */
  messages(messages: SessionMessageInfo[], after: string | null = null): AgentStreamEvent[] {
    const events: AgentStreamEvent[] = [];
    const before = after === null ? undefined : this.settled.get(after);
    const state = before ? { ...before } : newTurnState(false);
    let unsettled: string[] = [];
    for (const message of messages) {
      const timestamp = new Date(message.time.created).toISOString();
      const push = (item: AgentTimelineItem) =>
        events.push({ type: "timeline", provider: "opencode", item, timestamp });
      if (message.type === "user") this.userMessage(message, state, push);
      else if (message.type === "assistant") this.assistantMessage(message, state, push);
      else if (message.type === "compaction") this.compactionMessage(message, push);
      unsettled.push(message.id);
      // An execution can still change any of its messages until it ends. Before that, a message
      // counts as settled only when everything before it is, because refreshes stop there.
      if (message.type === "idle" || (unsettled.length === 1 && isFinished(message))) {
        for (const id of unsettled) this.settled.set(id, { ...state });
        unsettled = [];
      }
    }
    this.current = state;
    return events;
  }

  private userMessage(
    message: Extract<SessionMessageInfo, { type: "user" }>,
    state: TimelineState,
    push: (item: AgentTimelineItem) => void,
  ) {
    Object.assign(state, newTurnState(message.metadata?.paseoOutputSchema !== undefined));
    if (this.content.has(message.id)) return;
    this.content.set(message.id, message.text);
    const clientMessageId = message.metadata?.paseoClientMessageId;
    push({
      type: "user_message",
      text: message.text,
      messageId: message.id,
      ...(this.includeClientMessageId && typeof clientMessageId === "string"
        ? { clientMessageId }
        : {}),
    });
  }

  private assistantMessage(
    message: Extract<SessionMessageInfo, { type: "assistant" }>,
    state: TimelineState,
    push: (item: AgentTimelineItem) => void,
  ) {
    // Snapshot parts are indexed by position in `message.content`, but deltas
    // number text and reasoning separately. Track a per-type ordinal so both
    // paths address the same cursor entry.
    let textOrdinal = 0;
    let reasoningOrdinal = 0;
    message.content.forEach((part, partIndex) => {
      if (part.type === "tool" && part.name === STRUCTURED_OUTPUT_TOOL) {
        this.structuredOutputPart(message.id, partIndex, part, state, push);
      } else if (part.type === "text" || part.type === "reasoning") {
        const ordinal = part.type === "text" ? textOrdinal++ : reasoningOrdinal++;
        this.textPart(message.id, part, ordinal, state, push);
      } else {
        this.toolPart(message.id, partIndex, part, push);
      }
    });
  }

  private structuredOutputPart(
    messageID: string,
    partIndex: number,
    part: Extract<
      Extract<SessionMessageInfo, { type: "assistant" }>["content"][number],
      { type: "tool" }
    >,
    state: TimelineState,
    push: (item: AgentTimelineItem) => void,
  ) {
    if (state.submitted !== undefined || part.state.status !== "completed") return;
    const value = part.state.metadata?.paseoStructuredOutput;
    if (value === undefined) return;
    state.submitted = value;
    if (!state.structured) return;
    const key = `${messageID}:${partIndex}`;
    const text = JSON.stringify(value);
    if (this.content.get(key) === text) return;
    this.content.set(key, text);
    push({ type: "assistant_message", text, messageId: messageID });
  }

  private textPart(
    messageID: string,
    part: Extract<
      Extract<SessionMessageInfo, { type: "assistant" }>["content"][number],
      { type: "text" } | { type: "reasoning" }
    >,
    ordinal: number,
    state: TimelineState,
    push: (item: AgentTimelineItem) => void,
  ) {
    if (state.structured && part.type === "text") return;
    const key = textPartKey(messageID, part.type, ordinal);
    const previous = this.content.get(key) ?? "";
    // Upstream snapshots may briefly lag the volatile delta stream.
    if (part.text.length <= previous.length) return;
    if (!part.text.startsWith(previous))
      throw new Error("OpenCode changed previously emitted message content");
    this.content.set(key, part.text);
    const suffix = part.text.slice(previous.length);
    if (part.type === "text")
      push({ type: "assistant_message", text: suffix, messageId: messageID });
    else push({ type: "reasoning", text: suffix });
  }

  private toolPart(
    messageID: string,
    partIndex: number,
    part: Extract<
      Extract<SessionMessageInfo, { type: "assistant" }>["content"][number],
      { type: "tool" }
    >,
    push: (item: AgentTimelineItem) => void,
  ) {
    const key = `${messageID}:${partIndex}`;
    const serialized = JSON.stringify(part);
    if (serialized === this.content.get(key)) return;
    this.content.set(key, serialized);
    const item = toolFromV2(part);
    if (item) push(item);
  }

  private compactionMessage(
    message: Extract<SessionMessageInfo, { type: "compaction" }>,
    push: (item: AgentTimelineItem) => void,
  ) {
    const status = message.status === "running" ? "loading" : "completed";
    if (this.content.get(message.id) === status) return;
    this.content.set(message.id, status);
    push({ type: "compaction", status });
  }
}

interface TimelineState {
  structured: boolean;
  submitted: unknown;
}

function newTurnState(structured: boolean): TimelineState {
  return { structured, submitted: undefined };
}

export function isFinished(message: SessionMessageInfo): boolean {
  if (message.type === "compaction") return message.status !== "running";
  if (message.type !== "assistant") return true;
  return (
    message.time.completed !== undefined &&
    message.content.every(
      (part) =>
        part.type !== "tool" || part.state.status === "completed" || part.state.status === "error",
    )
  );
}

interface TextPartIdentity {
  assistantMessageID: string;
  type: "text" | "reasoning";
  ordinal: number;
}

interface TextPartDelta extends TextPartIdentity {
  delta: string;
}
function toolFromV2(tool: SessionMessageAssistantTool): AgentTimelineItem | null {
  const state = tool.state;
  const output =
    "content" in state
      ? state.content?.map((part) => (part.type === "text" ? part.text : part.uri)).join("\n")
      : undefined;
  return mapOpencodeToolCall({
    toolName: tool.name,
    callId: tool.id,
    input: state.input,
    status: state.status === "error" ? "failed" : state.status,
    output,
    error: state.status === "error" ? state.error : undefined,
    metadata: "metadata" in state ? state.metadata : undefined,
  });
}
