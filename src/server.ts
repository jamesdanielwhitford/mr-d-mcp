#!/usr/bin/env node
/**
 * Mr D ordering MCP server — local stdio transport. Runs on the user's own device.
 *
 * This is the "run it yourself" entry: credentials come from the MRD_* environment variables (see
 * README / scripts/export-token.js), so a user's Mr D session never leaves their machine.
 *
 * SAFETY POSTURE: submit_payment is behind a two-lock gate — it refuses unless BOTH the arming flag
 * (MRD_ALLOW_PAYMENT=1) is set AND a matching confirm-token from prepare_payment is supplied.
 * Default = LOCKED. Session 039 showed a saved-card charge can complete with no 3-D Secure step, so
 * the payment rails cannot be relied on to stop an accidental charge — this gate is the control.
 * Everything up to and including checkout creates an UNPAID order; no money moves.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { authFromEnv } from "./client.js";
import { registerTools } from "./register.js";

const server = new McpServer(
  { name: "mr-d-mcp", version: "0.3.0" },
  {
    instructions:
      "Before calling add_to_cart or checkout, show the user the full delivery address you are " +
      "about to use (street, suburb, town/province, postal code, complex/building info) and get " +
      "their explicit confirmation that it is correct. The address is fixed onto the cart at " +
      "add_to_cart time and carried through to the real order created by checkout — a stale or " +
      "wrong address (e.g. reused from an earlier session) will silently misdeliver a real order. " +
      "Do not skip this confirmation even though add_to_cart/checkout move no money.",
  }
);

registerTools(server, {
  auth: () => authFromEnv(),
  allowValue: () => process.env.MRD_ALLOW_PAYMENT,
});

const transport = new StdioServerTransport();
await server.connect(transport);
