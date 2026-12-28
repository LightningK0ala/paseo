import type { SessionMessageInfo } from "@opencode/client";
import type { AgentHistorySource } from "../../../agent-history-source.js";
import { CursorHistorySource, type HistoryNotice } from "../../../cursor-history-source.js";
import type { V2Api } from "./api.js";
import { STRUCTURED_OUTPUT_TOOL } from "./structured-output.js";
import { isFinished, V2Timeline } from "./timeline.js";

const HISTORY_PAGE_MESSAGES = 40;
const REFRESH_PAGE_MESSAGES = 10;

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

export function openCodeHistorySource(
  connect: () => Promise<V2Api>,
  sessionID: string,
  options: {
    /** The newest message that belongs to it. Left out, it is the newest at the first read. */
    newestId?: string;
    notices?: HistoryNotice[];
  } = {},
): AgentHistorySource {
  const { newestId, notices } = options;
  return new CursorHistorySource<SessionMessageInfo>(
    {
      pageSize: HISTORY_PAGE_MESSAGES,
      async readPage(input) {
        const page = await newestFirst(await connect(), sessionID, input);
        return { entries: page.messages, older: page.older };
      },
      toRows: (newestFirstMessages) =>
        new V2Timeline(false)
          .messages(newestFirstMessages.toReversed())
          .flatMap((event) =>
            event.type === "timeline" ? [{ item: event.item, timestamp: event.timestamp }] : [],
          ),
      needsOlder: startsInStructuredTurn,
    },
    { notices, ...(newestId ? { isNewest: (message) => message.id === newestId } : {}) },
  );
}
