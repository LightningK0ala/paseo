import { V2Timeline } from "./timeline.js";

import type { SessionInfo } from "@opencode/client";

import type { AgentStreamEvent } from "../../../agent-sdk-types.js";

import type { ProviderSubagentInputEvent } from "../../../provider-subagents/store.js";

import type { HistoryNotice } from "../../../cursor-history-source.js";
import { lastTurn, newestMessageId, openCodeHistorySource, unsettledMessages } from "./history.js";
import type { AgentHistory, AgentHistorySource } from "../../../agent-history-source.js";

import type { V2Api } from "./api.js";
interface ChildrenOptions {
  client(): V2Api;
  id: string;
  emit(event: AgentStreamEvent): void;
  reconcilePermissions(id: string): Promise<void>;
  bindChild?: (id: string) => void;
  /** Whether the session is still being opened, so that what a child has so far is saved history. */
  isOpening(): boolean;
}

async function* childSessions(client: V2Api, parentID: string): AsyncGenerator<SessionInfo> {
  let cursor: string | undefined;
  do {
    const page = await client.session.list({
      ...(cursor ? { cursor } : { parentID }),
      limit: 100,
    });
    yield* page.data;
    cursor = page.cursor.next ?? undefined;
  } while (cursor);
}

function describeChild(
  info: SessionInfo,
  input: { rootID: string; isActive: boolean },
): Extract<ProviderSubagentInputEvent, { type: "upsert" }> {
  let status: "running" | "failed" | "canceled" | "completed" = "completed";
  if (input.isActive) status = "running";
  else if (info.outcome === "failed") status = "failed";
  else if (info.outcome === "interrupted") status = "canceled";
  return {
    type: "upsert",
    id: info.id,
    parentSubagentId: info.parentID === input.rootID ? null : info.parentID,
    title: info.title ?? null,
    status,
    cwd: info.location.directory,
    timestamp: new Date(info.time.updated).toISOString(),
  };
}

export class OpenCodeHistory implements AgentHistory {
  readonly conversation: AgentHistorySource;
  // What a child adds after it was listed arrives live, so its saved conversation ends there.
  private readonly newestIds = new Map<string, string>();

  constructor(
    private connect: () => Promise<V2Api>,
    private readonly rootID: string,
    notices: HistoryNotice[],
  ) {
    this.conversation = openCodeHistorySource(() => this.connect(), rootID, { notices });
  }

  continueThrough(next: AgentHistory): void {
    if (next instanceof OpenCodeHistory) this.connect = next.connect;
  }

  async listSubagents(): Promise<ProviderSubagentInputEvent[]> {
    const client = await this.connect();
    const active = await client.session.active();
    const events: ProviderSubagentInputEvent[] = [];
    const list = async (parentID: string) => {
      for await (const info of childSessions(client, parentID)) {
        const newestId = await newestMessageId(client, info.id);
        if (newestId) this.newestIds.set(info.id, newestId);
        events.push(
          describeChild(info, { rootID: this.rootID, isActive: Boolean(active[info.id]) }),
        );
        await list(info.id);
      }
    };
    await list(this.rootID);
    return events;
  }

  async subagentConversation(id: string): Promise<AgentHistorySource | null> {
    const newestId = this.newestIds.get(id);
    return newestId ? openCodeHistorySource(() => this.connect(), id, { newestId }) : null;
  }
}
export class SessionChildren {
  private readonly children = new Map<string, V2Timeline>();
  private readonly childStates = new Map<string, string>();
  constructor(private readonly options: ChildrenOptions) {}
  async observe(event: import("@opencode/client").OpenCodeEvent) {
    if (
      event.type === "session.created" &&
      event.data.parentID &&
      (event.data.parentID === this.options.id || this.children.has(event.data.parentID))
    ) {
      await this.reconcile(event.data.parentID);
    }
    if (
      "sessionID" in event.data &&
      typeof event.data.sessionID === "string" &&
      this.children.has(event.data.sessionID)
    ) {
      await this.reconcileChild(
        await this.options.client().session.get({ sessionID: event.data.sessionID }),
      );
    }
  }
  async reconcile(parentID: string) {
    for await (const child of childSessions(this.options.client(), parentID)) {
      await this.reconcileChild(child);
      await this.reconcile(child.id);
    }
  }
  private async reconcileChild(info: SessionInfo) {
    await this.options.reconcilePermissions(info.id);
    let timeline = this.children.get(info.id);
    if (!timeline) {
      timeline = new V2Timeline();
      if (this.options.isOpening())
        timeline.startAfter(await lastTurn(this.options.client(), info.id));
      this.children.set(info.id, timeline);
      this.options.bindChild?.(info.id);
    }
    const active = await this.options.client().session.active();
    const presentation = describeChild(info, {
      rootID: this.options.id,
      isActive: Boolean(active[info.id]),
    });
    const signature = JSON.stringify(presentation);
    if (this.childStates.get(info.id) !== signature) {
      this.childStates.set(info.id, signature);
      this.options.emit({ type: "provider_subagent", provider: "opencode", event: presentation });
    }
    const unsettled = await unsettledMessages(this.options.client(), info.id, timeline);
    for (const event of timeline.messages(unsettled.messages, unsettled.after)) {
      if (event.type === "timeline")
        this.options.emit({
          type: "provider_subagent",
          provider: "opencode",
          event: { type: "timeline", id: info.id, item: event.item, timestamp: event.timestamp },
        });
    }
  }
}
