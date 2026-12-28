import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { readClaudeHistoryEntries } from "./history-reader.js";

describe("readClaudeHistoryEntries", () => {
  let tempRoot: string;

  async function read(contents: string): Promise<unknown[]> {
    const file = path.join(tempRoot, "transcript.jsonl");
    writeFileSync(file, contents);
    const entries: unknown[] = [];
    for await (const entry of readClaudeHistoryEntries(file)) entries.push(entry);
    return entries;
  }

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), "claude-history-reader-"));
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  test("keeps records intact when they span several read chunks", async () => {
    // Three-byte characters put a chunk boundary inside a character.
    const long = { type: "user", text: "€".repeat(1024 * 1024) };
    const after = { type: "assistant", text: "next" };

    const entries = await read(`${JSON.stringify(long)}\n${JSON.stringify(after)}\n`);

    // Compared by equality first: a failed deep diff of the long text would take minutes.
    expect(entries).toHaveLength(2);
    expect((entries[0] as { text: string }).text === long.text).toBe(true);
    expect(entries[1]).toEqual(after);
  });

  test("reads a last line without a newline and skips a corrupt one before it", async () => {
    expect(await read('{"type":"user"}\r\n{"type":"us\n\n{"type":"assistant"}')).toEqual([
      { type: "user" },
      { type: "assistant" },
    ]);
  });
});
