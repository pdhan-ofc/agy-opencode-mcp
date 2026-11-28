import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getLogsDir } from "../config.js";
import type { ActivityEvent, ActivityLogger } from "./logger.js";

function colorForName(name: string): string {
  const hash = crypto.createHash("md5").update(name).digest("hex");
  return `#${hash.slice(0, 6)}`;
}

function paint(name: string, text: string): string {
  const hex = colorForName(name).slice(1);
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  return `\x1b[1;38;2;${r};${g};${b}m${text}\x1b[0m`;
}

function showEvent(e: ActivityEvent): void {
  switch (e.type) {
    case "start": {
      const kind = (e.kind || "worker").toUpperCase();
      console.log(
        `\n=== ${kind}: ${e.topic || ""}\n    workers: ${(e.members || []).join(", ")}${e.mode ? ` | mode: ${e.mode}` : ""}${e.directory ? ` | dir: ${e.directory}` : ""}`
      );
      break;
    }
    case "tool": {
      console.log(
        `  \x1b[90m[${e.who || "worker"}] tool: ${e.tool || "unknown"}${e.text ? ` — ${e.text}` : ""}\x1b[0m`
      );
      break;
    }
    case "turn": {
      const round = e.round ? ` · round ${e.round}` : "";
      console.log(`\n${paint(e.who || "worker", `▌${e.who || "worker"}${round}`)}\n${e.text || ""}`);
      break;
    }
    case "diff": {
      console.log(`\n\x1b[36m± DIFF (${e.who || "worker"})\x1b[0m\n${e.text || ""}`);
      break;
    }
    case "info": {
      console.log(`  \x1b[90m• ${e.who || "system"}: ${e.text || ""}\x1b[0m`);
      break;
    }
    case "error": {
      const round = e.round ? ` (round ${e.round})` : "";
      console.log(`\n\x1b[31m⚠ ${e.who || "worker"} error${round}: ${e.error || ""}\x1b[0m`);
      break;
    }
    case "verdict": {
      console.log(
        `\n${paint(e.who || "judge", `⚖ JUDGE VERDICT (${e.who || "judge"})`)}\n${e.text || ""}`
      );
      break;
    }
    case "done": {
      console.log(`\n=== done${e.note ? ` (${e.note})` : ""}. waiting for next run... ===`);
      break;
    }
  }
}

export async function watchLogs(logger: ActivityLogger, targetId?: string): Promise<void> {
  console.log("agy-workers watch: waiting for worker or council activity... (Ctrl+C to exit)");
  const dir = getLogsDir();
  let currentFile: string | null = null;
  let offset = 0;
  let first = true;

  while (true) {
    let targetFile: string | null = null;
    if (targetId) {
      targetFile = path.join(dir, `${targetId}.jsonl`);
    } else if (fs.existsSync(dir)) {
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort();
      if (files.length > 0) {
        targetFile = path.join(dir, files[files.length - 1]);
      }
    }

    if (targetFile && fs.existsSync(targetFile)) {
      if (targetFile !== currentFile) {
        currentFile = targetFile;
        offset = 0;
        const id = path.basename(targetFile, ".jsonl");
        if (first && !targetId && logger.readEvents(id).some((e) => e.type === "done")) {
          offset = fs.statSync(targetFile).size;
        }
        first = false;
      }

      const stat = fs.statSync(targetFile);
      if (stat.size > offset) {
        const fd = fs.openSync(targetFile, "r");
        try {
          const buf = Buffer.alloc(stat.size - offset);
          fs.readSync(fd, buf, 0, buf.length, offset);
          const chunk = buf.toString("utf8");
          const lastNewline = chunk.lastIndexOf("\n");
          if (lastNewline >= 0) {
            const complete = chunk.slice(0, lastNewline);
            offset += Buffer.byteLength(chunk.slice(0, lastNewline + 1), "utf8");
            for (const line of complete.split(/\r?\n/)) {
              if (!line.trim()) continue;
              try {
                showEvent(JSON.parse(line) as ActivityEvent);
              } catch {
                // ignore malformed line
              }
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    }

    await new Promise((r) => setTimeout(r, 500));
  }
}
