import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createOpencodeClient,
  createOpencodeServer,
  type OpencodeClient,
  type Part,
  type PermissionRuleset,
  type SnapshotFileDiff,
  type ToolPart,
} from "@opencode-ai/sdk/v2";
import {
  type AppConfig,
  loadConfig,
  type ModelRef,
  type WorkerMode,
} from "./config.js";
import type { ActivityLogger } from "./observability/logger.js";
import { type IsolatedWorktree, removeIsolatedWorktree } from "./worktree.js";

const READONLY_PERMISSIONS = new Set([
  "read",
  "glob",
  "grep",
  "list",
  "lsp",
  "webfetch",
  "websearch",
  "todoread",
]);

export interface TrackedSession {
  sessionID: string;
  workerName: string;
  model?: string;
  agent?: string;
  mode: WorkerMode;
  directory: string;
  worktree?: IsolatedWorktree;
  task: string;
  status: "running" | "idle" | "retry" | "error" | "aborted";
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  lastTool?: string;
  toolHistory: string[];
  lastError?: string;
  logId: string;
}

export interface SessionRunResult {
  sessionID: string;
  text: string;
  toolsUsed: string[];
  diffs: SnapshotFileDiff[];
  tokens?: {
    input: number;
    output: number;
    reasoning: number;
  };
  cost?: number;
  durationMs: number;
}

function globMatch(pattern: string, input: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(input.trim());
}

export function buildPermissionRuleset(
  mode: WorkerMode,
  denyBashPatterns: string[]
): PermissionRuleset {
  if (mode === "readonly" || mode === "plan") {
    return [
      { permission: "*", pattern: "*", action: "deny" },
      { permission: "read", pattern: "*", action: "allow" },
      { permission: "glob", pattern: "*", action: "allow" },
      { permission: "grep", pattern: "*", action: "allow" },
      { permission: "list", pattern: "*", action: "allow" },
      { permission: "lsp", pattern: "*", action: "allow" },
      { permission: "webfetch", pattern: "*", action: "allow" },
      { permission: "websearch", pattern: "*", action: "allow" },
      { permission: "todoread", pattern: "*", action: "allow" },
    ];
  }

  // mode === "code": allow coding tools, deny interactive questions & destructive bash
  const rules: PermissionRuleset = [
    { permission: "*", pattern: "*", action: "allow" },
    { permission: "question", pattern: "*", action: "deny" },
  ];
  for (const pat of denyBashPatterns) {
    rules.push({ permission: "bash", pattern: pat, action: "deny" });
  }
  return rules;
}

export function resolveDefaultAgent(
  mode: WorkerMode,
  configuredAgent?: string
): string {
  if (configuredAgent) return configuredAgent;
  if (mode === "plan") return "plan";
  if (mode === "readonly") return "plan";
  return "build";
}

