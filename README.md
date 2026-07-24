# mr-d-mcp

An MCP server exposing **Mr D** (mrd.com, South Africa) food ordering to an agent. It repackages
the real, observed Mr D API surface — nothing here invents capability a normal logged-in user
doesn't already have.

Built from the reverse-engineering work in `../openclaw/mr-d-api-reverse-engineering.md` and the
design in `../openclaw/mr-d-mcp-server-design.md`. Read those for the full endpoint map and the
reasoning behind the safety posture below.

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

**Getting the values — the easy way:** with a logged-in mrd.com tab open in a CDP-exposed browser
(`127.0.0.1:18800`), run:

```bash
node scripts/export-token.js          # captures the header set → .env.local (chmod 600, gitignored)
set -a; source .env.local; set +a     # load into the environment
```

The script captures passively from the page's own API traffic and never prints the credential. Open
an order (so the order-status endpoint polls) if it reports it saw no API calls.

**Security note:** because the scheme is **Basic**, `MRD_BEARER` is effectively a *near-static
account credential*, not a short-lived token — treat `.env.local` as a secret, never commit it, and
delete it when done. It stays valid until the account re-authenticates.

## Two ways to run it

The tool logic is identical either way; only where the credential comes from differs.

### 1. Local stdio (single user — you)

```bash
npm install
npm run build
MRD_BEARER=... MRD_API_KEY=... MRD_USER_ID=... node dist/server.js
```

Register it with an MCP client (e.g. Claude Code) as a stdio server pointing at `dist/server.js`,
passing the `MRD_*` env vars. Credentials come from the environment; nothing leaves your machine.

### 2. Deployed Worker (multi-user — anyone)

A Cloudflare Worker (`src/worker.ts`) serves MCP over `POST /mcp`. It is a **stateless per-user
replayer**: it stores **no** credential. Each user's own agent captures its own Mr D session (same
`export-token.js` flow) and **forwards it as `x-mrd-*` headers on every request**. Two different
users hitting the same URL each act as themselves.

```bash
npm run worker:dev      # local: wrangler dev  (http://localhost:8787/mcp)
npm run deploy          # wrangler deploy
npx wrangler secret put GOOGLE_MAPS_API_KEY   # optional: enables set_delivery_address_by_text
```

Per-request headers the caller forwards (their own captured session):

| Header | Required | Maps to |
|---|---|---|
| `x-mrd-authorization` | yes | Mr D `authorization` (full value incl. `Basic ...`) |
| `x-mrd-api-key` | yes | `x-api-key` |
| `x-mrd-user-id` | yes | the `{userId}` path segment |
| `x-mrd-device-id` / `x-mrd-client-id` / `x-mrd-client-version` / `x-mrd-client-build-number` / `x-mrd-platform-version` / `x-mrd-user-agent` | no | client-fingerprint headers |
| `x-mrd-allow-payment` | no | **arms `submit_payment` for THIS request only.** `1` = armed. Default LOCKED |

Because arming is a per-request header, one user arming payment can never affect another user's
calls. There is no server-side credential store and no cross-user state.

## Placing an order (the gated flow)

```
set_delivery_address(_by_text) → search_restaurants → get_menu → get_quote
  → add_to_cart → checkout            # order now exists, UNPAID
  → set_payment_method
  → prepare_payment                    # returns confirmToken; charges nothing
  → submit_payment(confirmToken)       # ONLY charges if MRD_ALLOW_PAYMENT=1 AND token matches
  → get_order_status / track_delivery
```

## Layout

```
src/
  server.ts          LOCAL stdio entry — creds from MRD_* env (single user)
  worker.ts          DEPLOYED Cloudflare Worker — stateless, creds from x-mrd-* headers (multi-user)
  register.ts        the tool surface as data (one source of truth), shared by both entries
  client.ts          token-forwarding transport; authFromEnv (stdio) + authFromHeaders (worker)
  tools/
    order-status.ts  get_order_status / track_delivery (read-only)
    menu.ts          set_delivery_address / search_restaurants / get_menu / get_quote
    address.ts       set_delivery_address_by_text (Google Places → lat/lon → auto-address)
    cart.ts          add_to_cart / get_cart / checkout / set_payment_method (no charge)
    payment.ts       prepare_payment / submit_payment (two-lock gate; the only money-moving path)
wrangler.jsonc       Worker config (no secrets baked in; only optional GOOGLE_MAPS_API_KEY)
```

## Status

All tools implemented and building clean. The payment gate is unit-tested (`submit_payment` refuses
both when unarmed and when the confirm-token is missing/mismatched, without any network call).
Read/browse/quote/track and the browserless cart-build path are verified live (session 039); the
`submit_payment` PUT is captured and demonstrated but stays behind the two-lock gate. Live
end-to-end of a *gated* paid order is deliberately not run again by default (avoid re-charging).
