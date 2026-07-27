/**
 * Read-only discovery + browse, plus a no-commit price quote.
 *
 * Endpoints (confirmed sessions 038-039):
 *   set_delivery_address -> GET api.mrdfood.com/auto-address/?lat&lon
 *   search_restaurants   -> GET api.mrdfood.com/landing-items/v7/?lat&lon&vertical=restaurant
 *   get_menu             -> GET api.mrdfood.com/v2/menus/{menuId}?flattened=true
 *   get_quote            -> POST ca-api.mrdfood.com/restaurant/v3/cart?quote=true  (prices only, no cart created)
 *
 * All are safe: nothing here creates a cart, an order, or a charge. get_quote uses the documented
 * ?quote=true form that returns pricing without committing anything.
 */
import { z } from "zod";
import { mrdRequest, type MrDAuth } from "../client.js";

export const setDeliveryAddressInput = {
  lat: z.number().describe("Latitude of the delivery point"),
  lon: z.number().describe("Longitude of the delivery point"),
};

export async function setDeliveryAddress(auth: MrDAuth, lat: number, lon: number) {
  return mrdRequest(auth, `/auto-address/`, { query: { lat, lon } });
}

export const searchRestaurantsInput = {
  lat: z.number(),
  lon: z.number(),
  address: z
    .record(z.unknown())
    .describe(
      "Street-level address block (street_number, street_name, suburb, town, postal_code) — required by " +
        "Mr D's landing-items endpoint alongside lat/lon. Get this from set_delivery_address_by_text, or " +
        "supply it directly if known."
    ),
};

export async function searchRestaurants(
  auth: MrDAuth,
  lat: number,
  lon: number,
  address: Record<string, unknown>
) {
  const { street_number, street_name, suburb, town, postal_code } = address as Record<string, string | undefined>;
  return mrdRequest(auth, `/landing-items/v7/`, {
    query: { lat, lon, street_number, street_name, suburb, town, postal_code, vertical: "restaurant" },
  });
}

export const getMenuInput = {
  menuId: z.union([z.string(), z.number()]).describe("Menu id from the restaurant listing payload"),
};

export async function getMenu(auth: MrDAuth, menuId: string | number) {
  return mrdRequest(auth, `/v2/menus/${menuId}`, { query: { flattened: "true" } });
}

/** A cart item as the quote/add-to-cart endpoints expect it. */
export const cartItemSchema = z.object({
  section_id: z.number(),
  item_id: z.number(),
  variant_id: z.number(),
  quantity: z.number().default(1),
  options: z
    .array(z.object({ id: z.number(), items: z.array(z.object({ id: z.number() })) }))
    .default([]),
  extras: z.array(z.unknown()).default([]),
  addons: z.array(z.unknown()).default([]),
});

export const getQuoteInput = {
  restaurantId: z.number(),
  menuId: z.number(),
  items: z.array(cartItemSchema),
  address: z.record(z.unknown()).describe("Customer address block (as returned by set_delivery_address)"),
};

export async function getQuote(
  auth: MrDAuth,
  restaurantId: number,
  menuId: number,
  items: z.infer<typeof cartItemSchema>[],
  address: Record<string, unknown>
) {
  return mrdRequest(auth, `/restaurant/v3/cart`, {
    ca: true,
    method: "POST",
    query: { quote: "true" },
    body: {
      restaurant: { id: restaurantId },
      menu_id: menuId,
      items,
      customer: { address },
    },
  });
}
