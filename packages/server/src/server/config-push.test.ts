import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { loadConfig } from "./config.js";

const roots: string[] = [];

async function createPaseoHome(config: unknown): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-config-push-"));
  roots.push(root);
  const paseoHome = path.join(root, ".paseo");
  await mkdir(paseoHome, { recursive: true });
  await writeFile(path.join(paseoHome, "config.json"), JSON.stringify(config, null, 2));
  return paseoHome;
}

describe("daemon push config", () => {
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  test("push stays on when config.json does not mention it", async () => {
    const home = await createPaseoHome({ version: 1, daemon: { listen: "127.0.0.1:6767" } });
    expect(loadConfig(home, { env: {} }).pushEnabled).toBe(true);
  });

  test("daemon.push.enabled false in config.json turns push off", async () => {
    const home = await createPaseoHome({ version: 1, daemon: { push: { enabled: false } } });
    expect(loadConfig(home, { env: {} }).pushEnabled).toBe(false);
  });

  test("PASEO_PUSH_ENABLED overrides config.json and is reported as an override", async () => {
    const home = await createPaseoHome({ version: 1, daemon: { push: { enabled: true } } });
    const config = loadConfig(home, { env: { PASEO_PUSH_ENABLED: "false" } });
    expect(config.pushEnabled).toBe(false);
    expect(config.configReload?.overrideControlledPaths).toContain("daemon.push.enabled");
  });
});
