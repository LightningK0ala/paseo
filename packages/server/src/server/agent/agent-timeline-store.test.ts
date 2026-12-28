import { describe, expect, it } from "vitest";
import type { AgentHistoryRow, AgentHistorySource } from "./agent-history-source.js";
import { InMemoryAgentTimelineStore, readLatestSavedPage } from "./agent-timeline-store.js";

describe("InMemoryAgentTimelineStore", () => {
  it("clamps an overshooting before cursor into the bounded tail window", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("agent-1", {
      epoch: "epoch-1",
      nextSeq: 8,
      rows: [
        {
          seq: 5,
          timestamp: "2026-01-01T00:00:00.000Z",
          item: { type: "assistant_message", text: "five", messageId: "five" },
        },
        {
          seq: 6,
          timestamp: "2026-01-01T00:00:01.000Z",
          item: { type: "assistant_message", text: "six", messageId: "six" },
        },
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });

    const result = store.fetch("agent-1", {
      direction: "before",
      cursor: { epoch: "epoch-1", seq: 100 },
      limit: 2,
    });

    expect(result).toMatchObject({
      epoch: "epoch-1",
      direction: "before",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 5, maxSeq: 7, nextSeq: 8 },
      hasOlder: true,
      hasNewer: false,
      rows: [
        {
          seq: 6,
          timestamp: "2026-01-01T00:00:01.000Z",
          item: { type: "assistant_message", text: "six", messageId: "six" },
        },
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });
  });

  it("returns a bounded reset window when an after cursor is behind retained history", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("agent-1", {
      epoch: "epoch-1",
      nextSeq: 8,
      rows: [
        {
          seq: 5,
          timestamp: "2026-01-01T00:00:00.000Z",
          item: { type: "assistant_message", text: "five", messageId: "five" },
        },
        {
          seq: 6,
          timestamp: "2026-01-01T00:00:01.000Z",
          item: { type: "assistant_message", text: "six", messageId: "six" },
        },
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });

    const result = store.fetch("agent-1", {
      direction: "after",
      cursor: { epoch: "epoch-1", seq: 1 },
      limit: 1,
    });

    expect(result).toMatchObject({
      epoch: "epoch-1",
      direction: "after",
      reset: true,
      staleCursor: false,
      gap: true,
      window: { minSeq: 5, maxSeq: 7, nextSeq: 8 },
      hasOlder: true,
      hasNewer: false,
      rows: [
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });
  });
});

describe("projected timeline retention", () => {
  it("retains one full tool state while streaming every source update", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("agent");
    for (let seq = 1; seq <= 2000; seq++) {
      const item = {
        type: "tool_call" as const,
        callId: "child",
        name: "task",
        status: "running" as const,
        error: null,
        detail: { type: "plain_text" as const, label: "Child", text: "x".repeat(seq * 128) },
      };
      expect(store.append("agent", item)).toMatchObject({ seq, item });
    }
    const result = store.fetch("agent", { limit: 0 });
    expect(result.rows).toHaveLength(1);
    expect(JSON.stringify(result.rows).length).toBeLessThan(260_000);
    expect(result.window.maxSeq).toBe(2000);
  });

  it("catches up a mid-message cursor with the complete projected message", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("agent", { epoch: "e" });
    store.append("agent", { type: "assistant_message", messageId: "m", text: "A" });
    store.append("agent", { type: "assistant_message", messageId: "m", text: "B" });
    expect(
      store.fetch("agent", { direction: "after", cursor: { epoch: "e", seq: 1 } }).rows,
    ).toMatchObject([
      {
        item: { text: "AB" },
        seqStart: 1,
        seqEnd: 2,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
      },
    ]);
  });
});

