import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager } from "../agent-manager.js";
import type { AgentClient, AgentSession, AgentSessionConfig } from "../agent-sdk-types.js";
import { FakeRewindSession, REWIND_TEST_CAPABILITIES } from "./test-rewind-session.js";

class FakeRewindClient implements AgentClient {
  readonly provider = "claude";
  readonly capabilities = REWIND_TEST_CAPABILITIES;

  constructor(readonly session: FakeRewindSession) {}

  async createSession(_config: AgentSessionConfig): Promise<AgentSession> {
    return this.session;
  }

  async resumeSession(): Promise<AgentSession> {
    return this.session;
  }

  async fetchCatalog(_options: FetchCatalogOptions) {
    return { models: [], modes: [] };
  }

  async isAvailable() {
    return true;
  }
}

class RewindHistoryGate {
  private gate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;

  hold(): void {
    this.gate = new Promise<void>((resolve) => {
      this.releaseGate = resolve;
    });
  }

  release(): void {
    this.releaseGate?.();
    this.releaseGate = null;
    this.gate = null;
  }

  async wait(): Promise<void> {
    await this.gate;
  }
}

async function createRewindHarness(options: { historyGate?: RewindHistoryGate } = {}) {
  const session = new FakeRewindSession(options.historyGate?.wait.bind(options.historyGate));
  const manager = new AgentManager({
    clients: { claude: new FakeRewindClient(session) },
    logger: createTestLogger(),
    idFactory: () => "00000000-0000-4000-8000-000000000901",
  });
  const agent = await manager.createAgent(
    {
      provider: "claude",
      cwd: process.cwd(),
    },
    undefined,
    { workspaceId: undefined },
  );
  return { manager, session, agentId: agent.id };
}

describe("AgentManager rewind", () => {
  test("rewinds the conversation and rehydrates the timeline", async () => {
    const { manager, session, agentId } = await createRewindHarness();

    await manager.rewind(agentId, "message-1", "conversation");

    expect(session.recordedRewinds).toEqual([{ mode: "conversation", messageId: "message-1" }]);
    expect(session.historyReadCount).toBe(1);
    expect(manager.fetchTimeline(agentId, { limit: 0 }).rows.map((row) => row.item)).toEqual([
      { type: "user_message", text: "before", messageId: "message-1" },
    ]);
  });

  test("replaces the canonical epoch without replaying reconstructed parent rows", async () => {
    const { manager, session, agentId } = await createRewindHarness();
    const history = Array.from({ length: 250 }, (_, index) => ({
      type: "assistant_message" as const,
      text: `rewound ${index}`,
    }));
    session.history = history;
    const epochBefore = manager.fetchTimeline(agentId, { limit: 0 }).epoch;
    const events: string[] = [];
    const unsubscribe = manager.subscribe((event) => events.push(event.type), {
      replayState: false,
    });

    await manager.rewind(agentId, "message-1", "conversation");
    unsubscribe();

    const replacement = manager.fetchTimeline(agentId, { limit: 0 });
    expect(replacement.epoch).not.toBe(epochBefore);
    expect(replacement.rows).toEqual([
      expect.objectContaining({
        seq: 250,
        seqStart: 1,
        seqEnd: 250,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 250 }],
        item: {
          type: "assistant_message",
          text: history.map((item) => item.text).join(""),
        },
      }),
    ]);
    expect(events.filter((type) => type === "agent_stream")).toEqual([]);
  });

  test("rewinds files without rehydrating the conversation timeline", async () => {
    const { manager, session, agentId } = await createRewindHarness();

    await manager.rewind(agentId, "message-1", "files");

    expect(session.recordedRewinds).toEqual([{ mode: "files", messageId: "message-1" }]);
    expect(session.historyReadCount).toBe(0);
  });

  test("aborts an in-flight turn before rewinding", async () => {
    const { manager, session, agentId } = await createRewindHarness();
    const run = manager.streamAgent(agentId, "keep working");
    await run.next();

    await manager.rewind(agentId, "message-1", "files");

    expect(session.aborted).toBe(true);
    expect(session.recordedRewinds).toEqual([{ mode: "files", messageId: "message-1" }]);
  });

  test("does not rewind when the in-flight turn rejects cancellation", async () => {
    class RejectingInterruptSession extends FakeRewindSession {
      override async interrupt(): Promise<void> {
        throw new Error("provider still owns the active turn");
      }
    }

    const session = new RejectingInterruptSession();
    const manager = new AgentManager({
      clients: { claude: new FakeRewindClient(session) },
      logger: createTestLogger(),
      idFactory: () => "00000000-0000-4000-8000-000000000902",
    });
    const agent = await manager.createAgent({ provider: "claude", cwd: process.cwd() }, undefined, {
      workspaceId: undefined,
    });
    const run = manager.streamAgent(agent.id, "keep working");
    await run.next();

    await expect(manager.rewind(agent.id, "message-1", "files")).rejects.toThrow(
      `Cannot rewind agent ${agent.id} because its active run cancellation was not acknowledged`,
    );
    expect(session.recordedRewinds).toEqual([]);
    expect(manager.getAgent(agent.id)).toMatchObject({
      lifecycle: "running",
      activeForegroundTurnId: "turn-1",
    });
  });

  test("blocks new prompts until the rehydrate epoch broadcasts", async () => {
    const historyGate = new RewindHistoryGate();
    historyGate.hold();
    const { manager, agentId } = await createRewindHarness({ historyGate });

    const rewind = manager.rewind(agentId, "message-1", "both");

    expect(() => manager.streamAgent(agentId, "too early")).toThrow(
      "Agent 00000000-0000-4000-8000-000000000901 already has an active run",
    );

    historyGate.release();
    await rewind;
  });
});

