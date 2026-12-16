# Israeli Grocery MCP (`il-grocery-mcp`)

[![CI & Multi-Arch Docker](https://github.com/enudler/il-grocery-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/enudler/il-grocery-mcp/actions/workflows/ci.yml)

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) server for comparing supermarket prices, promotions & coupons across **8 Israeli online delivery supermarket chains** using Israel's official Food Price Transparency XML feeds (`StoreType=2` online hubs) — optimized to **pay less and get groceries quickly**, with **OAuth 2.1** per-user login, order history, delivery slots, saved weekly staples, and cart management.

## Feature Matrix (8 Price-Feed Chains + 2 Live-Only Stores)

| Chain | Online XML Prices & Promos | Live Search / Stock | Delivery Slots / Branches | Order History | Cart (View / Fill / Edit / Clear) |
| --- | :---: | :---: | :---: | :---: | :---: |
| **Shufersal Online** (`shufersal`) | ✅ Store `413` | ✅ Live stock | ✅ View & book/change slots | ✅ View & edit active order | ✅ Full cart + checkout link |
| **Rami Levy** (`rami_levy`) | ✅ Online hub `039` *(ZIP-in-`.gz`)* | ✅ Live store *(auto account store)* | ✅ View & book/change slots | ✅ View & edit active order | ✅ Full cart + checkout link |
| **Hazi Hinam** (`hazi_hinam`) | ✅ Online hub `103` | ✅ Live stock | ✅ Live slots & fees | ✅ Yes | ✅ Full cart + checkout link |
| **Tiv Taam** (`tiv_taam`) | ✅ Online hub `502` | ✅ Live catalog | ✅ Live slots & city branches | ✅ Yes (+ coupons, optional `userId`) | ✅ Full cart + checkout link |
| **Carrefour Israel** (`carrefour`) | ✅ Online hub `471` | — *(anti-bot)* | 🟡 Est. same/next day | — | — |
| **Keshet Teamim** (`keshet`) | ✅ Online hub `120` | — *(anti-bot)* | 🟡 Est. same/next day | — | — |
| **Wolt Market** (`wolt_market`) | ✅ Online dark store | ✅ Live stock + inventory count | 🟡 Est. 20–40 min | — | 🟡 Checkout link |
| **AM:PM / Dor Alon** (`ampm`) | ✅ Online hub `668` | — *(anti-bot)* | 🟡 Est. 30–60 min | — | — |
| **Victory Online** *(live tool)* | — | ✅ Live stock & promos | 🟡 Est. same/next day | — | — |
| **Freshmarket** *(live tool)* | — | ✅ Live catalog | ✅ Live slots & city branches | ✅ Yes (+ coupons, optional `userId`) | ✅ Full cart + checkout link |

## What It Does

1. **8-Chain Online Delivery Price & Promo Comparison (no login required):**
   - Automatically downloads official daily `PriceFull`, `PromoFull`, and `StoresFull` XML feeds at **01:00 Israel time (`Asia/Jerusalem`)** for all 8 online delivery chains (HTTP mode only; in `stdio` mode run `grocery_sync_prices` or `npm run sync`) — pinning dedicated `StoreType=2` online fulfillment hubs and hard-excluding Eilat (VAT-free) and physical-only branches.
   - **Online-vs-online accuracy:** parses `StoresFull` to pin dedicated online fulfillment hubs (`StoreType=2`), hard-excludes Eilat (VAT-free) branches, separates `online` vs. `in_store` channels (`priceSource: online_xml | live_api | in_store_fallback`), filters expired promos in `Asia/Jerusalem` time, and excludes personal/employee/branch-local coupons by default (`includeCoupons: false`).
   - **Smart savings engine:** calculates true landed cost (`basket + delivery fee`), apples-to-apples `commonItemsTotal` / `commonItemsLandedTotal`, strips brand names to find cheaper equivalent/private-label swaps (with strict ±30% size/multipack and cross-category guardrails), surfaces **stock-up bundle tips** (`3 ב-18`, `השני ב-50%`), and alerts you when splitting across 2 delivery stores saves ≥₪25 net of delivery fees.
   - **Express vs. standard speed:** compares **Wolt Market** (20–40 min) and **AM:PM** (30–60 min) directly against standard supermarkets so you immediately see the exact speed premium.
2. **Saved Weekly Staples & Past-Order Deal Finding:**
   - Save your regular weekly shopping list in SQLite (`grocery_staples_save`) and check which staples are on sale/coupon today (`grocery_staples_deals`).
   - Pull your recent order history from **Shufersal, Rami Levy, Tiv Taam, or Freshmarket** (`grocery_my_orders`) and re-price your entire last order across all 8 online chains today (`grocery_deals_for_last_order`).
3. **Live Cart Management & Delivery Slots:**
   - View, fill (including fractional kg weights), update quantities, remove items, or clear your entire online basket (`grocery_get_cart`, `grocery_fill_cart`, `grocery_update_cart_item`, `grocery_remove_from_cart`, `grocery_clear_cart`) and get a direct checkout link.
   - Check live home delivery time slots & fees (`grocery_delivery_slots`) and city delivery branch coverage (`grocery_delivery_branches`).
   - *(Note: Carrefour Israel's web storefront is behind Cloudflare anti-bot protection, so Carrefour uses its official `prices.carrefour.co.il` price & promo feeds.)*

---

## Quick Start

### Option 1: Client-Side (Local `stdio` — Claude Desktop, Cursor, Antigravity CLI)

```json
{
  "mcpServers": {
    "il-grocery": {
      "command": "npx",
      "args": ["-y", "github:enudler/il-grocery-mcp"]
    }
  }
}
```

Or from a local clone:

```bash
git clone https://github.com/enudler/il-grocery-mcp.git
cd il-grocery-mcp
npm install
npm run sync   # optional: pre-populate SQLite before first chat
```

### Option 2: Hosted Server (Docker + Streamable HTTP + OAuth 2.1)

Prebuilt multi-arch images (`linux/amd64` + `linux/arm64`) are published automatically to `ghcr.io/enudler/il-grocery-mcp:latest`:

```bash
cp .env.example .env   # set PUBLIC_URL, and MCP_AUTH_TOKEN if a gateway calls with a static token
docker compose up -d
```

*(Or run `docker compose up -d --build` to build locally from source.)*

The container serves plain HTTP on `127.0.0.1:3000`. Put your own HTTPS reverse proxy in front of it, set `PUBLIC_URL` to the proxy's address, and set `CLIENT_IP_HEADER` to the header the proxy fills with the caller's address.

Point Gemini Connected Apps (or any OAuth-capable MCP client) at `https://grocery.example.com/mcp`. On first connect, a browser popup lets each user either:
- **Connect as Guest (1 click)** for 8-chain online price, promo & coupon comparison, or
- **Link their own Shufersal, Rami Levy, Hazi Hinam, Tiv Taam, or Freshmarket account** (isolated to their own OAuth token) for order history, delivery slots, and live cart management.

---

## Tools

| Tool | Description |
| --- | --- |
| `grocery_plan_shop` | **Flagship planner ("pay less & get quickly"):** compares online delivery chains (`channel: "online"`, incl. express Wolt Market), landed cost (`basket + delivery fee`), swap savings, stock-up promo tips, split-basket alerts, and live slots/branches in one call. |
| `grocery_sync_prices` | Fetch and index the latest official `PriceFull` + `PromoFull` + `StoresFull` XML feeds for all 8 online chains (auto-runs daily at 01:00 Israel time in HTTP mode, excluding Eilat VAT-free branches). |
| `grocery_sync_status` | Show `buildSha`, `startedAt`, last sync time, true `storeId`, `subChainId`, `storeName`, `channel`, `priceSource`, and indexed item/promo counts per chain. |
| `grocery_search` | Relevance-ranked search across all 8 online chains with unit prices, weighted flags, and active promotions (`includeCoupons: false` by default). |
| `grocery_compare_basket` | Compare a full shopping list across chains (`exact` or `cheapest_alternative`, default `channel: "online"` & `deliveryOnly: true`, `includeLiveRamiLevy`, `compact`, `commonItemsTotal`/`commonItemsLandedTotal`, stock-up tips, split-basket alerts). |
| `grocery_compare_cart` | Fetch your live online cart (Rami Levy, Shufersal, Hazi Hinam, Tiv Taam, Freshmarket) and compare it barcode-first across online supermarkets using your live cart prices as the baseline. |
| `grocery_find_cheaper_alternatives` | Strip brand names and find cheaper equivalent/private-label products ranked by effective & normalized unit price. |
| `grocery_find_deals` | Browse top active promotions and coupons across all 8 online chains. |
| `grocery_staples_list` / `save` / `remove` / `deals` | Save your regular weekly shopping list in SQLite and check which staples are on sale/coupon today. |
| `grocery_my_orders` | List recent active & past orders (Shufersal, Rami Levy, Hazi Hinam, Tiv Taam, Freshmarket). |
| `grocery_order_details` | Get itemized products from a specific order, or pass `action: "open_for_edit"` / `"cancel_edit"` to edit an active Shufersal or Rami Levy order in your cart. |
| `grocery_deals_for_last_order` | Pull your latest order and compare every item across all 8 online chains today with promos, coupons, and cheaper swaps. |
| `grocery_delivery_slots` | Check available home delivery time windows & fees (Shufersal, Rami Levy, Hazi Hinam, Tiv Taam, Freshmarket) and book/change a slot via `selectSlotCode` (Shufersal & Rami Levy, plus active-order `orderId` on Shufersal). |
| `grocery_delivery_branches` | Check delivery branches & city coverage (Tiv Taam, Freshmarket). |
| `grocery_get_cart` | View your current online basket (Shufersal, Rami Levy, Hazi Hinam, Tiv Taam, Freshmarket). |
| `grocery_fill_cart` | Fill a live online cart (Shufersal, Rami Levy, Hazi Hinam, Tiv Taam, Freshmarket — supports `merge`/`replace`, direct `productId`, fractional kg, and same-store alternatives) and return the direct checkout URL. |
| `grocery_update_cart_item` | Update an item's quantity in your basket (Shufersal, Rami Levy, Tiv Taam, Freshmarket; `0` removes it). |
| `grocery_remove_from_cart` | Remove specific items from your basket (Shufersal, Rami Levy, Hazi Hinam, Tiv Taam, Freshmarket). |
| `grocery_clear_cart` | Delete / clear your entire online basket (Shufersal, Rami Levy, Hazi Hinam, Tiv Taam, Freshmarket). |
| `grocery_live_search` | Search a supermarket's live online catalog (`rami_levy`, `shufersal`, `hazi_hinam`, `victory`, `tiv_taam`, `freshmarket`, `wolt_market`) for real-time prices, stock status, and product IDs. |
| `selfpoint_my_coupons` | Personal coupons on Tiv Taam or Freshmarket. |

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `MCP_TRANSPORT` | `stdio` | Set to `http` for Streamable HTTP server mode. |
| `PORT` | `3000` | HTTP port (when `MCP_TRANSPORT=http`). |
| `PUBLIC_URL` | *(none)* | The server's public address in HTTP mode, e.g. `https://grocery.example.com`. Without it, OAuth links are built from the request's `Host` / `X-Forwarded-Host` headers. |
| `MCP_AUTH_TOKEN` | *(optional)* | Static bearer/path token (min 16 chars) for HTTP mode. All callers using it share one saved session, so store accounts linked through the connect link persist across restarts. |
| `CLIENT_IP_HEADER` | *(none)* | Header your reverse proxy sets with the caller's address (e.g. `cf-connecting-ip`, `x-real-ip`), used for rate limiting. Without it the socket address is used, so everyone behind one proxy counts as one caller. Name only a header the proxy overwrites. |
| `GROCERY_DATA_DIR` | `~/.il-grocery-mcp` | Directory for `prices.sqlite` (`/data` in Docker). |
| `RAMI_LEVY_API_KEY` | *(optional)* | `stdio` mode only. Bearer token from a logged-in `rami-levy.co.il` session (only needed for cart tools). |
| `RAMI_LEVY_ECOM_TOKEN` | *(optional)* | `stdio` mode only. `ecomtoken` header from `rami-levy.co.il` (only needed for cart tools). |
| `RAMI_LEVY_COOKIE` | *(optional)* | `stdio` mode only. Session cookie from `rami-levy.co.il` (only needed for cart tools). |
| `RAMI_LEVY_STORE_ID` | *(optional)* | Override Rami Levy fulfillment store ID (otherwise resolved from your account address, falling back to `331`). |
| `SHUFERSAL_COOKIE` | *(optional)* | `stdio` mode only. Session cookie from `shufersal.co.il/online/he` (only needed for Shufersal cart tools). |
| `SHUFERSAL_CSRF_TOKEN` | *(optional)* | `stdio` mode only. CSRF token from Shufersal Online (only needed to add to Shufersal cart). |
| `SYNC_HOUR_IL` | `1` | HTTP mode only. Daily auto-sync hour in Israel time (`Asia/Jerusalem`, `0`–`23`, or `off` to disable). |
| `WOLT_MARKET_VENUE_SLUG` | *(none)* | The Wolt Market venue for live search: the last part of its `wolt.com` URL. Without it, pass `store` to `grocery_live_search`. |
| `TIV_TAAM_BRANCH_ID`, `FRESHMARKET_BRANCH_ID` | `943`, `2792` | Branch used before an account or city picks one. |

In HTTP mode (Docker) the variables marked "`stdio` mode only" are ignored (`RAMI_LEVY_STORE_ID` and the branch ids still apply): each user links a store account in the browser, through the sign-in page or the one-time link a cart tool returns.

---

## Security

- **Unofficial.** Not affiliated with any supermarket chain. Prices come from the official transparency feeds; carts, orders and slots go through each store's own site with the account you link.
- **It never pays.** No tool places or pays for an order: checkout is always a link you open yourself. Cart changes, booking a delivery slot and opening an order for editing do change your account, so keep your MCP client asking before it runs them.
- **Where your logins live.** Store tokens and cookies are saved in `oauth.json` in the data directory (mode `0600`), unencrypted. Protect that volume like a password file.
- **Guest sign-in is open.** In HTTP mode anyone who can reach the server can register an OAuth client and continue as a guest for price comparison. Sign-up, sign-in, token and store-linking requests are limited to 40 per 10 minutes per caller address; behind a reverse proxy that is the proxy itself unless `CLIENT_IP_HEADER` is set. A one-time store-linking link stops working after 5 failed attempts. Put your own access control in front if you don't want that.
- **Tokens are stored hashed.** `oauth.json` holds SHA-256 hashes of access and refresh tokens, not the tokens. Linked store logins in that file are still readable by anyone who can read it.
- **Full tables refuse newcomers.** At 200 registered clients or 2,000 live sign-ins, new ones get 503 until entries expire; nobody already signed in is pushed out.
- **One shared session for the static token.** Every caller that uses `MCP_AUTH_TOKEN` acts on the same saved store accounts. Give it only to your own gateway, and send it as an `Authorization: Bearer` header; the `/mcp/<token>` path form ends up in proxy logs.
- **Text from stores is untrusted.** Product names and store messages are passed to the model as they are.

## License

[MIT](LICENSE)

---

## Development

Requirements: Node.js 22.13+

```bash
npm install
npm test
npm run sync
```