describe("projected sequence ownership", () => {
  it("preserves fetched coverage when another source chunk arrives", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("a");
    store.append("a", { type: "assistant_message", text: "A" });
    const before = store.fetch("a");
    store.append("a", { type: "assistant_message", text: "B" });
    expect(before.rows[0]).toMatchObject({
      item: { text: "A" },
      seqEnd: 1,
      sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
    });
    expect(store.fetch("a").rows[0]).toMatchObject({
      item: { text: "AB" },
      seqEnd: 2,
      sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
    });
  });
  it("preserves source positions when seeding a projected history whose last update is an earlier tool", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("a");
    const tool = {
      type: "tool_call" as const,
      callId: "t",
      name: "shell",
      error: null,
      detail: { type: "plain_text" as const, label: "work" },
    };
    store.append("a", { ...tool, status: "running" });
    store.append("a", { type: "assistant_message", text: "Answer" });
    store.append("a", { ...tool, status: "completed" });
    store.initialize("b", { rows: store.getRows("a") });
    expect(store.append("b", { type: "user_message", text: "next" }).seq).toBe(4);
    expect(store.fetch("b").rows.map((row) => row.seqStart)).toEqual([1, 2, 4]);
  });
  it("returns the last projected assistant message without joining different messages", () => {
    const store = new InMemoryAgentTimelineStore();
    store.initialize("a");
    store.append("a", { type: "assistant_message", messageId: "first", text: "First" });
    store.append("a", { type: "assistant_message", messageId: "second", text: "Sec" });
    store.append("a", { type: "assistant_message", messageId: "second", text: "ond" });
    expect(store.getLastAssistantMessage("a")).toBe("Second");
  });
});

it("includes transitive tool updates in a contiguous projected tail", () => {
  const store = new InMemoryAgentTimelineStore();
  store.initialize("a");
  const tool = (callId: string, status: "running" | "completed") => ({
    type: "tool_call" as const,
    callId,
    name: "shell",
    status,
    error: null,
    detail: { type: "plain_text" as const, label: "work" },
  });
  store.append("a", tool("first", "running"));
  store.append("a", tool("second", "running"));
  store.append("a", { type: "user_message", text: "Continue" });
  store.append("a", tool("first", "completed"));
  store.append("a", { type: "assistant_message", text: "Answer" });
  store.append("a", tool("second", "completed"));
  const tail = store.fetch("a", { limit: 1 });
  expect(tail.rows.map((row) => row.seqStart)).toEqual([1, 2, 3, 5]);
  expect(tail).toMatchObject({ startSeq: 1, endSeq: 6, hasOlder: false });
});

/** Prompts "1" to "<count>", each owning ten numbers, handed out in pages of the size asked for. */
function savedPrompts(count: number): AgentHistorySource {
  const all = Array.from({ length: count }, (_, index): AgentHistoryRow => {
    const item = { type: "user_message" as const, text: `${index + 1}`, messageId: `${index + 1}` };
    return { seqStart: index * 10 + 1, seqEnd: index * 10 + 10, item };
  });
  const page = (rows: AgentHistoryRow[]) => ({
    rows,
    reachedStart: rows[0] === all[0],
    reachedEnd: rows.at(-1) === all.at(-1),
  });
  return {
    endSeq: count * 10,
    readBackward: async ({ endSeq, limit }) =>
      page(all.filter((row) => row.seqStart <= endSeq).slice(-limit)),
    readForward: async ({ startSeq, limit }) =>
      page(all.filter((row) => row.seqEnd >= startSeq).slice(0, limit || undefined)),
  };
}

