import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { AgentManager, type AgentManagerEvent } from "./agent-manager.js";
import { AgentStorage } from "./agent-storage.js";
import type { AgentTimelineFetchResult } from "./agent-timeline-store-types.js";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import { claudeProjectDirSync } from "./providers/claude/project-dir.js";
import { ClaudeTranscriptHistory } from "./providers/claude/transcript-history.js";

/** A saved Claude chat, opened through the manager the way a client opens it. */

const SESSION_ID = "saved-session";
const SUBAGENT_CALL = "toolu_agent";
const SCREENSHOT_CALLS = ["toolu_left", "toolu_right"];
/** Each turn is a prompt, a tool call with its result, and a reply: three rows. */
const TURNS = 150;

function user(uuid: string, content: unknown) {
  return { type: "user", uuid, message: { role: "user", content } };
}

function assistant(uuid: string, content: unknown[]) {
  return { type: "assistant", uuid, message: { id: uuid, role: "assistant", content } };
}

function turn(index: number): unknown[] {
  const tool = `toolu_${index}`;
  return [
    user(`user-${index}`, `prompt ${index}`),
    { type: "system", uuid: `system-${index}`, subtype: "bookkeeping" },
    assistant(`call-${index}`, [
      { type: "tool_use", id: tool, name: "Bash", input: { command: `echo ${index}` } },
    ]),
    user(`result-${index}`, [{ type: "tool_result", tool_use_id: tool, content: `out ${index}` }]),
    // Written by Paseo, not the user, so nobody should see it.
    user(`envelope-${index}`, "<paseo-system>\nAgent finished\n</paseo-system>"),
    assistant(`reply-${index}`, [{ type: "text", text: `reply ${index}` }]),
  ];
}

/** Two calls made together, whose results each bring a picture. */
function screenshots(): unknown[] {
  const calls = SCREENSHOT_CALLS.map((id) =>
    assistant(`call-${id}`, [{ type: "tool_use", id, name: "Read", input: { file_path: id } }]),
  );
  const results = SCREENSHOT_CALLS.map((id) => {
    const source = { type: "base64", media_type: "image/png", data: btoa(id) };
    const content = [{ type: "image", source }];
    return user(`result-${id}`, [{ type: "tool_result", tool_use_id: id, content }]);
  });
  return [...calls, ...results];
}

function label(item: AgentTimelineItem): string {
  if ("text" in item && item.type !== "error") return item.text;
  return item.type === "tool_call" ? `${item.callId} ${item.status}` : item.type;
}

const EXPECTED = Array.from({ length: TURNS }, (_, index) => [
  `prompt ${index}`,
  `toolu_${index} completed`,
  `reply ${index}`,
]).flat();

function labels(page: Pick<AgentTimelineFetchResult, "rows">): string[] {
  return page.rows.map((row) => label(row.item));
}

function writeRecords(file: string, records: unknown[]): void {
  writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
}

/** Imports the saved session in `cwd`, closes it, and opens it again. */
async function openChat(root: string, cwd: string) {
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const client = new ClaudeAgentClient({
    logger,
    queryFactory: vi.fn(() => {
      throw new Error("opening a chat must not start a query");
    }),
    resolveVersion: async () => "2.1.220",
  });
  client.isAvailable = async () => true;
  const manager = new AgentManager({ clients: { claude: client }, registry: storage, logger });
  const { id: agentId } = await manager.importProviderSession({
    provider: "claude",
    providerHandleId: SESSION_ID,
    cwd,
    workspaceId: "workspace",
  });
  await manager.closeAgent(agentId);
  await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
  return { manager, agentId };
}

