import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  loadConfig,
  resolveCouncilMembers,
  resolveWorker,
  type ResolvedWorker,
} from "../config.js";
import type { ActivityLogger } from "../observability/logger.js";
import { formatError, type OpenCodeManager, resolveDefaultAgent } from "../opencode.js";

const MAX_CONTEXT_CHARS = 16000;
const MAX_TRANSCRIPT_CHARS = 28000;

function councilSystemPrompt(member: ResolvedWorker, hasRepoAccess: boolean): string {
  const repoRule = hasRepoAccess
    ? "You have READ-ONLY access to the repository—verify code claims by reading files before arguing, and cite real file paths. Never modify files."
    : "You CANNOT see the repository, so never invent file contents; explicitly list what agy must verify in the codebase.";
  return (
    `You are '${member.name}', a member of a technical council advising an AI coding agent named agy. ` +
    `${member.persona || ""}\n` +
    `Rules: Be concise (max ~250 words) and concrete. Push back whenever you have a real technical reason; ` +
    `never agree merely to be polite. ${repoRule} If another member makes a compelling point, acknowledge it clearly.`
  );
}

async function callCouncilMember(
  oc: OpenCodeManager,
  member: ResolvedWorker,
  directory: string,
  system: string,
  prompt: string,
  timeoutSec: number,
  denyBashPatterns: string[]
): Promise<string> {
  const client = await oc.getClient();
  const sessionID = await oc.createSession({
    title: `[council:${member.name}]`,
    directory,
    mode: "readonly",
    agent: member.agent,
    model: member.model,
    denyBashPatterns,
  });

  // Register temporarily so SSE permission handler protects readonly mode
  oc.registerSession({
    sessionID,
    workerName: member.name,
    model: member.model?.raw,
    agent: resolveDefaultAgent("readonly", member.agent),
    mode: "readonly",
    directory,
    task: prompt.slice(0, 100),
    status: "running",
    startedAt: Date.now(),
    updatedAt: Date.now(),
    toolHistory: [],
    logId: "council",
  });

  try {
    const promptRes = await client.session.promptAsync({
      sessionID,
      directory,
      model: member.model
        ? { providerID: member.model.providerID, modelID: member.model.modelID }
        : undefined,
      agent: resolveDefaultAgent("readonly", member.agent),
      variant: member.variant,
      system,
      parts: [{ type: "text", text: prompt }],
    });
    if (promptRes.error) {
      throw new Error(formatError(promptRes.error));
    }

    const outcome = await oc.waitForIdle(sessionID, directory, timeoutSec * 1000, 1);
    if (outcome === "timeout") {
      await client.session.abort({ sessionID, directory }).catch(() => undefined);
      throw new Error(`Timed out after ${timeoutSec}s`);
    }
    const tracked = oc.getTrackedSession(sessionID);
    if (outcome === "error") {
      throw new Error(tracked?.lastError || "OpenCode session error");
    }

    const summary = await oc.fetchLatestAssistantSummary(sessionID, directory);
    if (!summary.text) {
      throw new Error("Empty response from model");
    }
    return summary.text;
  } finally {
    await client.session.delete({ sessionID, directory }).catch(() => undefined);
    await oc.cleanupSession(sessionID);
  }
}

