#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ensureConfigExists, getConfigPath } from "./config.js";
import { ActivityLogger } from "./observability/logger.js";
import { watchLogs } from "./observability/watch.js";
import { OpenCodeManager } from "./opencode.js";
import { registerCouncilTool } from "./tools/council.js";
import { registerParallelTool } from "./tools/parallel.js";
import { registerReviewTool } from "./tools/review.js";
import { registerWorkerTools } from "./tools/workers.js";

export function createAgyWorkersServer(
  oc: OpenCodeManager,
  logger: ActivityLogger
): McpServer {
  const server = new McpServer(
    {
      name: "agy-workers",
      version: "1.0.0",
    },
    {
      capabilities: {
        logging: {},
      },
    }
  );

  registerWorkerTools(server, oc, logger);
  registerReviewTool(server, oc, logger);
  registerParallelTool(server, oc, logger);
  registerCouncilTool(server, oc, logger);

  return server;
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  const logger = new ActivityLogger();

  if (cmd === "watch") {
    try {
      await watchLogs(logger, process.argv[3]);
    } catch {
      // Ctrl+C exit
    }
    return;
  }

  if (cmd === "init") {
    ensureConfigExists();
    console.log(`Config initialized at: ${getConfigPath()}`);
    console.log(`Edit it with your OpenCode provider/model IDs (run \`opencode models\`).`);
    return;
  }

  ensureConfigExists();

  const oc = new OpenCodeManager(logger);
  const server = createAgyWorkersServer(oc, logger);
  const transport = new StdioServerTransport();

  await server.connect(transport);
}

main().catch((err) => {
  console.error("agy-workers fatal error:", err);
  process.exit(1);
});
