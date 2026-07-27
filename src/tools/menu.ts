/**
 * Read-only discovery + browse, plus a no-commit price quote.
 *
 * Endpoints (confirmed sessions 038-039, plus this-session live capture for search_restaurants):
 *   set_delivery_address -> GET api.mrdfood.com/auto-address/?lat&lon
 *   search_restaurants   -> GET api.mrdfood.com/landing-items/v3/restaurants/dynamic
 *                            GET api.mrdfood.com/landing-items/v3/restaurants/semi_static
 *   get_menu             -> GET api.mrdfood.com/v2/menus/{menuId}?flattened=true
 *   get_quote            -> POST ca-api.mrdfood.com/restaurant/v3/cart?quote=true  (prices only, no cart created)
 *
 * search_restaurants note: /landing-items/v7/ (the original guess) only returns a *landing-page
 * layout* — a list of further sub-endpoint URLs, no restaurant data. The real web app calls several
 * of those sub-endpoints and merges them client-side. Of those, `dynamic` (id, menu_id, open/online,
 * distance, ratings) and `semi_static` (name, full address, images) are the two that together give a
 * usable restaurant record; both list the same restaurant `id`s, so this merges them by id. Also,
 * ALL landing-items endpoints (v7 included) 400 with INVALID_INPUT unless the street-level address
 * fields (street_number, street_name, suburb, town, postal_code) are sent alongside lat/lon/vertical
 * — lat/lon alone is not enough, confirmed against live browser traffic.
 *
 * get_quote / add_to_cart address note (verified live this session): the `address` they need is
 * NOT what set_delivery_address returns (that's just { saved_address_label, geo_location, vertical }
 * — no street fields at all). The real API wants the FULL saved-address shape used elsewhere in this
 * account: { geo_location: {lat, lon}, street_number, street_name, suburb, province, postal_code,
 * building_type, complex, label }. Passing only street_number/street_name/suburb/town/postal_code
 * (search_restaurants' shape) 422s with "geo_location: Field required"; passing geo_location alone
 * without province/building_type/complex/label 400s with an opaque VALIDATION_FAILURE and no field
 * detail. There's no endpoint in this API surface that hands back that full shape — it has to be
 * assembled by the caller (or read once from a real browser session, as done to unblock this).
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
  const query = { lat, lon, street_number, street_name, suburb, town, postal_code, vertical: "restaurant" };

  const [dynamicRes, semiStaticRes] = await Promise.all([
    mrdRequest<{ dynamic?: Array<Record<string, unknown>> }>(auth, `/landing-items/v3/restaurants/dynamic`, {
      query,
    }),
    mrdRequest<{ semi_static?: Array<Record<string, unknown>> }>(
      auth,
      `/landing-items/v3/restaurants/semi_static`,
      { query }
    ),
  ]);

  const byId = new Map<unknown, Record<string, unknown>>();
  for (const r of semiStaticRes.semi_static ?? []) byId.set(r.id, { ...r });
  for (const r of dynamicRes.dynamic ?? []) {
    const existing = byId.get(r.id);
    byId.set(r.id, existing ? { ...existing, ...r } : { ...r });
  }
  return { restaurants: [...byId.values()] };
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
