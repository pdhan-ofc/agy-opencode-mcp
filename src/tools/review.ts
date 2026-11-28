import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDefaultWorkspaceDir, loadConfig } from "../config.js";
import type { ActivityLogger } from "../observability/logger.js";
import { formatError, type OpenCodeManager } from "../opencode.js";
import { getGitDiff } from "../worktree.js";
import { formatRunOutput, runWorkerTask } from "./workers.js";

const FOCUS_GUIDANCE: Record<string, string> = {
  all: "Check correctness/bugs, edge cases, security issues, performance traps, API contracts, and maintainability.",
  bugs: "Focus intensely on logic bugs, off-by-one errors, null/undefined handling, race conditions, error paths, and broken edge cases.",
  security:
    "Focus intensely on injection, auth/authz flaws, secret leaks, path traversal, SSRF, unsafe shell execution, and untrusted input handling.",
  architecture:
    "Focus on modularity, coupling, abstractions, failure recovery, data modeling, and long-term maintainability.",
  performance:
    "Focus on algorithmic complexity, N+1 queries, memory leaks, unnecessary I/O, blocking event loops, and concurrency bottlenecks.",
};

export function registerReviewTool(
  server: McpServer,
  oc: OpenCodeManager,
  logger: ActivityLogger
): void {
  server.registerTool(
    "worker_review",
    {
      description:
        "Run a strict READ-ONLY code review, bug hunt, or security audit using another AI model directly against the repository. " +
        "The reviewer inspects real files and (optionally) the current git diff, then reports findings ranked by severity with exact file:line citations.",
      inputSchema: {
        directory: z
          .string()
          .optional()
          .describe("Repository directory to review. Defaults to workspace."),
        worker: z
          .string()
          .optional()
          .describe("Reviewer worker profile (e.g. `reviewer`) or direct `provider/model`."),
        focus: z
          .enum(["all", "bugs", "security", "architecture", "performance"])
          .optional()
          .default("all")
          .describe("Primary review lens."),
        files: z
          .array(z.string())
          .optional()
          .describe("Specific file paths to review (optional; if omitted, reviews git diff or asked scope)."),
        include_git_diff: z
          .boolean()
          .optional()
          .default(true)
          .describe("Include uncommitted `git diff HEAD` automatically in the review prompt."),
        instructions: z
          .string()
          .optional()
          .describe("Additional review context, PR goals, or specific questions."),
        timeout_sec: z
          .number()
          .int()
          .positive()
          .max(1200)
          .optional()
          .describe("Max seconds to wait."),
      },
    },
    async (args) => {
      try {
        const cfg = loadConfig();
        const targetDir = path.resolve(args.directory || getDefaultWorkspaceDir(cfg));
        const defaultReviewer =
          args.worker ||
          cfg.workers.find((w) => w.name === "reviewer")?.name ||
          cfg.defaultWorker;

        let diffText = "";
        if (args.include_git_diff) {
          diffText = await getGitDiff(targetDir, 30000);
        }

        const taskLines = [
          `Perform a thorough READ-ONLY code review (${args.focus.toUpperCase()} focus).`,
          FOCUS_GUIDANCE[args.focus],
          args.instructions ? `SPECIFIC INSTRUCTIONS:\n${args.instructions}` : "",
          "Output format:",
          "1. SUMMARY (overall verdict: APPROVE / REQUEST CHANGES / NEEDS DISCUSSION)",
          "2. FINDINGS ranked by severity (CRITICAL, HIGH, MEDIUM, NIT) — each with exact `file:line`, concrete problem, and suggested fix.",
          "3. VERIFICATION SUGGESTIONS (tests or checks agy should run).",
          "Only report genuine issues backed by actual code you read. Do NOT invent code.",
        ].filter(Boolean);

        const out = await runWorkerTask(oc, logger, {
          task: taskLines.join("\n\n"),
          worker: defaultReviewer,
          directory: targetDir,
          mode: "readonly",
          files: args.files,
          context: diffText || undefined,
          timeoutSec: args.timeout_sec,
          kind: "review",
        });

        return { content: [{ type: "text", text: formatRunOutput(out) }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `worker_review failed: ${formatError(err)}` }],
        };
      }
    }
  );
}
