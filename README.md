# Israeli Grocery MCP

Lets an AI assistant compare Israeli supermarket prices and promotions, read your orders, and manage your online cart at five chains.
Unofficial. Not affiliated with any supermarket chain.

[![CI](https://github.com/enudler/il-grocery-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/enudler/il-grocery-mcp/actions/workflows/ci.yml)

## What it does

- Compares prices and promotions across 8 chains that deliver online, using the official price-transparency feeds (`PriceFull`, `PromoFull`, `StoresFull`). It prefers each chain's online-store feed and skips Eilat (VAT-free) branches. Price comparisons leave out club-only promotions and coupons unless you ask for them.
- Prices a whole shopping list per chain, with an estimated delivery fee, cheaper same-size or private-label swaps, multi-buy tips, and a split-basket tip when using two stores saves at least ₪25 after delivery fees.
- Applies a promotion only while it is active (start and end, weekdays, Israel time) and only up to its quantity or redemption limit. When a chain's promotions cannot be downloaded, its old ones are removed, totals use regular prices and the answer says so (`promoWarning`). Promotions taken from another branch's file carry `otherBranchStoreId`.
- Counts a promotion with a minimum purchase only when the basket reaches it, and leaves out a promotion price that cannot be real or looks too low to trust. The line then carries `promoNote` (search results: `priceNote`) saying why. "Buy 400 g, pay for 300 g" offers are worked out from their text.
- Reads Keshet's "ציפר N שח" as N ₪ off with a voucher. It is shown (`requiresVoucher`, or a `voucher` note) but never counted in totals, the cheapest chain or price history. Deals that need a coupon or a voucher are listed after ordinary ones.
- Does not take a pickled product for a plain vegetable search while a fresh one matches.
- Searches a chain's live online catalog for current price and stock.
- Never swaps a named kind of oil, rice, milk, flour, coffee or tuna for another (olive oil is not canola, plain milk is cow milk), so the item may show as missing.
- Reads your orders and delivery slots, and re-prices your last order across all chains.
- Fills, edits and clears your online cart, books a delivery slot and opens a placed order for editing. These are off unless the server sets `GROCERY_ALLOW_WRITES=true`. It never pays: checkout is a link you open yourself.
- Keeps a saved weekly list ("staples") and shows which items are on sale today. Each sync also records the price of staple products once a day (kept 180 days), to tell whether a sale is really low.

| Chain | Price feed | Live search | Cart | Orders | Delivery slots |
|---|---|---|---|---|---|
| Shufersal (`shufersal`) | online store 413 | yes | view, fill, update, remove, clear | list, details, edit | view, book |
| Rami Levy (`rami_levy`) | online store 039 / 331 | yes | view, fill, update, remove, clear | list, details, edit | view, book |
| Hazi Hinam (`hazi_hinam`) | online store 103 | yes, signed in | view, fill, remove, clear | list | view |
| Tiv Taam (`tiv_taam`) | online store 502 | yes | view, fill, update, remove, clear | list, details | view, by city |
| Freshmarket (`freshmarket`) | — | yes | view, fill, update, remove, clear | list, details | view, by city |
| Carrefour (`carrefour`) | online store 471 | — | — | — | — |
| Keshet Teamim (`keshet`) | online store 120 | — | — | — | — |
| AM:PM (`ampm`) | online store 668 | — | — | — | — |
| Wolt Market (`wolt_market`) | yes | yes, needs a venue | — | — | — |
| Victory (`victory`) | — | yes | — | — | — |

Carrefour, Keshet and AM:PM shops sit behind anti-bot protection, so they have feed prices only. Delivery fees in comparisons are dated estimates, not quotes, and some are marked unverified; most minimum orders are unknown; a live cart fee comes first. Delivery speeds are typical values.

**What counts as your item.** A chain's item is the food you asked for, or it is missing. Another kind or another food that only mentions the word is never picked. Where there is an ordinary plain form (milk, oil, sugar, flour, salt, juice, chocolate, cola, water, במבה), a special form or flavour nobody asked for (condensed milk for "חלב") is not picked either; for anything else it is taken when there is no plain one. A plain word means the ordinary product (milk in about a litre, table salt, fresh vegetables). A colour, animal or special form in your words has to be in the product's name. A container (bottle, carton, can) is preferred, and only a name stating another container is rejected. A fresh fruit or vegetable whose name has a word that is not a known variety, colour, origin or packing is only offered. A missing item says why in `notPicked`: `not_found`, `not_the_item`, `other_size` (only a pack far from the size asked for) or `unconfirmed` (no name of the product says the fat percentage, "ללא …" colour or form asked for, or it is a diet drink or a snack nobody asked for). The last two come with an `offered` product that counts in no total until you take it. Pack sizes follow what most chains write in their names, and a chain's own stated size wins for that chain, except that a single can's size does not replace a pack total the feed counts or that at least as many names state. Filling a cart and the suggestions for items missing from it search the stores' live catalogs and do not apply all of these checks.

**How the cheapest chain is chosen.** Only chains that found at least 80% as many items as the best one are compared (when two or more found everything, only those), on the items they all carry. Different products are compared on a size-adjusted price (500 g at ₪8 counts as ₪16 per kg), and an item with an unknown pack size is left out rather than guessed. `total` stays the amount you pay, and each item shows its `packSize`. If fewer than half of the basket can be compared, `cheapestChain` is `null` and `cheapestChainNote` says why.

Example prompts:
- "What's the cheapest online supermarket for: milk 3%, cottage 5%, 12 eggs, tomatoes?"
- "Which of my staples are on sale this week?"
- "Take my last Shufersal order and tell me where it would be cheaper today."
- "Show my Rami Levy cart and the earliest delivery slot."

## How it runs

| Mode | Runs on | Transport | Who signs in | Use it when |
|---|---|---|---|---|
| Local | your computer, started by your AI app | stdio | you, with store tokens in your AI app's config | one person, one computer |
| Hosted | a server you run (Docker) | Streamable HTTP at `/mcp` | OAuth 2.1 (guest or linked store accounts), or a static bearer token | phone, several apps or people |

Supports both.
Local: the price database is `~/.il-grocery-mcp/prices.sqlite`, and store logins come only from environment variables in your AI app's config; only Rami Levy and Shufersal can be signed in this way.
Hosted: the price database and `oauth.json` (OAuth tokens as SHA-256 hashes, linked store logins in plain text, file mode `0600`) live in the data volume on your server, and all five cart chains can be linked.

## Install

### Local (stdio)

Requirements: Node.js 22.13 or newer.

Claude Code:

    claude mcp add il-grocery -- npx -y github:enudler/il-grocery-mcp

Claude Desktop / Cursor (JSON config):

```json
{
  "mcpServers": {
    "il-grocery": {
      "command": "npx",
      "args": ["-y", "github:enudler/il-grocery-mcp"],
      "env": { "GROCERY_ALLOW_WRITES": "false" }
    }
  }
}
```

Local mode does not download prices by itself. Ask the assistant to run `grocery_sync_prices` once, or from a clone run `npm run sync`.

### Hosted (Docker)

From a clone:

```bash
cp .env.example .env        # set PUBLIC_URL; see Configuration
docker compose up -d --build # or without --build to pull ghcr.io/enudler/il-grocery-mcp:latest
```

The compose file:

```yaml
services:
  il-grocery-mcp:
    image: ghcr.io/enudler/il-grocery-mcp:latest
    build: .
    restart: unless-stopped
    environment:
      PUBLIC_URL: ${PUBLIC_URL:-}
      MCP_AUTH_TOKEN: ${MCP_AUTH_TOKEN:-}
      CLIENT_IP_HEADER: ${CLIENT_IP_HEADER:-}
      GROCERY_ALLOW_WRITES: ${GROCERY_ALLOW_WRITES:-}
      SYNC_HOUR_IL: ${SYNC_HOUR_IL:-1}
      WOLT_MARKET_VENUE_SLUG: ${WOLT_MARKET_VENUE_SLUG:-}
    volumes:
      - grocery-data:/data
    ports:
      - "127.0.0.1:3000:3000"

volumes:
  grocery-data:
```

The image is built for amd64 and arm64. It runs as the `node` user, keeps its data in the `/data` volume, and serves plain HTTP on `127.0.0.1:3000`. It has a Docker health check on `/healthz`, every 30 seconds.
Put an HTTPS reverse proxy in front, set `PUBLIC_URL` to the proxy's address, and set `CLIENT_IP_HEADER` to the header the proxy fills with the caller's address.

On start the server downloads all price feeds if any chain has no data yet, then again every day at `SYNC_HOUR_IL` (Israel time).

Connect a client to `https://grocery.example.com/mcp`: paste it as a custom connector in Claude, or

    claude mcp add --transport http il-grocery https://grocery.example.com/mcp

The client opens a sign-in page. Pick "Continue — Price Comparison Only" for a guest sign-in, or link store accounts there.

## Sign in

Price comparison needs no sign-in. Carts, orders, slots and coupons need the store account.

Hosted: link a store on the sign-in page, or later through the one-time link a store tool returns when it needs a login (valid 15 minutes, 5 tries).
- Shufersal: your email and password. The server signs in once and keeps only the session cookie and CSRF token, not the password.
- Rami Levy: a token you copy from the browser console on rami-levy.co.il (the page shows the command).
- Hazi Hinam: the `H_Authentication` cookie from shop.hazi-hinam.co.il (the site needs a reCAPTCHA, so you sign in there). It lasts about six months.
- Tiv Taam / Freshmarket: the `Authorization: Bearer` token from a request on the site, plus your numeric user id for orders and coupons.

Each OAuth sign-in has its own linked stores. Access tokens last 30 days and refresh tokens 90 days; once all of a sign-in's tokens have expired, its saved store logins are deleted. A store session also ends whenever the store expires it; link again then.
When the Hazi Hinam sign-in has expired, the tools that use it say so and give a one-time link with the steps to renew it; an expired sign-in is never shown as an empty cart or list. To renew: open the link, log in on shop.hazi-hinam.co.il, copy `H_Authentication` again and paste it in the Hazi Hinam tab. `grocery_sync_status` shows the sign-in state and, when the cookie carries an expiry date, that date, with a warning from 14 days before. The server does not renew it.

There is no sign-out tool. To remove saved logins sooner, the server operator deletes them from `oauth.json`.

Local: set `RAMI_LEVY_API_KEY` (and optionally `RAMI_LEVY_ECOM_TOKEN`, `RAMI_LEVY_COOKIE`), or `SHUFERSAL_COOKIE` and `SHUFERSAL_CSRF_TOKEN`, in your AI app's config. Remove them to sign out.

Never paste passwords, tokens or cookies into the chat. Use the sign-in page or your config.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `GROCERY_ALLOW_WRITES` | off | `true` turns on tools that change a supermarket account (see below). |
| `MCP_TRANSPORT` | `stdio` | `http` runs the hosted server. The Docker image sets it. |
| `PORT` | `3000` | HTTP port. |
| `PUBLIC_URL` | none | The server's public address. OAuth links are built from it; without it they come from the request's `Host` / `X-Forwarded-Host`. |
| `MCP_AUTH_TOKEN` | none | Optional static token (16+ characters) for a gateway that cannot do OAuth. Send it as `Authorization: Bearer <token>`, or use the path `/mcp/<token>`. Every caller using it shares one saved session. |
| `CLIENT_IP_HEADER` | none | Header your proxy sets with the caller's address (for example `cf-connecting-ip`), used by the sign-in rate limit. Without it, everyone behind the proxy counts as one caller. Name only a header the proxy overwrites. |
| `GROCERY_DATA_DIR` | `~/.il-grocery-mcp` | Where `prices.sqlite` and `oauth.json` live. `/data` in Docker. |
| `SYNC_HOUR_IL` | `1` | Hosted only. Hour (0–23, Israel time) of the daily price download. `off` stops the daily run; the start-up download of missing chains still happens. |
| `WOLT_MARKET_VENUE_SLUG` | none | Wolt Market venue for live search (the last part of its wolt.com URL). Without it, pass `store` to `grocery_live_search`. |
| `RAMI_LEVY_STORE_ID` | none | Rami Levy store used when your account has none and the tool call names none. Without it, `331`. |
| `TIV_TAAM_BRANCH_ID` | `943` | Tiv Taam branch used before an account picks one. |
| `FRESHMARKET_BRANCH_ID` | `2792` | Freshmarket branch used before an account picks one. |
| `RAMI_LEVY_API_KEY` | none | Local only. Rami Levy login token. |
| `RAMI_LEVY_ECOM_TOKEN` | none | Local only. Rami Levy `ecomtoken` header. Used only when `RAMI_LEVY_API_KEY` is unset; otherwise the API key is sent in its place. |
| `RAMI_LEVY_COOKIE` | none | Local only. Rami Levy session cookie. |
| `SHUFERSAL_COOKIE` | none | Local only. Shufersal Online session cookie. |
| `SHUFERSAL_CSRF_TOKEN` | none | Local only. Shufersal CSRF token; needed for cart changes. |
| `BUILD_SHA` | `dev` | Build label shown by `grocery_sync_status` and `/healthz` headers. Set by the Docker build. |

In hosted mode the "Local only" variables are ignored: each user links their own accounts.

Risky switch:
- `GROCERY_ALLOW_WRITES=true` lets the assistant fill, update, remove from and clear your cart (`grocery_fill_cart`, `grocery_update_cart_item`, `grocery_remove_from_cart`, `grocery_clear_cart`), book or change a delivery slot (`grocery_delivery_slots` with `selectSlotCode`, including a placed Shufersal order), and open or cancel editing of a placed order (`grocery_order_details` with `action`). Off by default; without it these calls return an error and change nothing.

## Tools

24 tools.

| Tool | What it does | Changes anything? |
|---|---|---|
| `grocery_plan_shop` | One-call plan: cheapest and fastest chain for a list (or your staples), swaps, tips, live slots for linked stores. | No |
| `grocery_compare_basket` | Compares a shopping list across chains, exact or cheapest equivalent, optionally with live Rami Levy prices. | No |
| `grocery_search` | Searches synced prices by name or barcode, with unit prices and promotions. | No |
| `grocery_find_cheaper_alternatives` | Finds cheaper equivalents (private label, other brands, better sizes) for a product. | No |
| `grocery_find_deals` | Lists the biggest active promotions and coupons. | No |
| `grocery_live_search` | Searches a chain's live online catalog for price, stock and product ids. | No |
| `grocery_sync_prices` | Downloads the latest public price feeds. | Updates the server's price database |
| `grocery_sync_status` | Shows when each chain was synced, which store, item counts, and the state of a linked Hazi Hinam sign-in. | No |
| `grocery_staples_list` | Shows your saved weekly list. | No |
| `grocery_staples_save` | Adds or updates items on your saved list. | Saves to your list on the server |
| `grocery_staples_remove` | Removes items, or clears your saved list. | Removes from your list on the server |
| `grocery_staples_deals` | Shows which saved items are on sale or have a coupon, and whether the price is really low (from 14 days of history). | No |
| `grocery_get_cart` | Shows your online cart. | No (on Rami Levy it re-sends the saved cart to the store to price it) |
| `grocery_compare_cart` | Prices your live cart at the other chains. | No (same Rami Levy note) |
| `grocery_fill_cart` | Adds a list to your online cart (`merge`, or `replace` to empty it first, once the items are looked up; the old cart stays if none are found) and returns the checkout link. | Changes your cart; off unless `GROCERY_ALLOW_WRITES=true` |
| `grocery_update_cart_item` | Sets an item's quantity (0 removes it). | Changes your cart; off unless `GROCERY_ALLOW_WRITES=true` |
| `grocery_remove_from_cart` | Removes items from your cart. | Changes your cart; off unless `GROCERY_ALLOW_WRITES=true` |
| `grocery_clear_cart` | Empties your cart. | Empties your cart; off unless `GROCERY_ALLOW_WRITES=true` |
| `grocery_my_orders` | Lists your recent orders. | No |
| `grocery_order_details` | Shows an order's items; `action` opens a placed Shufersal or Rami Levy order for editing or cancels the edit. | `view`: no. `open_for_edit` / `cancel_edit`: changes the order's edit state; off unless `GROCERY_ALLOW_WRITES=true` |
| `grocery_deals_for_last_order` | Re-prices your latest order across all chains. | No |
| `grocery_delivery_slots` | Lists delivery slots and fees; `selectSlotCode` books one (Shufersal, Rami Levy). | Listing: no. `selectSlotCode`: books or changes a slot, also on a placed Shufersal order; off unless `GROCERY_ALLOW_WRITES=true` |
| `grocery_delivery_branches` | Lists Tiv Taam or Freshmarket delivery branches for a city. | No |
| `selfpoint_my_coupons` | Lists your personal Tiv Taam or Freshmarket coupons. | No |

## Security and privacy

- Prices come from the chains' public feeds. Searches, carts, orders and slots go from the server (your computer in local mode) to each store's own website with your account. Nothing is sent to anyone else.
- Hosted mode stores, in the data volume: the price database, your saved list, OAuth clients and hashed tokens, and the store logins you linked. Store logins are not encrypted; protect `oauth.json` like a password file.
- Cart, slot and order-edit changes are off unless the server sets `GROCERY_ALLOW_WRITES=true`. The tool descriptions ask the assistant to confirm with you first; the server itself does not ask.
- Hosted sign-in: anyone who can reach the server can register an OAuth client and sign in as a guest for price comparison. PKCE (S256) is required for public clients. Sign-up, sign-in, token and store-linking requests are limited to 40 per 10 minutes per caller address. At 200 registered clients or 2,000 live sign-ins, new ones get 503 until entries expire; nobody already signed in is pushed out. Put your own access control in front if you don't want open guest sign-in.
- The static token (`MCP_AUTH_TOKEN`) gives every caller the same saved store accounts. Give it only to your own gateway, and prefer the header: the `/mcp/<token>` path ends up in proxy logs.
- The request log shows method, path, status and user agent; query strings and the static-token path are left out.
- It never pays, never solves CAPTCHAs, and never keeps a store password.
- Product names and store messages are passed to the assistant as they are; treat them as untrusted text.
- Report a security problem privately to the maintainer (enudler on GitHub), not in a public issue.

## Development

    npm install
    npm test

`npm test` runs offline. `npm run sync` downloads the real price feeds.

## License

MIT. Unofficial; not affiliated with any supermarket chain.
