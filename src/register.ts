/**
 * Tool definitions for the local stdio MCP server.
 *
 * Tools never touch process.env directly — they read the credential from an injected AuthContext
 * (built in server.ts from the MRD_* environment variables). Keeping auth injected rather than
 * global keeps the tools pure and easy to test. Tools are defined once as plain data (`toolDefs`);
 * `registerTools` adapts them onto the SDK McpServer.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, type ZodRawShape } from "zod";
import { MrDAuthError, type MrDAuth } from "./client.js";
import { getOrderStatus, trackDelivery } from "./tools/order-status.js";
import { setDeliveryAddress, searchRestaurants, getMenu, getQuote, cartItemSchema } from "./tools/menu.js";
import { setDeliveryAddressByText } from "./tools/address.js";
import { addToCart, getCart, checkout, setPaymentMethod } from "./tools/cart.js";
import {
  preparePayment,
  submitPayment,
  paymentIntentSchema,
  PaymentGateError,
  listSavedCards,
} from "./tools/payment.js";

/** Where a given request's credential + payment-arm signal come from. */
export interface AuthContext {
  /** Resolve the Mr D auth for this call (throws MrDAuthError if the caller didn't forward it). */
  auth(): MrDAuth;
  /** The payment-arm signal for this call (header value / env value / undefined). */
  allowValue(): string | null | undefined;
}

