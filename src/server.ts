#!/usr/bin/env node
/**
 * Mr D ordering MCP server — LOCAL stdio transport (single user, credentials from MRD_* env).
 *
 * This is the "run it yourself" entry: creds come from the environment (see README / export-token.js).
 * The deployed multi-user transport is worker.ts, which reads per-request x-mrd-* headers instead.
 * Both share the same tool surface via registerTools().
 *
 * SAFETY POSTURE: submit_payment is behind a two-lock gate — it refuses unless BOTH the payment-arm
 * signal (MRD_ALLOW_PAYMENT=1 here) is set AND a matching confirm-token from prepare_payment is
 * supplied. Default = LOCKED. Session 039 showed a saved-card charge can complete with no 3-D Secure
 * step, so the payment rails cannot be relied on to stop an accidental charge — this gate is the
 * control. Everything up to and including checkout creates an UNPAID order; no money moves.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { authFromEnv } from "./client.js";
import { registerTools } from "./register.js";

const server = new McpServer({ name: "mr-d-mcp", version: "0.3.0" });

registerTools(server, {
  auth: () => authFromEnv(),
  allowValue: () => process.env.MRD_ALLOW_PAYMENT,
});

const transport = new StdioServerTransport();
await server.connect(transport);
