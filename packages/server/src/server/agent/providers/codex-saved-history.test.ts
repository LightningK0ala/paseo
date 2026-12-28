import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { AgentHistoryRow } from "../agent-history-source.js";
import { AgentManager } from "../agent-manager.js";
import type { AgentClient, AgentSessionConfig, AgentStreamEvent } from "../agent-sdk-types.js";
import {
  createFakeCodexAppServer,
  type FakeCodexAppServer,
} from "./codex/test-utils/fake-app-server.js";
import { CodexAppServerAgentClient, CodexAppServerAgentSession } from "./codex-app-server-agent.js";

const CWD = "/tmp/codex-saved-history";
const MB = 1024 * 1024;

interface Item {
  id: string;
  type: string;
  [key: string]: unknown;
}
type Turns = Array<{ id: string; items: Item[] }>;
interface ListParams {
  threadId: string;
  cursor: string | null;
  limit: number;
}

const user = (id: string): Item => ({
  type: "userMessage",
  id,
  content: [{ type: "text", text: `prompt ${id}` }],
});
const said = (id: string, text = `answer ${id}`): Item => ({ type: "agentMessage", id, text });
const command = (id: string): Item => ({
  type: "commandExecution",
  id,
  command: `echo ${id}`,
  cwd: CWD,
  status: "completed",
  aggregatedOutput: "synthetic",
  exitCode: 0,
});
const subAgent = (id: string, kind: string, agentThreadId = "child"): Item => ({
  type: "subAgentActivity",
  id,
  kind,
  agentThreadId,
  agentPath: "/root/worker",
});

function manyTurns(count: number): Turns {
  return Array.from({ length: count }, (_, turn) => ({
    id: `turn-${turn}`,
    items: [
      user(`u${turn}`),
      ...Array.from({ length: (turn % 5) * 9 }, (_unused, step) => command(`c${turn}-${step}`)),
      said(`a${turn}`),
    ],
  }));
}

const origins: Record<string, { parentThreadId?: string; forkedFromId?: string }> = {
  root: { forkedFromId: "before-rewind" },
  child: { parentThreadId: "root" },
  early: { parentThreadId: "before-rewind" },
  grandchild: { parentThreadId: "child" },
  "forked-child": { parentThreadId: "root", forkedFromId: "root" },
};

/** Answers like the app-server: by item, from the newest end, with a cursor that names an item. */
function threadHandlers(threads: Record<string, Turns>) {
  const requests: Array<{ method: string; limit?: number }> = [];
  const turnsOf = (threadId: string) => {
    const turns = threads[threadId];
    if (!turns) throw new Error("thread not found");
    return turns;
  };
  return {
    requests,
    handlers: {
      "thread/items/list": (raw: unknown) => {
        const { threadId, cursor, limit } = raw as ListParams;
        requests.push({ method: "items", limit });
        const items = turnsOf(threadId)
          .flatMap((turn) => turn.items.map((item) => ({ turnId: turn.id, item })))
          .toReversed();
        const start = cursor ? items.findIndex(({ item }) => item.id === cursor) + 1 : 0;
        const data = items.slice(start, start + limit).map(({ turnId, item }) => ({
          turnId,
          item,
          startedAtMs: item.liveAt ?? 1_700_000_000_000,
          completedAtMs: item.liveAt ?? 1_700_000_001_000,
        }));
        const more = start + limit < items.length;
        return { data, nextCursor: more ? data[data.length - 1].item.id : null };
      },
      "thread/read": (raw: unknown) => {
        const { threadId, includeTurns } = raw as { threadId: string; includeTurns: boolean };
        if (!includeTurns) return { thread: origins[threadId] ?? {} };
        requests.push({ method: "read" });
        return { thread: { turns: turnsOf(threadId) } };
      },
    },
  };
}

async function open(
  appServer: FakeCodexAppServer,
  purpose?: "history",
): Promise<{ session: CodexAppServerAgentSession; events: AgentStreamEvent[] }> {
  const config: AgentSessionConfig = { provider: "codex", cwd: CWD, model: "gpt-5.4" };
  const session = new CodexAppServerAgentSession(
    config,
    { sessionId: "root" },
    createTestLogger(),
    async () => appServer.child as ChildProcessWithoutNullStreams,
    {},
    false,
    false,
    false,
    undefined,
    purpose,
  );
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  await session.connect();
  return { session, events };
}

