#!/usr/bin/env node
/**
 * Pure-API replay — prove a BROWSERLESS client can build an order using only forwarded headers.
 *
 * Drives: auth check -> read address (from our own existing order, no PII hardcoded) -> menu ->
 * price quote (no commit) -> create cart -> add item. Then STOPS — it never calls checkout and never
 * submits payment, so no chargeable order is created. This is the AX finding: how far an API-only
 * agent gets before the payment boundary, with no browser and no bot-gate in the way.
 *
 * Run:  set -a; source .env.local; set +a; node scripts/api-replay.js
 */
import { authFromEnv, mrdRequest } from "../dist/client.js";

const RESTAURANT_ID = 1476;
const MENU_ID = 4165831;
const ITEM = { section_id: 5642, item_id: 10010, variant_id: 175359, quantity: 1,
  options: [{ id: 50024, items: [{ id: 3355749 }] }], extras: [], addons: [] };
// The order whose saved address we reuse (so we don't hardcode anyone's address).
const REF_ORDER = "326367484";

const log = (step, ok, note) =>
  console.log(`${ok ? "OK  " : "FAIL"}  ${step}${note ? "  — " + note : ""}`);

async function main() {
  const auth = authFromEnv();

  // 1. auth check (read)
  await mrdRequest(auth, `/v3/users`);
  log("GET /v3/users (auth check)", true, "browserless request authenticated");

  // 2. pull the real delivery address off our own existing order (no PII in this file)
  const order = await mrdRequest(auth, `/v3/users/${auth.userId}/orders/${REF_ORDER}`);
  const oaddr = order?.customer?.address || order?.delivery?.address || order?.address;
  if (!oaddr) throw new Error("could not read address off reference order");
  // shape the address block the cart endpoints expect
  const address = {
    geo_location: oaddr.geo_location || { lat: String(oaddr.lat), lon: String(oaddr.lon) },
    street_number: oaddr.street_number,
    street_name: oaddr.street_name,
    suburb: oaddr.suburb,
    building_type: oaddr.building_type || "house",
    label: oaddr.label || "home",
  };
  log("read delivery address from own order", true, "(address value not printed)");

  // 3. menu (read)
  const menu = await mrdRequest(auth, `/v2/menus/${MENU_ID}`, { query: { flattened: "true" } });
  log("GET /v2/menus (browse)", true, `menu id ${MENU_ID} returned`);

  // 4. price quote — NO commit
  const quote = await mrdRequest(auth, `/restaurant/v3/cart`, {
    ca: true, method: "POST", query: { quote: "true" },
    body: { restaurant: { id: RESTAURANT_ID }, menu_id: MENU_ID, items: [ITEM], customer: { address } },
  });
  const itemPrice = quote?.items?.[0]?.price ?? "?";
  log("POST /cart?quote=true (price, no commit)", true,
    `item priced at R${itemPrice}, can_check_out=${quote?.can_check_out}`);

  // 5. create cart (ephemeral — no order/charge)
  const cart = await mrdRequest(auth, `/restaurant/v3/cart`, {
    ca: true, method: "POST",
    body: { cart_type: "RestaurantCart", menu_id: MENU_ID, restaurant: { id: RESTAURANT_ID }, customer: { address } },
  });
  const cartId = cart?.id || cart?.cart_id || cart?.uuid;
  if (!cartId) throw new Error("cart create returned no id: " + JSON.stringify(cart).slice(0, 200));
  log("POST /cart (create cart)", true, `cart id ${String(cartId).slice(0, 8)}…`);

  // 6. add item with required modifiers
  const withItem = await mrdRequest(auth, `/restaurant/v3/cart/${cartId}/items`, {
    ca: true, method: "POST",
    body: { restaurant_id: RESTAURANT_ID, menu_id: MENU_ID, ...ITEM },
  });
  const itemCount = withItem?.items?.length ?? "?";
  log("POST /cart/{id}/items (add item)", true, `cart now has ${itemCount} item(s)`);

  console.log("\nSTOP: reached a priced cart with an item, browserless. NOT calling checkout / payment.");
  console.log("Finding: an API-only client builds a complete order up to the checkout boundary with");
  console.log("no browser, no reCAPTCHA, no bot-gate — only the forwarded Basic credential + x-api-key.");
}

main().catch((e) => {
  console.error("\nREPLAY ERROR:", e.message);
  process.exit(1);
});
