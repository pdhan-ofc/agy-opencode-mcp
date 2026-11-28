import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDefaultWorkspaceDir, loadConfig, type WorkerMode } from "../config.js";
import type { ActivityLogger } from "../observability/logger.js";
import { formatError, type OpenCodeManager } from "../opencode.js";
import { isGitRepo } from "../worktree.js";
import { formatDiffSummary, runWorkerTask, type RunWorkerOutput } from "./workers.js";

const SubtaskSchema = z.object({
  id: z.string().optional().describe("Short label for this subtask."),
  worker: z
    .string()
    .optional()
    .describe("Worker profile name or `provider/model`."),
  task: z.string().min(1).describe("Instructions for this subtask."),
  directory: z.string().optional().describe("Override directory for this subtask."),
  mode: z.enum(["code", "plan", "readonly"]).optional(),
  files: z.array(z.string()).optional(),
  context: z.string().optional(),
  isolated_worktree: z
    .boolean()
    .optional()
    .describe("Isolate this subtask in its own git worktree."),
});

export function registerParallelTool(
  server: McpServer,
  oc: OpenCodeManager,
  logger: ActivityLogger
): void {
  server.registerTool(
    "worker_parallel",
    {
      description:
        "Fan out 2–8 independent subtasks concurrently across multiple AI workers via OpenCode SDK. " +
        "Great for parallel codebase exploration, multi-angle reviews, or implementing independent modules simultaneously. " +
        "When multiple subtasks run in `code` mode against the same git repo, each automatically gets an isolated git worktree to prevent file collisions.",
      inputSchema: {
        tasks: z
          .array(SubtaskSchema)
          .min(2)
          .max(8)
          .describe("List of 2 to 8 independent subtasks to execute concurrently."),
        default_directory: z
          .string()
          .optional()
          .describe("Default directory for subtasks that omit `directory`."),
        default_mode: z
          .enum(["code", "plan", "readonly"])
          .optional()
          .default("readonly")
          .describe("Default mode for subtasks that omit `mode` (defaults to `readonly` for safety)."),
        background: z
          .boolean()
          .optional()
          .default(false)
          .describe("Launch all subtasks asynchronously and return their session IDs immediately."),
        timeout_sec: z
          .number()
          .int()
          .positive()
          .max(1800)
          .optional()
          .describe("Per-subtask wait timeout in seconds."),
      },
    },
    async ({ tasks, default_directory, default_mode, background, timeout_sec }) => {
      try {
        const cfg = loadConfig();
        const fallbackDir = path.resolve(
          default_directory || getDefaultWorkspaceDir(cfg)
        );

        // Count how many code-mode tasks target the same directory so we auto-isolate in git worktrees
        const codeDirCount = new Map<string, number>();
        const planned = tasks.map((t, i) => {
          const dir = path.resolve(t.directory || fallbackDir);
          const mode: WorkerMode = t.mode || default_mode;
          if (mode === "code") {
            codeDirCount.set(dir, (codeDirCount.get(dir) || 0) + 1);
          }
          return {
            ...t,
            label: t.id || `task-${i + 1}`,
            resolvedDir: dir,
            resolvedMode: mode,
          };
        });

        const settled = await Promise.allSettled(
          planned.map(async (item): Promise<{ label: string; out: RunWorkerOutput }> => {
            let useWorktree = item.isolated_worktree;
            if (
              useWorktree === undefined &&
              item.resolvedMode === "code" &&
              (codeDirCount.get(item.resolvedDir) || 0) > 1
            ) {
              useWorktree = await isGitRepo(item.resolvedDir);
            }

            const out = await runWorkerTask(oc, logger, {
              task: item.task,
              worker: item.worker,
              directory: item.resolvedDir,
              mode: item.resolvedMode,
              files: item.files,
              context: item.context,
              isolatedWorktree: useWorktree,
              background,
              timeoutSec: timeout_sec,
              kind: "parallel",
            });
            return { label: item.label, out };
          })
        );

        const blocks: string[] = [
          `PARALLEL RUN (${tasks.length} tasks, mode=${background ? "background" : "sync"})`,
        ];

        for (let i = 0; i < settled.length; i++) {
          const item = planned[i];
          const res = settled[i];
          if (res.status === "rejected") {
            blocks.push(
              `### [${item.label}] FAILED TO START\nError: ${formatError(res.reason)}`
            );
            continue;
          }
          const { out } = res.value;
          const meta = [
            `### [${item.label}] ${out.workerName}${out.model ? ` (${out.model})` : ""}`,
            `session_id: ${out.sessionID} | status: ${out.status} | mode: ${out.mode} | ${(out.durationMs / 1000).toFixed(1)}s`,
            out.worktree
              ? `worktree: branch=${out.worktree.branchName} path=${out.worktree.worktreePath}`
              : `dir: ${out.directory}`,
          ];
          if (out.error) {
            meta.push(`error: ${out.error}`);
          }
          if (out.text) {
            meta.push(`\n${out.text}`);
          }
          if (out.diffs.length > 0) {
            meta.push(`\nFiles changed:\n${formatDiffSummary(out.diffs, false)}`);
          }
          blocks.push(meta.join("\n"));
        }

        return { content: [{ type: "text", text: blocks.join("\n\n---\n\n") }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `worker_parallel failed: ${formatError(err)}` }],
        };
      }
    }
  );
}
