import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import { ClaudeSessionHistory } from "./session-history.js";

let root: string;
let transcriptPath: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "claude-session-history-"));
  transcriptPath = path.join(root, "session.jsonl");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function openHistory(transcript: string): ClaudeSessionHistory {
  return new ClaudeSessionHistory({
    transcriptPath,
    size: Buffer.byteLength(transcript),
    createConverter: () => ({
      convert: (entry) => [{ type: "user_message", text: String(entry.message?.content) }],
      openToolCalls: new Map(),
    }),
    onEndConverted: () => {},
    isPrompt: (entry) => entry.type === "user",
    isToolResult: () => false,
    labelSubagentCard: (item) => item,
  });
}

function lines(...records: unknown[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

function user(uuid: string, content: string) {
  return { type: "user", uuid, message: { role: "user", content } };
}

test("reads the transcript again after a read that failed", async () => {
  const transcript = lines(user("first", "hello"));
  const history = openHistory(transcript);
  await expect(history.rewindAnchors()).rejects.toThrow("ENOENT");

  writeFileSync(transcriptPath, transcript);

  expect(await history.rewindAnchors()).toEqual([
    { userMessageId: "first", assistantMessageId: null },
  ]);
});

test("lists a prompt once when its two records are not read together", async () => {
  // Long enough to be converted alone, apart from the copy written when Claude read it.
  const long = "x".repeat(9 * 1024 * 1024);
  const attachment = {
    type: "queued_command",
    commandMode: "prompt",
    source_uuid: "sent",
    prompt: long,
  };
  const transcript = lines(
    user("first", "hello"),
    { type: "attachment", uuid: "queued", attachment },
    user("sent", long),
  );
  writeFileSync(transcriptPath, transcript);
  const { conversation } = openHistory(transcript);

  const prompts = await conversation.readPrompts?.({ endSeq: conversation.endSeq });

  expect(prompts?.map(({ text }) => text.length)).toEqual([5, long.length]);
});