async function rowsOf(turns: Record<string, Turns>, paged: boolean) {
  const { handlers } = threadHandlers(turns);
  const { "thread/read": read } = handlers;
  const appServer = createFakeCodexAppServer(paged ? handlers : { "thread/read": read });
  const { session } = await open(appServer);
  const items = [];
  for await (const event of session.streamHistory())
    if (event.type === "timeline") items.push(event.item);
  await session.close();
  return items;
}

test("shows a paged thread exactly as it shows one read whole", async () => {
  const root = manyTurns(12);
  root[2].items.push(subAgent("s1", "started"));
  root[4].items.push(subAgent("s2", "interacted"));
  root[11].items.push(subAgent("s3", "interrupted"));
  // Started before a rewind, which made this thread out of another.
  root[1].items.push(subAgent("s4", "started", "early"));
  root[6].items.push(subAgent("s5", "interacted", "early"));
  const child = manyTurns(2);
  // Its own parent, and a thread that no longer exists.
  child[1].items.push(subAgent("s6", "interacted", "root"), subAgent("s7", "interacted", "gone"));
  const threads = { root, child, early: manyTurns(1) };
  const paged = await rowsOf(threads, true);
  expect(paged).toEqual(await rowsOf(threads, false));
  expect(await rowsOf({ ...threads, root: child }, true)).toEqual(
    await rowsOf({ ...threads, root: child }, false),
  );
  expect(
    paged.filter((item) => item.type === "tool_call" && item.status === "canceled"),
  ).toHaveLength(1);
});

test("numbers rows the same whether a client scrolls back or jumps", async () => {
  const { handlers, requests } = threadHandlers({ root: manyTurns(40) });
  const { session } = await open(createFakeCodexAppServer(handlers));
  const { conversation } = session.savedHistory!;
  const last = await conversation.readBackward({ endSeq: conversation.endSeq, limit: 20 });
  expect(requests.map(({ method }) => method)).not.toContain("read");
  expect(requests.length).toBeLessThan(5);

  const rows: AgentHistoryRow[] = [...last.rows];
  while (rows[0].seqStart > 1)
    rows.unshift(
      ...(await conversation.readBackward({ endSeq: rows[0].seqStart - 1, limit: 20 })).rows,
    );
  expect(rows).toHaveLength(manyTurns(40).flatMap(({ items }) => items).length);
  const prompts = await conversation.readPrompts!({ endSeq: conversation.endSeq });
  expect(prompts).toHaveLength(40);
  const jump = await conversation.readForward({ startSeq: prompts[7].seq, limit: 5 });
  expect(jump.rows).toEqual(
    rows.filter(({ seqEnd }) => seqEnd >= prompts[7].seq).slice(0, jump.rows.length),
  );
  await session.close();
});

test("opens one turn whose items are far larger together than a response may be", async () => {
  const images = Array.from({ length: 24 }, (_, i) => said(`big${i}`, "x".repeat(6 * MB)));
  const { handlers } = threadHandlers({
    root: [{ id: "turn", items: [user("u"), ...images] }],
  });
  const { session } = await open(createFakeCodexAppServer(handlers));
  const { conversation } = session.savedHistory!;
  const page = await conversation.readBackward({ endSeq: conversation.endSeq, limit: 3 });
  expect(page.rows.at(-1)?.item).toMatchObject({ messageId: "big23" });
  expect(await conversation.readPrompts!({ endSeq: conversation.endSeq })).toHaveLength(1);
  await session.close();
}, 30_000);

test("lists saved subagents and routes their later work to the row that started them", async () => {
  const root = manyTurns(3);
  root[0].items.push(subAgent("s1", "started"));
  const child = manyTurns(1);
  child[0].items.push(subAgent("s2", "started", "grandchild"));
  const { handlers } = threadHandlers({ root, child, grandchild: manyTurns(1) });
  const appServer = createFakeCodexAppServer(handlers);
  const { session, events } = await open(appServer);
  const subagents = await session.savedHistory!.listSubagents();
  expect(subagents).toEqual([
    expect.objectContaining({ type: "upsert", id: "child", parentSubagentId: null }),
    expect.objectContaining({ type: "upsert", id: "grandchild", parentSubagentId: "child" }),
  ]);
  const saved = (await session.savedHistory!.subagentConversation("child"))!;
  const { rows } = await saved.readBackward({ endSeq: saved.endSeq, limit: 0 });
  expect(rows.map(({ item }) => item.type)).toEqual([
    "user_message",
    "assistant_message",
    "tool_call",
  ]);

  events.length = 0;
  await session.startTurn("go on");
  appServer.says({ threadId: "child", itemId: "later", text: "more from the child" });
  await expect
    .poll(() => events.filter((event) => event.type === "provider_subagent").length)
    .toBeGreaterThan(0);
  expect(
    events.filter((event) => event.type === "timeline" && event.item.type === "assistant_message"),
  ).toEqual([]);
  await session.close();
});

