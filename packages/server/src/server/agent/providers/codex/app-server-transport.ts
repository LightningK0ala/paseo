import type { ChildProcessWithoutNullStreams } from "node:child_process";

import type { Logger } from "pino";
import { z } from "zod";

import { terminateWithTreeKill } from "../../../../utils/tree-kill.js";

const DEFAULT_TIMEOUT_MS = 14 * 24 * 60 * 60 * 1000;
const APP_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 2_000;
const APP_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS = 1_000;
const STDERR_BUFFER_LIMIT = 8192;
// One history response can contain every tool output from an entire session.
// Leave room for UTF-8 decoding and the parsed object graph alongside the bytes.
export const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;

interface JsonRpcRequest {
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  id: number;
  result?: unknown;
  error?: { message?: string; code?: string | number; data?: unknown };
}

interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  maxResponseBytes?: number;
}

/** Only the request fails. The app-server and its other requests carry on. */
export class CodexResponseTooLargeError extends Error {
  constructor(readonly maxResponseBytes: number) {
    super(`Codex sent more than ${Math.round(maxResponseBytes / 1024 / 1024)} MiB in one response`);
    this.name = "CodexResponseTooLargeError";
  }
}

export class CodexAppServerRpcError extends Error {
  constructor(
    message: string,
    readonly code: string | number | undefined,
    readonly data: unknown,
  ) {
    super(message);
    this.name = "CodexAppServerRpcError";
  }
}

type RequestHandler = (params: unknown, requestId: number) => unknown;
type NotificationHandler = (method: string, params: unknown) => void;
type UnexpectedTerminationHandler = (error: Error) => void;

export interface CodexThreadForkParams {
  threadId: string;
  beforeTurnId?: string | null;
  path?: string | null;
  model?: string | null;
  modelProvider?: string | null;
  serviceTier?: string | null;
  cwd?: string | null;
  runtimeWorkspaceRoots?: string[] | null;
  approvalPolicy?: unknown;
  approvalsReviewer?: unknown;
  sandbox?: unknown;
  permissions?: string | null;
  config?: Record<string, unknown> | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  ephemeral?: boolean;
  threadSource?: unknown;
  excludeTurns?: boolean;
  persistExtendedHistory?: boolean;
}

const CodexThreadForkResponseSchema = z
  .object({
    thread: z
      .object({
        id: z.string(),
        sessionId: z.string().optional(),
        forkedFromId: z.string().nullable().optional(),
        turns: z.array(z.unknown()).optional(),
      })
      .passthrough(),
    model: z.string(),
    modelProvider: z.string(),
    serviceTier: z.string().nullable(),
    cwd: z.string(),
    runtimeWorkspaceRoots: z.array(z.string()).optional().default([]),
    instructionSources: z.array(z.string()).optional().default([]),
    approvalPolicy: z.unknown(),
    approvalsReviewer: z.unknown(),
    sandbox: z.unknown(),
    activePermissionProfile: z.unknown().optional(),
    reasoningEffort: z.string().nullable().optional(),
  })
  .passthrough();

export type CodexThreadForkResponse = z.infer<typeof CodexThreadForkResponseSchema>;

export function parseCodexThreadForkResponse(response: unknown): CodexThreadForkResponse {
  return CodexThreadForkResponseSchema.parse(response);
}

export interface CodexThreadRollbackParams {
  threadId: string;
  numTurns: number;
}

const CodexThreadRollbackResponseSchema = z
  .object({
    thread: z
      .object({
        id: z.string(),
        sessionId: z.string().optional(),
        forkedFromId: z.string().nullable().optional(),
        turns: z.array(z.unknown()).optional(),
      })
      .passthrough(),
  })
  .passthrough();

export type CodexThreadRollbackResponse = z.infer<typeof CodexThreadRollbackResponseSchema>;

export function parseCodexThreadRollbackResponse(response: unknown): CodexThreadRollbackResponse {
  return CodexThreadRollbackResponseSchema.parse(response);
}

