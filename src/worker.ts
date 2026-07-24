/**
 * Mr D ordering MCP server — DEPLOYED multi-user transport (Cloudflare Worker).
 *
 * Design: the deployed server is a STATELESS per-user replayer. It holds NO Mr D credential of its
 * own. Every request must forward the caller's own captured Mr D session as x-mrd-* headers (see
 * scripts/export-token.js); the server reads them per-request and replays them to Mr D. Two
 * different users hitting the same URL each act as themselves, and the server stores nothing.
 *
 * MCP is JSON-RPC. Because this server is stateless, we serve the small MCP method set directly
 * over POST /mcp — initialize, tools/list, tools/call, and the notifications — from the shared tool
 * defs (register.ts). No session id, no Durable Object, no cross-request state to leak.
 *
 * The payment gate is unchanged and per-request: submit_payment refuses unless the request also
 * carries `x-mrd-allow-payment: 1` AND a matching confirm-token. Arming is per-user/per-request by
 * construction (it's a header), so one user arming cannot charge another.
 */
import { z, type ZodRawShape, type ZodTypeAny } from "zod";
import { authFromHeaders } from "./client.js";
import { toolDefs, callToolDef, type ToolDef } from "./register.js";

export interface Env {
  // Optional; enables set_delivery_address_by_text. Set with: wrangler secret put GOOGLE_MAPS_API_KEY
  GOOGLE_MAPS_API_KEY?: string;
}

const PROTOCOL_VERSION = "2024-11-05";

const LANDING = `mr-d-mcp — stateless multi-user MCP server for Mr D ordering.

POST your MCP JSON-RPC to /mcp, forwarding YOUR OWN captured Mr D session as headers:
  x-mrd-authorization   (the full 'Basic ...' value)
  x-mrd-api-key
  x-mrd-user-id
  x-mrd-device-id / x-mrd-client-id / x-mrd-client-version / x-mrd-client-build-number /
  x-mrd-platform-version / x-mrd-user-agent   (optional, improves fidelity)

Payment is LOCKED by default. To place a real paid order you must ALSO send
  x-mrd-allow-payment: 1
AND pass the confirmToken returned by prepare_payment. The server stores no credential.`;

/** Minimal Zod raw shape -> JSON Schema (object) for tools/list. Covers the primitives we use. */
function shapeToJsonSchema(shape: ZodRawShape): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [key, schema] of Object.entries(shape)) {
    const { json, optional } = zodToJson(schema as ZodTypeAny);
    properties[key] = json;
    if (!optional) required.push(key);
  }
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

function zodToJson(schema: ZodTypeAny): { json: Record<string, unknown>; optional: boolean } {
  let s = schema;
  let optional = false;
  // Peel optionals/defaults to find the base type and note optionality.
  const def = (x: ZodTypeAny) => (x as unknown as { _def: { typeName: string; innerType?: ZodTypeAny; options?: ZodTypeAny[]; type?: ZodTypeAny } })._def;
  while (["ZodOptional", "ZodDefault"].includes(def(s).typeName)) {
    optional = true;
    s = def(s).innerType as ZodTypeAny;
  }
  const t = def(s).typeName;
  let json: Record<string, unknown>;
  switch (t) {
    case "ZodString":
      json = { type: "string" };
      break;
    case "ZodNumber":
      json = { type: "number" };
      break;
    case "ZodBoolean":
      json = { type: "boolean" };
      break;
    case "ZodArray":
      json = { type: "array", items: zodToJson(def(s).type as ZodTypeAny).json };
      break;
    case "ZodObject":
      json = { type: "object" };
      break;
    case "ZodRecord":
      json = { type: "object" };
      break;
    case "ZodUnion":
      json = { anyOf: (def(s).options ?? []).map((o) => zodToJson(o).json) };
      break;
    default:
      json = {};
  }
  const desc = (s as unknown as { description?: string }).description;
  if (desc) json.description = desc;
  return { json, optional };
}

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function dispatch(defs: ToolDef[], msg: { id?: unknown; method?: string; params?: Record<string, unknown> }) {
  switch (msg.method) {
    case "initialize":
      return rpcResult(msg.id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "mr-d-mcp", version: "0.3.0" },
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return null; // notifications get no response
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, {
        tools: defs.map((d) => ({
          name: d.name,
          description: d.description,
          inputSchema: shapeToJsonSchema(d.shape),
        })),
      });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const args = (msg.params?.arguments as Record<string, unknown>) ?? {};
      const result = await callToolDef(defs, name, args);
      return rpcResult(msg.id, result);
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  // Google key is per-deployment config, not per-user; expose it to address resolution via env.
  if (env.GOOGLE_MAPS_API_KEY) {
    const g = globalThis as unknown as { process?: { env: Record<string, string> } };
    g.process ??= { env: {} };
    g.process.env.GOOGLE_MAPS_API_KEY = env.GOOGLE_MAPS_API_KEY;
  }

  const defs = toolDefs({
    // Credential is read fresh from THIS request's headers — nothing persisted.
    auth: () => authFromHeaders((name) => request.headers.get(name)),
    allowValue: () => request.headers.get("x-mrd-allow-payment"),
  });

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
  }

  // Support a single message or a batch.
  if (Array.isArray(payload)) {
    const out = [];
    for (const m of payload) {
      const r = await dispatch(defs, m);
      if (r) out.push(r);
    }
    return Response.json(out);
  }
  const r = await dispatch(defs, payload as { id?: unknown; method?: string; params?: Record<string, unknown> });
  if (!r) return new Response(null, { status: 202 }); // notification: accepted, no body
  return Response.json(r);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp" && request.method === "POST") {
      return handleMcp(request, env);
    }
    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response(LANDING, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    return new Response("Not found", { status: 404 });
  },
};