describe("opening a saved chat", () => {
  let root: string;
  let cwd: string;
  let manager: AgentManager;
  let agentId: string;
  let events: AgentManagerEvent[];

  beforeEach(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "saved-history-"));
    cwd = path.join(root, "repo");
    const configDir = path.join(root, "claude-config");
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    // Pictures in a chat are written to the temporary directory.
    vi.stubEnv("TMPDIR", root);
    const projectDir = claudeProjectDirSync(cwd, { configDir });
    const subagentDir = path.join(projectDir, SESSION_ID, "subagents");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(subagentDir, { recursive: true });
    writeRecords(path.join(projectDir, `${SESSION_ID}.jsonl`), [
      ...screenshots(),
      ...Array.from({ length: TURNS }, (_, index) => turn(index)).flat(),
      assistant("agent-call", [
        { type: "tool_use", id: SUBAGENT_CALL, name: "Agent", input: { description: "Look" } },
      ]),
      user("agent-result", [
        { type: "tool_result", tool_use_id: SUBAGENT_CALL, content: "looked" },
      ]),
    ]);
    writeRecords(path.join(subagentDir, "agent-a1.meta.json"), [{ toolUseId: SUBAGENT_CALL }]);
    writeRecords(
      path.join(subagentDir, "agent-a1.jsonl"),
      Array.from({ length: TURNS }, (_, index) => turn(index))
        .flat()
        .map((record) => Object.assign({ isSidechain: true, agentId: "a1" }, record)),
    );

    ({ manager, agentId } = await openChat(root, cwd));
    events = [];
    manager.subscribe((event) => events.push(event), { replayState: false });
  });

  afterEach(async () => {
    await manager.closeAgent(agentId);
    await manager.flush();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test("keeps the latest page in memory and scrolls back to the first prompt", async () => {
    expect(manager.getTimeline(agentId).length).toBeLessThan(210);

    let page = await manager.readTimeline(agentId, { limit: 40 });
    const seen = labels(page);
    while (page.hasOlder) {
      const cursor = { epoch: page.epoch, seq: page.startSeq ?? 0 };
      page = await manager.readTimeline(agentId, { direction: "before", cursor, limit: 40 });
      expect(page.endSeq).toBe(cursor.seq - 1);
      seen.unshift(...labels(page));
    }

    expect(seen.slice(0, 2)).toEqual(["toolu_left completed", "toolu_right completed"]);
    expect(seen.slice(4)).toEqual([...EXPECTED, `${SUBAGENT_CALL} completed`]);
    expect(page.startSeq).toBe(1);
    expect(manager.getTimeline(agentId).length).toBeLessThan(210);
  });

  test("numbers a row the same whichever way it is reached", async () => {
    const whole = await manager.getTimelineRows(agentId);
    const middle = whole[155];
    const cursor = { epoch: manager.getTimelineEpoch(agentId), seq: (middle?.seq ?? 0) - 1 };
    const forward = await manager.readTimeline(agentId, { direction: "after", cursor, limit: 4 });

    // The request starts inside the row's own numbers, so that row comes first.
    expect(labels(forward)).toEqual([
      "toolu_50 completed",
      "reply 50",
      "prompt 51",
      "toolu_51 completed",
    ]);
    expect(forward.rows.map((row) => row.seqEnd)).toEqual(
      whole.slice(155, 159).map((row) => row.seq),
    );
  });

  test("keeps pictures from parallel calls apart wherever a page ends", async () => {
    const whole = await manager.getTimelineRows(agentId);
    const isPicture = (item: AgentTimelineItem) => label(item).startsWith("![");
    const pictures = whole.filter((row) => isPicture(row.item));
    expect(pictures).toHaveLength(2);

    for (const picture of pictures) {
      const cursor = { epoch: manager.getTimelineEpoch(agentId), seq: picture.seqEnd + 1 };
      const page = await manager.readTimeline(agentId, { direction: "before", cursor, limit: 1 });
      expect(labels(page)).toEqual([label(picture.item)]);
    }
  });

  test("lists subagents and reads a conversation when it is opened", async () => {
    const subagents = await manager.loadProviderSubagents(agentId);
    expect(subagents).toMatchObject([{ id: SUBAGENT_CALL, status: "completed" }]);

    const tail = await manager.readProviderSubagentTimeline(agentId, SUBAGENT_CALL, { limit: 2 });
    expect(labels(tail)).toEqual([`toolu_149 completed`, "reply 149"]);
    const whole = await manager.readProviderSubagentTimeline(agentId, SUBAGENT_CALL, { limit: 0 });
    expect(labels(whole)).toEqual(EXPECTED);
  });

  test("tells clients to fetch again when the chat is reloaded", async () => {
    const before = manager.getTimelineEpoch(agentId);
    events.length = 0;
    await manager.reloadAgentSession(agentId, undefined, { rehydrateFromDisk: true });
    await manager.hydrateTimelineFromProvider(agentId, { broadcast: true });

    const epoch = manager.getTimelineEpoch(agentId);
    expect(epoch).not.toBe(before);
    const relevant = events.filter(
      (event) => event.type === "timeline_replacement" || event.type === "agent_stream",
    );
    expect(relevant).toEqual([{ type: "timeline_replacement", agentId, epoch }]);
  });
});