/** MCP tool call result shape. Index signature satisfies the SDK's CallToolResult constraint. */
export interface ToolResult {
  [x: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  /** Zod raw shape for the arguments (used both for SDK registration and JSON-schema generation). */
  shape: ZodRawShape;
  /** Run the tool with validated args. */
  run(args: Record<string, unknown>): Promise<unknown>;
}

/** Wrap any thrown error into a readable, non-crashing tool result. */
async function toResult(run: () => Promise<unknown>): Promise<ToolResult> {
  try {
    const result = await run();
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (e) {
    const msg =
      e instanceof MrDAuthError || e instanceof PaymentGateError
        ? e.message
        : e instanceof Error
        ? e.message
        : String(e);
    return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
  }
}

const addressShape = { address: z.record(z.unknown()) };

/** The full Mr D tool surface, as data, bound to a per-request auth context. */
export function toolDefs(ctx: AuthContext): ToolDef[] {
  return [
    // ---- Discovery / browse (read-only) ----
    {
      name: "set_delivery_address",
      description: "Resolve a lat/lon to a Mr D delivery address for the session.",
      shape: { lat: z.number(), lon: z.number() },
      run: (a) => setDeliveryAddress(ctx.auth(), a.lat as number, a.lon as number),
    },
    {
      name: "set_delivery_address_by_text",
      description:
        "Resolve a typed street address to a Mr D delivery address via Google Places (needs GOOGLE_MAPS_API_KEY), then set it. Read-only lookup, sets no order.",
      shape: { query: z.string().describe("A free-text street address, e.g. '12 Main Rd, Cape Town'") },
      run: (a) => setDeliveryAddressByText(ctx.auth(), a.query as string),
    },
    {
      name: "search_restaurants",
      description:
        "List restaurants that deliver to a lat/lon, merged from Mr D's dynamic + semi_static feeds " +
        "into one record per restaurant (id, menu_id, name, address, open/online, ratings). Requires " +
        "the street-level address block (street_number, street_name, suburb, town, postal_code) " +
        "alongside lat/lon — Mr D's API rejects requests without it. Get the address block from " +
        "set_delivery_address_by_text.",
      shape: { lat: z.number(), lon: z.number(), ...addressShape },
      run: (a) =>
        searchRestaurants(ctx.auth(), a.lat as number, a.lon as number, a.address as Record<string, unknown>),
    },
    {
      name: "get_menu",
      description: "Return a restaurant's menu (items, variant ids, prices, required modifiers).",
      shape: { menuId: z.union([z.string(), z.number()]) },
      run: (a) => getMenu(ctx.auth(), a.menuId as string | number),
    },
    {
      name: "get_quote",
      description:
        "Price a prospective cart WITHOUT committing anything (no cart or order is created). " +
        "`address` must be the FULL saved-address shape (geo_location, street_number, street_name, " +
        "suburb, province, postal_code, building_type, complex, label) — the thin object " +
        "set_delivery_address returns is NOT enough and will 422/400.",
      shape: { restaurantId: z.number(), menuId: z.number(), items: z.array(cartItemSchema), ...addressShape },
      run: (a) =>
        getQuote(
          ctx.auth(),
          a.restaurantId as number,
          a.menuId as number,
          a.items as z.infer<typeof cartItemSchema>[],
          a.address as Record<string, unknown>
        ),
    },
    // ---- Cart + checkout (mutating, but NO charge) ----
    {
      name: "add_to_cart",
      description:
        "Create a cart and add one item with its required modifiers. Creates a cart; moves no money. " +
        "`address` must be the FULL saved-address shape (geo_location, street_number, street_name, " +
        "suburb, province, postal_code, building_type, complex, label) — the thin object " +
        "set_delivery_address returns is NOT enough and will 422/400. Returns cartId (the response's " +
        "`uuid` field). BEFORE CALLING: show the user the exact address you're about to pass and get " +
        "their explicit confirmation it's correct — this address is what checkout will later commit " +
        "onto a real order, and there is no later step where the agent re-confirms it.",
      shape: { restaurantId: z.number(), menuId: z.number(), ...addressShape, item: cartItemSchema },
      run: (a) =>
        addToCart(
          ctx.auth(),
          a.restaurantId as number,
          a.menuId as number,
          a.address as Record<string, unknown>,
          a.item as z.infer<typeof cartItemSchema>
        ),
    },
    {
      name: "get_cart",
      description: "Read a cart's current contents and totals. Read-only.",
      shape: { cartId: z.string() },
      run: (a) => getCart(ctx.auth(), a.cartId as string),
    },
    {
      name: "checkout",
      description:
        "Convert a cart into an order. The order is created UNPAID — this does not charge the card. " +
        "The cart's delivery address becomes the order's delivery address and cannot be changed after " +
        "this call. If you have not already shown the user this cart's address (via get_cart) and had " +
        "them confirm it's correct, do that before calling checkout.",
      shape: { cartId: z.string() },
      run: (a) => checkout(ctx.auth(), a.cartId as string),
    },
    {
      name: "set_payment_method",
      description: "Register supported payment methods on an order. Lists/selects methods only; does not charge.",
      shape: { orderId: z.string() },
      run: (a) => setPaymentMethod(ctx.auth(), a.orderId as string),
    },
    // ---- Payment (the two-lock gate) ----
    {
      name: "list_saved_cards",
      description:
        "List saved cards on the account (masked card number, scheme, expiry, default flag). " +
        "Read-only, no charge. Use this to get the savedCardUuid (returned as `_uuid`) that " +
        "prepare_payment/submit_payment require — never ask the user for a card number.",
      shape: {},
      run: () => listSavedCards(ctx.auth()),
    },
    {
      name: "prepare_payment",
      description:
        "READ-ONLY. Build the payment request and return a confirmToken bound to it. Sends nothing, charges nothing. Always safe to call. Pass the returned confirmToken to submit_payment to actually pay.",
      shape: {
        orderId: z.string(),
        savedCardUuid: z.string(),
        address: z.record(z.unknown()),
        driverTip: z.number().default(0),
        deliveryInstructions: z.string().default(""),
        clientCallbackUrl: z.string().optional(),
      },
      run: async (a) => preparePayment(paymentIntentSchema.parse(a), ctx.allowValue()),
    },
    {
      name: "submit_payment",
      description:
        "PLACES A REAL CHARGED ORDER. Refuses unless payment is armed (MRD_ALLOW_PAYMENT=1) AND a matching confirmToken from prepare_payment is supplied. Default state is LOCKED — no charge possible.",
      shape: {
        orderId: z.string(),
        savedCardUuid: z.string(),
        address: z.record(z.unknown()),
        driverTip: z.number().default(0),
        deliveryInstructions: z.string().default(""),
        clientCallbackUrl: z.string().optional(),
        confirmToken: z.string().describe("The exact confirmToken returned by prepare_payment"),
      },
      run: (a) => {
        const { confirmToken, ...intent } = a as Record<string, unknown> & { confirmToken: string };
        return submitPayment(ctx.auth(), paymentIntentSchema.parse(intent), confirmToken, ctx.allowValue());
      },
    },
    // ---- Order + delivery tracking (read-only) ----
    {
      name: "get_order_status",
      description: "Read an existing order: payment state, totals, delivery ETA. Read-only.",
      shape: { orderId: z.string() },
      run: (a) => getOrderStatus(ctx.auth(), a.orderId as string),
    },
    {
      name: "track_delivery",
      description: "Track an existing order's delivery: status, driver, ETA. Read-only.",
      shape: { orderId: z.string() },
      run: (a) => trackDelivery(ctx.auth(), a.orderId as string),
    },
  ];
}

/** Adapt the shared tool defs onto an SDK McpServer (the local stdio transport). */
export function registerTools(server: McpServer, ctx: AuthContext): void {
  for (const def of toolDefs(ctx)) {
    server.tool(def.name, def.description, def.shape, (args: Record<string, unknown>) =>
      toResult(() => def.run(args))
    );
  }
}
