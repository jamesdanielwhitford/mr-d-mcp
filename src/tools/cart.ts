/**
 * Cart + checkout mutations (state-changing, but NOT payment).
 *
 * Endpoints (captured sessions 038-039, see mr-d-api-reverse-engineering.md):
 *   add_to_cart        -> POST ca-api.mrdfood.com/restaurant/v3/cart              (create cart)
 *                    then POST ca-api.mrdfood.com/restaurant/v3/cart/{cartId}/items  (add item)
 *   get_cart           -> GET  ca-api.mrdfood.com/restaurant/v3/cart/{cartId}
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

/** Create a cart for a restaurant+address, then add one item with its required modifiers. */
export async function addToCart(
  auth: MrDAuth,
  restaurantId: number,
  menuId: number,
  address: Record<string, unknown>,
  item: z.infer<typeof cartItemSchema>
) {
  // 1. Create the cart. The captured create body is cart_type + menu_id + restaurant + customer.
  const cart = await mrdRequest<{ id?: string }>(auth, CART_BASE, {
    ca: true,
    method: "POST",
    body: {
      cart_type: "RestaurantCart",
      menu_id: menuId,
      restaurant: { id: restaurantId },
      customer: { address },
    },
  });
  const cartId = cart?.id;
  if (!cartId) {
    throw new Error("Cart creation returned no cart id; cannot add item.");
  }
  // 2. Add the item. The `options` array carries required modifiers (e.g. protein choice).
  const withItem = await mrdRequest(auth, `${CART_BASE}/${cartId}/items`, {
    ca: true,
    method: "POST",
    body: {
      restaurant_id: restaurantId,
      menu_id: menuId,
      section_id: item.section_id,
      item_id: item.item_id,
      variant_id: item.variant_id,
      quantity: item.quantity,
      options: item.options,
      extras: item.extras,
      addons: item.addons,
    },
  });
  return { cartId, cart: withItem };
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
