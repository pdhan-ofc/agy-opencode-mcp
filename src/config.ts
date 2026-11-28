import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export type WorkerMode = "code" | "plan" | "readonly";

export const DEFAULT_DENY_BASH_PATTERNS = [
  "rm -rf /*",
  "rm -rf ~*",
  "git push*",
  "git reset --hard*",
  "sudo *",
];

export const DEFAULT_PERSONAS = [
  "You are SKEPTIC: hunt for flaws, edge cases, race conditions, and hidden risks others overlook.",
  "You are PRAGMATIST: prefer the simplest, cleanest solution that reliably works in production.",
  "You are ARCHITECT: evaluate long-term modularity, boundaries, and maintainability.",
  "You are TESTER: focus on verifiability, failure modes, and how to prove correctness.",
];

const WorkerProfileSchema = z.object({
  name: z.string().min(1),
  model: z.string().min(1),
  agent: z.string().optional(),
  mode: z.enum(["code", "plan", "readonly"]).optional(),
  description: z.string().optional(),
  persona: z.string().optional(),
  systemPrompt: z.string().optional(),
  timeoutSec: z.number().int().positive().optional(),
  variant: z.string().optional(),
  directory: z.string().optional(),
});

const ConfigSchema = z.object({
  opencode: z
    .object({
      url: z.string().url().optional(),
      hostname: z.string().default("127.0.0.1"),
      port: z.number().int().nonnegative().default(4096),
      password: z.string().optional(),
      username: z.string().optional(),
      autoSpawn: z.boolean().default(true),
      startupTimeoutMs: z.number().int().positive().default(15000),
      defaultDirectory: z.string().optional(),
    })
    .default({}),
  defaultWorker: z.string().optional(),
  defaultMode: z.enum(["code", "plan", "readonly"]).default("code"),
  defaultTimeoutSec: z.number().int().positive().default(300),
  denyBashPatterns: z.array(z.string()).default(DEFAULT_DENY_BASH_PATTERNS),
  workers: z.array(WorkerProfileSchema).default([]),
  council: z
    .object({
      judge: z.string().optional(),
      defaultParticipants: z.array(z.string()).optional(),
      defaultRounds: z.number().int().min(1).max(4).default(2),
    })
    .default({}),
});

export type WorkerProfile = z.infer<typeof WorkerProfileSchema>;
export type AppConfig = z.infer<typeof ConfigSchema>;

export interface ModelRef {
  providerID: string;
  modelID: string;
  raw: string;
}

export function getWorkersHome(): string {
  return process.env.AGY_WORKERS_HOME || path.join(os.homedir(), ".agy-workers");
}

export function getLogsDir(): string {
  return path.join(getWorkersHome(), "logs");
}

export function getConfigPath(): string {
  return process.env.AGY_WORKERS_CONFIG || path.join(getWorkersHome(), "config.json");
}

export function getDefaultWorkspaceDir(cfg?: AppConfig): string {
  return (
    process.env.AGY_WORKERS_DEFAULT_DIR ||
    cfg?.opencode.defaultDirectory ||
    process.cwd()
  );
}

/**
 * Parse a "provider/model" string. Supports nested slashes in model IDs
 * (e.g. "openrouter/anthropic/claude-sonnet-4" -> providerID: "openrouter", modelID: "anthropic/claude-sonnet-4").
 */
export function parseModelRef(model: string): ModelRef {
  const trimmed = model.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
    throw new Error(
      `Invalid model "${model}". Expected format "provider/model" (run \`opencode models\` or \`worker_list\` to see available models).`
    );
  }
  return {
    providerID: trimmed.slice(0, slashIdx),
    modelID: trimmed.slice(slashIdx + 1),
    raw: trimmed,
  };
}

function getPackageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..");
}

export function ensureConfigExists(): void {
  const configPath = getConfigPath();
  if (fs.existsSync(configPath)) return;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const examplePath = path.join(getPackageRoot(), "config.example.json");
  if (fs.existsSync(examplePath)) {
    fs.copyFileSync(examplePath, configPath);
  }
}

export function loadConfig(): AppConfig {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) {
    return ConfigSchema.parse({});
  }
  const raw = fs.readFileSync(configPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${configPath}: ${(err as Error).message}`);
  }
  return ConfigSchema.parse(parsed);
}

export interface ResolvedWorker {
  name: string;
  model?: ModelRef;
  agent?: string;
  mode: WorkerMode;
  persona?: string;
  systemPrompt?: string;
  timeoutSec: number;
  variant?: string;
  directory?: string;
  isAdhoc: boolean;
}

export function resolveWorker(
  cfg: AppConfig,
  workerOrModel?: string,
  overrideMode?: WorkerMode
): ResolvedWorker {
  const target = workerOrModel?.trim() || cfg.defaultWorker || cfg.workers[0]?.name;

  if (!target) {
    return {
      name: "default",
      mode: overrideMode || cfg.defaultMode,
      timeoutSec: cfg.defaultTimeoutSec,
      isAdhoc: true,
    };
  }

  const profile = cfg.workers.find((w) => w.name === target);
  if (profile) {
    const mode = overrideMode || profile.mode || cfg.defaultMode;
    const isPlaceholder =
      profile.model.includes("GANTI_PROVIDER") || profile.model.includes("CHANGE_PROVIDER");
    if (isPlaceholder) {
      throw new Error(
        `Worker "${profile.name}" still has placeholder model "${profile.model}" in ${getConfigPath()}. ` +
          `Edit the file with real provider/model IDs (see \`worker_list\` or \`opencode models\`), ` +
          `or pass a "provider/model" directly in the \`worker\` argument.`
      );
    }
    return {
      name: profile.name,
      model: parseModelRef(profile.model),
      agent: profile.agent,
      mode,
      persona: profile.persona,
      systemPrompt: profile.systemPrompt,
      timeoutSec: profile.timeoutSec ?? cfg.defaultTimeoutSec,
      variant: profile.variant,
      directory: profile.directory,
      isAdhoc: false,
    };
  }

  if (target.includes("/")) {
    const model = parseModelRef(target);
    return {
      name: target,
      model,
      mode: overrideMode || cfg.defaultMode,
      timeoutSec: cfg.defaultTimeoutSec,
      isAdhoc: true,
    };
  }

  const available = cfg.workers.map((w) => w.name);
  throw new Error(
    `Unknown worker "${target}". Configured workers: [${available.join(", ")}]. ` +
      `You can also pass a direct "provider/model" string.`
  );
}

export function resolveCouncilMembers(
  cfg: AppConfig,
  names?: string[]
): ResolvedWorker[] {
  const requested =
    names && names.length > 0
      ? names
      : cfg.council.defaultParticipants && cfg.council.defaultParticipants.length > 0
        ? cfg.council.defaultParticipants
        : cfg.workers.map((w) => w.name);

  if (requested.length < 2) {
    throw new Error(
      `Council debate requires at least 2 participants. Found ${requested.length}. ` +
        `Add workers to ${getConfigPath()} or pass \`participants\` as ["provider/model1", "provider/model2"].`
    );
  }

  return requested.map((entry, idx) => {
    const w = resolveWorker(cfg, entry, "readonly");
    return {
      ...w,
      persona: w.persona || DEFAULT_PERSONAS[idx % DEFAULT_PERSONAS.length],
    };
  });
}