export function registerCouncilTool(
  server: McpServer,
  oc: OpenCodeManager,
  logger: ActivityLogger
): void {
  server.registerTool(
    "council_debate",
    {
      description:
        "Convene a multi-model technical council via OpenCode SDK: members answer INDEPENDENTLY first, " +
        "then rebut each other across rounds, and a neutral judge synthesizes consensus, open disagreements, " +
        "recommendations, and verification steps. Pass `directory` to give council members READ-ONLY access to inspect real code.",
      inputSchema: {
        topic: z.string().min(1).describe("Decision, architecture question, or tough bug to debate."),
        context: z
          .string()
          .optional()
          .default("")
          .describe("Relevant logs, constraints, code snippets, or hypotheses."),
        directory: z
          .string()
          .optional()
          .describe("Optional repo directory to grant members READ-ONLY codebase inspection."),
        rounds: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .describe("Number of debate rounds (1–4, default 2)."),
        participants: z
          .array(z.string())
          .optional()
          .describe("Worker profile names or `provider/model` IDs (min 2). Defaults to configured council/workers."),
        judge: z
          .string()
          .optional()
          .describe("Worker profile or `provider/model` to act as judge."),
        show_transcript: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include full round-by-round transcript in the returned output."),
      },
    },
    async (args) => {
      let tempDir: string | null = null;
      try {
        const cfg = loadConfig();
        const members = resolveCouncilMembers(cfg, args.participants);
        const rounds = Math.max(
          1,
          Math.min(4, args.rounds ?? cfg.council.defaultRounds ?? 2)
        );
        const clippedContext = (args.context || "").slice(0, MAX_CONTEXT_CHARS);
        const hasRepoAccess = Boolean(args.directory);
        let workingDir: string;
        if (args.directory) {
          workingDir = path.resolve(args.directory);
        } else {
          tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-council-"));
          workingDir = tempDir;
        }

        const logId = logger.createId("council");
        logger.append(logId, {
          type: "start",
          kind: "council",
          topic: args.topic,
          members: members.map((m) => m.name),
          mode: hasRepoAccess ? "readonly-repo" : "context-only",
          directory: hasRepoAccess ? workingDir : undefined,
        });

        const notify = async (msg: string) => {
          try {
            await server.sendLoggingMessage({
              level: "info",
              logger: "agy-workers",
              data: msg,
            });
          } catch {
            // Client may not support logging notifications
          }
        };

        const brief = `TOPIC:\n${args.topic}\n\nCONTEXT:\n${clippedContext || "(none)"}`;
        const latest = new Map<string, string>();
        const history: Array<{ round: number; who: string; text: string }> = [];

        for (let r = 1; r <= rounds; r++) {
          const roundResults = await Promise.all(
            members.map(async (m) => {
              let ask: string;
              if (r === 1) {
                ask = `${brief}\n\nGive your position INDEPENDENTLY.`;
              } else {
                const others = Array.from(latest.entries())
                  .filter(([name]) => name !== m.name)
                  .map(([name, txt]) => `[${name}]\n${txt}`)
                  .join("\n\n");
                ask =
                  `${brief}\n\nLATEST POSITIONS OF OTHER MEMBERS:\n${others}\n\n` +
                  `Respond: what do you now agree with, what do you still challenge and why, and what is your updated recommendation?`;
              }
              try {
                const text = await callCouncilMember(
                  oc,
                  m,
                  workingDir,
                  councilSystemPrompt(m, hasRepoAccess),
                  ask,
                  m.timeoutSec,
                  cfg.denyBashPatterns
                );
                return { name: m.name, text, error: null as string | null };
              } catch (err) {
                return { name: m.name, text: null as string | null, error: formatError(err) };
              }
            })
          );

          let ok = 0;
          for (const res of roundResults) {
            if (res.error || !res.text) {
              logger.append(logId, {
                type: "error",
                round: r,
                who: res.name,
                error: res.error || "Unknown error",
              });
            } else {
              ok += 1;
              latest.set(res.name, res.text);
              history.push({ round: r, who: res.name, text: res.text });
              logger.append(logId, {
                type: "turn",
                round: r,
                who: res.name,
                text: res.text,
              });
              await notify(`[${res.name} · round ${r}]\n${res.text}`);
            }
          }

          if (ok < 2) {
            logger.append(logId, {
              type: "done",
              note: `aborted: fewer than 2 members responded in round ${r}`,
            });
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text:
                    `Council debate ${logId} aborted: fewer than 2 members responded in round ${r}. ` +
                    `Inspect log: ${logger.getLogPath(logId)}`,
                },
              ],
            };
          }
        }

        const judgeTarget = args.judge || cfg.council.judge;
        const judgeWorker = judgeTarget
          ? resolveWorker(cfg, judgeTarget, "readonly")
          : members[0];

        const transcript = history
          .map((h) => `(round ${h.round}) [${h.who}]\n${h.text}`)
          .join("\n\n")
          .slice(-MAX_TRANSCRIPT_CHARS);

        let verdict: string;
        try {
          verdict = await callCouncilMember(
            oc,
            judgeWorker,
            workingDir,
            "You are a neutral judge on a technical council. Summarize honestly without inventing new facts.",
            `${brief}\n\nDEBATE TRANSCRIPT:\n${transcript}\n\n` +
              `Write: 1) CONSENSUS, 2) UNRESOLVED DISAGREEMENTS, 3) RECOMMENDED ACTION, ` +
              `4) WHAT agy MUST VERIFY (tests, files, commands).`,
            judgeWorker.timeoutSec,
            cfg.denyBashPatterns
          );
        } catch (err) {
          verdict =
            `(Judge failed: ${formatError(err)})\nFinal positions:\n` +
            Array.from(latest.entries())
              .map(([n, t]) => `[${n}]\n${t}`)
              .join("\n\n");
        }

        logger.append(logId, {
          type: "verdict",
          who: judgeWorker.name,
          text: verdict,
        });
        await notify(`[judge verdict: ${judgeWorker.name}]\n${verdict}`);
        logger.append(logId, { type: "done" });

        const full = args.show_transcript
          ? "\n\nFULL TRANSCRIPT:\n\n" +
            history.map((h) => `[${h.who} · round ${h.round}]\n${h.text}`).join("\n\n")
          : "";

        const out =
          `COUNCIL RESULT (debate ${logId}, ${rounds} rounds, members: ${members.map((m) => m.name).join(", ")})\n` +
          `LOG: ${logger.getLogPath(logId)}\n\n` +
          `${verdict}\n\n` +
          `NOTE: Council output is ADVICE. Verify key claims against files/tests before acting.${full}`;

        return { content: [{ type: "text", text: out }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `council_debate failed: ${formatError(err)}` }],
        };
      } finally {
        if (tempDir) {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }
    }
  );
}
