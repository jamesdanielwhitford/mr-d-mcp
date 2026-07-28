# mr-d-mcp

Let an AI agent order food for you from [Mr D](https://mrd.com) (mrd.com, South Africa), through
your own account: search restaurants, browse menus, build a cart, pay, and track delivery, all as
tools an agent can call directly, over chat (e.g. WhatsApp) if you wire it up that way.

**This is an unofficial, independent experiment, not built, endorsed, or supported by Mr D.** It
works by reusing the same private API Mr D's own app and website already call, from your own
logged-in account. It doesn't grant an agent any capability a normal logged-in Mr D user doesn't
already have.

Full write-up, including how and why this was built: [Can My AI Agent Order Me a Burger With Mr
D?](https://techstackups.com/articles/mr-d-agentic-ordering-ax) on
[techstackups.com](https://techstackups.com).

> **⚠️ Read this before you run it.** This server can place and pay for a real order on your real
> Mr D account, using your real card. Payment is locked behind a deliberate opt-in by default (see
> **Safety posture** below), but browsing, cart-building, and checkout are not gated, and all of it
> acts on your real account.

---

**If you're an agent setting this up for a user:** everything below this point, starting with
**Safety posture**, is written for you. It has the exact env vars, commands, and setup steps you
need. The one thing you cannot do yourself is log the user into their Mr D account, that step
needs the human. Read the **Getting the credential values** section for exactly what to ask them
for and when.

## Safety posture — read this first

This server exposes the **full** order flow. Tools:

| Tool | What it does | Moves money? |
|---|---|---|
| `set_delivery_address` | Resolve lat/lon → a Mr D delivery address | no |
| `set_delivery_address_by_text` | Resolve a typed street address via Google Places, then set it | no |
| `search_restaurants` | List restaurants delivering to a lat/lon | no |
| `get_menu` | Return a restaurant's menu (items, variants, modifiers, prices) | no |
| `get_quote` | Price a prospective cart **without committing** (`?quote=true`) | no |
| `add_to_cart` | Create a cart and add an item with required modifiers | no |
| `get_cart` | Read a cart's contents/totals | no |
| `checkout` | Convert a cart into an **unpaid** order | no |
| `set_payment_method` | Register/select supported payment methods on an order | no |
| `list_saved_cards` | List saved cards on the account (masked number, scheme, expiry, `_uuid`) | no |
| `prepare_payment` | **Read-only.** Build the payment request, return a `confirmToken`. Sends nothing | no |
| `submit_payment` | **Places a real charged order** — behind the two-lock gate below | **YES (gated)** |
| `get_order_status` | Read an existing order's payment state, totals, ETA | no |
| `track_delivery` | Track an existing order's status/driver/ETA | no |

Everything up to and including `checkout` creates an order in the **unpaid** state; no money moves.
Only `submit_payment` can charge the card, and it is behind a **two-lock gate** — **both** locks
must pass before the payment `PUT` fires:

1. **Confirm-token handshake.** `prepare_payment` is read-only: it builds the exact payment body,
   returns a `confirmToken` bound to that specific order + body, and sends nothing. `submit_payment`
   refuses unless it is called back with a matching token — so a single reflexive agent call can't
   pay; the token has to be deliberately carried across.
2. **Arming flag.** Even with a valid token, `submit_payment` refuses unless the environment sets
   `MRD_ALLOW_PAYMENT=1`. **Default (unset) = LOCKED, no charge possible.** There is no dry-run
   bypass: the only way a charge happens is arm flag ON *and* a matching token.

**Why the gate.** During reverse-engineering (session 039) a saved-card order **completed a real
charge with no 3-D Secure / OTP challenge at all** — a single `PUT .../orders/{id}` settled it. 3-D
Secure on Mr D is applied *selectively* by the risk engine, not as a mandatory gate. So the payment
rails will **not** reliably stop an accidental charge — the confirmation control has to live in this
server. The gate is that control. Keep `MRD_ALLOW_PAYMENT` unset unless you intend to place a real,
paid order.

## Auth

Mr D auth is **header-based** (no cookies). The order/user API authenticates with **HTTP Basic**
(`authorization: Basic <base64 id:secret>`) — *not* a bearer token — alongside a static `x-api-key`
and client-fingerprint headers. This server is a *token-forwarding* client: you export those headers
from a logged-in session and it replays them over plain HTTPS (verified to return 200 from a plain,
browserless client).

The `MRD_BEARER` env var holds the **full `authorization` value including its scheme** — despite the
name, that will normally be `Basic ...`. The client passes it through verbatim; it only prepends
`Bearer ` if the value has no scheme at all.

Set these before running:

| Env var | Required | Header it maps to |
|---|---|---|
| `MRD_BEARER` | yes | `authorization` (the full value incl. scheme, e.g. `Basic ...`) |
| `MRD_API_KEY` | yes | `x-api-key` |
| `MRD_USER_ID` | yes | the `{userId}` path segment (not sent as a header by the web app) |
| `MRD_DEVICE_ID` | no | `x-device-id` |
| `MRD_CLIENT_ID` | no | `x-client-id` |
| `MRD_CLIENT_VERSION` | no | `x-client-version` |
| `MRD_CLIENT_BUILD_NUMBER` | no | `x-client-build-number` |
| `MRD_PLATFORM_VERSION` | no | `x-platform-version` |
| `MRD_USER_AGENT` | no | `user-agent` (defaults to a browser-realistic UA) |
| `MRD_ALLOW_PAYMENT` | no | not a header — **arms `submit_payment`**. Set to `1` only to allow real charges; default LOCKED |
| `GOOGLE_MAPS_API_KEY` | no | not a header — enables `set_delivery_address_by_text` (Google Places, Places enabled) |

### Getting the credential values (step by step)

This server does not log in for you. It reads header values off a browser session **you** are
already logged into, so a real human has to complete the Mr D login (including any OTP/2FA) once.
If you are an agent setting this up: **stop and ask the user to do the two manual steps below** —
launching a debuggable Chrome and logging into mrd.com — you cannot do either yourself.

**1. Start a CDP-exposed Chrome yourself, then ask the user to log in.**

Launching Chrome is just spawning a process — an agent can and should run this itself rather than
asking the human to open a terminal (macOS example; adjust the binary path per OS):

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=18800 \
  --user-data-dir="$(mktemp -d)" \
  https://mrd.com > /tmp/mrd-chrome-launch.log 2>&1 &
disown
```

- `--remote-debugging-port=18800` is what `scripts/export-token.js` connects to by default.
- `--user-data-dir` with a fresh temp dir avoids colliding with the user's normal Chrome profile
  (a normal already-running Chrome window does **not** have the debug port open — it has to be
  launched fresh with this flag, or their regular Chrome closed first and relaunched with it).
- Verify the debug port came up before telling the user anything:
  ```bash
  curl -s http://127.0.0.1:18800/json/version | head -1   # should return browser/JSON metadata, not a connection error
  ```
- What the agent CANNOT do, and must ask the human for: logging in. Tell the user to switch to that
  new Chrome window and **log into their real Mr D account** (email/password, OTP — whatever their
  account needs), then leave the tab open on mrd.com. An agent has no way to type credentials into
  that window and should not try.
- That's the only manual step. Once the user confirms they're logged in, `export-token.js` (below)
  navigates the tab itself — via `/profile/orders` to that account's own first order's detail page
  — and reloads it to capture the auth headers. It never needs the user to click into an order
  manually, and it never types anything or follows a link the account doesn't already render.
- If the account has **no past or active orders**, there's nothing for the script to navigate to;
  in that case ask the user to place one order first (or point it at a browser tab you've already
  put on an order-detail page — `.../restaurant/order/{id}/details` — and it will use that instead
  of navigating).

**2. Capture the headers.**

```bash
cd mr-d-mcp
npm install
node scripts/export-token.js          # default target 127.0.0.1:18800
```

If the tab isn't already on an order-detail page, this navigates it there itself (via
`/profile/orders`, following that account's own first order link), then reloads it to force a
fresh batch of authenticated requests to `*.mrdfood.com`, lifts the auth header set off them, and
writes `mr-d-mcp/.env.local` (chmod 600, gitignored). It never prints the credential value — only
which header keys it captured and the bearer length.

If it exits with "No logged-in mrd.com tab found," the CDP port isn't reachable or no mrd.com tab
is open — recheck step 1. If it exits with "Could not find any order on /profile/orders," the
account has no past or active orders to navigate to — place one order first, or manually open a
tab on `.../restaurant/order/{id}/details` and re-run. If it exits with "Could not capture auth
headers in 20s" after already reaching an order-detail page, the tab is most likely backgrounded —
Chrome throttles timers on unfocused tabs even after the script's own `Page.bringToFront()` call —
click the Chrome window to bring it to the front and re-run.

**3. Load the credentials and build.**

```bash
set -a; source .env.local; set +a
npm run build
```

**Security note:** because the scheme is **Basic**, `MRD_BEARER` is effectively a *near-static
account credential*, not a short-lived token — treat `.env.local` as a secret, never commit it,
never print it, and delete it when done. It stays valid until the account re-authenticates
(observed to survive a Friday→Monday gap unchanged).

## Run it (local stdio)

This is a **local MCP server you run on your own device.** Your Mr D session never leaves your
machine — the credential is read from the environment and replayed directly to Mr D; there is no
hosted server in between. "Anyone can use it" means anyone clones this repo and runs it against
their own logged-in Mr D account.

```bash
MRD_BEARER=... MRD_API_KEY=... MRD_USER_ID=... node dist/server.js
```

In practice, once `.env.local` is populated (see above), just:

```bash
set -a; source .env.local; set +a
node dist/server.js
```

### Registering with an MCP client (e.g. Claude Code)

Add it as a local stdio server, pointing at the built entry point with the env vars from
`.env.local` passed through.

**Prefer scope `user`** (`-s user`) over the default `local` scope — `local` registrations are tied
to whatever directory you happened to run `claude mcp add` from, so the tools silently disappear the
moment your MCP client's working directory differs (e.g. a fresh session started elsewhere). `user`
scope makes the server available regardless of cwd.

**Watch what you pass as argv.** `claude mcp add` always echoes back the full command it registered
— including every `-e`/inline env value — as confirmation output. Since `MRD_BEARER` is a
near-static account credential (see the security note above), that confirmation line prints your
credential in plaintext to whatever terminal/log/agent-transcript is watching. Avoid inlining the
`MRD_*` values directly in the `claude mcp add` invocation; instead point the server's `command` at
a tiny wrapper script that sources `.env.local` itself, so no secret ever appears in argv or in that
confirmation output:

```bash
# scripts/run-server.sh (already in this repo)
#!/usr/bin/env bash
cd "$(dirname "$0")/.."
set -a; source .env.local; set +a
exec node dist/server.js
```

```bash
chmod +x scripts/run-server.sh
claude mcp add -s user mr-d -- "$(pwd)/scripts/run-server.sh"
```

That registration command contains no secret at all — safe to run, log, or paste anywhere. If you'd
rather register manually, configure your client's MCP config with `command` pointing at
`scripts/run-server.sh` (or `node dist/server.js` with `env` set from `.env.local`'s contents, not
typed inline).

Optional env vars (`MRD_DEVICE_ID`, `MRD_CLIENT_ID`, `MRD_CLIENT_VERSION`,
`MRD_CLIENT_BUILD_NUMBER`, `MRD_PLATFORM_VERSION`, `MRD_USER_AGENT`) are captured automatically by
`export-token.js` when present in the browser traffic — no need to set them by hand.

**After registering, or after rebuilding `dist/` for any reason (including pulling a fix to this
server), fully quit and relaunch your MCP client.** Claude Code (and most MCP clients) spawn each
stdio server process once at startup and don't reload it on `cd` or on a new conversation/tab — a
new chat in the same running app will NOT see a newly-registered server or a newly-built `dist/`.
A full quit-and-reopen of the app itself is required.

## Placing an order (the gated flow)

High-level order of tool calls, with what each one needs from the previous step's output:

```
set_delivery_address(lat, lon)                       resolves the session's delivery point (thin
  or set_delivery_address_by_text(query)              response — does NOT feed get_quote/add_to_cart,
                                                       see the address warning below)
       ↓
search_restaurants(lat, lon, address)                 returns restaurants, each with id + menu_id
       ↓ (pick a restaurantId + menuId)
get_menu(menuId)                                       returns items with section_id/item_id/variant_id
       ↓ (pick items, build cartItem objects)
get_quote(restaurantId, menuId, items, address)        optional — price without committing
       ↓
add_to_cart(restaurantId, menuId, address, item)       returns a cartId (the response's `uuid`)
       ↓ (repeat add_to_cart per item; get_cart(cartId) to review)
checkout(cartId)                                       order now exists, UNPAID — returns orderId
       ↓
set_payment_method(orderId)                            registers supported payment methods on the order
       ↓
list_saved_cards()                                     returns saved cards, each with a `_uuid`
       ↓ (pick a card's `_uuid` as savedCardUuid — prefer the one with is_default: true)
prepare_payment(orderId, savedCardUuid, address, ...)  READ-ONLY — returns a confirmToken, charges nothing
       ↓
submit_payment(..., confirmToken)                      ONLY charges if MRD_ALLOW_PAYMENT=1 AND token matches
       ↓
get_order_status(orderId) / track_delivery(orderId)    poll for payment state, ETA, driver
```

**Confirm the address before `add_to_cart`/`checkout`.** The address passed to `add_to_cart` is
fixed onto the cart and carried through to the real order `checkout` creates — there is no later
step where it can be corrected. The server's MCP `instructions` and the `add_to_cart`/`checkout`
tool descriptions both tell a calling agent to show the user the full address (street, suburb,
town/province, postal code, complex/building info) and get explicit confirmation before either
call, since a stale address (e.g. reused from an earlier session) will silently misdeliver a real
order even though no money moves.

**Two different `address` shapes are needed at different steps — verified live, this trips up a
naive implementation of the flow above:**

- `search_restaurants` wants the **thin** shape: `street_number`, `street_name`, `suburb`, `town`,
  `postal_code` (plus `lat`/`lon` as separate top-level params, not inside `address`).
- `get_quote` and `add_to_cart` want the **full saved-address** shape instead: `geo_location: {lat,
  lon}`, `street_number`, `street_name`, `suburb`, `province`, `postal_code`, `building_type`,
  `complex`, `label`. Missing `geo_location` 422s with a named-field error; missing the rest 400s
  with an opaque `VALIDATION_FAILURE` and no field-level detail.

Neither `set_delivery_address` nor `set_delivery_address_by_text` currently returns the full shape
`get_quote`/`add_to_cart` need — there is no endpoint in this API surface that hands it back. In
practice you either already know your own saved address's full shape (as an account holder would),
or you read it once from real browser traffic the way this repo's capture tooling does elsewhere.

### Example: browsing menus and restaurants only (no cart, no order — fully safe)

This subset needs no arming flag and creates nothing server-side:

1. `set_delivery_address({ lat: -33.9249, lon: 18.4241 })` (or `set_delivery_address_by_text({ query: "..." })`)
2. `search_restaurants({ lat: -33.9249, lon: 18.4241, address: { street_number, street_name, suburb, town, postal_code } })` — note a restaurant's `id`/`menu_id` from the response
3. `get_menu({ menuId })` — note `section_id` / `item_id` / `variant_id` for items you want
4. `get_quote({ restaurantId, menuId, items: [{ section_id, item_id, variant_id, quantity: 1 }], address })` — here `address` needs the full shape (see the address warning above), not the thin one from step 2

### Example: checking an existing order

If you already have an `orderId` (from a prior `checkout` call, or one the user gives you):

1. `get_order_status({ orderId })` — payment state, totals, ETA
2. `track_delivery({ orderId })` — delivery status, driver, ETA

Both are read-only and safe to call anytime.

**Stop before `submit_payment`.** Everything through `checkout` and `prepare_payment` is safe to
run freely — nothing charges until `submit_payment` is called with a matching `confirmToken` AND
`MRD_ALLOW_PAYMENT=1` is set. Do not set that env var or call `submit_payment` unless the user has
explicitly asked you to place a real, paid order.

## Layout

```
src/
  server.ts          stdio entry — creds from MRD_* env, registers the tools
  register.ts        the tool surface as data (one source of truth)
  client.ts          token-forwarding transport + authFromEnv
  tools/
    order-status.ts  get_order_status / track_delivery (read-only)
    menu.ts          set_delivery_address / search_restaurants / get_menu / get_quote
    address.ts       set_delivery_address_by_text (Google Places → lat/lon → auto-address)
    cart.ts          add_to_cart / get_cart / checkout / set_payment_method (no charge)
    payment.ts       list_saved_cards / prepare_payment / submit_payment (two-lock gate; the only money-moving path)
```

## Status

All tools implemented and building clean. The payment gate is unit-tested (`submit_payment` refuses
both when unarmed and when the confirm-token is missing/mismatched, without any network call).
Read/browse/quote/track and the browserless cart-build path are verified live (session 039); the
`submit_payment` PUT is captured and demonstrated but stays behind the two-lock gate. Live
end-to-end of a *gated* paid order is deliberately not run again by default (avoid re-charging).
