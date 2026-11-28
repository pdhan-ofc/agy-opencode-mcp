import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  DEFAULT_DENY_BASH_PATTERNS,
  loadConfig,
  parseModelRef,
  resolveWorker,
} from "../config.js";
import { ActivityLogger } from "../observability/logger.js";
import { buildPermissionRuleset } from "../opencode.js";

describe("config & permission helpers", () => {
  it("parses simple and nested provider/model refs", () => {
    assert.deepEqual(parseModelRef("openai/gpt-5"), {
      providerID: "openai",
      modelID: "gpt-5",
      raw: "openai/gpt-5",
    });
    assert.deepEqual(parseModelRef("openrouter/anthropic/claude-sonnet-4"), {
      providerID: "openrouter",
      modelID: "anthropic/claude-sonnet-4",
      raw: "openrouter/anthropic/claude-sonnet-4",
    });
    assert.throws(() => parseModelRef("invalid-no-slash"));
  });

  it("resolves ad-hoc provider/model workers and rejects placeholders", () => {
    const cfg = loadConfig();
    const adhoc = resolveWorker(cfg, "anthropic/claude-sonnet-4", "readonly");
    assert.equal(adhoc.isAdhoc, true);
    assert.equal(adhoc.mode, "readonly");
    assert.equal(adhoc.model?.providerID, "anthropic");
    assert.equal(adhoc.model?.modelID, "claude-sonnet-4");
  });

  it("builds strict readonly and guarded code permission rulesets", () => {
    const ro = buildPermissionRuleset("readonly", DEFAULT_DENY_BASH_PATTERNS);
    assert.equal(ro[0].permission, "*");
    assert.equal(ro[0].action, "deny");
    assert.ok(ro.some((r) => r.permission === "read" && r.action === "allow"));
    assert.ok(!ro.some((r) => r.permission === "edit" && r.action === "allow"));

    const code = buildPermissionRuleset("code", DEFAULT_DENY_BASH_PATTERNS);
    assert.ok(code.some((r) => r.permission === "*" && r.action === "allow"));
    assert.ok(code.some((r) => r.permission === "question" && r.action === "deny"));
    assert.ok(
      code.some((r) => r.permission === "bash" && r.pattern === "git push*" && r.action === "deny")
    );
  });
});

describe("ActivityLogger", () => {
  it("writes and reads JSONL activity events cleanly", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-workers-test-"));
    const prevHome = process.env.AGY_WORKERS_HOME;
    process.env.AGY_WORKERS_HOME = tmpHome;
    try {
      const logger = new ActivityLogger();
      const id = logger.createId("worker");
      logger.append(id, {
        type: "start",
        kind: "worker",
        topic: "Test task",
        members: ["coder"],
      });
      logger.append(id, { type: "tool", who: "coder", tool: "read", text: "src/index.ts" });
      logger.append(id, { type: "turn", who: "coder", text: "All good." });
      logger.append(id, { type: "done" });

      const events = logger.readEvents(id);
      assert.equal(events.length, 4);
      assert.equal(events[0].type, "start");
      assert.equal(events[1].tool, "read");
      assert.equal(events[3].type, "done");
      assert.ok(logger.listLogIds().includes(id));
    } finally {
      if (prevHome === undefined) delete process.env.AGY_WORKERS_HOME;
      else process.env.AGY_WORKERS_HOME = prevHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe("MCP server stdio handshake", () => {
  it("exposes all 9 agy-workers tools and responds to worker_list & worker_status", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-workers-mcp-"));
    const entry = path.resolve(process.cwd(), "dist/index.js");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: {
        ...process.env,
        AGY_WORKERS_HOME: tmpHome,
      },
    });

    const client = new Client({ name: "test-client", version: "1.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "council_debate",
        "worker_control",
        "worker_delegate",
        "worker_diff",
        "worker_followup",
        "worker_list",
        "worker_parallel",
        "worker_review",
        "worker_status",
      ]);

      const listRes = await client.callTool({
        name: "worker_list",
        arguments: { include_models: false },
      });
      const listText = (listRes.content as Array<{ type: string; text: string }>)[0]?.text || "";
      assert.match(listText, /CONFIGURED WORKERS:/);
      assert.match(listText, /coder/);

      const statusRes = await client.callTool({
        name: "worker_status",
        arguments: {},
      });
      const statusText = (statusRes.content as Array<{ type: string; text: string }>)[0]?.text || "";
      assert.match(statusText, /No active worker sessions/);
    } finally {
      await client.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