export function extractTextFromParts(parts: Part[] | undefined): string {
  if (!parts || parts.length === 0) return "";
  return parts
    .filter((p): p is Extract<Part, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

export function extractToolsFromParts(parts: Part[] | undefined): string[] {
  if (!parts || parts.length === 0) return [];
  const summary: string[] = [];
  for (const p of parts) {
    if (p.type === "tool") {
      const tp = p as ToolPart;
      const status = tp.state?.status || "unknown";
      const title =
        "title" in tp.state && typeof tp.state.title === "string" && tp.state.title
          ? `: ${tp.state.title}`
          : "";
      summary.push(`${tp.tool} (${status})${title}`);
    }
  }
  return summary;
}

export function formatError(err: unknown): string {
  if (!err) return "Unknown error";
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export class OpenCodeManager {
  private client: OpencodeClient | null = null;
  private serverHandle: { url: string; close(): void } | null = null;
  private serverUrl: string | null = null;
  private connecting: Promise<OpencodeClient> | null = null;
  private eventLoopRunning = false;
  private disposed = false;
  private sessions = new Map<string, TrackedSession>();
  private idleWaiters = new Map<string, Set<() => void>>();

  constructor(private readonly logger: ActivityLogger) {
    const cleanup = () => {
      this.shutdown();
    };
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
    process.once("exit", cleanup);
  }

  getConnectionInfo(): { connected: boolean; url: string | null; spawnedByUs: boolean } {
    return {
      connected: this.client !== null,
      url: this.serverUrl,
      spawnedByUs: this.serverHandle !== null,
    };
  }

  listTrackedSessions(): TrackedSession[] {
    return Array.from(this.sessions.values()).sort(
      (a, b) => b.updatedAt - a.updatedAt
    );
  }

  getTrackedSession(sessionID: string): TrackedSession | undefined {
    return this.sessions.get(sessionID);
  }

  registerSession(session: TrackedSession): void {
    this.sessions.set(session.sessionID, session);
  }

  async cleanupSession(sessionID: string): Promise<void> {
    const tracked = this.sessions.get(sessionID);
    if (tracked?.worktree) {
      await removeIsolatedWorktree(tracked.worktree);
    }
    this.sessions.delete(sessionID);
  }

  private buildAuthHeaders(cfg: AppConfig): Record<string, string> | undefined {
    const password =
      process.env.OPENCODE_SERVER_PASSWORD || cfg.opencode.password;
    if (!password) return undefined;
    const username =
      process.env.OPENCODE_SERVER_USERNAME || cfg.opencode.username || "opencode";
    const token = Buffer.from(`${username}:${password}`).toString("base64");
    return { Authorization: `Basic ${token}` };
  }

  private async probeServer(
    baseUrl: string,
    headers?: Record<string, string>
  ): Promise<OpencodeClient | null> {
    try {
      const candidate = createOpencodeClient({ baseUrl, headers });
      const res = await candidate.global.health();
      if (res.data?.healthy) {
        return candidate;
      }
      return null;
    } catch {
      return null;
    }
  }

  async getClient(): Promise<OpencodeClient> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = this.connectInternal().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connectInternal(): Promise<OpencodeClient> {
    const cfg = loadConfig();
    const headers = this.buildAuthHeaders(cfg);

    // 1. Explicit OPENCODE_URL env or config.opencode.url
    const explicitUrl = process.env.OPENCODE_URL || cfg.opencode.url;
    if (explicitUrl) {
      const probed = await this.probeServer(explicitUrl, headers);
      if (!probed) {
        throw new Error(
          `Cannot reach OpenCode server at ${explicitUrl}. Make sure \`opencode serve\` is running or unset OPENCODE_URL to auto-spawn.`
        );
      }
      this.client = probed;
      this.serverUrl = explicitUrl;
      this.startEventWatcher();
      return probed;
    }

    // 2. Check if an existing local OpenCode server is already running
    const hostname = cfg.opencode.hostname || "127.0.0.1";
    const defaultPort = cfg.opencode.port ?? 4096;
    if (defaultPort > 0) {
      const localUrl = `http://${hostname}:${defaultPort}`;
      const existing = await this.probeServer(localUrl, headers);
      if (existing) {
        this.client = existing;
        this.serverUrl = localUrl;
        this.startEventWatcher();
        return existing;
      }
    }

    // 3. Auto-spawn embedded OpenCode server via SDK
    if (!cfg.opencode.autoSpawn) {
      throw new Error(
        `No running OpenCode server found at http://${hostname}:${defaultPort} and autoSpawn is disabled.`
      );
    }

    const denyRules: Record<string, "allow" | "deny"> = { "*": "allow" };
    for (const pat of cfg.denyBashPatterns) {
      denyRules[pat] = "deny";
    }

    try {
      // Ensure common OpenCode binary install paths (e.g. ~/.opencode/bin) are in PATH
      const extraBins = [
        path.join(os.homedir(), ".opencode", "bin"),
        path.join(os.homedir(), ".local", "bin"),
        path.join(os.homedir(), ".bun", "bin"),
      ].filter((dir) => fs.existsSync(dir));
      const curPath = process.env.PATH || "";
      const missingBins = extraBins.filter((dir) => !curPath.split(path.delimiter).includes(dir));
      if (missingBins.length > 0) {
        process.env.PATH = [...missingBins, curPath].filter(Boolean).join(path.delimiter);
      }

      // Use port 0 so multiple MCP server instances never collide on port 4096
      const server = await createOpencodeServer({
        hostname,
        port: 0,
        timeout: cfg.opencode.startupTimeoutMs,
        config: {
          permission: {
            "*": "allow",
            question: "deny",
            bash: denyRules,
          },
        },
      });
      this.serverHandle = server;
      this.serverUrl = server.url;
      this.client = createOpencodeClient({ baseUrl: server.url, headers });
      this.startEventWatcher();
      return this.client;
    } catch (err) {
      const msg = formatError(err);
      throw new Error(
        `Failed to start embedded OpenCode server (${msg}). ` +
          `Ensure the \`opencode\` binary is installed and in PATH (or start \`opencode serve\` and set OPENCODE_URL).`
      );
    }
  }

  private notifyIdleWaiters(sessionID: string): void {
    const waiters = this.idleWaiters.get(sessionID);
    if (!waiters) return;
    for (const resolve of waiters) {
      resolve();
    }
    waiters.clear();
    this.idleWaiters.delete(sessionID);
  }

  private startEventWatcher(): void {
    if (this.eventLoopRunning || !this.client) return;
    this.eventLoopRunning = true;

    const loop = async () => {
      let backoffMs = 500;
      while (!this.disposed && this.client) {
        try {
          const { stream } = await this.client.global.event();
          backoffMs = 500;
          for await (const rawEvent of stream) {
            if (this.disposed) break;
            await this.handleGlobalEvent(rawEvent as { directory?: string; payload?: Record<string, unknown> });
          }
        } catch {
          if (this.disposed) break;
          await new Promise((r) => setTimeout(r, backoffMs));
          backoffMs = Math.min(backoffMs * 2, 10000);
        }
      }
      this.eventLoopRunning = false;
    };

    void loop();
  }

  private async handleGlobalEvent(event: {
    directory?: string;
    payload?: Record<string, unknown>;
  }): Promise<void> {
    const payload = event?.payload;
    if (!payload || typeof payload.type !== "string") return;
    const props = (payload.properties || {}) as Record<string, unknown>;
    const sessionID =
      typeof props.sessionID === "string"
        ? props.sessionID
        : typeof (props.part as Record<string, unknown> | undefined)?.sessionID === "string"
          ? String((props.part as Record<string, unknown>).sessionID)
          : undefined;

    if (!sessionID) return;
    const tracked = this.sessions.get(sessionID);
    if (!tracked) return;

    tracked.updatedAt = Date.now();

    switch (payload.type) {
      case "session.status": {
        const st = props.status as { type?: string; message?: string } | undefined;
        if (st?.type === "busy") {
          tracked.status = "running";
        } else if (st?.type === "retry") {
          tracked.status = "retry";
          this.logger.append(tracked.logId, {
            type: "info",
            who: tracked.workerName,
            text: `Retrying: ${st.message || "transient error"}`,
          });
        } else if (st?.type === "idle") {
          tracked.status = "idle";
          tracked.finishedAt = Date.now();
          this.notifyIdleWaiters(sessionID);
        }
        break;
      }

      case "session.idle": {
        tracked.status = "idle";
        tracked.finishedAt = Date.now();
        this.notifyIdleWaiters(sessionID);
        break;
      }

      case "session.error": {
        const errMsg = formatError(props.error);
        tracked.status = "error";
        tracked.lastError = errMsg;
        tracked.finishedAt = Date.now();
        this.logger.append(tracked.logId, {
          type: "error",
          who: tracked.workerName,
          error: errMsg,
        });
        this.notifyIdleWaiters(sessionID);
        break;
      }

      case "message.part.updated": {
        const part = props.part as Part | undefined;
        if (part?.type === "tool") {
          const tp = part as ToolPart;
          if (tp.state?.status === "running" || tp.state?.status === "completed") {
            const title =
              "title" in tp.state && typeof tp.state.title === "string" && tp.state.title
                ? ` ${tp.state.title}`
                : "";
            const label = `${tp.tool}${title} [${tp.state.status}]`;
            if (tracked.lastTool !== label) {
              tracked.lastTool = label;
              if (tp.state.status === "completed") {
                tracked.toolHistory.push(`${tp.tool}${title}`);
                if (tracked.toolHistory.length > 50) {
                  tracked.toolHistory.shift();
                }
                this.logger.append(tracked.logId, {
                  type: "tool",
                  who: tracked.workerName,
                  tool: tp.tool,
                  text: title.trim() || tp.tool,
                });
              }
            }
          }
        }
        break;
      }

      case "permission.asked": {
        await this.autoHandlePermission(tracked, props);
        break;
      }

      case "question.asked": {
        const requestID = typeof props.id === "string" ? props.id : undefined;
        if (requestID && this.client) {
          try {
            await this.client.question.reject({
              requestID,
              directory: tracked.directory,
            });
          } catch {
            // ignore
          }
        }
        break;
      }
    }
  }

  private async autoHandlePermission(
    tracked: TrackedSession,
    props: Record<string, unknown>
  ): Promise<void> {
    if (!this.client) return;
    const requestID = typeof props.id === "string" ? props.id : undefined;
    const permission = typeof props.permission === "string" ? props.permission : "";
    const patterns = Array.isArray(props.patterns)
      ? props.patterns.map(String)
      : [];

    if (!requestID) return;

    const cfg = loadConfig();
    let allow = false;
    let reason: string | undefined;

    if (tracked.mode === "readonly" || tracked.mode === "plan") {
      allow = READONLY_PERMISSIONS.has(permission);
      if (!allow) {
        reason = `Worker is running in ${tracked.mode} mode; "${permission}" is not permitted.`;
      }
    } else {
      allow = true;
      if (permission === "bash") {
        for (const cmd of patterns) {
          if (cfg.denyBashPatterns.some((pat) => globMatch(pat, cmd))) {
            allow = false;
            reason = `Command "${cmd}" blocked by agy-workers denyBashPatterns policy.`;
            break;
          }
        }
      }
    }

    try {
      await this.client.permission.reply({
        requestID,
        directory: tracked.directory,
        reply: allow ? "once" : "reject",
        message: reason,
      });
    } catch {
      // ignore if already resolved
    }
  }

  async waitForIdle(
    sessionID: string,
    directory: string,
    timeoutMs: number,
    expectedMinAssistantMessages = 1
  ): Promise<"idle" | "error" | "timeout"> {
    const tracked = this.sessions.get(sessionID);
    if (tracked && tracked.status === "error") {
      return "error";
    }

    const client = await this.getClient();
    const startedWait = Date.now();
    const deadline = startedWait + timeoutMs;

    return new Promise((resolve) => {
      let done = false;
      const finish = (result: "idle" | "error" | "timeout") => {
        if (done) return;
        done = true;
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);
        this.idleWaiters.get(sessionID)?.delete(onSignal);
        resolve(result);
      };

      const onSignal = () => {
        const cur = this.sessions.get(sessionID);
        if (cur?.status === "error") finish("error");
        else finish("idle");
      };

      let set = this.idleWaiters.get(sessionID);
      if (!set) {
        set = new Set();
        this.idleWaiters.set(sessionID, set);
      }
      set.add(onSignal);

      const pollTimer = setInterval(async () => {
        if (done) return;
        try {
          const stRes = await client.session.status({ directory });
          const map = stRes.data || {};
          const st = map[sessionID];
          // Only trust idle from polling once either SSE saw it or an assistant reply exists
          if (!st || st.type === "idle") {
            const msgRes = await client.session.messages({
              sessionID,
              directory,
              limit: 20,
            });
            const assistantCount = (msgRes.data || []).filter(
              (m) => m.info.role === "assistant"
            ).length;
            const cur = this.sessions.get(sessionID);
            if (
              assistantCount >= expectedMinAssistantMessages ||
              Date.now() - startedWait > 15000
            ) {
              if (cur && cur.status === "running") {
                cur.status = "idle";
                cur.finishedAt = Date.now();
              }
              finish(cur?.status === "error" ? "error" : "idle");
            }
          }
        } catch {
          // transient poll failure; retry next tick
        }
        if (Date.now() >= deadline) {
          finish("timeout");
        }
      }, 2000);

      const timeoutTimer = setTimeout(() => finish("timeout"), timeoutMs);
    });
  }

  async createSession(opts: {
    title: string;
    directory: string;
    mode: WorkerMode;
    agent?: string;
    model?: ModelRef;
    denyBashPatterns: string[];
  }): Promise<string> {
    const client = await this.getClient();
    const permission = buildPermissionRuleset(opts.mode, opts.denyBashPatterns);
    const res = await client.session.create({
      directory: opts.directory,
      title: opts.title,
      agent: resolveDefaultAgent(opts.mode, opts.agent),
      model: opts.model
        ? { providerID: opts.model.providerID, id: opts.model.modelID }
        : undefined,
      permission,
    });
    if (res.error || !res.data?.id) {
      throw new Error(`Failed to create OpenCode session: ${formatError(res.error)}`);
    }
    return res.data.id;
  }

  async fetchLatestAssistantSummary(
    sessionID: string,
    directory: string
  ): Promise<{
    text: string;
    toolsUsed: string[];
    diffs: SnapshotFileDiff[];
    tokens?: { input: number; output: number; reasoning: number };
    cost?: number;
  }> {
    const client = await this.getClient();
    const [msgRes, diffRes] = await Promise.all([
      client.session.messages({ sessionID, directory, limit: 20 }),
      client.session.diff({ sessionID, directory }).catch(() => ({ data: [] as SnapshotFileDiff[] })),
    ]);

    const messages = msgRes.data || [];
    const assistantMessages = messages.filter((m) => m.info.role === "assistant");
    const lastAssistant = assistantMessages[assistantMessages.length - 1];

    const allParts = assistantMessages.flatMap((m) => m.parts || []);
    const text = lastAssistant
      ? extractTextFromParts(lastAssistant.parts)
      : "";
    const toolsUsed = extractToolsFromParts(allParts);
    const diffs = diffRes.data || [];

    let tokens: { input: number; output: number; reasoning: number } | undefined;
    let cost: number | undefined;
    if (lastAssistant && lastAssistant.info.role === "assistant") {
      const info = lastAssistant.info;
      cost = info.cost;
      if (info.tokens) {
        tokens = {
          input: info.tokens.input,
          output: info.tokens.output,
          reasoning: info.tokens.reasoning,
        };
      }
    }

    return { text, toolsUsed, diffs, tokens, cost };
  }

  shutdown(): void {
    this.disposed = true;
    if (this.serverHandle) {
      try {
        this.serverHandle.close();
      } catch {
        // ignore
      }
      this.serverHandle = null;
    }
  }
}
