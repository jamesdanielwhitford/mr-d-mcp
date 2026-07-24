#!/usr/bin/env node
/**
 * Mr D ordering MCP server.
 *
 * SAFETY POSTURE (see README + mr-d-mcp-server-design.md):
 * The full order flow is now exposed — discovery, browse, quote, cart, checkout, and payment — but
 * the one money-moving step (`submit_payment`) is behind a TWO-LOCK gate and cannot fire by accident:
 *
 *   1. Confirm-token handshake — `prepare_payment` (read-only) returns a token bound to the exact
 *      order+body; `submit_payment` refuses without a matching token.
 *   2. Arming flag — `submit_payment` also refuses unless MRD_ALLOW_PAYMENT=1 is set. Default = LOCKED.
 *
 * Session 039 showed a saved-card payment can complete a REAL charge with no 3-D Secure step, so the
 * payment rails cannot be relied on to stop an accidental charge — this gate is the safety control.
 * Everything before `submit_payment` (including `checkout`) creates an unpaid order; no money moves.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { authFromEnv, MrDAuthError } from "./client.js";
import { getOrderStatus, trackDelivery } from "./tools/order-status.js";
import {
  setDeliveryAddress,
  searchRestaurants,
  getMenu,
  getQuote,
  cartItemSchema,
} from "./tools/menu.js";
import { setDeliveryAddressByText } from "./tools/address.js";
import { addToCart, getCart, checkout, setPaymentMethod } from "./tools/cart.js";
import { preparePayment, submitPayment, paymentIntentSchema, PaymentGateError } from "./tools/payment.js";

const server = new McpServer({ name: "mr-d-mcp", version: "0.2.0" });

/** Wrap a handler so auth/HTTP errors come back as readable tool errors, not stack traces. */
function tool<T>(fn: () => Promise<T>) {
  return async () => {
    try {
      const result = await fn();
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    } catch (e) {
      const msg =
        e instanceof MrDAuthError || e instanceof PaymentGateError
          ? e.message
          : e instanceof Error
          ? e.message
          : String(e);
      return { content: [{ type: "text" as const, text: `Error: ${msg}` }], isError: true };
    }
  };
}

// ---- Discovery / browse (read-only) ----

server.tool(
  "set_delivery_address",
  "Resolve a lat/lon to a Mr D delivery address for the session.",
  { lat: z.number(), lon: z.number() },
  ({ lat, lon }) => tool(() => setDeliveryAddress(authFromEnv(), lat, lon))()
);

server.tool(
  "set_delivery_address_by_text",
  "Resolve a typed street address to a Mr D delivery address via Google Places (needs GOOGLE_MAPS_API_KEY), then set it. Read-only lookup, sets no order.",
  { query: z.string().describe("A free-text street address, e.g. '12 Main Rd, Cape Town'") },
  ({ query }) => tool(() => setDeliveryAddressByText(authFromEnv(), query))()
);

server.tool(
  "search_restaurants",
  "List restaurants that deliver to a lat/lon.",
  { lat: z.number(), lon: z.number() },
  ({ lat, lon }) => tool(() => searchRestaurants(authFromEnv(), lat, lon))()
);

server.tool(
  "get_menu",
  "Return a restaurant's menu (items, variant ids, prices, required modifiers).",
  { menuId: z.union([z.string(), z.number()]) },
  ({ menuId }) => tool(() => getMenu(authFromEnv(), menuId))()
);

server.tool(
  "get_quote",
  "Price a prospective cart WITHOUT committing anything (no cart or order is created).",
  {
    restaurantId: z.number(),
    menuId: z.number(),
    items: z.array(cartItemSchema),
    address: z.record(z.unknown()),
  },
  ({ restaurantId, menuId, items, address }) =>
    tool(() => getQuote(authFromEnv(), restaurantId, menuId, items, address))()
);

// ---- Cart + checkout (mutating, but NO charge) ----

server.tool(
  "add_to_cart",
  "Create a cart and add one item with its required modifiers. Creates a cart; moves no money.",
  {
    restaurantId: z.number(),
    menuId: z.number(),
    address: z.record(z.unknown()),
    item: cartItemSchema,
  },
  ({ restaurantId, menuId, address, item }) =>
    tool(() => addToCart(authFromEnv(), restaurantId, menuId, address, item))()
);

server.tool(
  "get_cart",
  "Read a cart's current contents and totals. Read-only.",
  { cartId: z.string() },
  ({ cartId }) => tool(() => getCart(authFromEnv(), cartId))()
);

server.tool(
  "checkout",
  "Convert a cart into an order. The order is created UNPAID — this does not charge the card.",
  { cartId: z.string() },
  ({ cartId }) => tool(() => checkout(authFromEnv(), cartId))()
);

server.tool(
  "set_payment_method",
  "Register supported payment methods on an order. Lists/selects methods only; does not charge.",
  { orderId: z.string() },
  ({ orderId }) => tool(() => setPaymentMethod(authFromEnv(), orderId))()
);

// ---- Payment (the two-lock gate) ----

server.tool(
  "prepare_payment",
  "READ-ONLY. Build the payment request and return a confirmToken bound to it. Sends nothing, charges nothing. Always safe to call. Pass the returned confirmToken to submit_payment to actually pay.",
  {
    orderId: z.string(),
    savedCardUuid: z.string(),
    address: z.record(z.unknown()),
    driverTip: z.number().default(0),
    deliveryInstructions: z.string().default(""),
    clientCallbackUrl: z.string().optional(),
  },
  (args) => tool(async () => preparePayment(paymentIntentSchema.parse(args)))()
);

server.tool(
  "submit_payment",
  "PLACES A REAL CHARGED ORDER. Refuses unless BOTH MRD_ALLOW_PAYMENT=1 is set AND a matching confirmToken from prepare_payment is supplied. Default state is LOCKED — no charge possible.",
  {
    orderId: z.string(),
    savedCardUuid: z.string(),
    address: z.record(z.unknown()),
    driverTip: z.number().default(0),
    deliveryInstructions: z.string().default(""),
    clientCallbackUrl: z.string().optional(),
    confirmToken: z.string().describe("The exact confirmToken returned by prepare_payment"),
  },
  ({ confirmToken, ...intent }) =>
    tool(() => submitPayment(authFromEnv(), paymentIntentSchema.parse(intent), confirmToken))()
);

// ---- Order + delivery tracking (read-only) ----

server.tool(
  "get_order_status",
  "Read an existing order: payment state, totals, delivery ETA. Read-only.",
  { orderId: z.string() },
  ({ orderId }) => tool(() => getOrderStatus(authFromEnv(), orderId))()
);

server.tool(
  "track_delivery",
  "Track an existing order's delivery: status, driver, ETA. Read-only.",
  { orderId: z.string() },
  ({ orderId }) => tool(() => trackDelivery(authFromEnv(), orderId))()
);

const transport = new StdioServerTransport();
await server.connect(transport);