describe("using an agent while its rewind is still loading", () => {
  /** A provider that switches to the forked session, then reads its history for as long as told. */
  class SlowRewindSession extends FakeRewindSession {
    sessionId = "session-before";
    readonly prompts: string[] = [];
    finishLoading: () => void = () => {};

    override async revertConversation(input: { messageId: string }): Promise<void> {
      await super.revertConversation(input);
      await new Promise<void>((resolve) => {
        this.finishLoading = resolve;
      });
      this.sessionId = "session-after";
      this.history = [{ type: "user_message", text: "after", messageId: "message-1" }];
    }

    override describePersistence() {
      return { provider: this.provider, sessionId: this.sessionId };
    }

    override async startTurn(prompt?: unknown): Promise<{ turnId: string }> {
      this.prompts.push(String(prompt));
      return super.startTurn();
    }
  }

  class SlowRewindClient extends FakeRewindClient {
    readonly resumedSessionIds: string[] = [];

    override async resumeSession(handle?: { sessionId: string }): Promise<AgentSession> {
      this.resumedSessionIds.push(handle?.sessionId ?? "");
      return this.session;
    }
  }

  async function startSlowRewind() {
    const session = new SlowRewindSession();
    const client = new SlowRewindClient(session);
    const manager = new AgentManager({ clients: { claude: client }, logger: createTestLogger() });
    const { id } = await manager.createAgent(
      { provider: "claude", cwd: process.cwd() },
      undefined,
      {
        workspaceId: undefined,
      },
    );
    await manager.appendTimelineItem(id, { type: "assistant_message", text: "visible" });
    const rewind = manager.rewind(id, "message-1", "conversation").then(
      () => "completed",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(0);
    const texts = () =>
      manager
        .fetchTimeline(id, { limit: 0 })
        .rows.map(({ item }) => ("text" in item ? item.text : item.type));
    return { session, client, manager, id, rewind, texts };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("a prompt waits for the rewind and runs on the rewound conversation", async () => {
    const { session, manager, id, rewind, texts } = await startSlowRewind();

    // The turn starts when its stream is first read.
    const turnStarted = manager.replaceAgentRun(id, "next prompt").then((run) => run.next());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(session.prompts).toEqual([]);

    session.finishLoading();
    expect(await rewind).toBe("completed");
    await turnStarted;

    expect(session.prompts).toEqual(["next prompt"]);
    expect(texts()[0]).toBe("after");
  });

  test("a reload waits for the rewind and reopens the rewound session", async () => {
    const { session, client, manager, id, rewind, texts } = await startSlowRewind();

    const reload = manager.reloadAgentSession(id);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.resumedSessionIds).toEqual([]);

    session.finishLoading();
    expect(await rewind).toBe("completed");
    await reload;

    expect(client.resumedSessionIds).toEqual(["session-after"]);
    expect(texts()).toEqual(["after"]);
  });

  test("a stuck rewind is abandoned, and cannot replace the timeline later", async () => {
    const { session, manager, id, rewind, texts } = await startSlowRewind();

    // The turn starts when its stream is first read.
    const turnStarted = manager.replaceAgentRun(id, "next prompt").then((run) => run.next());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await rewind).toBe("Rewind did not finish in time");
    await turnStarted;
    expect(session.prompts).toEqual(["next prompt"]);

    session.finishLoading();
    await vi.advanceTimersByTimeAsync(0);

    expect(texts()[0]).toBe("visible");
  });
});
