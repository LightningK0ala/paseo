import type { SessionMessageInfo } from "@opencode/client";
import { expect, test } from "vitest";
import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import type { AgentHistoryRow } from "../../../agent-history-source.js";
import type { AgentStreamEvent } from "../../../agent-sdk-types.js";
import { withOpenCodeRuntimeNotice } from "../runtime-notice.js";
import { V2Harness } from "../test-utils/v2-harness.js";
import { OpenCodeV2AgentClient } from "./agent.js";
import { OpenCodeHistorySource } from "./history.js";

type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>;
type Part = Assistant["content"][number];

let clock = 0;
const time = () => ({ created: (clock += 1) });

function prompt(id: string, metadata?: Record<string, never>): SessionMessageInfo {
  return { id, type: "user", text: `prompt ${id}`, metadata, time: time() };
}

function answer(id: string, content: Part[], finished = true): Assistant {
  const { created } = time();
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "model" },
    time: finished ? { created, completed: created } : { created },
    content,
  };
}

function idle(id: string): SessionMessageInfo {
  return { id, type: "idle", outcome: "succeeded", time: time() };
}

function tool(id: string, status: "running" | "completed", name = "bash"): Part {
  const input = { command: `echo ${id}` };
  return {
    type: "tool",
    id,
    name,
    time: { created: 1 },
    state:
      status === "running"
        ? { status, input, metadata: {} }
        : {
            status,
            input,
            content: [{ type: "text", text: "done" }],
            metadata: name === "bash" ? {} : { paseoStructuredOutput: { answer: id } },
          },
  };
}

const structured = { paseoOutputSchema: true } as unknown as Record<string, never>;

/** Turns of different lengths, one of them structured and longer than a page. */
function longConversation(): SessionMessageInfo[] {
  const history: SessionMessageInfo[] = [
    { id: "agent", type: "agent-switched", agent: "build", time: time() },
    { id: "model", type: "system", text: "synthetic", time: time() },
  ];
  for (let turn = 0; turn < 12; turn += 1) {
    const isStructured = turn === 5;
    history.push(prompt(`u${turn}`, isStructured ? structured : undefined));
    const steps = isStructured ? 90 : turn * 3 + 1;
    for (let step = 0; step < steps; step += 1) {
      const id = `a${turn}-${step}`;
      history.push(answer(id, [{ type: "text", text: `text ${id}` }, tool(id, "completed")]));
    }
    if (isStructured)
      history.push(answer("result", [tool("result", "completed", "paseo_structured_output")]));
    history.push(idle(`i${turn}`));
  }
  return history;
}

const describeRow = ({ item }: AgentHistoryRow) => JSON.stringify(item);
const source = (harness: V2Harness) =>
  new OpenCodeHistorySource(async () => harness.api, harness.info.id);

async function open(harness: V2Harness) {
  const client = new OpenCodeV2AgentClient({
    logger: createTestLogger(),
    runtime: harness.runtime,
  });
  const session = await client.resumeSession(
    { provider: "opencode", sessionId: "session", nativeHandle: "session" },
    { provider: "opencode", cwd: "/tmp/project" },
  );
  const items: string[] = [];
  session.subscribe((event: AgentStreamEvent) => {
    if (event.type === "timeline") items.push(JSON.stringify(event.item));
  });
  return { session, items };
}

function touch(harness: V2Harness, id: string) {
  harness.push({
    id,
    created: 1,
    type: "session.step.started",
    data: { sessionID: "session" },
  } as never);
}

test("shows the same rows under the same numbers whichever way they are reached", async () => {
  const harness = new V2Harness();
  harness.history.push(...longConversation());
  const { session } = await open(harness);
  const expected: string[] = [];
  for await (const event of session.streamHistory())
    if (event.type === "timeline") expected.push(JSON.stringify(event.item));
  await session.close();

  const saved = source(harness);
  const backward: AgentHistoryRow[] = [];
  for (let endSeq = saved.endSeq; endSeq > 0; endSeq = backward[0].seqStart - 1)
    backward.unshift(...(await saved.readBackward({ endSeq, limit: 7 })).rows);
  expect(backward.map(describeRow)).toEqual(expected);
  expect(backward[0].seqStart).toBe(1);
  expect(backward.slice(1).every((row, i) => row.seqStart === backward[i].seqEnd + 1)).toBe(true);

  const forward: AgentHistoryRow[] = [];
  for (
    let startSeq = 1;
    startSeq <= saved.endSeq;
    startSeq = forward[forward.length - 1].seqEnd + 1
  )
    forward.push(...(await saved.readForward({ startSeq, limit: 7 })).rows);
  expect(forward).toEqual(backward);

  const prompts = await saved.readPrompts({ endSeq: saved.endSeq });
  expect(prompts.map(({ seq, text }) => ({ seq, text }))).toEqual(
    backward.flatMap(({ item, seqEnd }) =>
      item.type === "user_message" ? [{ seq: seqEnd, text: item.text }] : [],
    ),
  );
});