test("rewinds to a prompt from before the chat was opened", async () => {
  const root = manyTurns(30);
  const { handlers } = threadHandlers({ root, "forked-thread": root.slice(0, 3) });
  const appServer = createFakeCodexAppServer({
    ...handlers,
    "thread/read": () => ({ thread: { historyMode: "paginated" } }),
  });
  const { session } = await open(appServer);
  await session.revertConversation({ messageId: "u3" });
  const fork = appServer.requests().find(({ method }) => method === "thread/fork");
  expect(fork?.params).toMatchObject({ beforeTurnId: "turn-3", excludeTurns: true });
  const { conversation } = session.savedHistory!;
  const { rows } = await conversation.readBackward({ endSeq: conversation.endSeq, limit: 0 });
  expect(rows.at(-1)?.item).toMatchObject({ messageId: "a2" });
  await session.close();
});

test("reads an archived chat without resuming it", async () => {
  const { handlers } = threadHandlers({ root: manyTurns(4) });
  const appServer = createFakeCodexAppServer(handlers);
  const { session } = await open(appServer, "history");
  const { conversation } = session.savedHistory!;
  const { rows } = await conversation.readBackward({ endSeq: conversation.endSeq, limit: 5 });
  expect(rows.at(-1)?.item).toMatchObject({ messageId: "a3" });
  expect(appServer.requests().map(({ method }) => method)).not.toContain("thread/resume");
  await session.close();
});

test("shows a subagent's contact with another one of its parent's", async () => {
  const root = manyTurns(1);
  root[0].items.push(subAgent("s1", "started"), subAgent("s2", "started", "forked-child"));
  const { handlers } = threadHandlers({
    root,
    child: manyTurns(1),
    "forked-child": [{ id: "turn", items: [user("u"), subAgent("s3", "interacted")] }],
  });
  const { session } = await open(createFakeCodexAppServer(handlers));
  const saved = (await session.savedHistory!.subagentConversation("forked-child"))!;
  const { rows } = await saved.readBackward({ endSeq: saved.endSeq, limit: 0 });
  expect(rows.map(({ item }) => item.type)).toEqual(["user_message", "tool_call"]);
  await session.close();
});

const AGENT_ID = "00000000-0000-4000-8000-000000000002";

/** Every opening gets an app-server of its own, like the real ones. */
function managerFor(serverFor: (opening: number) => FakeCodexAppServer) {
  const logger = createTestLogger();
  let openings = 0;
  const client: AgentClient = Object.create(new CodexAppServerAgentClient(logger), {
    resumeSession: {
      value: async () => (await open(serverFor((openings += 1)))).session,
    },
  });
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const handle = { provider: "codex" as const, sessionId: "root", nativeHandle: "root" };
  const resume = () => manager.resumeAgentFromPersistence(handle, { cwd: tmpdir() }, AGENT_ID);
  return { manager, resume };
}

test.each(["closed and opened again", "reloaded with its timeline kept"])(
  "reads older history and subagents of a chat that was %s",
  async (how) => {
    const root = manyTurns(30);
    root[0].items.push(subAgent("s1", "started"));
    const { handlers } = threadHandlers({ root, child: manyTurns(30) });
    const { manager, resume } = managerFor(() => createFakeCodexAppServer(handlers));
    await resume();
    await manager.hydrateTimelineFromProvider(AGENT_ID);
    await manager.loadProviderSubagents(AGENT_ID);
    const latest = await manager.readTimeline(AGENT_ID, { direction: "tail", limit: 20 });

    if (how === "closed and opened again") {
      await manager.closeAgent(AGENT_ID);
      await resume();
      await manager.hydrateTimelineFromProvider(AGENT_ID);
    } else await manager.reloadAgentSession(AGENT_ID);

    const whole = await manager.readTimeline(AGENT_ID, { direction: "tail", limit: 0 });
    expect(whole.rows[0].item).toMatchObject({ text: "prompt u0" });
    expect(whole.rows.slice(-latest.rows.length)).toEqual(latest.rows);
    const child = await manager.readProviderSubagentTimeline(AGENT_ID, "child", { limit: 0 });
    expect(child.rows).toHaveLength(whole.rows.length - 1);
    await manager.closeAgent(AGENT_ID);
  },
);

