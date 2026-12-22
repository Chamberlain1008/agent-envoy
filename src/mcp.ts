#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createEnvoyServer } from "./server.js";

async function main(): Promise<void> {
  const server = createEnvoyServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(
    `lark-agent-envoy MCP failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