test("knows the oldest row when only messages without rows are before it", async () => {
  const harness = new V2Harness();
  harness.history.push({ id: "agent", type: "agent-switched", agent: "build", time: time() });
  harness.history.push(prompt("first"));
  for (let step = 0; step < 39; step += 1)
    harness.history.push(answer(`a${step}`, [{ type: "text", text: "synthetic" }]));
  const saved = source(harness);
  const page = await saved.readBackward({ endSeq: saved.endSeq, limit: 40 });
  expect(page.reachedStart).toBe(true);
  expect(page.rows[0]).toMatchObject({ seqStart: 1, item: { text: "prompt first" } });
});

test("keeps Paseo's OpenCode version notices where they were shown", async () => {
  const harness = new V2Harness();
  harness.history.push(...longConversation());
  const at = (id: string) => harness.history.find((message) => message.id === id)!.time.created;
  const noticeAt = (created: number) => new Date(created).toISOString();
  const { session } = await open(harness);
  const noticed = withOpenCodeRuntimeNotice(session, 2, {
    provider: "opencode",
    sessionId: "session",
    metadata: {
      openCodeRuntimeNotices: [
        { major: 1, timestamp: noticeAt(0) },
        { major: 2, timestamp: noticeAt(at("u6")) },
        { major: 1, timestamp: noticeAt(at("a10-3")) },
      ],
    },
  });
  try {
    const expected: string[] = [];
    for await (const event of noticed.streamHistory())
      if (event.type === "timeline") expected.push(JSON.stringify(event.item));
    const { conversation } = noticed.savedHistory!;
    const read = () => conversation.readBackward({ endSeq: conversation.endSeq, limit: 0 });
    expect((await read()).rows.map(describeRow)).toEqual(expected);
    expect(await read()).toEqual(await read());
  } finally {
    await session.close();
  }
});

test("keeps an opened conversation as it was when messages are added", async () => {
  const harness = new V2Harness();
  harness.history.push(...longConversation());
  const saved = source(harness);
  const before = await saved.readBackward({ endSeq: saved.endSeq, limit: 10 });
  harness.history.push(prompt("later"), answer("later-answer", [{ type: "text", text: "new" }]));
  expect(await saved.readBackward({ endSeq: saved.endSeq, limit: 10 })).toEqual(before);
  const all = await saved.readBackward({ endSeq: saved.endSeq, limit: 0 });
  expect(all.rows.slice(-before.rows.length)).toEqual(before.rows);
});

test("refreshes a turn without reading the conversation before it", async () => {
  const harness = new V2Harness();
  harness.history.push(...longConversation());
  const { session, items } = await open(harness);
  try {
    const slow = answer("slow", [tool("slow-tool", "running")]);
    harness.history.push(prompt("now"), slow);
    for (let step = 0; step < 15; step += 1)
      harness.history.push(answer(`s${step}`, [{ type: "text", text: `step ${step}` }]));
    touch(harness, "first");
    await expect.poll(() => items.length).toBe(17);

    // A tool that finishes late is behind messages that are already complete.
    slow.content = [tool("slow-tool", "completed")];
    harness.messagesRead = 0;
    touch(harness, "second");
    await expect.poll(() => items.length).toBe(18);
    expect(items[17]).toContain("completed");
    expect(harness.messagesRead).toBeLessThan(30);
  } finally {
    await session.close();
  }
});

test("doesn't show saved messages as new after a rewind past the opened turn", async () => {
  const harness = new V2Harness();
  harness.history.push(...longConversation());
  const { session, items } = await open(harness);
  try {
    harness.history.splice(harness.history.findIndex(({ id }) => id === "u9"));
    harness.history.push(prompt("again"));
    touch(harness, "rewound");
    await expect.poll(() => items.length).toBeGreaterThan(0);
    expect(items).toEqual([expect.stringContaining("prompt again")]);
  } finally {
    await session.close();
  }
});

test("returns structured output submitted after its prompt was already read", async () => {
  const harness = new V2Harness();
  harness.autoComplete = false;
  const { session, items } = await open(harness);
  try {
    const running = session.run("answer", { outputSchema: { type: "object" } });
    await expect.poll(() => harness.prompts).toEqual(["answer"]);
    harness.history.push(prompt("ask", structured));
    touch(harness, "asked");
    await expect.poll(() => items.length).toBe(1);
    harness.history.push(
      answer("result", [
        { type: "text", text: "hidden" },
        tool("result", "completed", "paseo_structured_output"),
      ]),
    );
    harness.finishExecution();
    expect((await running).finalText).toBe('{"answer":"result"}');
  } finally {
    await session.close();
  }
});

test("lists saved subagents and ends their conversation where live updates start", async () => {
  const harness = new V2Harness();
  const child = {
    info: { ...harness.info, id: "child", parentID: "session", title: "Synthetic child" },
    history: [prompt("task"), answer("child-answer", [{ type: "text", text: "found it" }])],
  };
  harness.children.push(child);
  const { session } = await open(harness);
  try {
    const history = session.savedHistory!;
    expect(await history.listSubagents()).toEqual([
      expect.objectContaining({ id: "child", parentSubagentId: null, status: "completed" }),
    ]);
    child.history.push(prompt("more"));
    const saved = (await history.subagentConversation("child"))!;
    const { rows } = await saved.readBackward({ endSeq: saved.endSeq, limit: 0 });
    expect(rows.map(({ item }) => item.type)).toEqual(["user_message", "assistant_message"]);
  } finally {
    await session.close();
  }
});
