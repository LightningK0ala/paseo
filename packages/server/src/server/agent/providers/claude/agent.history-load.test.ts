import { execFile } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { ClaudeAgentClient } from "./agent.js";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import { claudeProjectDirSync } from "./project-dir.js";

/**
 * A resumed Claude agent whose transcript is missing or unreadable opens with an empty timeline.
 * The daemon log at its default level has to say which, and where it looked.
 */

const SESSION_ID = "history-load-session";

interface LogRecord {
  level: number;
  msg: string;
  sessionId?: string;
  historyPath?: string;
  err?: { message?: string };
}

describe("ClaudeAgentSession persisted history load", () => {
  let tempRoot: string;
  let cwd: string;
  let configDir: string;
  let records: LogRecord[];

  async function resume(): Promise<AgentStreamEvent[]> {
    const client = new ClaudeAgentClient({
      logger: pino({ level: "info" }, { write: (line: string) => records.push(JSON.parse(line)) }),
      queryFactory: vi.fn(() => {
        throw new Error("history load must not start a query");
      }),
      resolveVersion: async () => "2.1.220",
    });
    const session = await client.resumeSession(
      { provider: "claude", sessionId: SESSION_ID },
      { cwd },
    );
    const events: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) events.push(event);
    await session.close();
    return events;
  }

  function writeTranscript(file: string, entries: unknown[]): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "");
    for (const entry of entries) appendFileSync(file, `${JSON.stringify(entry)}\n`);
  }

  function transcriptPath(): string {
    return path.join(claudeProjectDirSync(cwd, { configDir }), `${SESSION_ID}.jsonl`);
  }

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), "claude-history-load-"));
    cwd = path.join(tempRoot, "repo");
    configDir = path.join(tempRoot, "claude-config");
    mkdirSync(cwd, { recursive: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    records = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("logs the resolved transcript path when the transcript does not exist", async () => {
    await resume();

    expect(records).toContainEqual(
      expect.objectContaining({
        level: pino.levels.values.info,
        msg: "No Claude transcript to load history from",
        sessionId: SESSION_ID,
        historyPath: transcriptPath(),
      }),
    );
  });

  test("logs a warning with the error when the transcript cannot be read", async () => {
    // A directory at the transcript path exists but cannot be read as a file.
    mkdirSync(transcriptPath(), { recursive: true });

    await resume();

    expect(records).toContainEqual(
      expect.objectContaining({
        level: pino.levels.values.warn,
        msg: "Failed to load Claude history from transcript",
        sessionId: SESSION_ID,
        historyPath: transcriptPath(),
        err: expect.objectContaining({ message: expect.stringContaining("EISDIR") }),
      }),
    );
  });

  // chmod does not remove read access on Windows, or for root.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "logs a warning with the error when Claude's project folders cannot be listed",
    async () => {
      // The transcript is not under cwd's folder, so the lookup lists the other project folders.
      mkdirSync(path.join(configDir, "projects"), { recursive: true });
      chmodSync(path.join(configDir, "projects"), 0o000);

      try {
        await resume();
      } finally {
        chmodSync(path.join(configDir, "projects"), 0o755);
      }

      expect(records).toContainEqual(
        expect.objectContaining({
          level: pino.levels.values.warn,
          msg: "Failed to load Claude history from transcript",
          sessionId: SESSION_ID,
          err: expect.objectContaining({ message: expect.stringContaining("EACCES") }),
        }),
      );
    },
  );

  test("loads transcripts that together are larger than the heap", async () => {
    const subagentIds = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"];
    const screenshot = "A".repeat(1024 * 1024);
    writeTranscript(
      transcriptPath(),
      subagentIds.map((id) => ({
        type: "assistant",
        uuid: `call-${id}`,
        message: {
          content: [{ type: "tool_use", id: `toolu_${id}`, name: "Agent", input: { name: id } }],
        },
      })),
    );
    const subagentDir = path.join(path.dirname(transcriptPath()), SESSION_ID, "subagents");
    for (const id of subagentIds) {
      // toolUseResult repeats the tool_result's payload; history never shows it.
      const toolResults = Array.from({ length: 32 }, (_, index) => ({
        isSidechain: true,
        agentId: id,
        type: "user",
        uuid: `${id}-${index}`,
        message: { content: [{ type: "tool_result", tool_use_id: `${id}-${index}`, content: "" }] },
        toolUseResult: { base64: screenshot },
      }));
      writeTranscript(path.join(subagentDir, `agent-${id}.jsonl`), toolResults);
      writeFileSync(
        path.join(subagentDir, `agent-${id}.meta.json`),
        JSON.stringify({ toolUseId: `toolu_${id}` }),
      );
    }

    const { stdout } = await promisify(execFile)(process.execPath, [
      "--max-old-space-size=200",
      "--import",
      "tsx",
      fileURLToPath(new URL("./test-fixtures/load-history.ts", import.meta.url)),
      SESSION_ID,
      cwd,
    ]);

    // Per subagent: its card in the parent, its descriptor, and its 32 tool results.
    expect(JSON.parse(stdout)).toEqual({ events: subagentIds.length * 34 });
  }, 60_000);

  test("does not replay recorded API requests as conversation", async () => {
    const toolUse = { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } };
    writeTranscript(transcriptPath(), [
      { type: "user", uuid: "user-1", message: { role: "user", content: "List the files" } },
      {
        type: "api-request-blob",
        sessionId: SESSION_ID,
        hash: "abc",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Listing." }, toolUse],
        },
      },
      {
        type: "assistant",
        uuid: "assistant-1",
        message: { role: "assistant", content: [{ type: "text", text: "Listing." }, toolUse] },
      },
    ]);

    const events = await resume();

    expect(events.map((event) => event.type === "timeline" && event.item.type)).toEqual([
      "user_message",
      "assistant_message",
      "tool_call",
    ]);
  });
});