export interface CodexAppServerTraceContext {
  agentId?: string;
  sessionId?: string;
  turnId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isJsonRpcResponse(msg: unknown): msg is JsonRpcResponse {
  if (!isRecord(msg)) return false;
  return typeof msg.id === "number";
}

function isJsonRpcRequest(msg: unknown): msg is JsonRpcRequest {
  if (!isRecord(msg)) return false;
  return typeof msg.id === "number" && typeof msg.method === "string";
}

function isJsonRpcNotification(msg: unknown): msg is JsonRpcNotification {
  if (!isRecord(msg)) return false;
  return typeof msg.method === "string" && msg.id === undefined;
}

function readProviderSessionId(params: unknown): string | undefined {
  if (!isRecord(params)) {
    return undefined;
  }
  return typeof params.threadId === "string" ? params.threadId : undefined;
}

function readProviderTurnId(params: unknown): string | undefined {
  if (!isRecord(params)) {
    return undefined;
  }
  if (typeof params.turnId === "string") {
    return params.turnId;
  }
  const turn = params.turn;
  return isRecord(turn) && typeof turn.id === "string" ? turn.id : undefined;
}

export class CodexAppServerClient {
  private readonly fragments: Buffer[] = [];
  private bufferedBytes = 0;
  private skippingLine = false;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly requestHandlers = new Map<string, RequestHandler>();
  private notificationHandler: NotificationHandler | null = null;
  private unexpectedTerminationHandler: UnexpectedTerminationHandler | null = null;
  private nextId = 1;
  private disposed = false;
  private stderrBuffer = "";

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly logger: Logger,
    private readonly getTraceContext: () => CodexAppServerTraceContext = () => ({}),
  ) {
    child.stdout.on("data", this.readChunk);
    child.stdout.once("end", this.finishLine);

    child.stderr.on("data", (chunk) => {
      this.stderrBuffer += chunk.toString();
      if (this.stderrBuffer.length > STDERR_BUFFER_LIMIT) {
        this.stderrBuffer = this.stderrBuffer.slice(-STDERR_BUFFER_LIMIT);
      }
    });

    child.on("error", (err) => {
      this.logger.error({ err }, "Codex app-server child process error");
      this.handleUnexpectedTermination(err);
    });

    child.on("exit", (code, signal) => {
      const message =
        code === 0 && !signal
          ? "Codex app-server exited"
          : `Codex app-server exited with code ${code ?? "null"} and signal ${signal ?? "null"}`;
      const error = new Error(`${message}\n${this.stderrBuffer}`.trim());
      this.handleUnexpectedTermination(error);
    });
  }

