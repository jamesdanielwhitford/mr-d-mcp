/**
 * Cart + checkout mutations (state-changing, but NOT payment).
 *
 * Endpoints (captured sessions 038-039; add_to_cart's exact body re-verified live this session —
 * see menu.ts's header comment for the parallel note on get_quote/search_restaurants):
 *   add_to_cart        -> POST ca-api.mrdfood.com/restaurant/v3/cart  (create cart WITH the item
 *                          already in the body — same shape as get_quote minus ?quote=true). The
 *                          response's cart id is under `uuid`, NOT `id` — a prior version of this
 *                          code read `id` and always failed with "no cart id returned".
 *   get_cart           -> GET  ca-api.mrdfood.com/restaurant/v3/cart/{cartId}   (cartId = that uuid)
 *   checkout           -> POST ca-api.mrdfood.com/restaurant/v3/cart/{cartId}/checkout  (body {})
 *   set_payment_method -> POST ca-api.mrdfood.com/restaurant/v4/orders/{orderId}/payment_methods
 *
 * These create a cart and then an *order*, but they do NOT move money. Placing the order and
 * charging the card is a separate step (the payment PUT) handled in payment.ts behind an explicit
 * confirmation gate. `checkout` produces an order in the `unpaid`/awaiting-payment state; nothing
 * here settles a payment.
 */
import { z } from "zod";
import { mrdRequest, type MrDAuth } from "../client.js";
import { cartItemSchema } from "./menu.js";

const CART_BASE = "/restaurant/v3/cart";

/** Create a cart for a restaurant+address with one item, then add any further items to it. */
export async function addToCart(
  auth: MrDAuth,
  restaurantId: number,
  menuId: number,
  address: Record<string, unknown>,
  item: z.infer<typeof cartItemSchema>
) {
  // 1. Create the cart WITH the item already in the body — same shape as get_quote (menu.ts) minus
  // `?quote=true`. Captured live: the real create-cart response's cart id is under `uuid`, not `id`,
  // and the item is already present in the returned `items` array — a single call is enough to get
  // an order-ready cart. (The web app also calls POST .../items afterward when the user adds a
  // *second* item to an existing cart; that path isn't needed for the first item.)
  const cart = await mrdRequest<{ uuid?: string }>(auth, CART_BASE, {
    ca: true,
    method: "POST",
    body: {
      restaurant: { id: restaurantId },
      menu_id: menuId,
      items: [
        {
          section_id: item.section_id,
          item_id: item.item_id,
          variant_id: item.variant_id,
          quantity: item.quantity,
          options: item.options,
          extras: item.extras,
          addons: item.addons,
        },
      ],
      customer: { address },
    },
  });
  const cartId = cart?.uuid;
  if (!cartId) {
    throw new Error("Cart creation returned no cart uuid; cannot proceed.");
  }
  return { cartId, cart };
}

/** Read the current cart contents + totals. Pure read. */
export async function getCart(auth: MrDAuth, cartId: string) {
  return mrdRequest(auth, `${CART_BASE}/${cartId}`, { ca: true });
}

/**
 * Convert the cart into an order. Returns an order id. The order is created in an unpaid state —
 * this does NOT charge the card. Payment is a separate, gated step.
 */
export async function checkout(auth: MrDAuth, cartId: string) {
  const order = await mrdRequest<{ id?: number | string; invoice_number?: string }>(
    auth,
    `${CART_BASE}/${cartId}/checkout`,
    { ca: true, method: "POST", body: {} }
  );
  return {
    orderId: order?.id ?? null,
    invoiceNumber: order?.invoice_number ?? null,
    order,
  };
}

/**
 * Register the supported payment methods on the order. This is the `payment_methods` POST, which
 * (per session 039) only *lists/selects* the method set — it does not submit or charge. The actual
 * charge is the payment PUT (payment.ts), which stays behind the confirmation gate.
 */
export async function setPaymentMethod(auth: MrDAuth, orderId: string) {
  return mrdRequest(auth, `/restaurant/v4/orders/${orderId}/payment_methods`, {
    ca: true,
    method: "POST",
    body: {
      supported: [
        { label: "Card", type: "credit", provider: "payu" },
        { label: "EFT", type: "instant_eft", provider: "ipay" },
        { label: "Cash", type: "cash", provider: "cash" },
        { label: "Ebucks", type: "ebucks", provider: "ebucks" },
      ],
    },
  });
}