test("lists subagents after reopening when closing cut the first listing short", async () => {
  const root = manyTurns(3);
  root[0].items.push(subAgent("s1", "started"));
  const { handlers } = threadHandlers({ root, child: manyTurns(30) });
  const { "thread/items/list": list } = handlers;
  let askedForChild = () => {};
  const asked = new Promise<void>((resolve) => (askedForChild = resolve));
  const stuck = (raw: unknown) => {
    if ((raw as ListParams).threadId !== "child") return list(raw);
    askedForChild();
    return new Promise(() => {});
  };
  const { manager, resume } = managerFor((opening) =>
    createFakeCodexAppServer(
      opening === 1 ? { ...handlers, "thread/items/list": stuck } : handlers,
    ),
  );
  await resume();
  await manager.hydrateTimelineFromProvider(AGENT_ID);
  await asked;
  await manager.closeAgent(AGENT_ID);
  await resume();
  expect((await manager.loadProviderSubagents(AGENT_ID)).map(({ id }) => id)).toEqual(["child"]);
  // The list came from the second session, which is now closed too.
  await manager.closeAgent(AGENT_ID);
  await resume();
  const { rows } = await manager.readProviderSubagentTimeline(AGENT_ID, "child", { limit: 0 });
  expect(rows).toHaveLength(manyTurns(30).flatMap(({ items }) => items).length);
  await manager.closeAgent(AGENT_ID);
});

function gate() {
  let release = () => {};
  const opened = new Promise<void>((resolve) => (release = resolve));
  return { open: () => release(), opened };
}

/** A chat whose subagents can't be listed until `listing` is opened. */
async function openWhileListing(root = manyTurns(3), child = manyTurns(1)) {
  root[0].items.push(subAgent("s1", "started"));
  const { handlers } = threadHandlers({ root, child });
  const { "thread/items/list": list } = handlers;
  const listing = gate();
  let turns = 0;
  const appServer: FakeCodexAppServer = createFakeCodexAppServer({
    ...handlers,
    "thread/items/list": async (raw: unknown) => {
      if ((raw as ListParams).threadId === "child") await listing.opened;
      return list(raw);
    },
    "turn/start": () => {
      appServer.startsTurn({ threadId: "root", turnId: `live-${(turns += 1)}` });
      return {};
    },
    "turn/interrupt": () => {
      appServer.completeTurn({ threadId: "root", status: "interrupted" });
      return {};
    },
  });
  const { manager, resume } = managerFor(() => appServer);
  await resume();
  await manager.hydrateTimelineFromProvider(AGENT_ID);
  const send = async (text: string) => {
    const run = await manager.replaceAgentRun(AGENT_ID, text, { clientMessageId: text });
    // Like the daemon, which only logs a run that fails.
    void (async () => {
      for await (const _event of run);
    })().catch(() => {});
  };
  const sent = () =>
    appServer
      .requests()
      .filter(({ method }) => method === "turn/start")
      .map(({ params }) => (params as { input: Array<{ text: string }> }).input[0].text);
  const prompts = async () =>
    (await manager.readTimeline(AGENT_ID, { direction: "tail", limit: 0 })).rows
      .flatMap(({ item }) => (item.type === "user_message" ? [item.text] : []))
      .slice(3);
  return { appServer, manager, listing, send, sent, prompts };
}

const LISTING_LEFT = [
  { left: "a little", ms: 300 },
  { left: "more than the manager waits", ms: 5_000 },
];

test.each(LISTING_LEFT)(
  "sends both prompts while subagents are listed, with $left of that left",
  async ({ ms }) => {
    const { manager, listing, send, sent, prompts } = await openWhileListing();
    setTimeout(listing.open, ms).unref();
    await send("first");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await send("second");
    await expect.poll(sent).toEqual(["first", "second"]);
    await expect.poll(prompts).toEqual(["first", "second"]);
    expect(manager.getAgent(AGENT_ID)).toMatchObject({ lifecycle: "running" });
    listing.open();
    await manager.closeAgent(AGENT_ID);
  },
  10_000,
);

test.each(LISTING_LEFT)(
  "cancels a prompt while subagents are listed, with $left of that left",
  async ({ ms }) => {
    const { manager, listing, send, prompts } = await openWhileListing();
    setTimeout(listing.open, ms).unref();
    await send("first");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await manager.cancelAgentRun(AGENT_ID)).toEqual({ status: "settled" });
    await expect.poll(() => manager.getAgent(AGENT_ID)?.lifecycle).toBe("idle");
    expect(manager.getAgent(AGENT_ID)?.lastError).toBeUndefined();
    expect(await prompts()).toEqual(["first"]);
    listing.open();
    await manager.closeAgent(AGENT_ID);
  },
  10_000,
);