describe("a timeline that continues a saved conversation", () => {
  async function openSaved(count: number): Promise<InMemoryAgentTimelineStore> {
    const store = new InMemoryAgentTimelineStore();
    store.openSaved("agent-1", await readLatestSavedPage(savedPrompts(count)));
    store.append("agent-1", { type: "assistant_message", text: "live" });
    return store;
  }

  function texts(rows: ReadonlyArray<{ item: { type: string } }>): string[] {
    return rows.map(({ item }) => ("text" in item ? String(item.text) : item.type));
  }

  it("holds the latest page and numbers live rows after the saved ones", async () => {
    const store = await openSaved(1000);

    expect(texts(store.getRows("agent-1")).slice(0, 2)).toEqual(["801", "802"]);
    const tail = await store.read("agent-1", { limit: 2 });
    expect(texts(tail.rows)).toEqual(["1000", "live"]);
    expect(tail).toMatchObject({
      hasOlder: true,
      window: { minSeq: 1, maxSeq: 10_001 },
      startSeq: 9_991,
      endSeq: 10_001,
    });
  });

  it("scrolls back to the first row without a gap or a repeat", async () => {
    const store = await openSaved(430);
    const epoch = store.getEpoch("agent-1");
    let page = await store.read("agent-1", { limit: 150 });
    const seen = texts(page.rows);
    const starts = [page.startSeq];
    while (page.hasOlder) {
      const cursor = { epoch, seq: page.startSeq ?? 0 };
      page = await store.read("agent-1", { direction: "before", cursor, limit: 150 });
      expect(page.endSeq).toBe(cursor.seq - 1);
      seen.unshift(...texts(page.rows));
      starts.push(page.startSeq);
    }

    expect(seen).toEqual([...Array.from({ length: 430 }, (_, index) => `${index + 1}`), "live"]);
    expect(starts).toEqual([2_811, 1_311, 1]);
  });

  it("reads on from a cursor older than the rows it holds", async () => {
    const store = await openSaved(300);
    const epoch = store.getEpoch("agent-1");

    const start = await store.read("agent-1", {
      direction: "after",
      cursor: { epoch, seq: 0 },
      limit: 3,
    });
    expect(texts(start.rows)).toEqual(["1", "2", "3"]);
    expect(start).toMatchObject({ gap: false, reset: false, hasNewer: true, endSeq: 30 });

    const rest = await store.read("agent-1", {
      direction: "after",
      cursor: { epoch, seq: 30 },
      limit: 0,
    });
    expect(rest.rows).toHaveLength(298);
    expect(texts(rest.rows).slice(0, 1)).toEqual(["4"]);
    expect(texts(rest.rows).slice(-2)).toEqual(["300", "live"]);
    expect(rest).toMatchObject({ hasNewer: false, endSeq: 3_001 });
  });

  it("shows the newest rows after a prompt that is the last one", async () => {
    const store = await openSaved(1000);
    const cursor = { epoch: store.getEpoch("agent-1"), seq: 10_001 + 21 };

    const page = await store.readWindow("agent-1", { cursor, limit: 40 });

    expect(texts(page.rows).slice(-2)).toEqual(["1000", "live"]);
    expect(page.rows).toHaveLength(40);
  });

  it("shares a whole read between requests and limits how many run at once", async () => {
    const store = new InMemoryAgentTimelineStore();
    const running = new Set<() => void>();
    let mostRunning = 0;
    let reads = 0;
    const agentIds = ["a", "b", "c", "d"];
    for (const agentId of agentIds) {
      const source = savedPrompts(300);
      const slow: AgentHistorySource = {
        ...source,
        readBackward: async (input) => {
          if (input.limit > 0) return source.readBackward(input);
          reads += 1;
          await new Promise<void>((finish) => {
            running.add(finish);
            mostRunning = Math.max(mostRunning, running.size);
          });
          return source.readBackward(input);
        },
      };
      store.openSaved(agentId, await readLatestSavedPage(slow));
    }

    const requests = agentIds.flatMap((agentId) => [
      store.read(agentId, { limit: 0 }),
      store.read(agentId, { limit: 0 }),
      store.listPrompts(agentId),
    ]);
    const results = Promise.all(requests);
    while (reads < agentIds.length || running.size > 0) {
      for (const finish of running) finish();
      running.clear();
      await new Promise((resolve) => setImmediate(resolve));
    }

    for (const result of await results) {
      expect("rows" in result ? result.rows : result.prompts).toHaveLength(300);
    }
    expect(reads).toBe(agentIds.length);
    expect(mostRunning).toBe(2);
  });

  it("answers from the new timeline when it was replaced during the read", async () => {
    const store = await openSaved(300);
    const cursor = { epoch: store.getEpoch("agent-1"), seq: 1_001 };
    const reading = store.read("agent-1", { direction: "before", cursor, limit: 5 });
    store.initialize("agent-1", { items: [{ type: "user_message", text: "rewound" }] });

    const page = await reading;
    expect(texts(page.rows)).toEqual(["rewound"]);
    expect(page).toMatchObject({ reset: true, epoch: store.getEpoch("agent-1") });
  });
});
