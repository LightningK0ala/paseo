import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const IMAGE = { data: "YWJjMTIz", mimeType: "image/png" };

describe.skipIf(process.platform === "win32")("materializeProviderImage", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "provider-image-"));
    vi.stubEnv("TMPDIR", root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** Loads the module afresh, as a restarted daemon does. */
  async function materializeInNewProcess(): Promise<string> {
    vi.resetModules();
    const { materializeProviderImage } = await import("./provider-image-output.js");
    return materializeProviderImage(IMAGE).path;
  }

  test("writes image attachments under a private temp directory", async () => {
    const file = await materializeInNewProcess();

    expect(path.basename(path.dirname(file))).toMatch(/^paseo-attachments-/);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(file).size).toBe(6);
  });

  test("keeps one copy of an image across daemon restarts", async () => {
    const first = await materializeInNewProcess();
    const second = await materializeInNewProcess();

    expect(second).toBe(first);
    expect(readdirSync(root)).toHaveLength(1);
    expect(readdirSync(path.dirname(first))).toEqual([path.basename(first)]);
  });

  test("does not write through a link somebody else left at the shared path", async () => {
    const shared = path.dirname(await materializeInNewProcess());
    rmSync(shared, { recursive: true });
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, shared);

    const file = await materializeInNewProcess();

    expect(path.dirname(file)).not.toBe(shared);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});