  private readonly readChunk = (chunk: Buffer): void => {
    let start = 0;
    while (start < chunk.length && !this.disposed) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (this.skippingLine) {
        this.skippingLine = newline === -1;
        start = end + 1;
        continue;
      }
      this.bufferedBytes += end - start;
      if (this.rejectTooLarge(chunk.subarray(start, end))) {
        this.fragments.length = 0;
        this.bufferedBytes = 0;
        this.skippingLine = newline === -1;
        start = end + 1;
        continue;
      }
      if (this.bufferedBytes > MAX_RESPONSE_BYTES) {
        const error = new Error(
          "Codex app-server response exceeded 128 MiB. The session is still on disk. Check large tool outputs before reopening it.",
        );
        this.handleUnexpectedTermination(error);
        void this.dispose().catch((err) => {
          this.logger.warn({ err }, "Failed to stop oversized Codex response");
        });
        return;
      }
      if (end > start) this.fragments.push(chunk.subarray(start, end));
      if (newline === -1) return;
      this.finishLine();
      start = newline + 1;
    }
  };

  /** Fails the request being answered once its response is larger than it allows. */
  private rejectTooLarge(fragment: Buffer): boolean {
    const limits = Array.from(this.pending.values(), (request) => request.maxResponseBytes);
    if (!limits.some((limit) => limit !== undefined && this.bufferedBytes > limit)) return false;
    // A response this large starts with its id, and arrives in fragments long enough to hold it.
    const head = (this.fragments[0] ?? fragment).toString("latin1", 0, 64);
    const id = Number(/^\s*\{\s*"(?:jsonrpc":\s*"2\.0",\s*")?id":\s*(\d+)/.exec(head)?.[1]);
    const request = this.pending.get(id);
    const limit = request?.maxResponseBytes;
    if (!request || limit === undefined || this.bufferedBytes <= limit) return false;
    clearTimeout(request.timer);
    this.pending.delete(id);
    request.reject(new CodexResponseTooLargeError(limit));
    return true;
  }

  private readonly finishLine = (): void => {
    if (this.bufferedBytes === 0) return;
    const bytes =
      this.fragments.length === 1
        ? this.fragments[0]
        : Buffer.concat(this.fragments, this.bufferedBytes);
    this.fragments.length = 0;
    this.bufferedBytes = 0;
    void this.handleLine(bytes.toString("utf8")).catch((error) => {
      this.logger.warn({ error }, "Failed to handle Codex app-server stdout line");
    });
  };

  private stopReading(): void {
    this.child.stdout.off("data", this.readChunk);
    this.child.stdout.off("end", this.finishLine);
    this.fragments.length = 0;
    this.bufferedBytes = 0;
  }

  setUnexpectedTerminationHandler(handler: UnexpectedTerminationHandler): void {
    this.unexpectedTerminationHandler = handler;
  }

  setNotificationHandler(handler: NotificationHandler): void {
    this.notificationHandler = handler;
  }

  setRequestHandler(method: string, handler: RequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  request(
    method: string,
    params?: unknown,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    options: { maxResponseBytes?: number } = {},
  ): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new Error("Codex app-server client is closed"));
    }
    const id = this.nextId++;
    const payload: JsonRpcRequest = { id, method, params };
    const serialized = JSON.stringify(payload);
    this.child.stdin.write(`${serialized}\n`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, ...options });
    });
  }

  async forkThread(params: CodexThreadForkParams): Promise<CodexThreadForkResponse> {
    return parseCodexThreadForkResponse(await this.request("thread/fork", params));
  }

  async rollbackThread(params: CodexThreadRollbackParams): Promise<CodexThreadRollbackResponse> {
    return parseCodexThreadRollbackResponse(await this.request("thread/rollback", params));
  }

  notify(method: string, params?: unknown): void {
    if (this.disposed) {
      return;
    }
    const payload: JsonRpcNotification = { method, params };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.unexpectedTerminationHandler = null;
    this.stopReading();
    this.rejectPending(new Error("Codex app-server client is closed"));
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    const result = await terminateWithTreeKill(this.child, {
      gracefulTimeoutMs: APP_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      forceTimeoutMs: APP_SERVER_FORCE_SHUTDOWN_TIMEOUT_MS,
      onForceSignal: () => {
        this.logger.warn(
          { timeoutMs: APP_SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_MS },
          "Codex app-server did not exit after SIGTERM; sending SIGKILL",
        );
      },
    });
    if (result === "kill-timeout") {
      throw new Error("Codex app-server did not report exit after SIGKILL");
    }
  }

  private handleUnexpectedTermination(error: Error): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stopReading();
    this.rejectPending(error);
    const handler = this.unexpectedTerminationHandler;
    this.unexpectedTerminationHandler = null;
    if (!handler) {
      return;
    }
    try {
      handler(error);
    } catch (handlerError) {
      this.logger.warn({ err: handlerError }, "Codex app-server termination handler threw");
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private writeJsonRpcResponse(response: JsonRpcResponse): void {
    if (this.disposed || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(response)}\n`);
    } catch (error) {
      this.logger.debug({ error }, "Failed to write Codex app-server JSON-RPC response");
    }
  }

  private async handleLine(line: string): Promise<void> {
    if (!line.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (error) {
      this.logger.warn(
        { error, bytes: Buffer.byteLength(line) },
        "Ignoring non-JSON Codex app-server stdout line",
      );
      return;
    }

    if (!isRecord(raw)) {
      this.logger.warn({ bytes: Buffer.byteLength(line) }, "Parsed JSON is not an object");
      return;
    }

    if (isJsonRpcResponse(raw)) {
      const id = raw.id;
      if (raw.result !== undefined || raw.error) {
        const pending = this.pending.get(id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(id);
        if (raw.error) {
          pending.reject(
            new CodexAppServerRpcError(
              raw.error.message ?? "Unknown error",
              raw.error.code,
              raw.error.data,
            ),
          );
        } else {
          pending.resolve(raw.result);
        }
        return;
      }

      if (isJsonRpcRequest(raw)) {
        const request = raw;
        this.traceRawEvent(request);
        const handler = this.requestHandlers.get(request.method);
        try {
          const result = handler ? await handler(request.params, request.id) : {};
          this.writeJsonRpcResponse({ id: request.id, result });
        } catch (error) {
          this.writeJsonRpcResponse({
            id: request.id,
            error: { message: error instanceof Error ? error.message : String(error) },
          });
        }
        return;
      }
    }

    if (isJsonRpcNotification(raw)) {
      this.traceRawEvent(raw);
      this.notificationHandler?.(raw.method, raw.params);
    }
  }

  private traceRawEvent(raw: JsonRpcRequest | JsonRpcNotification): void {
    const traceContext = this.getTraceContext();
    this.logger.trace(
      {
        provider: "codex",
        agentId: traceContext.agentId,
        sessionId: traceContext.sessionId ?? readProviderSessionId(raw.params),
        turnId: traceContext.turnId ?? readProviderTurnId(raw.params),
        method: raw.method,
        params: raw.params,
        rawEvent: raw,
      },
      "provider.codex.raw_event",
    );
  }
}
