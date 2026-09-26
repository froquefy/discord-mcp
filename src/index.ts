#!/usr/bin/env node
/**
 * Discord MCP Server: stdio entry point. Server construction lives in
 * `server.ts` (testable via in-memory transport); the Discord client in `client.ts`.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "fs";
import { join } from "path";
import { discord } from "./client.js";
import { createServer } from "./server.js";

const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8"));
const version: string = pkg.version;

async function main() {
  const transport = new StdioServerTransport();
  await createServer(version).connect(transport);
  console.error(`Discord MCP Server v${version} running on stdio.`);
}

/** Longest wait for the gateway to close cleanly before exiting anyway. */
const SHUTDOWN_TIMEOUT_MS = 3_000;
let shuttingDown = false;

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error("Shutting down Discord MCP Server...");
  await Promise.race([
    discord.destroy().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS).unref()),
  ]);
  process.exit(code);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
// MCP clients stop a stdio server by closing its stdin, and a crashed client just leaves
// the pipe closed. Windows does not kill children with their parent, and the open gateway
// socket keeps Node alive, so without this every client restart orphans a bot session.
process.stdin.on("end", () => void shutdown());
process.stdin.on("close", () => void shutdown());
process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));
process.on("uncaughtException", (err) => console.error("Uncaught exception:", err));

main().catch((err) => {
  console.error("Fatal:", err);
  void shutdown(1);
});
