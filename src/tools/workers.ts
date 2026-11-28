import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SnapshotFileDiff } from "@opencode-ai/sdk/v2";
import { z } from "zod";
import {
  getConfigPath,
  getDefaultWorkspaceDir,
  loadConfig,
  resolveWorker,
  type WorkerMode,
} from "../config.js";
import type { ActivityLogger } from "../observability/logger.js";
import {
  formatError,
  type OpenCodeManager,
  resolveDefaultAgent,
  type TrackedSession,
} from "../opencode.js";
import { createIsolatedWorktree, type IsolatedWorktree } from "../worktree.js";

export function formatDiffSummary(diffs: SnapshotFileDiff[], includePatches = false): string {
  if (!diffs || diffs.length === 0) return "(no file changes)";
  const lines: string[] = [];
  for (const d of diffs) {
    const file = d.file || "(unknown)";
    const status = d.status ? `[${d.status}] ` : "";
    lines.push(`- ${status}${file} (+${d.additions} / -${d.deletions})`);
    if (includePatches && d.patch) {
      lines.push("```diff\n" + d.patch.trim() + "\n```");
    }
  }
  return lines.join("\n");
}

export function buildWorkerSystemPrompt(
  mode: WorkerMode,
  workerName: string,
  extraSystem?: string
): string {
  const modeRule =
    mode === "code"
      ? "You are operating in CODE mode. You may read files, make focused edits, and run verification commands/tests. Do NOT ask interactive questions—make sensible engineering decisions and document assumptions."
      : mode === "plan"
        ? "You are operating in PLAN (read-only) mode. Inspect the repository to craft a concrete, step-by-step engineering plan. Do NOT modify files or run destructive commands."
        : "You are operating in READONLY mode. Inspect files to answer accurately and concisely. Cite file paths and line numbers where helpful. Do NOT attempt to edit files.";

  return [
    `You are worker "${workerName}", an AI coding teammate invoked by agy via MCP (OpenCode SDK).`,
    modeRule,
    "When done, summarize clearly: (1) what you found or changed, (2) files touched (if any), (3) tests/checks run, and (4) any caveats or items agy should verify.",
    extraSystem || "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export interface RunWorkerOptions {
  task: string;
  worker?: string;
  directory?: string;
  mode?: WorkerMode;
  files?: string[];
  context?: string;
  isolatedWorktree?: boolean;
  background?: boolean;
  timeoutSec?: number;
  kind?: "worker" | "review" | "parallel";
  systemOverride?: string;
}

export interface RunWorkerOutput {
  sessionID: string;
  logId: string;
  workerName: string;
  model?: string;
  mode: WorkerMode;
  directory: string;
  worktree?: IsolatedWorktree;
  status: "completed" | "running" | "error" | "timeout";
  text: string;
  toolsUsed: string[];
  diffs: SnapshotFileDiff[];
  error?: string;
  durationMs: number;
}

export async function runWorkerTask(
  oc: OpenCodeManager,
  logger: ActivityLogger,
  opts: RunWorkerOptions
): Promise<RunWorkerOutput> {
  const cfg = loadConfig();
  const resolved = resolveWorker(cfg, opts.worker, opts.mode);
  const mode = opts.mode || resolved.mode;
  const baseDir = path.resolve(
    opts.directory || resolved.directory || getDefaultWorkspaceDir(cfg)
  );
  const timeoutSec = opts.timeoutSec ?? resolved.timeoutSec ?? cfg.defaultTimeoutSec;

  let worktree: IsolatedWorktree | undefined;
  let workingDir = baseDir;
  if (opts.isolatedWorktree) {
    worktree = await createIsolatedWorktree(baseDir, resolved.name);
    workingDir = worktree.workingDir;
  }

  const logId = logger.createId(opts.kind || "worker");
  const sessionID = await oc.createSession({
    title: `[agy:${resolved.name}] ${opts.task.slice(0, 72)}`,
    directory: workingDir,
    mode,
    agent: resolved.agent,
    model: resolved.model,
    denyBashPatterns: cfg.denyBashPatterns,
  });

  const startedAt = Date.now();
  const tracked: TrackedSession = {
    sessionID,
    workerName: resolved.name,
    model: resolved.model?.raw,
    agent: resolveDefaultAgent(mode, resolved.agent),
    mode,
    directory: workingDir,
    worktree,
    task: opts.task,
    status: "running",
    startedAt,
    updatedAt: startedAt,
    toolHistory: [],
    logId,
  };
  oc.registerSession(tracked);

  logger.append(logId, {
    type: "start",
    kind: opts.kind || "worker",
    topic: opts.task,
    members: [resolved.name],
    mode,
    directory: workingDir,
    sessionID,
  });

  const promptBlocks = [opts.task];
  if (opts.files && opts.files.length > 0) {
    promptBlocks.push(`FOCUS FILES:\n${opts.files.map((f) => `- ${f}`).join("\n")}`);
  }
  if (opts.context) {
    promptBlocks.push(`ADDITIONAL CONTEXT:\n${opts.context}`);
  }
  const fullPrompt = promptBlocks.join("\n\n");

  const system =
    opts.systemOverride ||
    buildWorkerSystemPrompt(
      mode,
      resolved.name,
      [resolved.persona, resolved.systemPrompt].filter(Boolean).join("\n")
    );

  const client = await oc.getClient();
  const promptRes = await client.session.promptAsync({
    sessionID,
    directory: workingDir,
    model: resolved.model
      ? { providerID: resolved.model.providerID, modelID: resolved.model.modelID }
      : undefined,
    agent: resolveDefaultAgent(mode, resolved.agent),
    variant: resolved.variant,
    system,
    parts: [{ type: "text", text: fullPrompt }],
  });

  if (promptRes.error) {
    const errMsg = formatError(promptRes.error);
    tracked.status = "error";
    tracked.lastError = errMsg;
    tracked.finishedAt = Date.now();
    logger.append(logId, { type: "error", who: resolved.name, error: errMsg });
    logger.append(logId, { type: "done", note: "error" });
    return {
      sessionID,
      logId,
      workerName: resolved.name,
      model: resolved.model?.raw,
      mode,
      directory: workingDir,
      worktree,
      status: "error",
      text: "",
      toolsUsed: [],
      diffs: [],
      error: errMsg,
      durationMs: Date.now() - startedAt,
    };
  }

  if (opts.background) {
    return {
      sessionID,
      logId,
      workerName: resolved.name,
      model: resolved.model?.raw,
      mode,
      directory: workingDir,
      worktree,
      status: "running",
      text: "",
      toolsUsed: [],
      diffs: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const outcome = await oc.waitForIdle(sessionID, workingDir, timeoutSec * 1000, 1);
  if (outcome === "timeout") {
    logger.append(logId, {
      type: "info",
      who: resolved.name,
      text: `Wait timeout (${timeoutSec}s) reached; session continues running in background.`,
    });
    return {
      sessionID,
      logId,
      workerName: resolved.name,
      model: resolved.model?.raw,
      mode,
      directory: workingDir,
      worktree,
      status: "timeout",
      text: "",
      toolsUsed: [...tracked.toolHistory],
      diffs: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const summary = await oc.fetchLatestAssistantSummary(sessionID, workingDir);
  if (summary.text) {
    logger.append(logId, {
      type: "turn",
      who: resolved.name,
      text: summary.text,
    });
  }
  if (summary.diffs.length > 0) {
    logger.append(logId, {
      type: "diff",
      who: resolved.name,
      text: formatDiffSummary(summary.diffs, false),
    });
  }
  logger.append(logId, { type: "done" });

  return {
    sessionID,
    logId,
    workerName: resolved.name,
    model: resolved.model?.raw,
    mode,
    directory: workingDir,
    worktree,
    status: outcome === "error" ? "error" : "completed",
    text: summary.text,
    toolsUsed: summary.toolsUsed,
    diffs: summary.diffs,
    error: tracked.lastError,
    durationMs: Date.now() - startedAt,
  };
}

export function formatRunOutput(out: RunWorkerOutput): string {
  const header = [
    `WORKER: ${out.workerName}${out.model ? ` (${out.model})` : ""}`,
    `SESSION_ID: ${out.sessionID}`,
    `STATUS: ${out.status} (${(out.durationMs / 1000).toFixed(1)}s) | MODE: ${out.mode}`,
    `DIRECTORY: ${out.directory}`,
    out.worktree
      ? `WORKTREE: branch=${out.worktree.branchName} path=${out.worktree.worktreePath}`
      : null,
    `LOG_ID: ${out.logId}`,
  ]
    .filter(Boolean)
    .join("\n");

  if (out.status === "running") {
    return (
      `${header}\n\n` +
      `Task started in background. Use \`worker_status(session_id="${out.sessionID}", wait_seconds=60)\` to check progress or wait, ` +
      `\`worker_diff(session_id="${out.sessionID}")\` to inspect file changes, or \`worker_control\` to abort.`
    );
  }

  if (out.status === "timeout") {
    return (
      `${header}\n\n` +
      `Worker is still running in the background (exceeded wait timeout). ` +
      `Recent tools: ${out.toolsUsed.slice(-5).join(", ") || "(none yet)"}.\n` +
      `Use \`worker_status(session_id="${out.sessionID}", wait_seconds=120)\` to keep waiting or \`worker_control(session_id="${out.sessionID}", action="abort")\` to stop it.`
    );
  }

  const sections = [header];
  if (out.error) {
    sections.push(`ERROR:\n${out.error}`);
  }
  if (out.text) {
    sections.push(`RESPONSE:\n${out.text}`);
  }
  if (out.toolsUsed.length > 0) {
    sections.push(`TOOLS USED (${out.toolsUsed.length}):\n- ${out.toolsUsed.slice(-15).join("\n- ")}`);
  }
  if (out.diffs.length > 0) {
    sections.push(
      `FILES CHANGED (${out.diffs.length}):\n${formatDiffSummary(out.diffs, false)}\n` +
        `(Call \`worker_diff(session_id="${out.sessionID}")\` to inspect the full patch.)`
    );
  }
  sections.push(
    `NEXT: You can refine this work with \`worker_followup(session_id="${out.sessionID}", message="...")\`, inspect patches with \`worker_diff\`, or revert/delete with \`worker_control\`.`
  );

  return sections.join("\n\n");
}

export function registerWorkerTools(
  server: McpServer,
  oc: OpenCodeManager,
  logger: ActivityLogger
): void {
  // 1. worker_list
  server.registerTool(
    "worker_list",
    {
      description:
        "List configured worker profiles, live OpenCode providers/models, available agents, and active worker sessions.",
      inputSchema: {
        directory: z
          .string()
          .optional()
          .describe("Optional directory context for querying OpenCode providers/agents."),
        include_models: z
          .boolean()
          .optional()
          .default(true)
          .describe("Include connected OpenCode providers and their model IDs."),
      },
    },
    async ({ directory, include_models }) => {
      const cfg = loadConfig();
      const lines: string[] = [];
      lines.push(`CONFIG: ${getConfigPath()}`);

      if (cfg.workers.length === 0) {
        lines.push("CONFIGURED WORKERS: (none — you can still pass any `provider/model` directly!)");
      } else {
        lines.push("CONFIGURED WORKERS:");
        for (const w of cfg.workers) {
          const desc = w.description ? ` — ${w.description}` : "";
          const mode = w.mode || cfg.defaultMode;
          lines.push(`- ${w.name}: ${w.model} [mode=${mode}${w.agent ? `, agent=${w.agent}` : ""}]${desc}`);
        }
      }

      if (cfg.council.judge || cfg.council.defaultParticipants?.length) {
        lines.push(
          `COUNCIL: judge=${cfg.council.judge || cfg.workers[0]?.name || "(first)"}, ` +
            `participants=[${(cfg.council.defaultParticipants || cfg.workers.map((w) => w.name)).join(", ")}]`
        );
      }

      const tracked = oc.listTrackedSessions();
      if (tracked.length > 0) {
        lines.push(`\nTRACKED SESSIONS (${tracked.length}):`);
        for (const s of tracked.slice(0, 15)) {
          lines.push(
            `- ${s.sessionID} | ${s.workerName} | ${s.status} | mode=${s.mode} | ${s.directory}` +
              `${s.lastTool ? ` | last=${s.lastTool}` : ""}`
          );
        }
      }

      if (include_models) {
        try {
          const client = await oc.getClient();
          const conn = oc.getConnectionInfo();
          lines.push(
            `\nOPENCODE SERVER: ${conn.url} (${conn.spawnedByUs ? "embedded" : "external"})`
          );

          const targetDir = directory || getDefaultWorkspaceDir(cfg);
          const [provRes, agentRes] = await Promise.all([
            client.provider.list({ directory: targetDir }),
            client.app.agents({ directory: targetDir }).catch(() => ({ data: undefined })),
          ]);

          const provData = provRes.data;
          if (provData) {
            const connectedSet = new Set(provData.connected || []);
            const connectedProviders = (provData.all || []).filter((p) =>
              connectedSet.has(p.id)
            );
            lines.push(
              `CONNECTED PROVIDERS (${connectedProviders.length}):`
            );
            for (const p of connectedProviders) {
              const modelIds = Object.keys(p.models || {}).slice(0, 20);
              const more =
                Object.keys(p.models || {}).length > 20
                  ? ` (+${Object.keys(p.models || {}).length - 20} more)`
                  : "";
              lines.push(
                `- ${p.id}: ${modelIds.map((m) => `${p.id}/${m}`).join(", ")}${more}`
              );
            }
          }

          if (Array.isArray(agentRes.data) && agentRes.data.length > 0) {
            const agentNames = agentRes.data
              .map((a: { name?: string }) => a.name)
              .filter(Boolean);
            lines.push(`OPENCODE AGENTS: ${agentNames.join(", ")}`);
          }
        } catch (err) {
          lines.push(`\nOPENCODE SERVER STATUS: unavailable (${formatError(err)})`);
        }
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  // 2. worker_delegate
  server.registerTool(
    "worker_delegate",
    {
      description:
        "Delegate a real coding, refactoring, debugging, test-writing, planning, or research task to another AI model via the OpenCode SDK. " +
        "Unlike a blind chat call, the worker can inspect and edit the repository directly (in `code` mode) or stay strictly read-only (`plan`/`readonly`). " +
        "Use `isolated_worktree=true` when you want edits isolated on a temporary git branch, and `background=true` for long tasks to avoid MCP timeouts.",
      inputSchema: {
        task: z.string().min(1).describe("Clear, actionable instructions for the worker."),
        worker: z
          .string()
          .optional()
          .describe("Configured worker name (see `worker_list`) OR a direct `provider/model` ID."),
        directory: z
          .string()
          .optional()
          .describe("Target working directory / repo path. Defaults to workspace."),
        mode: z
          .enum(["code", "plan", "readonly"])
          .optional()
          .describe("`code` (edit + run commands), `plan` (read-only planning), `readonly` (inspect/answer only)."),
        files: z
          .array(z.string())
          .optional()
          .describe("Optional file paths to focus the worker on."),
        context: z
          .string()
          .optional()
          .describe("Optional extra context, logs, error traces, or constraints."),
        isolated_worktree: z
          .boolean()
          .optional()
          .default(false)
          .describe("Create a temporary isolated git worktree & branch so worker edits never collide with your working tree."),
        background: z
          .boolean()
          .optional()
          .default(false)
          .describe("Return immediately with session_id while the worker runs asynchronously."),
        timeout_sec: z
          .number()
          .int()
          .positive()
          .max(1800)
          .optional()
          .describe("Max seconds to wait before promoting to background (default from config, 300s)."),
      },
    },
    async (args) => {
      try {
        const out = await runWorkerTask(oc, logger, {
          task: args.task,
          worker: args.worker,
          directory: args.directory,
          mode: args.mode,
          files: args.files,
          context: args.context,
          isolatedWorktree: args.isolated_worktree,
          background: args.background,
          timeoutSec: args.timeout_sec,
          kind: "worker",
        });
        return { content: [{ type: "text", text: formatRunOutput(out) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `worker_delegate failed: ${formatError(err)}` }],
        };
      }
    }
  );

  // 3. worker_followup
  server.registerTool(
    "worker_followup",
    {
      description:
        "Send a follow-up instruction to an existing worker session (preserving full conversation & file context). " +
        "Great for iterating: e.g. 'the unit test failed with X, fix it', 'simplify the error handling', or 'add docs'.",
      inputSchema: {
        session_id: z.string().min(1).describe("Session ID returned by worker_delegate / worker_review / worker_parallel."),
        message: z.string().min(1).describe("Follow-up instruction or feedback for the worker."),
        directory: z
          .string()
          .optional()
          .describe("Optional directory (auto-resolved for tracked sessions)."),
        background: z
          .boolean()
          .optional()
          .default(false)
          .describe("Run follow-up asynchronously and return immediately."),
        timeout_sec: z
          .number()
          .int()
          .positive()
          .max(1800)
          .optional()
          .describe("Max seconds to wait before promoting to background."),
      },
    },
    async ({ session_id, message, directory, background, timeout_sec }) => {
      try {
        const cfg = loadConfig();
        const tracked = oc.getTrackedSession(session_id);
        const workingDir = path.resolve(
          directory || tracked?.directory || getDefaultWorkspaceDir(cfg)
        );
        const client = await oc.getClient();

        // Count existing assistant messages before sending follow-up so waitForIdle waits for the NEW reply
        const existingMsgs = await client.session
          .messages({ sessionID: session_id, directory: workingDir, limit: 50 })
          .catch(() => ({ data: [] }));
        const prevAssistantCount = (existingMsgs.data || []).filter(
          (m) => m.info.role === "assistant"
        ).length;

        const startedAt = Date.now();
        if (tracked) {
          tracked.status = "running";
          tracked.updatedAt = startedAt;
          tracked.lastError = undefined;
          logger.append(tracked.logId, {
            type: "info",
            who: "agy",
            text: `Follow-up: ${message}`,
          });
        }

        const promptRes = await client.session.promptAsync({
          sessionID: session_id,
          directory: workingDir,
          agent: tracked?.agent,
          parts: [{ type: "text", text: message }],
        });

        if (promptRes.error) {
          throw new Error(formatError(promptRes.error));
        }

        if (background) {
          return {
            content: [
              {
                type: "text",
                text:
                  `Follow-up sent asynchronously to session ${session_id}.\n` +
                  `Check progress with \`worker_status(session_id="${session_id}", wait_seconds=60)\`.`,
              },
            ],
          };
        }

        const waitSec = timeout_sec ?? cfg.defaultTimeoutSec;
        const outcome = await oc.waitForIdle(
          session_id,
          workingDir,
          waitSec * 1000,
          prevAssistantCount + 1
        );

        if (outcome === "timeout") {
          return {
            content: [
              {
                type: "text",
                text:
                  `Follow-up on session ${session_id} is still running after ${waitSec}s.\n` +
                  `Use \`worker_status(session_id="${session_id}", wait_seconds=120)\` to keep waiting.`,
              },
            ],
          };
        }

        const summary = await oc.fetchLatestAssistantSummary(session_id, workingDir);
        if (tracked && summary.text) {
          logger.append(tracked.logId, {
            type: "turn",
            who: tracked.workerName,
            text: summary.text,
          });
        }

        const out: RunWorkerOutput = {
          sessionID: session_id,
          logId: tracked?.logId || session_id,
          workerName: tracked?.workerName || "worker",
          model: tracked?.model,
          mode: tracked?.mode || "code",
          directory: workingDir,
          worktree: tracked?.worktree,
          status: outcome === "error" ? "error" : "completed",
          text: summary.text,
          toolsUsed: summary.toolsUsed,
          diffs: summary.diffs,
          error: tracked?.lastError,
          durationMs: Date.now() - startedAt,
        };
        return { content: [{ type: "text", text: formatRunOutput(out) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `worker_followup failed: ${formatError(err)}` }],
        };
      }
    }
  );

  // 4. worker_status
  server.registerTool(
    "worker_status",
    {
      description:
        "Check status and latest output of one worker session (optionally waiting up to `wait_seconds` for completion), " +
        "or list all tracked worker sessions and recent runs when `session_id` is omitted.",
      inputSchema: {
        session_id: z
          .string()
          .optional()
          .describe("Specific session ID to inspect. Omit to list all tracked sessions."),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(600)
          .optional()
          .default(0)
          .describe("If > 0 and session is running, wait up to this many seconds for it to finish."),
        directory: z
          .string()
          .optional()
          .describe("Optional directory if inspecting an untracked session ID."),
      },
    },
    async ({ session_id, wait_seconds, directory }) => {
      try {
        const cfg = loadConfig();
        if (!session_id) {
          const tracked = oc.listTrackedSessions();
          const lines: string[] = [];
          if (tracked.length === 0) {
            lines.push("No active worker sessions in this MCP server process.");
          } else {
            lines.push(`ACTIVE/TRACKED WORKER SESSIONS (${tracked.length}):`);
            for (const s of tracked) {
              const elapsed = (((s.finishedAt || Date.now()) - s.startedAt) / 1000).toFixed(1);
              lines.push(
                `- ${s.sessionID} | ${s.workerName} | ${s.status} (${elapsed}s) | mode=${s.mode}` +
                  `${s.worktree ? ` | branch=${s.worktree.branchName}` : ""}` +
                  `\n  dir: ${s.directory}` +
                  `\n  task: ${s.task.slice(0, 120)}` +
                  (s.lastTool ? `\n  last_tool: ${s.lastTool}` : "")
              );
            }
          }
          const recentLogs = logger.listLogIds(10);
          if (recentLogs.length > 0) {
            lines.push(`\nRECENT LOGS:`);
            for (const id of recentLogs) {
              const evs = logger.readEvents(id);
              const start = evs[0];
              const done = evs.some((e) => e.type === "done");
              lines.push(
                `- ${id} [${start?.kind || "run"} · ${done ? "done" : "running"}]: ${(start?.topic || "").slice(0, 90)}`
              );
            }
          }
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        const tracked = oc.getTrackedSession(session_id);
        const workingDir = path.resolve(
          directory || tracked?.directory || getDefaultWorkspaceDir(cfg)
        );

        if (wait_seconds > 0 && (!tracked || tracked.status === "running" || tracked.status === "retry")) {
          await oc.waitForIdle(session_id, workingDir, wait_seconds * 1000, 1);
        }

        const client = await oc.getClient();
        const stRes = await client.session
          .status({ directory: workingDir })
          .catch(() => ({ data: {} as Record<string, { type: string }> }));
        const liveStatus = stRes.data?.[session_id]?.type || tracked?.status || "idle";

        if (liveStatus === "busy" || liveStatus === "retry") {
          const lines = [
            `SESSION_ID: ${session_id}`,
            `WORKER: ${tracked?.workerName || "unknown"}`,
            `STATUS: ${liveStatus}`,
            `DIRECTORY: ${workingDir}`,
            tracked?.lastTool ? `LAST_TOOL: ${tracked.lastTool}` : null,
            tracked?.toolHistory.length
              ? `RECENT_TOOLS:\n- ${tracked.toolHistory.slice(-10).join("\n- ")}`
              : null,
            tracked?.logId ? `LOG_ID: ${tracked.logId}` : null,
          ].filter(Boolean);
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        const summary = await oc.fetchLatestAssistantSummary(session_id, workingDir);
        const out: RunWorkerOutput = {
          sessionID: session_id,
          logId: tracked?.logId || session_id,
          workerName: tracked?.workerName || "worker",
          model: tracked?.model,
          mode: tracked?.mode || "code",
          directory: workingDir,
          worktree: tracked?.worktree,
          status: tracked?.status === "error" ? "error" : "completed",
          text: summary.text,
          toolsUsed: summary.toolsUsed,
          diffs: summary.diffs,
          error: tracked?.lastError,
          durationMs: tracked ? (tracked.finishedAt || Date.now()) - tracked.startedAt : 0,
        };
        return { content: [{ type: "text", text: formatRunOutput(out) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `worker_status failed: ${formatError(err)}` }],
        };
      }
    }
  );

  // 5. worker_diff
  server.registerTool(
    "worker_diff",
    {
      description:
        "Retrieve file modifications (patches) made by a worker session via OpenCode's snapshot diff API. " +
        "Always inspect worker changes before accepting or merging them.",
      inputSchema: {
        session_id: z.string().min(1).describe("Worker session ID."),
        directory: z
          .string()
          .optional()
          .describe("Optional directory (auto-resolved for tracked sessions)."),
        include_patches: z
          .boolean()
          .optional()
          .default(true)
          .describe("Include unified diff patches (set false for file list summary only)."),
        max_chars: z
          .number()
          .int()
          .positive()
          .optional()
          .default(40000)
          .describe("Max characters to return."),
      },
    },
    async ({ session_id, directory, include_patches, max_chars }) => {
      try {
        const cfg = loadConfig();
        const tracked = oc.getTrackedSession(session_id);
        const workingDir = path.resolve(
          directory || tracked?.directory || getDefaultWorkspaceDir(cfg)
        );
        const client = await oc.getClient();
        const res = await client.session.diff({
          sessionID: session_id,
          directory: workingDir,
        });
        if (res.error) {
          throw new Error(formatError(res.error));
        }
        const diffs = res.data || [];
        let formatted = formatDiffSummary(diffs, include_patches);
        if (formatted.length > max_chars) {
          formatted = `${formatted.slice(0, max_chars)}\n\n... [truncated at ${max_chars} chars]`;
        }
        const header = [
          `DIFF FOR SESSION: ${session_id}`,
          `DIRECTORY: ${workingDir}`,
          tracked?.worktree
            ? `WORKTREE: branch=${tracked.worktree.branchName} path=${tracked.worktree.worktreePath}`
            : null,
          `FILES: ${diffs.length}`,
        ]
          .filter(Boolean)
          .join("\n");

        return { content: [{ type: "text", text: `${header}\n\n${formatted}` }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `worker_diff failed: ${formatError(err)}` }],
        };
      }
    }
  );

  // 6. worker_control
  server.registerTool(
    "worker_control",
    {
      description:
        "Control a worker session lifecycle: `abort` stops a running/stuck worker, `revert` rolls back file edits from a session turn, and `delete` removes the session (and cleans up any isolated git worktree).",
      inputSchema: {
        session_id: z.string().min(1).describe("Worker session ID."),
        action: z.enum(["abort", "revert", "delete"]).describe("Control action to perform."),
        message_id: z
          .string()
          .optional()
          .describe("Optional message ID for `revert` (defaults to the first user message in the session to undo all edits)."),
        directory: z
          .string()
          .optional()
          .describe("Optional directory (auto-resolved for tracked sessions)."),
      },
    },
    async ({ session_id, action, message_id, directory }) => {
      try {
        const cfg = loadConfig();
        const tracked = oc.getTrackedSession(session_id);
        const workingDir = path.resolve(
          directory || tracked?.directory || getDefaultWorkspaceDir(cfg)
        );
        const client = await oc.getClient();

        if (action === "abort") {
          const res = await client.session.abort({
            sessionID: session_id,
            directory: workingDir,
          });
          if (res.error) throw new Error(formatError(res.error));
          if (tracked) {
            tracked.status = "aborted";
            tracked.finishedAt = Date.now();
            logger.append(tracked.logId, {
              type: "info",
              who: "agy",
              text: "Session aborted by agy.",
            });
            logger.append(tracked.logId, { type: "done", note: "aborted" });
          }
          return {
            content: [{ type: "text", text: `Aborted worker session ${session_id}.` }],
          };
        }

        if (action === "revert") {
          let targetMsgId = message_id;
          if (!targetMsgId) {
            const msgs = await client.session.messages({
              sessionID: session_id,
              directory: workingDir,
              limit: 50,
            });
            const firstUser = (msgs.data || []).find((m) => m.info.role === "user");
            targetMsgId = firstUser?.info.id;
          }
          const res = await client.session.revert({
            sessionID: session_id,
            directory: workingDir,
            messageID: targetMsgId,
          });
          if (res.error) throw new Error(formatError(res.error));
          if (tracked) {
            logger.append(tracked.logId, {
              type: "info",
              who: "agy",
              text: `Reverted session changes${targetMsgId ? ` (message ${targetMsgId})` : ""}.`,
            });
          }
          return {
            content: [
              {
                type: "text",
                text: `Reverted changes for session ${session_id}${targetMsgId ? ` back to message ${targetMsgId}` : ""}.`,
              },
            ],
          };
        }

        // action === "delete"
        await client.session
          .delete({ sessionID: session_id, directory: workingDir })
          .catch(() => undefined);
        const hadWorktree = tracked?.worktree;
        await oc.cleanupSession(session_id);
        return {
          content: [
            {
              type: "text",
              text:
                `Deleted worker session ${session_id}` +
                (hadWorktree
                  ? ` and removed isolated worktree (${hadWorktree.branchName}).`
                  : "."),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `worker_control failed: ${formatError(err)}` }],
        };
      }
    }
  );
}