test("shows what a saved subagent does while subagents are listed once, after its saved rows", async () => {
  const child = manyTurns(1);
  const { appServer, manager, listing, send, sent } = await openWhileListing(manyTurns(3), child);
  await send("go on");
  await expect.poll(sent).toHaveLength(1);
  const contact = { parentThreadId: "root", callId: "s2", threadId: "child", agentPath: "/w" };
  appServer.completesSubAgentActivity({ ...contact, kind: "interacted" });
  appServer.says({ threadId: "child", itemId: "later", text: "more from the child" });
  appServer.says({ threadId: "new", itemId: "n1", text: "from a new one" });
  appServer.startsSubAgent({ ...contact, callId: "s3", threadId: "new" });
  // The app-server has saved it too by the time the child is read.
  child[0].items.push({ ...said("later", "more from the child"), liveAt: Date.now() + 1_000 });
  await expect
    .poll(async () => {
      const { rows } = await manager.readProviderSubagentTimeline(AGENT_ID, "new", { limit: 0 });
      return rows.map(({ item }) => item);
    })
    .toEqual([expect.objectContaining({ text: "from a new one" })]);
  appServer.completeTurn({ threadId: "root" });
  await expect.poll(() => manager.getAgent(AGENT_ID)?.lifecycle).toBe("idle");
  listing.open();

  expect((await manager.loadProviderSubagents(AGENT_ID)).map(({ id }) => id).toSorted()).toEqual([
    "child",
    "new",
  ]);
  // Time for the held events to follow the list.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const saved = await manager.readProviderSubagentTimeline(AGENT_ID, "child", { limit: 0 });
  expect(saved.rows.map(({ item }) => ("text" in item ? item.text : item.type))).toEqual([
    "prompt u0",
    "answer a0",
    "more from the child",
  ]);
  const { rows } = await manager.readTimeline(AGENT_ID, { direction: "tail", limit: 0 });
  const callIds = rows.flatMap(({ item }) =>
    item.type === "tool_call" && item.detail.type === "sub_agent" ? [item.callId] : [],
  );
  expect(new Set(callIds)).toEqual(new Set(["s1", "s3"]));
  await manager.closeAgent(AGENT_ID);
});

test("keeps the rows of a turn sent right after opening out of the saved ones", async () => {
  const root = manyTurns(3);
  const { handlers } = threadHandlers({ root });
  const { session } = await open(
    createFakeCodexAppServer({
      ...handlers,
      "thread/items/list": async (raw: unknown) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return handlers["thread/items/list"](raw);
      },
      "turn/start": () => {
        root.push({ id: "live", items: [user("live"), said("live-answer")] });
        return {};
      },
    }),
  );
  await session.startTurn("go on");
  const { conversation } = session.savedHistory!;
  const { rows } = await conversation.readBackward({ endSeq: conversation.endSeq, limit: 1 });
  expect(rows.at(-1)?.item).toMatchObject({ messageId: "a2" });
  await session.close();
});

test("lists subagents again when somebody asks after the first try failed", async () => {
  const root = manyTurns(30);
  root[0].items.push(subAgent("s1", "started"));
  const { handlers } = threadHandlers({ root, child: manyTurns(1) });
  const { "thread/items/list": list } = handlers;
  let isBroken = true;
  const { manager, resume } = managerFor(() =>
    createFakeCodexAppServer({
      ...handlers,
      "thread/items/list": async (raw: unknown) => {
        const page = list(raw);
        // The oldest page, which opening the chat doesn't need.
        if (isBroken && page.data.some(({ item }) => item.id === "u0"))
          throw new Error("disk busy");
        return page;
      },
    }),
  );
  await resume();
  await manager.hydrateTimelineFromProvider(AGENT_ID);
  expect(await manager.loadProviderSubagents(AGENT_ID)).toEqual([]);
  isBroken = false;
  expect(await manager.loadProviderSubagents(AGENT_ID)).toMatchObject([{ id: "child" }]);
  await manager.closeAgent(AGENT_ID);
});

test("pages a thread although the check for it failed once", async () => {
  const { handlers } = threadHandlers({ root: manyTurns(3) });
  let checks = 0;
  const { session } = await open(
    createFakeCodexAppServer({
      ...handlers,
      "thread/items/list": async (raw: unknown) => {
        if ((checks += 1) === 1) throw new Error("disk busy");
        return handlers["thread/items/list"](raw);
      },
    }),
  );
  expect(session.savedHistory).not.toBeNull();
  await session.close();
});
