import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getLogsDir } from "../config.js";

export type ActivityEventType =
  | "start"
  | "turn"
  | "tool"
  | "diff"
  | "info"
  | "verdict"
  | "error"
  | "done";

export interface ActivityEvent {
  t: number;
  type: ActivityEventType;
  kind?: "worker" | "review" | "parallel" | "council";
  topic?: string;
  members?: string[];
  mode?: string;
  directory?: string;
  sessionID?: string;
  round?: number;
  who?: string;
  tool?: string;
  text?: string;
  error?: string;
  note?: string;
}

export class ActivityLogger {
  ensureDir(): string {
    const dir = getLogsDir();
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  createId(prefix = "run"): string {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
      `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const rand = crypto.randomBytes(2).toString("hex");
    const safePrefix = prefix.replace(/[^a-z0-9-]/gi, "").toLowerCase().slice(0, 12) || "run";
    return `${stamp}-${safePrefix}-${rand}`;
  }

  getLogPath(id: string): string {
    return path.join(this.ensureDir(), `${id}.jsonl`);
  }

  append(id: string, ev: Omit<ActivityEvent, "t">): void {
    const full: ActivityEvent = { ...ev, t: Date.now() / 1000 };
    try {
      fs.appendFileSync(this.getLogPath(id), `${JSON.stringify(full)}\n`, "utf8");
    } catch {
      // Never break MCP tool execution on log write error
    }
  }

  readEvents(id: string): ActivityEvent[] {
    if (!/^[0-9a-zA-Z-]+$/.test(id)) return [];
    const file = path.join(getLogsDir(), `${id}.jsonl`);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const out: ActivityEvent[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as ActivityEvent);
      } catch {
        // Ignore partially written line
      }
    }
    return out;
  }

  listLogIds(limit = 50): string[] {
    const dir = getLogsDir();
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .reverse()
      .slice(0, limit)
      .map((f) => f.slice(0, -6));
  }
}