describe("paging a saved chat across records that belong together", () => {
  const call = (id: string) => ({ type: "tool_use", id, name: "Bash", input: { command: id } });
  const result = (id: string) =>
    user(`result-${id}`, [{ type: "tool_result", tool_use_id: id, content: "out" }]);
  /** One reply, which Claude Code writes as a record per block. */
  const replyPart = (uuid: string, block: unknown) => ({
    type: "assistant",
    uuid,
    message: { id: "msg-reply", role: "assistant", content: [block] },
  });
  const queued = {
    type: "attachment",
    uuid: "queued-record",
    attachment: {
      type: "queued_command",
      commandMode: "prompt",
      source_uuid: "queued",
      prompt: "sent while working",
    },
  };
  const EDGES = [
    user("start", "start"),
    replyPart("reply-1", { type: "thinking", thinking: "first half, " }),
    replyPart("reply-2", { type: "thinking", thinking: "second half" }),
    replyPart("reply-3", call("slow")),
    replyPart("reply-4", call("fast")),
    result("fast"),
    assistant("busy", [call("during")]),
    result("during"),
    result("slow"),
    queued,
    user("queued", "sent while working"),
    assistant("answer", [{ type: "text", text: "answer" }]),
    assistant("dead", [call("never answered")]),
    user("after", "carry on"),
    assistant("carried", [{ type: "text", text: "carried on" }]),
  ];
  const EDGE_LABELS = [
    "start",
    "first half, second half",
    "slow completed",
    "fast completed",
    "during completed",
    "sent while working",
    "answer",
    "never answered canceled",
    "carry on",
    "carried on",
  ];
  let root: string;
  let manager: AgentManager;
  let agentId: string;

  beforeEach(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "saved-history-edges-"));
    const cwd = path.join(root, "repo");
    const configDir = path.join(root, "claude-config");
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const projectDir = claudeProjectDirSync(cwd, { configDir });
    mkdirSync(cwd, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    // Enough turns after them that the interesting records are read from disk.
    writeRecords(path.join(projectDir, `${SESSION_ID}.jsonl`), [
      ...EDGES,
      ...Array.from({ length: TURNS }, (_, index) => turn(index)).flat(),
      assistant("working", [call("last call")]),
    ]);
    ({ manager, agentId } = await openChat(root, cwd));
  });

  afterEach(async () => {
    await manager.closeAgent(agentId);
    await manager.flush();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test("reads the same rows, numbered the same, wherever a page starts or ends", async () => {
    const { rows: whole, epoch } = await manager.readTimeline(agentId, { limit: 0 });
    expect(labels({ rows: whole }).slice(0, EDGE_LABELS.length)).toEqual(EDGE_LABELS);
    // Nothing was said after this one, so it may still finish.
    expect(labels({ rows: whole }).at(-1)).toBe("last call running");

    // Every number belongs to exactly one row.
    const ranges = whole.flatMap((row) => row.sourceSeqRanges);
    ranges.sort((left, right) => left.startSeq - right.startSeq);
    let next = 1;
    for (const { startSeq, endSeq } of ranges) {
      expect(startSeq).toBe(next);
      next = endSeq + 1;
    }

    const byStart = new Map(whole.map((row) => [row.seqStart, row]));
    for (const [index, row] of whole.slice(0, EDGE_LABELS.length + 2).entries()) {
      for (const limit of [1, 2, 3, 5]) {
        const older = await manager.readTimeline(agentId, {
          direction: "before",
          cursor: { epoch, seq: row.seqStart },
          limit,
        });
        const newer = await manager.readTimeline(agentId, {
          direction: "after",
          cursor: { epoch, seq: row.seqStart - 1 },
          limit,
        });
        for (const found of [...older.rows, ...newer.rows]) {
          expect(found).toEqual(byStart.get(found.seqStart));
        }
        expect(labels(older)).toEqual(
          labels({ rows: whole.slice(index - older.rows.length, index) }),
        );
        expect(older.hasOlder).toBe(older.rows.length < index);
        const reached = newer.endSeq ?? 0;
        const isNewer = ({ seqStart }: { seqStart: number }) =>
          seqStart >= row.seqStart && seqStart <= reached;
        expect(labels({ rows: newer.rows.filter(isNewer) })).toEqual(
          labels({ rows: whole.filter(isNewer) }),
        );
        expect(reached).toBeGreaterThanOrEqual(row.seqStart);
      }
    }
  });

  test("lists the prompts without reading the conversation again", async () => {
    const { rows } = await manager.readTimeline(agentId, { limit: 0 });
    const readBackward = vi.spyOn(ClaudeTranscriptHistory.prototype, "readBackward");

    const { prompts } = await manager.listTimelinePrompts(agentId);

    expect(prompts.slice(0, 3).map(({ preview }) => preview)).toEqual([
      "start",
      "sent while working",
      "carry on",
    ]);
    expect(prompts.map(({ seq }) => seq)).toEqual(
      rows.filter(({ item }) => item.type === "user_message").map(({ seq }) => seq),
    );
    expect(readBackward).not.toHaveBeenCalled();
    readBackward.mockRestore();
  });
});
