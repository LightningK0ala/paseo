import { afterEach, expect, test, vi } from "vitest";
import { CodexAppServerRpcError } from "./app-server-transport.js";
import { CodexHistoryServer } from "./thread-items.js";

afterEach(() => vi.useRealTimers());

function historyServer() {
  const servers: Array<{ closed: boolean }> = [];
  const server = new CodexHistoryServer(
    async () => {
      const opened = { closed: false, dispose: async () => void (opened.closed = true) };
      servers.push(opened);
      return opened;
    },
    () => {},
  );
  return { server, servers };
}

test("keeps the history server when it only refuses a request", async () => {
  const { server, servers } = historyServer();
  let answer = (_rows: string) => {};
  const other = server.use(() => new Promise<string>((resolve) => (answer = resolve)));
  const refuse = async () => {
    throw new CodexAppServerRpcError("thread not found", -32600, undefined);
  };
  await expect(server.use(refuse)).rejects.toThrow("thread not found");
  expect(servers).toMatchObject([{ closed: false }]);
  answer("rows");
  expect(await other).toBe("rows");
  await server.close();
});

test("replaces a history server that broke", async () => {
  const { server, servers } = historyServer();
  const exit = async () => {
    throw new Error("Codex app-server exited");
  };
  await expect(server.use(exit)).rejects.toThrow("exited");
  expect(servers).toMatchObject([{ closed: true }]);
  expect(await server.use(async () => "rows")).toBe("rows");
  expect(servers).toMatchObject([{ closed: true }, { closed: false }]);
  await server.close();
});

test("closes the history server once nobody has read for a while", async () => {
  vi.useFakeTimers();
  const { server, servers } = historyServer();
  await server.use(async () => "rows");
  await vi.advanceTimersByTimeAsync(20_000);
  let finish = () => {};
  const slow = server.use(() => new Promise<void>((resolve) => (finish = resolve)));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(servers).toMatchObject([{ closed: false }]);
  finish();
  await slow;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(servers).toMatchObject([{ closed: true }]);
});
