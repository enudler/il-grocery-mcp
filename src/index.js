#!/usr/bin/env node
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  getDb,
  getSyncStatus,
  searchProducts,
  compareBasket,
  findCheaperAlternatives,
  filterByKind,
  judgeLiveItem,
  pickForCart,
  preferPlain,
  cartPool,
  whyNotPicked,
  verifyCandidatesStock,
  findDeals,
  getUserStaples,
  upsertUserStaples,
  removeUserStaples,
  clearUserStaples,
  cleanQueryForTextSearch,
  stripBrands,
  extractQuerySize,
  quoteDelivery,
  rankChains,
  cheaperToPay,
  isUniversalBarcode,
  normalizeUnit,
} from "./db.js";
import { priceFreshness, promoNotes } from "./freshness.js";
import { ALL_CHAINS, syncAll } from "./feeds.js";
import { getPriceHistoryVerdict } from "./history.js";
import * as rl from "./ramilevy.js";
import * as sh from "./shufersal.js";
import * as sp from "./selfpoint.js";
import * as vic from "./victory.js";
import * as hh from "./hazihinam.js";
import * as wolt from "./wolt.js";
import * as oauth from "./oauth.js";
import { runWithUserSession, getSessionId, getUserSession } from "./session.js";

const ChainEnum = z.enum(ALL_CHAINS);

const ok = (data) => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: String(e?.message ?? e) }] });
const wrap = (fn) => async (args) => {
  try {
    return ok(await fn(args));
  } catch (e) {
    return fail(e);
  }
};

const WRITES_OFF_NOTE = " Off unless the server sets GROCERY_ALLOW_WRITES=true.";

function requireWrites() {
  if (process.env.GROCERY_ALLOW_WRITES !== "true") {
    throw new Error("Changing a supermarket account (cart, delivery slot, order edit) is turned off on this server. The server owner can turn it on with GROCERY_ALLOW_WRITES=true.");
  }
}

const parsePositiveIntId = (raw, label) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid ${label} numeric product ID: "${raw}"`);
  return n;
};

const hasProductId = ({ productId }) => productId !== undefined && productId !== null && String(productId).trim() !== "";

// Runs before any request, so one bad ID cannot leave a cart cleared or half filled.
function checkProductIds(chain, items) {
  const label = { rami_levy: "Rami Levy", hazi_hinam: "Hazi Hinam" }[chain] ?? chain;
  for (const req of items.filter(hasProductId)) {
    if (chain !== "shufersal") parsePositiveIntId(req.productId, label);
    else if (!/^P_\w+$/.test(String(req.productId))) throw new Error(`Invalid Shufersal product code: "${req.productId}"`);
  }
}

const getCartForChain = (chain, store) => {
  if (chain === "shufersal") return sh.getShufersalCart();
  if (chain === "rami_levy") return rl.getRamiLevyCart(store);
  if (chain === "hazi_hinam") return hh.getHaziHinamCart();
  return sp.getSelfpointCart(chain);
};

const MAX_COMPARE_LINES = 200; // same as grocery_compare_basket

// The Shufersal cart has `entries` with `totalPrice`; the other carts have `items` with `finalPrice`.
const cartLines = (chain, cart) =>
  chain === "shufersal"
    ? (cart?.entries ?? []).map((e) => ({ barcode: e.barcode, name: e.name, quantity: e.quantity, price: e.price, finalPrice: e.totalPrice }))
    : cart?.items ?? [];

const keptNote = (mode, added) => (mode === "replace" && !added.length ? { note: "Nothing could be added, so your old cart was kept." } : {});

/**
 * Send the cart changes, after every lookup. Nothing is retried: a failure is answered with what was
 * cleared, added, left unconfirmed and not tried. `batch` means one request carries all the items.
 */
async function writeCart({ chain, mode, planned, notFound, outOfStock, checkoutUrl, clear, add, batch = false }) {
  let cleared = false;
  let done = 0;
  try {
    if (mode === "replace") {
      cleared = "unknown";
      await clear();
      cleared = true;
    }
    return await add(() => done++);
  } catch (e) {
    // After a failed clear nothing was added; otherwise the request in flight covered one item, or all of them.
    const tried = cleared === "unknown" ? 0 : batch ? planned.length : done + 1;
    const report = {
      error: `Filling the cart did not finish: ${e?.message ?? e}. Nothing was retried. Check the cart with grocery_get_cart before trying again; merging the same list again can add items twice.`,
      chain,
      mode,
      cleared,
      added: planned.slice(0, done),
      failed: planned.slice(done, tried),
      notTried: planned.slice(Math.max(done, tried)),
      notFound,
      outOfStock,
      checkoutUrl,
    };
    throw new Error(JSON.stringify(report, null, 2));
  }
}

async function liveStockVerifier(cand) {
  const query = cand.barcode && /^\d{7,14}$/.test(String(cand.barcode)) ? String(cand.barcode) : String(cand.name || "");
  if (!query) return null;
  const pickMatch = (items) =>
    (items ?? []).find((x) => cand.barcode && String(x.barcode) === String(cand.barcode)) ?? (items ?? [])[0] ?? null;
  let match = null;
  if (cand.chain === "rami_levy") {
    match = pickMatch((await rl.searchRamiLevyCatalog(query, { limit: 5 })).items);
  } else if (cand.chain === "shufersal") {
    match = pickMatch((await sh.searchShufersalOnline(query, { limit: 5 })).items);
  } else if (cand.chain === "tiv_taam" || cand.chain === "freshmarket") {
    match = pickMatch((await sp.searchSelfpointCatalog(cand.chain, query, { limit: 5 })).items);
  } else if (cand.chain === "victory") {
    match = pickMatch((await vic.searchVictoryOnline(query, { limit: 5 })).items);
  } else if (cand.chain === "wolt_market") {
    match = pickMatch((await wolt.searchWoltMarket(query, { limit: 5 })).items);
  } else if (cand.chain === "hazi_hinam" && getUserSession().hazi_hinam) {
    match = pickMatch((await hh.searchHaziHinamOnline(query, { limit: 5 })).items);
  }
  if (!match) return null;
  return { inStock: match.inStock ?? "unknown", stockSource: "live_api", rawStockStatus: match.rawStockStatus };
}

// verifyCandidatesStock swallows errors, so an expired sign-in is noted here for the answer to report.
function stockVerifier() {
  let expired;
  const verifier = async (cand) => {
    try {
      return await liveStockVerifier(cand);
    } catch (e) {
      if (e instanceof hh.HaziHinamSignInError) expired = e.message;
      throw e;
    }
  };
  return { verifier, signInNote: () => (expired ? { haziHinamSignIn: expired } : {}) };
}

async function applyVerifyStockToComparison(comparison) {
  const swapEntries = [];
  for (const row of comparison?.items ?? []) {
    for (const [chain, cell] of Object.entries(row.perChain ?? {})) {
      if (cell?.cheaperSwap) swapEntries.push({ cell, chain, swap: cell.cheaperSwap });
    }
  }
  const topSwaps = swapEntries.sort((a, b) => (b.swap.savingsVsChosen ?? 0) - (a.swap.savingsVsChosen ?? 0)).slice(0, 3);
  if (!topSwaps.length) return comparison;
  const { verifier, signInNote } = stockVerifier();
  const { verified, filteredOutOfStock } = await verifyCandidatesStock(
    topSwaps.map((e) => ({ ...e.swap, chain: e.chain })),
    { maxCheck: 3, concurrency: 3, verifier },
  );
  Object.assign(comparison, signInNote());
  const byKey = new Map(verified.map((v) => [`${v.chain}:${v.barcode}`, v]));
  const oosKeys = new Set(filteredOutOfStock.map((v) => `${v.chain}:${v.barcode}`));
  for (const { cell, chain, swap } of topSwaps) {
    const key = `${chain}:${swap.barcode}`;
    if (oosKeys.has(key)) {
      delete cell.cheaperSwap;
      if (Array.isArray(cell.alternatives)) {
        cell.alternatives = cell.alternatives.filter((a) => a.barcode !== swap.barcode);
      }
    } else if (byKey.has(key)) {
      const v = byKey.get(key);
      cell.cheaperSwap = { ...cell.cheaperSwap, inStock: v.inStock, stockSource: v.stockSource };
    }
  }
  if (filteredOutOfStock.length) comparison.filteredOutOfStockSwaps = filteredOutOfStock;
  return comparison;
}

const round2 = (n) => Math.round(n * 100) / 100;

/** History holds unconditional public prices only, so a club, coupon or minimum-purchase deal gets no verdict. */
function dealPriceHistory(db, deal, barcode) {
  const shown = deal.appliedPromo ?? deal.stockUpTip;
  if (shown.clubOnly || shown.isCoupon || shown.minPurchaseAmt > 0) {
    return { status: "not_tracked", note: "History covers public prices only, not club, coupon or minimum-purchase prices." };
  }
  return getPriceHistoryVerdict(db, { chain: deal.chain, barcode });
}

/**
 * Look up 2-3 in-stock same-store alternatives for a missing/OOS cart item,
 * including multipack -> single-unit fallback for beverages (e.g. 6x1.5L -> 6 x single 1.5L bottle).
 */
export async function findSameStoreAlternatives(db, chain, req, { store, limit = 3, liveSearch } = {}) {
  const rawQuery = String(req.query || "").trim();
  let resolvedName = req.name ? String(req.name).trim() : "";
  if (!resolvedName && isUniversalBarcode(rawQuery) && db) {
    const row = db.prepare("SELECT name FROM prices WHERE barcode = ? LIMIT 1").get(rawQuery);
    if (row?.name) resolvedName = String(row.name).trim();
  }
  const baseText = resolvedName || rawQuery;
  const cleaned = cleanQueryForTextSearch(baseText);
  const generic = cleaned ? stripBrands(cleaned) : "";

  const search =
    liveSearch ??
    (async (q) => {
      if (chain === "rami_levy") return (await rl.searchRamiLevyCatalog(q, { store, limit: 8 })).items ?? [];
      if (chain === "hazi_hinam") return (await hh.searchHaziHinamOnline(q, { limit: 8 })).items ?? [];
      if (chain === "shufersal") return (await sh.searchShufersalOnline(q, { limit: 8 })).items ?? [];
      if (chain === "tiv_taam" || chain === "freshmarket") return (await sp.searchSelfpointCatalog(chain, q, { limit: 8 })).items ?? [];
      return [];
    });
  const runLive = async (q) => filterByKind(rawQuery, filterByKind(baseText, await search(q)));

  const alternatives = [];
  const seen = new Set([rawQuery]);
  const pushItem = (it, extra = {}) => {
    const key = String(it.barcode || it.id || it.code || it.name);
    if (!key || seen.has(key)) return;
    seen.add(key);
    alternatives.push({
      ...(it.id !== undefined ? { id: it.id } : {}),
      ...(it.code !== undefined ? { code: it.code } : {}),
      ...(it.barcode ? { barcode: it.barcode } : {}),
      name: it.name,
      price: it.price,
      inStock: it.inStock,
      stockSource: it.stockSource ?? "live_api",
      ...extra,
    });
  };

  // Beverage multipack -> single-unit fallback (e.g. 6*1.5L Cola Zero -> 6 x single 1.5L bottle)
  const parsedSize = extractQuerySize(baseText);
  if (parsedSize?.isMultipack && parsedSize.packCount >= 2 && parsedSize.kind === "volume") {
    const singleQuery = baseText
      .replace(/\b\d+\s*[xX×*]\s*/g, "")
      .replace(/שישיי?[הת]|שמיניי?[הת]|רביעיי?[הת]|שלישיי?[הת]|מארז/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (singleQuery && singleQuery !== baseText) {
      try {
        const singleHits = await runLive(singleQuery);
        const inStockSingle = singleHits.find(
          (x) => x.inStock === true && !extractQuerySize(x.name || "")?.isMultipack,
        );
        if (inStockSingle && typeof inStockSingle.price === "number") {
          pushItem(inStockSingle, {
            singleUnitFallback: true,
            suggestedQty: parsedSize.packCount,
            estimatedPackTotal: round2(inStockSingle.price * parsedSize.packCount),
          });
        }
      } catch {
        // best-effort
      }
    }
  }

  for (const term of [cleaned, generic].filter((t, i, arr) => t && arr.indexOf(t) === i)) {
    if (alternatives.length >= limit) break;
    try {
      const hits = await runLive(term);
      for (const it of hits) {
        if (it.inStock !== true) continue;
        pushItem(it);
        if (alternatives.length >= limit) break;
      }
    } catch {
      // best-effort
    }
  }

  return { resolvedName: resolvedName || null, alternatives: alternatives.slice(0, limit) };
}

/**
 * Price basket items live against the user's Rami Levy fulfillment store and merge into a compareBasket result.
 */
async function mergeLiveRamiLevyIntoComparison(db, items, comparison, { store } = {}) {
  let customer = null;
  if (getUserSession().ramiLevy) {
    customer = await rl.loadRamiLevyCustomer().catch(() => null);
  }
  const { storeId, storeSource } = rl.resolveRamiLevyStore({ paramStore: store, customer });
  const CONCURRENCY = 4;
  const liveHits = new Array(items.length).fill(null);
  const refused = new Array(items.length).fill(null);

  for (let i = 0; i < items.length; i += CONCURRENCY) {
    await Promise.all(
      items.slice(i, i + CONCURRENCY).map(async (req, offset) => {
        const idx = i + offset;
        const q = String(req.query || "").trim();
        if (!q) return;
        try {
          const res = await rl.searchRamiLevyCatalog(q, { store: storeId, limit: 15, customer });
          const isBarcode = isUniversalBarcode(q);
          const exactBc = isBarcode ? res.items.find((x) => x.barcode === q) : null;
          // The same gate as the synced prices: a live hit that is not the food asked for is not priced.
          let passing = res.items;
          if (!isBarcode) {
            const judged = res.items.map((item) => ({ item, ...judgeLiveItem(db, q, item, "rami_levy") }));
            passing = preferPlain(judged.filter((x) => x.verdict === "ok"), (x) => x.extra).map((x) => x.item);
            if (!passing.length) refused[idx] = judged;
          }
          liveHits[idx] = exactBc ?? pickForCart(q, passing) ?? null;
        } catch {
          liveHits[idx] = null;
        }
      }),
    );
  }

  let total = 0;
  let matched = 0;
  const missing = [];
  for (let i = 0; i < items.length; i++) {
    const req = items[i];
    const row = comparison.items[i];
    if (!row) continue;
    const qty = Number(req.quantity) > 0 ? Number(req.quantity) : 1;
    const hit = liveHits[i];
    if (hit && typeof hit.price === "number" && hit.price > 0) {
      const lineTotal = round2(hit.price * qty);
      // Same barcode as the synced cell being replaced: it is the same product, so keep its weighed flag and size.
      // Otherwise the canonical SQLite barcode consensus, else name-based normalizeUnit.
      const synced = row.perChain.rami_levy;
      const same = hit.barcode && String(hit.barcode) === String(synced?.barcode) ? synced : null;
      const bcMatch = !same && hit.barcode && isUniversalBarcode(hit.barcode) && db ? searchProducts(db, hit.barcode, { limit: 1 })[0] : null;
      const known = same ?? bcMatch;
      const weighted = Boolean(same ? same.weighted : bcMatch?.isWeighted);
      const norm = known
        ? {
            baseKind: known.baseKind,
            baseSize: known.baseSize,
            unitMeasure: known.unitMeasure,
            sizeAssumed: known.sizeAssumed,
            unitPrice: same?.weighted
              ? hit.price
              : (known.baseKind === "weight" || known.baseKind === "volume") && known.baseSize > 0
                ? round2((hit.price / known.baseSize) * 100)
                : known.baseSize > 1
                  ? round2(hit.price / known.baseSize)
                  : hit.price,
          }
        : normalizeUnit({ name: hit.name, price: hit.price });
      row.perChain.rami_levy = {
        barcode: hit.barcode || String(hit.id || ""),
        name: hit.name,
        price: hit.price,
        unitPrice: norm.unitPrice,
        unitMeasure: norm.unitMeasure,
        baseKind: norm.baseKind,
        baseSize: norm.baseSize,
        ...(norm.sizeAssumed ? { sizeAssumed: true } : {}),
        weighted,
        exactBarcodeMatch: Boolean(isUniversalBarcode(req.query) && hit.barcode === String(req.query).trim()),
        regularTotal: lineTotal,
        lineTotal,
        inStock: hit.inStock ?? "unknown",
        stockSource: "live_api",
      };
      total = round2(total + lineTotal);
      matched += 1;
      if (row.notPicked) {
        delete row.notPicked.rami_levy;
        if (!Object.keys(row.notPicked).length) delete row.notPicked;
      }
    } else {
      row.perChain.rami_levy = null;
      row.notPicked = { ...row.notPicked, rami_levy: whyNotPicked(refused[i] ?? [], "rami_levy") };
      missing.push(req.name || req.query);
    }
  }

  const quote = quoteDelivery("rami_levy", total);
  const landedTotal = round2(total + quote.estimatedDeliveryFee);
  const existingIdx = comparison.chains.findIndex((c) => c.chain === "rami_levy");
  const rlEntry = {
    chain: "rami_levy",
    storeId,
    storeSource,
    subChainId: "",
    storeName: "רמי לוי אונליין",
    channel: "online",
    priceSource: "live_api",
    isOnlineFeed: true,
    total,
    regularTotal: total,
    promoSavings: 0,
    matched,
    missing,
    commonItemsCount: 0,
    commonItemsTotal: null,
    commonItemsLandedTotal: null,
    onlineDelivery: true,
    speedTier: "same_or_next_day",
    typicalSpeed: "Same/next day",
    ...quote,
    landedTotal,
  };
  if (existingIdx >= 0) comparison.chains[existingIdx] = rlEntry;
  else comparison.chains.push(rlEntry);

  const { cheapestChainNote, ...ranking } = rankChains(comparison.chains, comparison.items, items.length);
  Object.assign(comparison, ranking);
  delete comparison.cheapestChainNote;
  if (cheapestChainNote) comparison.cheapestChainNote = cheapestChainNote;
  if (!comparison.cheapestCommonChain) delete comparison.cheapestCommonChain;
  if (!comparison.cheapestChain) delete comparison.splitBasketTip;
  return comparison;
}

const getOrdersForChain = (chain, limit) => {
  if (chain === "shufersal") return sh.getShufersalOrders({ limit });
  if (chain === "rami_levy") return rl.getRamiLevyOrders({ limit });
  if (chain === "hazi_hinam") return hh.getHaziHinamOrders({ limit });
  return sp.getSelfpointOrders(chain, { limit });
};

const getOrderDetailsForChain = (chain, orderId) => {
  if (chain === "shufersal") return sh.getShufersalOrderDetails(orderId);
  if (chain === "rami_levy") return rl.getRamiLevyOrderDetails(orderId);
  if (chain === "hazi_hinam") throw new Error("Hazi Hinam order line-item details are not available via API; use grocery_my_orders for order summaries.");
  return sp.getSelfpointOrderDetails(chain, orderId);
};

const DESTRUCTIVE_TOOLS = new Set([
  "grocery_staples_remove",
  "grocery_remove_from_cart",
  "grocery_update_cart_item",
  "grocery_clear_cart",
]);

// Both also read, but can change a booked delivery window or an active order.
const WRITE_TOOLS = new Set(["grocery_fill_cart", "grocery_delivery_slots", "grocery_order_details"]);

const SAFE_WRITE_TOOLS = new Set([
  "grocery_sync_prices",
  "grocery_staples_save",
]);

export function annotationsForTool(name) {
  if (DESTRUCTIVE_TOOLS.has(name)) {
    return { readOnlyHint: false, destructiveHint: true, idempotentHint: false };
  }
  if (WRITE_TOOLS.has(name)) {
    return { readOnlyHint: false, destructiveHint: false, idempotentHint: false };
  }
  if (SAFE_WRITE_TOOLS.has(name)) {
    return { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
  }
  return { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
}

const ITEM_RULES =
  " An item is the food that was asked for or it is missing: `perChain` is then null and `notPicked[chain]` gives a `code` (not_found, not_the_item, other_size, unconfirmed) and a `reason`. With other_size or unconfirmed it also has `offered`, the closest product: ask the user before taking it, it is in no total.";
const PRICE_NOTE_RULE = " A price marked by `promoNote` or `priceNote` is not to be quoted as the price.";
const DEAL_CONDITION_RULE = " A deal marked `isCoupon` or `requiresVoucher` applies only with that coupon or voucher: say so when quoting it." +
  " On a `requiresVoucher` deal, `promoTotal` is one unit's price less the voucher amount, not the total for `minQty` units.";
const CHEAPEST_RULES =
  " `cheapestChain` can be null: then do not name a cheapest store, give the reason in `cheapestChainNote`. Show pack sizes; `total` is the amount paid.";

const BUILD_SHA = process.env.BUILD_SHA || "dev";
const STARTED_AT = new Date().toISOString();

export function createServer() {
  const server = new McpServer({ name: "il-grocery-mcp", version: `0.4.0+${BUILD_SHA}` });
  const registerTool = server.tool.bind(server);
  server.tool = (name, description, schema, handler) =>
    registerTool(name, description, schema, annotationsForTool(name), handler);

  server.tool(
    "grocery_sync_prices",
    `Download and index the latest official Israeli PriceFull + PromoFull XML feeds for all ${ALL_CHAINS.length} major chains (${ALL_CHAINS.join(", ")}) into SQLite.`,
    {
      chains: z.array(ChainEnum).max(ALL_CHAINS.length).default(ALL_CHAINS),
    },
    wrap(({ chains }) => syncAll({ chains })),
  );

  server.tool(
    "grocery_sync_status",
    "Show when each supermarket chain was last synced, plus indexed item/promo counts and server build metadata. When Hazi Hinam is linked, also shows whether its sign-in still works, its expiry date if the cookie states one, and a warning from 14 days before.",
    {},
    wrap(async () => {
      const haziHinamSignIn = await hh.getHaziHinamSignInStatus();
      return {
        buildSha: BUILD_SHA,
        startedAt: STARTED_AT,
        chains: getSyncStatus(getDb()),
        ...(haziHinamSignIn ? { haziHinamSignIn } : {}),
      };
    }),
  );

  server.tool(
    "grocery_search",
    `Relevance-ranked Israeli grocery search by Hebrew/English name or barcode across all ${ALL_CHAINS.length} synced supermarkets, with unit prices, weighted flags, active promotions, and coupons.` + PRICE_NOTE_RULE,
    {
      query: z.string().min(1).describe("Product name (e.g. 'קוטג תנובה 5%', 'ענבים', 'סלמון') or barcode"),
      chain: ChainEnum.optional().describe("Optional chain filter"),
      limit: z.number().int().min(1).max(50).default(15),
      includeClubPromos: z.boolean().default(false).describe("Include club/credit-card-only promotions"),
      includeCoupons: z.boolean().default(false).describe("Include app/store coupons (marked isCoupon: true)"),
    },
    wrap(({ query, chain, limit, includeClubPromos, includeCoupons }) => {
      const db = getDb();
      if (!getSyncStatus(db).length) return "No price data synced yet. Call grocery_sync_prices first.";
      const results = searchProducts(db, query, { chain, limit, includeClubPromos, includeCoupons });
      return { ...priceFreshness(db, results.flatMap((r) => Object.keys(r.prices))), results };
    }),
  );

  server.tool(
    "grocery_compare_basket",
    `Compare a full shopping list across all ${ALL_CHAINS.length} synced Israeli supermarkets. Includes landed cost (basket + estimated delivery fee), common-items totals, stock-up promo tips, split-basket savings alert, exact vs cheapest_alternative mode, promos, coupons, and unit prices. Tell the user the date each delivery fee was checked, say when a fee is unverified, and warn when the basket is below a chain's minimum order.` + ITEM_RULES + CHEAPEST_RULES + PRICE_NOTE_RULE,
    {
      items: z.array(
        z.object({
          query: z.string().min(1).describe("Product name or barcode"),
          quantity: z.number().positive().default(1).describe("Quantity (units, or kg for weighted items like 0.5)"),
        }),
      ).min(1).max(200),
      mode: z.enum(["exact", "cheapest_alternative"]).default("exact").describe("'exact' matches identical barcodes and also shows cheaperSwap suggestions; 'cheapest_alternative' actively picks the cheapest equivalent product (including private labels & promos) per chain"),
      deliveryOnly: z.boolean().default(true).describe("Compare only online delivery supermarkets (default true)"),
      channel: z.enum(["online", "in_store", "all"]).default("online").describe("Price feed channel: 'online' (default, dedicated online feeds only), 'in_store', or 'all'"),
      allowInStoreFallback: z.boolean().default(false).describe("When channel='online', allow delivery chains without a separate online XML feed (labeled priceSource: 'in_store_fallback')"),
      includeLiveRamiLevy: z.boolean().default(false).describe("When channel='online', also price the basket live against your Rami Levy fulfillment store with priceSource='live_api' and real inStock booleans"),
      store: z.string().optional().describe("Optional Rami Levy store ID override when includeLiveRamiLevy=true"),
      includeClubPromos: z.boolean().default(false).describe("Include club/credit-card-only promotions"),
      includeCoupons: z.boolean().default(false).describe("Include app/store coupons in effective totals"),
      compact: z.boolean().default(false).describe("Omit per-item alternatives arrays to reduce JSON payload size on large baskets"),
      verifyStock: z.boolean().default(false).describe("Run bounded live stock verification on the top 1-3 candidate swaps"),
    },
    wrap(async ({ items, mode, deliveryOnly, channel, allowInStoreFallback, includeLiveRamiLevy, store, includeClubPromos, includeCoupons, compact, verifyStock }) => {
      const db = getDb();
      if (!getSyncStatus(db).length) return "No price data synced yet. Call grocery_sync_prices first.";
      let comp = compareBasket(db, items, { mode, deliveryOnly, channel, allowInStoreFallback, includeClubPromos, includeCoupons, compact });
      // Read before the first await: a sync that finishes during a live lookup must not re-date these prices.
      const status = getSyncStatus(db);
      if (includeLiveRamiLevy) {
        comp = await mergeLiveRamiLevyIntoComparison(db, items, comp, { store });
      }
      if (verifyStock) comp = await applyVerifyStockToComparison(comp);

      let chains = comp.chains.map((c) => c.chain);
      const live = [];
      const synced = {};
      if (includeLiveRamiLevy) {
        if (comp.chains.some((c) => c.chain === "rami_levy" && c.matched > 0)) live.push("rami_levy");
        else chains = chains.filter((c) => c !== "rami_levy");
        // The split tip is not recomputed after the live merge, so it still rests on synced Rami Levy prices.
        const tip = comp.splitBasketTip;
        const tipUsesRamiLevy = tip && [...tip.chains, tip.bestSingleChain].includes("rami_levy");
        if (tipUsesRamiLevy && status.some((s) => s.chain === "rami_levy")) {
          synced["rami_levy (splitBasketTip)"] = "rami_levy";
        }
      }
      return { ...priceFreshness(db, chains, { live, synced, status }), ...comp };
    }),
  );

  // ---- Flagship "Pay Less & Get Quickly" Planner ----
  server.tool(
    "grocery_plan_shop",
    "All-in-one shopping planner optimized for paying less and getting groceries quickly. Compares all Israeli delivery supermarkets (including express Wolt Market 20-40 min & AM:PM), computes landed cost (basket + delivery fee), exact vs private-label swap savings, stock-up promo tips, split-basket savings, and live delivery slots/branches. Tell the user the date each delivery fee was checked, say when a fee is unverified, and warn when the basket is below a chain's minimum order." + ITEM_RULES + CHEAPEST_RULES + PRICE_NOTE_RULE,
    {
      items: z
        .array(
          z.object({
            query: z.string().min(1).describe("Product name or barcode"),
            quantity: z.number().positive().default(1),
          }),
        )
        .max(200)
        .optional()
        .describe("Shopping list; if omitted, automatically uses your saved weekly staples"),
      city: z.string().default("").describe("Optional Israeli city in Hebrew (e.g. 'תל אביב', 'חיפה') to check local delivery branch coverage"),
      priority: z.enum(["balanced", "cheapest", "fastest"]).default("balanced").describe("'cheapest' minimizes landed cost; 'fastest' favors 20-60 min express (Wolt Market/AM:PM) or earliest slot; 'balanced' picks best overall value"),
      channel: z.enum(["online", "in_store", "all"]).default("online").describe("Price feed channel (defaults to 'online' so online stores are never silently mixed with physical branch feeds)"),
      allowInStoreFallback: z.boolean().default(false).describe("Include delivery chains without a separate online XML feed (labeled priceSource: 'in_store_fallback')"),
      includeClubPromos: z.boolean().default(false),
      includeCoupons: z.boolean().default(false),
    },
    wrap(async ({ items, city, priority, channel, allowInStoreFallback, includeClubPromos, includeCoupons }) => {
      const db = getDb();
      if (!getSyncStatus(db).length) return "No price data synced yet. Call grocery_sync_prices first.";
      const list = items?.length ? items : getUserStaples(db, getSessionId());
      if (!list.length) {
        return "Provide an `items` list or save your regular weekly items first with `grocery_staples_save`.";
      }

      const exact = compareBasket(db, list, { mode: "exact", deliveryOnly: true, channel, allowInStoreFallback, includeClubPromos, includeCoupons });
      const smart = compareBasket(db, list, { mode: "cheapest_alternative", deliveryOnly: true, channel, allowInStoreFallback, includeClubPromos, includeCoupons });
      // Read before the first await: a sync that finishes during a slot or branch lookup must not re-date these prices.
      const status = getSyncStatus(db);

      // The first chain has the best coverage, but it is not necessarily the cheapest one.
      const cheapestEntry = (comp) => comp.chains.find((c) => c.chain === comp.cheapestChain) ?? null;
      const bestExact = cheapestEntry(exact);
      const bestSmart = cheapestEntry(smart);
      const expressChains = smart.chains.filter((c) => c.speedTier === "express" && c.matched >= Math.ceil(list.length * 0.6));
      const fastestExpress = expressChains.find((c) => c.belowMinOrder !== true) ?? expressChains[0] ?? null;

      // Collect top stock-up promo tips across winning chain
      const stockUpTips = [];
      if (bestSmart) {
        for (const row of smart.items) {
          const tip = row.perChain[bestSmart.chain]?.stockUpTip;
          if (tip) stockUpTips.push({ item: row.query, chain: bestSmart.chain, ...tip });
        }
      }

      // Check live delivery slots for connected chains + city branches in parallel (best-effort)
      const sess = getUserSession();
      let haziHinamSignIn;
      const [shSlots, rlSlots, hhSlots, ttBranches, fmBranches] = await Promise.all([
        sess.shufersal ? sh.getShufersalDeliverySlots().catch(() => null) : null,
        sess.ramiLevy ? rl.getRamiLevyDeliverySlots().catch(() => null) : null,
        sess.hazi_hinam
          ? hh.getHaziHinamDeliverySlots().catch((e) => {
              if (e instanceof hh.HaziHinamSignInError) haziHinamSignIn = e.message;
              return null;
            })
          : null,
        city ? sp.findSelfpointBranches("tiv_taam", city).catch(() => null) : null,
        city ? sp.findSelfpointBranches("freshmarket", city).catch(() => null) : null,
      ]);

      // Null when the two were not compared. The compared totals cover only shared items, so what the
      // user is told is the difference of the amounts paid; the size-adjusted one is a second guard.
      const premiumOver = (chain, base) =>
        chain?.comparedLandedTotal != null && base
          ? {
              paid: Math.round((chain.landedTotal - base.landedTotal) * 100) / 100,
              sizeAdjusted: Math.round((chain.comparedLandedTotal - base.comparedLandedTotal) * 100) / 100,
            }
          : null;
      const affordable = (premium) => premium !== null && premium.paid <= 20 && premium.sizeAdjusted <= 20;
      // An express chain can rank first on the shared items alone, so express is measured against a supermarket.
      const supermarkets = smart.chains.filter((c) => c.speedTier !== "express" && c.comparedLandedTotal != null);
      const supermarket =
        [...supermarkets].sort(
          (a, b) =>
            Number(a.belowMinOrder === true) - Number(b.belowMinOrder === true) || a.comparedLandedTotal - b.comparedLandedTotal,
        )[0] ?? null;
      let recommended = bestSmart;
      // The winner is picked on the compared items, so it is not always the lowest amount to pay.
      const cheaper = bestSmart && cheaperToPay(smart.chains, bestSmart);
      let recommendationReason = cheaper
        ? `${bestSmart.chain} is cheapest on the items that could be compared, with smart swaps & active promos, but ${cheaper.chain} costs ₪${Math.round((bestSmart.landedTotal - cheaper.landedTotal) * 100) / 100} less in total (basket + delivery) with ${cheaper.matched} of ${list.length} items.`
        : "Lowest total landed cost (basket + delivery) with smart swaps & active promos.";
      if (priority === "fastest" && fastestExpress) {
        recommended = fastestExpress;
        recommendationReason = `Fastest express delivery (${fastestExpress.typicalSpeed}).`;
      } else if (priority === "balanced" && bestSmart) {
        const premium = premiumOver(fastestExpress, supermarket ?? bestSmart);
        if (affordable(premium) && fastestExpress.belowMinOrder !== true && fastestExpress.matched >= bestSmart.matched) {
          recommended = fastestExpress;
          // A price is quoted only against a supermarket matching as many items: the cheapest one to pay.
          const peer = supermarkets
            .filter((c) => c.matched === fastestExpress.matched)
            .sort((a, b) => Number(a.belowMinOrder === true) - Number(b.belowMinOrder === true) || a.landedTotal - b.landedTotal)[0];
          let price = "";
          if (peer) {
            const more = Math.round((fastestExpress.landedTotal - peer.landedTotal) * 100) / 100;
            const difference = more > 0 ? `is ${more <= 20 ? "only " : ""}₪${more} more than` : "costs no more than";
            price = ` ${difference} the cheapest supermarket`;
          }
          recommendationReason = `Express delivery (${fastestExpress.typicalSpeed})${price}.`;
        } else if (bestSmart.speedTier === "express" && supermarket && supermarket.belowMinOrder !== true) {
          const own = premiumOver(bestSmart, supermarket);
          if (!affordable(own) && supermarket.matched >= bestSmart.matched) {
            recommended = supermarket;
            recommendationReason = `${bestSmart.chain} delivers faster and is cheapest on the items that could be compared, but costs ₪${own.paid} more in total than ${supermarket.chain}.`;
          }
        }
      }

      if (recommended?.belowMinOrder === true) {
        recommendationReason += ` The basket (₪${recommended.total}) is below the ₪${recommended.minOrder} minimum order, so it cannot be ordered as is.`;
      }
      const feeStatus = ({ deliveryFeeVerified, deliveryFeeCheckedAt, belowMinOrder }) => ({ deliveryFeeVerified, deliveryFeeCheckedAt, belowMinOrder });

      const sameMatchExactSmart = bestExact && bestSmart && bestExact.matched === bestSmart.matched;
      const sameMatchExpress = fastestExpress && bestSmart && fastestExpress.matched === bestSmart.matched;

      const shownChains = [recommended, bestExact, bestSmart, fastestExpress, ...smart.chains.slice(0, 6)]
        .filter(Boolean)
        .map((c) => c.chain)
        .concat(smart.splitBasketTip?.chains ?? [])
        // The note can name a chain that is ranked too low to be among the ones above.
        .concat(smart.chains.map((c) => c.chain).filter((id) => smart.cheapestChainNote?.includes(id)));

      return {
        ...priceFreshness(db, shownChains, { status }),
        priority,
        itemCount: list.length,
        recommended: recommended
          ? {
              chain: recommended.chain,
              basketTotal: recommended.total,
              estimatedDeliveryFee: recommended.estimatedDeliveryFee,
              deliveryFeeBasis: recommended.deliveryFeeBasis,
              deliveryFeeSource: recommended.deliveryFeeSource,
              ...feeStatus(recommended),
              minOrder: recommended.minOrder,
              minOrderCheckedAt: recommended.minOrderCheckedAt,
              minOrderSource: recommended.minOrderSource,
              landedTotal: recommended.landedTotal,
              typicalSpeed: recommended.typicalSpeed,
              matched: recommended.matched,
              missing: recommended.missing,
              // Why each missing item is missing there, with the closest product to ask the user about.
              notPicked: smart.items
                .filter((row) => row.notPicked?.[recommended.chain])
                .map((row) => ({ item: row.query, ...row.notPicked[recommended.chain] })),
              reason: recommendationReason,
            }
          : null,
        savingsSummary: {
          bestExactSingle: bestExact ? { chain: bestExact.chain, matched: bestExact.matched, landedTotal: bestExact.landedTotal, ...feeStatus(bestExact) } : null,
          bestWithSwaps: bestSmart ? { chain: bestSmart.chain, matched: bestSmart.matched, landedTotal: bestSmart.landedTotal, ...feeStatus(bestSmart) } : null,
          swapSavings: sameMatchExactSmart ? Math.round((bestExact.landedTotal - bestSmart.landedTotal) * 100) / 100 : null,
          fastestExpress: fastestExpress
            ? {
                chain: fastestExpress.chain,
                matched: fastestExpress.matched,
                landedTotal: fastestExpress.landedTotal,
                ...feeStatus(fastestExpress),
                typicalSpeed: fastestExpress.typicalSpeed,
                premiumVsCheapest: sameMatchExpress ? (premiumOver(fastestExpress, bestSmart)?.paid ?? null) : null,
              }
            : null,
        },
        topDeliveryChains: smart.chains.slice(0, 6),
        ...(smart.cheapestChainNote ? { cheapestChainNote: smart.cheapestChainNote } : {}),
        ...(smart.splitBasketTip ? { splitBasketTip: smart.splitBasketTip } : {}),
        ...(stockUpTips.length ? { stockUpTips: stockUpTips.slice(0, 8) } : {}),
        liveDelivery: {
          ...(shSlots ? { shufersalEarliestSlot: shSlots.slots[0] ?? null, shufersalSlotCount: shSlots.availableCount } : {}),
          ...(rlSlots ? { ramiLevyEarliestSlot: rlSlots.slots[0] ?? null, ramiLevySlotCount: rlSlots.availableCount } : {}),
          ...(hhSlots ? { haziHinamEarliestSlot: hhSlots.slots[0] ?? null, haziHinamSlotCount: hhSlots.availableCount } : {}),
          ...(haziHinamSignIn ? { haziHinamSignIn } : {}),
          ...(ttBranches ? { tivTaamCityMatches: ttBranches.matched } : {}),
          ...(fmBranches ? { freshmarketCityMatches: fmBranches.matched } : {}),
        },
      };
    }),
  );

  // ---- Saved Weekly Staples ("My Regular List") ----
  server.tool(
    "grocery_staples_list",
    "Show your saved regular/weekly grocery staples list.",
    {},
    wrap(() => ({ items: getUserStaples(getDb(), getSessionId()) })),
  );

  server.tool(
    "grocery_staples_save",
    "Add or update items in your saved regular/weekly grocery staples list (persisted per user in SQLite).",
    {
      items: z
        .array(
          z.object({
            query: z.string().min(1).describe("Product name or barcode (e.g. 'חלב 3%', 'קוטג 5%', 'עגבניות')"),
            quantity: z.number().positive().default(1),
            notes: z.string().default(""),
          }),
        )
        .min(1)
        .max(200),
    },
    wrap(({ items }) => ({ saved: true, items: upsertUserStaples(getDb(), getSessionId(), items) })),
  );

  server.tool(
    "grocery_staples_remove",
    "Remove items from your saved weekly staples list (or pass clearAll: true to wipe the list).",
    {
      queries: z.array(z.string().min(1)).max(200).default([]),
      clearAll: z.boolean().default(false),
    },
    wrap(({ queries, clearAll }) => {
      const db = getDb();
      const uid = getSessionId();
      const items = clearAll ? clearUserStaples(db, uid) : removeUserStaples(db, uid, queries);
      return { items };
    }),
  );

  server.tool(
    "grocery_staples_deals",
    "Check which items from your saved weekly staples list are currently on sale or have active coupons across all synced Israeli supermarkets. Each deal carries priceHistory: whether the public price is really low (lowest in the last 90 days), and separately whether the regular price was raised before or during the promo. History starts at the first sync after an item is saved; with less than 14 recorded days it makes no claim." + CHEAPEST_RULES,
    {
      includeClubPromos: z.boolean().default(false),
      includeCoupons: z.boolean().default(false),
    },
    wrap(({ includeClubPromos, includeCoupons }) => {
      const db = getDb();
      const staples = getUserStaples(db, getSessionId());
      if (!staples.length) return "Your staples list is empty. Save your regular items with `grocery_staples_save` first.";
      const comp = compareBasket(db, staples, { mode: "cheapest_alternative", deliveryOnly: true, includeClubPromos, includeCoupons });
      const deals = [];
      const barcodes = new Map();
      for (const row of comp.items) {
        for (const [chain, info] of Object.entries(row.perChain)) {
          if (info?.appliedPromo || info?.stockUpTip) {
            const deal = {
              staple: row.query,
              chain,
              product: info.name,
              price: info.price,
              packSize: info.packSize,
              lineTotal: info.lineTotal,
              ...(info.appliedPromo ? { appliedPromo: info.appliedPromo } : {}),
              ...(info.stockUpTip ? { stockUpTip: info.stockUpTip } : {}),
            };
            barcodes.set(deal, info.barcode);
            deals.push(deal);
          }
        }
      }
      deals.sort((a, b) => (b.appliedPromo?.savings ?? 0) - (a.appliedPromo?.savings ?? 0));
      return {
        ...promoNotes(getSyncStatus(db), comp.chains.map((c) => c.chain)),
        stapleCount: staples.length,
        cheapestDeliveryChain: comp.cheapestChain,
        ...(comp.cheapestChainNote ? { cheapestChainNote: comp.cheapestChainNote } : {}),
        topChains: comp.chains.slice(0, 5),
        activeDealsCount: deals.length,
        deals: deals.slice(0, 25).map((deal) => ({ ...deal, priceHistory: dealPriceHistory(db, deal, barcodes.get(deal)) })),
      };
    }),
  );

  server.tool(
    "grocery_find_cheaper_alternatives",
    "Given a product name or barcode (e.g. 'קוטג תנובה 5%' or 'שמן זית יד מרדכי'), strips the brand and finds cheaper products doing the same job (private labels, rival brands, better-value sizes) ranked by effective price & unit price after promos and coupons.",
    {
      query: z.string().min(1).describe("Branded product name or barcode"),
      chain: ChainEnum.optional().describe("Optional chain filter"),
      quantity: z.number().positive().default(1),
      includeClubPromos: z.boolean().default(false),
      includeCoupons: z.boolean().default(false),
      verifyStock: z.boolean().default(true).describe("Run bounded live stock verification on the top 3 candidate swaps and exclude OOS items"),
      limit: z.number().int().min(1).max(20).default(8),
    },
    wrap(async ({ query, chain, quantity, includeClubPromos, includeCoupons, verifyStock, limit }) => {
      const db = getDb();
      if (!getSyncStatus(db).length) return "No price data synced yet. Call grocery_sync_prices first.";
      const res = findCheaperAlternatives(db, query, { chain, quantity, includeClubPromos, includeCoupons, limit });
      const status = getSyncStatus(db);
      const notes = promoNotes(status, chain ? [chain] : status.map((s) => s.chain));
      if (!verifyStock || !res.alternatives.length) return { ...notes, ...res };
      const { verifier, signInNote } = stockVerifier();
      const { verified, filteredOutOfStock } = await verifyCandidatesStock(res.alternatives, {
        maxCheck: 3,
        concurrency: 3,
        verifier,
      });
      return {
        ...notes,
        ...res,
        ...signInNote(),
        alternatives: verified,
        ...(filteredOutOfStock.length ? { filteredOutOfStock } : {}),
      };
    }),
  );

  server.tool(
    "grocery_find_deals",
    `Find the biggest active promotions and coupons across all ${ALL_CHAINS.length} Israeli supermarkets, filterable by keyword, chain, or couponsOnly.` + PRICE_NOTE_RULE + DEAL_CONDITION_RULE,
    {
      query: z.string().default("").describe("Optional category/product keyword (e.g. 'שמן זית', 'חלב', 'קפה')"),
      chain: ChainEnum.optional().describe("Optional chain filter"),
      couponsOnly: z.boolean().default(false).describe("Return only app/store coupons"),
      includeClubPromos: z.boolean().default(true).describe("Include club-only deals"),
      limit: z.number().int().min(1).max(50).default(20),
    },
    wrap(({ query, chain, couponsOnly, includeClubPromos, limit }) => {
      const db = getDb();
      if (!getSyncStatus(db).length) return "No price data synced yet. Call grocery_sync_prices first.";
      const status = getSyncStatus(db);
      // A failed chain has no deals, so the chains come from the filter or the sync status, not the results.
      return {
        ...promoNotes(status, chain ? [chain] : status.map((s) => s.chain)),
        deals: findDeals(db, { query, chain, couponsOnly, includeClubPromos, limit }),
      };
    }),
  );

  server.tool(
    "grocery_fill_cart",
    "Fill a live online cart at Rami Levy, Shufersal Online, Hazi Hinam, Tiv Taam, or Freshmarket from a shopping list and return the direct checkout URL so the user can pick a delivery slot and pay. Defaults to mode='merge' (adds into existing cart); pass mode='replace' to replace the cart: all items are looked up first, then the cart is cleared and the found ones are added; if none are found the old cart stays. Always confirm the item list with the user first." + WRITES_OFF_NOTE,
    {
      chain: z.enum(["rami_levy", "shufersal", "hazi_hinam", "tiv_taam", "freshmarket"]).describe("Target online store to fill cart at"),
      store: z.string().optional().describe("Optional Rami Levy store ID override (defaults to your account's assigned store, RAMI_LEVY_STORE_ID, or '331')"),
      mode: z.enum(["merge", "replace"]).default("merge").describe("'merge' (default) adds items into your existing cart; 'replace' looks up all items, then clears the existing cart and adds the found ones (the old cart stays if none are found)"),
      items: z.array(
        z.object({
          query: z.string().min(1).describe("Product name, barcode, or store product ID"),
          productId: z.union([z.string(), z.number()]).optional().describe("Optional direct store product ID (e.g. Rami Levy numeric ID like 359120)"),
          name: z.string().optional().describe("Optional human-readable product name for better same-store fallback suggestions"),
          quantity: z.number().positive().default(1).describe("Quantity (units, or kg for weighted items like 0.5)"),
        }),
      ).min(1).max(200),
    },
    wrap(async ({ chain, store, mode, items }) => {
      requireWrites();
      checkProductIds(chain, items);
      const db = getDb();
      const added = [];
      const notFound = [];
      const outOfStock = [];
      if (chain === "rami_levy") {
        // Not getRamiLevyCart: it re-sends the saved cart, and nothing may be sent to the cart before the lookups.
        const customer = await rl.loadRamiLevyCustomer({ strict: true });
        const effStore = rl.resolveRamiLevyStore({ paramStore: store, customer }).storeId;
        const toAdd = [];
        for (const req of items) {
          if (hasProductId(req)) {
            const pid = parsePositiveIntId(req.productId, "Rami Levy");
            toAdd.push({ id: pid, name: req.name || req.query, quantity: req.quantity });
            added.push({ query: req.query, matched: req.name || `#${pid}`, id: pid, quantity: req.quantity, directProductId: true });
            continue;
          }
          const res = await rl.searchRamiLevyCatalog(req.query, { store: effStore, limit: 5, strict: true });
          const match = pickForCart(req.query, res.items);
          if (!match) {
            if (/^\d{4,6}$/.test(req.query.trim())) {
              const pid = parsePositiveIntId(req.query.trim(), "Rami Levy");
              toAdd.push({ id: pid, name: req.name || req.query, quantity: req.quantity });
              added.push({ query: req.query, matched: req.name || `#${pid}`, id: pid, quantity: req.quantity, directProductId: true });
              continue;
            }
            const { resolvedName, alternatives } = await findSameStoreAlternatives(db, chain, req, { store: effStore });
            notFound.push({
              query: req.query,
              ...(resolvedName ? { name: resolvedName } : {}),
              reason: isUniversalBarcode(req.query) ? "not_in_store" : "unmatched_query",
              alternatives,
            });
          } else if (match.inStock === false) {
            const { alternatives } = await findSameStoreAlternatives(db, chain, { ...req, name: match.name }, { store: effStore });
            outOfStock.push({
              query: req.query,
              id: match.id,
              name: match.name,
              reason: "out_of_stock",
              inStock: false,
              stockSource: "live_api",
              alternatives,
            });
          } else {
            toAdd.push({ id: match.id, name: match.name, quantity: req.quantity });
            added.push({ query: req.query, matched: match.name, id: match.id, quantity: req.quantity, price: match.price, inStock: match.inStock, stockSource: match.stockSource });
          }
        }
        const cart = added.length
          ? await writeCart({
              chain, mode, planned: added, notFound, outOfStock, checkoutUrl: rl.RAMI_LEVY_CHECKOUT_URL, batch: true,
              clear: () => rl.clearRamiLevyCart(),
              add: () => rl.addToRamiLevyCart(store, toAdd),
            })
          : await rl.getRamiLevyCart(store);
        const combinedOos = [...outOfStock, ...(cart.outOfStock ?? [])];
        return {
          chain,
          mode,
          storeId: cart.storeId,
          storeSource: cart.storeSource,
          added,
          notFound,
          outOfStock: combinedOos,
          partialQty: cart.partialQty ?? [],
          cart,
          checkoutUrl: rl.RAMI_LEVY_CHECKOUT_URL,
          ...keptNote(mode, added),
        };
      }

      if (chain === "hazi_hinam") {
        const toAdd = [];
        for (const req of items) {
          if (hasProductId(req)) {
            toAdd.push({ id: req.productId, quantity: req.quantity });
            added.push({ query: req.query, matched: req.name || String(req.productId), id: req.productId, quantity: req.quantity, directProductId: true });
            continue;
          }
          const res = await hh.searchHaziHinamOnline(req.query, { limit: 5, strict: true });
          const match = pickForCart(req.query, filterByKind(req.query, res.items));
          if (!match?.id) {
            const { resolvedName, alternatives } = await findSameStoreAlternatives(db, chain, req);
            notFound.push({
              query: req.query,
              ...(resolvedName ? { name: resolvedName } : {}),
              reason: isUniversalBarcode(req.query) ? "not_in_store" : "unmatched_query",
              alternatives,
            });
          } else if (match.inStock === false) {
            const { alternatives } = await findSameStoreAlternatives(db, chain, { ...req, name: match.name });
            outOfStock.push({ query: req.query, id: match.id, name: match.name, reason: "out_of_stock", inStock: false, stockSource: "live_api", alternatives });
          } else {
            toAdd.push({ id: match.id, quantity: req.quantity, quantityType: match.quantityType });
            added.push({ query: req.query, matched: match.name, id: match.id, quantity: req.quantity, price: match.price, inStock: match.inStock, stockSource: match.stockSource });
          }
        }
        const cart = added.length
          ? await writeCart({
              chain, mode, planned: added, notFound, outOfStock, checkoutUrl: hh.HAZI_HINAM_CHECKOUT_URL,
              clear: () => hh.clearHaziHinamCart(),
              add: (onAdded) => hh.addToHaziHinamCart(toAdd, onAdded),
            })
          : await hh.getHaziHinamCart();
        return { chain, mode, added, notFound, outOfStock, partialQty: [], cart, checkoutUrl: hh.HAZI_HINAM_CHECKOUT_URL, ...keptNote(mode, added) };
      }

      if (chain === "tiv_taam" || chain === "freshmarket") {
        const toAdd = [];
        for (const req of items) {
          if (hasProductId(req)) {
            const pid = parsePositiveIntId(req.productId, chain);
            toAdd.push({ id: pid, quantity: req.quantity });
            added.push({ query: req.query, matched: req.name || `#${pid}`, id: pid, quantity: req.quantity, directProductId: true });
            continue;
          }
          const isBc = isUniversalBarcode(req.query);
          let match = null;
          if (isBc) {
            // 1. Try direct barcode query first
            const bcRes = await sp.searchSelfpointCatalog(chain, req.query, { limit: 10, strict: true });
            match = sp.pickBestSelfpointMatch(req.query, bcRes.items, { isBarcode: true });
            // 2. Fallback: search by Hebrew name from SQLite, but still require exact barcode match
            if (!match) {
              const row = db.prepare("SELECT name FROM prices WHERE barcode = ? AND chain = ? LIMIT 1").get(req.query, chain)
                ?? db.prepare("SELECT name FROM prices WHERE barcode = ? LIMIT 1").get(req.query);
              const term = row?.name ? cleanQueryForTextSearch(row.name) || row.name : "";
              if (term) {
                const nameRes = await sp.searchSelfpointCatalog(chain, term, { limit: 15, strict: true });
                match = sp.pickBestSelfpointMatch(req.query, nameRes.items, { isBarcode: true });
              }
            }
          } else {
            const res = await sp.searchSelfpointCatalog(chain, req.query, { limit: 10, strict: true });
            match = sp.pickBestSelfpointMatch(req.query, cartPool(req.query, filterByKind(req.query, res.items)), { isBarcode: false });
          }
          if (!match?.id) {
            const { resolvedName, alternatives } = await findSameStoreAlternatives(db, chain, req);
            notFound.push({
              query: req.query,
              ...(resolvedName ? { name: resolvedName } : {}),
              reason: isUniversalBarcode(req.query) ? "not_in_store" : "unmatched_query",
              alternatives,
            });
          } else if (match.inStock === false) {
            const { alternatives } = await findSameStoreAlternatives(db, chain, { ...req, name: match.name });
            outOfStock.push({ query: req.query, id: match.id, name: match.name, reason: "out_of_stock", inStock: false, stockSource: "live_api", alternatives });
          } else {
            toAdd.push({ id: match.id, quantity: req.quantity, isWeighable: match.isWeighable });
            added.push({ query: req.query, matched: match.name, id: match.id, quantity: req.quantity, price: match.price, inStock: match.inStock, stockSource: match.stockSource });
          }
        }
        const { checkoutUrl } = sp.SELFPOINT_CHAINS[chain];
        const cart = added.length
          ? await writeCart({
              chain, mode, planned: added, notFound, outOfStock, checkoutUrl, batch: true,
              clear: () => sp.clearSelfpointCart(chain),
              add: () => sp.addToSelfpointCart(chain, toAdd),
            })
          : await sp.getSelfpointCart(chain);
        return { chain, mode, added, notFound, outOfStock, partialQty: [], cart, checkoutUrl, ...keptNote(mode, added) };
      }

      for (const req of items) {
        if (hasProductId(req)) {
          added.push({ query: req.query, matched: req.name || String(req.productId), code: String(req.productId), quantity: req.quantity, directProductId: true });
          continue;
        }
        const res = await sh.searchShufersalOnline(req.query, { limit: 5 });
        const found = filterByKind(req.query, res.items);
        const match = pickForCart(req.query, found);
        if (!match?.code) {
          const { resolvedName, alternatives } = await findSameStoreAlternatives(db, chain, req);
          notFound.push({
            query: req.query,
            ...(resolvedName ? { name: resolvedName } : {}),
            reason: isUniversalBarcode(req.query) ? "not_in_store" : "unmatched_query",
            alternatives,
          });
        } else if (match.inStock === false) {
          const { alternatives } = await findSameStoreAlternatives(db, chain, { ...req, name: match.name });
          outOfStock.push({ query: req.query, code: match.code, name: match.name, reason: "out_of_stock", inStock: false, stockSource: "live_api", alternatives });
        } else {
          added.push({ query: req.query, matched: match.name, code: match.code, quantity: req.quantity, price: match.price, inStock: match.inStock, stockSource: match.stockSource });
        }
      }
      const readCart = () => sh.getShufersalCart().catch(() => null);
      const cart = added.length
        ? await writeCart({
            chain, mode, planned: added, notFound, outOfStock, checkoutUrl: sh.SHUFERSAL_CHECKOUT_URL,
            clear: () => sh.clearShufersalCart(),
            add: async (onAdded) => {
              for (const entry of added) {
                await sh.addToShufersalCart(entry.code, entry.quantity);
                onAdded();
              }
              return readCart();
            },
          })
        : await readCart();
      return { chain, mode, added, notFound, outOfStock, partialQty: [], ...(cart ? { cart } : {}), checkoutUrl: sh.SHUFERSAL_CHECKOUT_URL, ...keptNote(mode, added) };
    }),
  );

  // ---- Unified Cart Management (get, fill, update, remove, clear/delete) ----
  server.tool(
    "grocery_get_cart",
    "View your current online shopping basket at Shufersal Online, Rami Levy, Hazi Hinam, Tiv Taam, or Freshmarket.",
    {
      chain: z.enum(["shufersal", "rami_levy", "hazi_hinam", "tiv_taam", "freshmarket"]).describe("Supermarket chain"),
      store: z.string().optional().describe("Optional Rami Levy store ID override"),
    },
    wrap(({ chain, store }) => getCartForChain(chain, store)),
  );

  server.tool(
    "grocery_compare_cart",
    `Fetch your current live online cart from Rami Levy, Shufersal, Hazi Hinam, Tiv Taam, or Freshmarket and compare every item (barcode-first, with cleaned text fallback) across online Israeli supermarkets.` + ITEM_RULES + CHEAPEST_RULES,
    {
      chain: z.enum(["shufersal", "rami_levy", "hazi_hinam", "tiv_taam", "freshmarket"]).describe("Supermarket chain whose live cart to compare"),
      store: z.string().optional().describe("Optional Rami Levy store ID override (defaults to your account's assigned store)"),
      mode: z.enum(["exact", "cheapest_alternative"]).default("exact"),
      deliveryOnly: z.boolean().default(true).describe("Compare online delivery chains only (default true)"),
      channel: z.enum(["online", "in_store", "all"]).default("online").describe("Price feed channel (default 'online' so online stores are never mixed with physical branch feeds)"),
      allowInStoreFallback: z.boolean().default(false).describe("Include delivery chains without a separate online XML feed (labeled priceSource: 'in_store_fallback')"),
      includeClubPromos: z.boolean().default(false),
      includeCoupons: z.boolean().default(false),
      compact: z.boolean().default(true).describe("Omit per-item alternatives arrays to keep large cart comparisons concise"),
      verifyStock: z.boolean().default(false).describe("Run bounded live stock verification on the top 1-3 candidate swaps"),
    },
    wrap(async ({ chain, store, mode, deliveryOnly, channel, allowInStoreFallback, includeClubPromos, includeCoupons, compact, verifyStock }) => {
      const db = getDb();
      if (!getSyncStatus(db).length) return "No price data synced yet. Call grocery_sync_prices first.";
      const cart = await getCartForChain(chain, store);
      const allLines = cartLines(chain, cart);
      const lines = allLines.filter((it) => it && (it.barcode || it.name)).slice(0, MAX_COMPARE_LINES);
      const itemsLeftOut = allLines.length - lines.length;
      const basketItems = lines.map((it) => {
        const bc = String(it.barcode ?? "").trim();
        const hasValidBarcode = /^\d{7,14}$/.test(bc);
        return {
          query: hasValidBarcode ? bc : String(it.name),
          name: String(it.name ?? ""),
          quantity: Number(it.quantity) > 0 ? Number(it.quantity) : 1,
        };
      });
      if (!basketItems.length) return { sourceChain: chain, error: "Your cart is currently empty." };
      // The cart's own subtotal covers every line, so with lines left out it is summed from the compared ones.
      let subtotal = cart.subtotal ?? cart.totalPrice ?? cart.price ?? null;
      if (itemsLeftOut) {
        const costs = lines.map((it, i) => it.finalPrice ?? it.lineTotal ?? (typeof it.price === "number" ? it.price * basketItems[i].quantity : null));
        subtotal = costs.every((c) => typeof c === "number") ? Math.round(costs.reduce((sum, c) => sum + c, 0) * 100) / 100 : null;
      }
      // Zero means the cart showed no prices.
      const sourceSubtotal = subtotal > 0 ? subtotal : null;
      const sourceDeliveryFee = cart.deliveryFee ?? null;
      let sourceTotalWithDelivery = sourceSubtotal === null ? null : cart.totalWithDelivery ?? null;
      if (itemsLeftOut) {
        sourceTotalWithDelivery =
          sourceSubtotal !== null && typeof sourceDeliveryFee === "number" ? Math.round((sourceSubtotal + sourceDeliveryFee) * 100) / 100 : null;
      }
      let comparison = compareBasket(db, basketItems, {
        mode,
        deliveryOnly,
        channel,
        allowInStoreFallback,
        includeClubPromos,
        includeCoupons,
        compact,
        sourceCart:
          typeof sourceSubtotal === "number"
            ? {
                chain,
                storeId: cart.storeId ? String(cart.storeId) : chain === "rami_levy" ? String(store || "331") : undefined,
                storeSource: cart.storeSource ?? undefined,
                storeName: chain === "rami_levy" ? "רמי לוי אונליין" : undefined,
                subtotal: sourceSubtotal,
                deliveryFee: sourceDeliveryFee,
                totalWithDelivery: sourceTotalWithDelivery,
                items: lines,
              }
            : null,
      });
      const notes = promoNotes(getSyncStatus(db), comparison.chains.map((c) => c.chain));
      if (verifyStock) comparison = await applyVerifyStockToComparison(comparison);
      return {
        ...notes,
        sourceChain: chain,
        ...(cart.storeId ? { sourceStoreId: cart.storeId } : {}),
        ...(cart.storeSource ? { sourceStoreSource: cart.storeSource } : {}),
        sourceSubtotal,
        sourceDeliveryFee,
        sourceTotalWithDelivery,
        itemCount: basketItems.length,
        barcodesResolved: basketItems.filter((it) => /^\d{7,14}$/.test(it.query)).length,
        ...(itemsLeftOut
          ? {
              itemsLeftOut,
              note: `${itemsLeftOut} cart lines were left out of every chain's total, including ${chain}'s (at most ${MAX_COMPARE_LINES} lines are compared).`,
            }
          : {}),
        comparison,
      };
    }),
  );

  server.tool(
    "grocery_remove_from_cart",
    "Remove one or more items from your online basket at Shufersal Online, Rami Levy, Hazi Hinam, Tiv Taam, or Freshmarket. Confirm with the user first." + WRITES_OFF_NOTE,
    {
      chain: z.enum(["shufersal", "rami_levy", "hazi_hinam", "tiv_taam", "freshmarket"]).describe("Supermarket chain"),
      productCodes: z.array(z.string().min(1)).min(1).max(200).describe("Product codes/IDs to remove"),
      store: z.string().optional().describe("Optional Rami Levy store ID override (defaults to your account's assigned store, RAMI_LEVY_STORE_ID, or '331')"),
    },
    wrap(async ({ chain, productCodes, store }) => {
      requireWrites();
      if (chain === "rami_levy") {
        return rl.removeFromRamiLevyCart(store, productCodes.map((c) => parsePositiveIntId(c, "Rami Levy")));
      }
      if (chain === "hazi_hinam") {
        return hh.removeFromHaziHinamCart(productCodes);
      }
      if (chain === "tiv_taam" || chain === "freshmarket") {
        return sp.removeFromSelfpointCart(chain, productCodes.map((c) => parsePositiveIntId(c, chain)));
      }
      let cart = null;
      for (const code of productCodes) {
        cart = await sh.removeFromShufersalCart(code);
      }
      return cart ?? sh.getShufersalCart();
    }),
  );

  server.tool(
    "grocery_update_cart_item",
    "Update an item's quantity in your online basket (0 removes it). Confirm with the user first." + WRITES_OFF_NOTE,
    {
      chain: z.enum(["shufersal", "rami_levy", "tiv_taam", "freshmarket"]).describe("Supermarket chain"),
      productCode: z.string().min(1).describe("Product code (Shufersal) or numeric product ID (Rami Levy / Tiv Taam / Freshmarket)"),
      quantity: z.number().int().min(0).describe("New quantity (0 removes the item)"),
      store: z.string().optional().describe("Optional Rami Levy store ID override"),
    },
    wrap(({ chain, productCode, quantity, store }) => {
      requireWrites();
      if (chain === "shufersal") return sh.updateShufersalCartItem(productCode, quantity);
      if (chain === "tiv_taam" || chain === "freshmarket") {
        return sp.updateSelfpointCartItem(chain, parsePositiveIntId(productCode, chain), quantity);
      }
      return rl.updateRamiLevyQuantity(store, parsePositiveIntId(productCode, "Rami Levy"), quantity);
    }),
  );

  server.tool(
    "grocery_clear_cart",
    "Delete / clear your entire online shopping basket at Shufersal Online, Rami Levy, Hazi Hinam, Tiv Taam, or Freshmarket. Always confirm with the user before clearing their cart." + WRITES_OFF_NOTE,
    {
      chain: z.enum(["shufersal", "rami_levy", "hazi_hinam", "tiv_taam", "freshmarket"]).describe("Supermarket chain whose basket to clear"),
    },
    wrap(({ chain }) => {
      requireWrites();
      if (chain === "shufersal") return sh.clearShufersalCart();
      if (chain === "rami_levy") return rl.clearRamiLevyCart();
      if (chain === "hazi_hinam") return hh.clearHaziHinamCart();
      return sp.clearSelfpointCart(chain);
    }),
  );

  // ---- Unified Order History & Order-Based Deal Finder ----
  const OrderChainEnum = z.enum(["shufersal", "rami_levy", "hazi_hinam", "tiv_taam", "freshmarket"]);

  server.tool(
    "grocery_my_orders",
    "List your recent online supermarket orders (active and past) for Shufersal, Rami Levy, Hazi Hinam, Tiv Taam, or Freshmarket.",
    {
      chain: OrderChainEnum.describe("Supermarket chain"),
      limit: z.number().int().min(1).max(30).default(10),
    },
    wrap(({ chain, limit }) => getOrdersForChain(chain, limit)),
  );

  server.tool(
    "grocery_order_details",
    "Get the full itemized product list of a specific past or active order. On Shufersal and Rami Levy, pass action='open_for_edit' to load an active order into your cart for editing, or action='cancel_edit' to exit edit mode. Both change the account: confirm with the user first." + WRITES_OFF_NOTE,
    {
      chain: z.enum(["shufersal", "rami_levy", "tiv_taam", "freshmarket"]).describe("Supermarket chain"),
      orderId: z.string().min(1).describe("Order ID from grocery_my_orders"),
      action: z.enum(["view", "open_for_edit", "cancel_edit"]).default("view").describe("'view' (default) returns order details; 'open_for_edit' loads an active Shufersal/Rami Levy order into your cart for editing; 'cancel_edit' discards edit mode"),
    },
    wrap(({ chain, orderId, action }) => {
      if (action !== "view") requireWrites();
      if (action === "open_for_edit") {
        if (chain === "rami_levy") return rl.openRamiLevyOrderForEdit(orderId);
        if (chain === "shufersal") return sh.openShufersalOrderForEdit(orderId);
        throw new Error(`Editing active orders is supported on Shufersal and Rami Levy (not ${chain}).`);
      }
      if (action === "cancel_edit") {
        if (chain === "rami_levy") return rl.cancelRamiLevyOrderEdit(orderId);
        if (chain === "shufersal") return sh.cancelShufersalOrderEdit(orderId);
        throw new Error(`Editing active orders is supported on Shufersal and Rami Levy (not ${chain}).`);
      }
      return getOrderDetailsForChain(chain, orderId);
    }),
  );

  server.tool(
    "grocery_deals_for_last_order",
    `Fetch your latest (or specified) supermarket order, extract all products you bought, and compare the entire basket across all ${ALL_CHAINS.length} Israeli supermarkets today — highlighting cheapest store, active promos, coupons, and cheaper swaps.` + ITEM_RULES + CHEAPEST_RULES,
    {
      chain: z.enum(["shufersal", "rami_levy", "tiv_taam", "freshmarket"]).describe("Supermarket chain to pull your past order from"),
      orderId: z.string().optional().describe("Optional specific orderId; defaults to your most recent order"),
      mode: z.enum(["exact", "cheapest_alternative"]).default("cheapest_alternative"),
      includeClubPromos: z.boolean().default(false),
      includeCoupons: z.boolean().default(false),
    },
    wrap(async ({ chain, orderId, mode, includeClubPromos, includeCoupons }) => {
      const db = getDb();
      if (!getSyncStatus(db).length) return "No price data synced yet. Call grocery_sync_prices first.";
      let targetOrderId = orderId;
      if (!targetOrderId) {
        const list = await getOrdersForChain(chain, 5);
        const all = list.orders ?? [...(list.activeOrders ?? []), ...(list.closedOrders ?? [])];
        targetOrderId = all[0]?.orderId;
        if (!targetOrderId) return { chain, error: "No recent orders found on this account." };
      }
      const details = await getOrderDetailsForChain(chain, targetOrderId);
      const basketItems = (details.items ?? [])
        .filter((it) => it.barcode || it.name)
        .slice(0, 40)
        .map((it) => ({ query: it.barcode && /^\d{7,14}$/.test(it.barcode) ? it.barcode : it.name, quantity: Number(it.quantity) || 1 }));
      if (!basketItems.length) return { chain, orderId: targetOrderId, error: "Order has no recognizable items." };
      const comparison = compareBasket(db, basketItems, { mode, deliveryOnly: true, channel: "online", includeClubPromos, includeCoupons });
      return {
        ...promoNotes(getSyncStatus(db), comparison.chains.map((c) => c.chain)),
        sourceChain: chain,
        sourceOrderId: targetOrderId,
        sourceTotalPaid: details.totalPrice,
        itemCount: basketItems.length,
        comparison,
      };
    }),
  );

  // ---- Unified Shipping / Delivery Slots & Branches ----
  server.tool(
    "grocery_delivery_slots",
    "Check available home delivery time slots and fees for Shufersal Online, Rami Levy, Hazi Hinam, Tiv Taam, or Freshmarket. On Shufersal and Rami Levy, pass selectSlotCode (and optional orderId on Shufersal for an active order) to book/change your delivery window. Booking or changing a slot changes the account (and can change the fee of a placed order): confirm the exact slot with the user first." + WRITES_OFF_NOTE,
    {
      chain: z.enum(["shufersal", "rami_levy", "hazi_hinam", "tiv_taam", "freshmarket"]).describe("Supermarket chain"),
      city: z.string().optional().describe("Optional Hebrew city name for Tiv Taam / Freshmarket (e.g. 'תל אביב', 'חיפה')"),
      selectSlotCode: z.string().optional().describe("Optional slot code (from slots[].code) to book/change your delivery window (supported on Shufersal and Rami Levy)"),
      orderId: z.string().optional().describe("Optional active Shufersal orderId to change the delivery window of an already-placed order"),
    },
    wrap(({ chain, city, selectSlotCode, orderId }) => {
      if (selectSlotCode) {
        requireWrites();
        if (chain === "shufersal") return sh.selectShufersalDeliverySlot(selectSlotCode, { orderId });
        if (chain === "rami_levy") return rl.selectRamiLevyDeliverySlot(selectSlotCode);
        throw new Error(`Selecting/booking a delivery slot via MCP is currently supported on Shufersal and Rami Levy (not ${chain}).`);
      }
      if (chain === "shufersal") return sh.getShufersalDeliverySlots();
      if (chain === "rami_levy") return rl.getRamiLevyDeliverySlots();
      if (chain === "tiv_taam" || chain === "freshmarket") return sp.getSelfpointDeliverySlots(chain, { city });
      return hh.getHaziHinamDeliverySlots();
    }),
  );

  server.tool(
    "grocery_delivery_branches",
    "Check delivery branches & city coverage for Tiv Taam or Freshmarket (e.g. 'תל אביב', 'חיפה'). No login required.",
    {
      chain: z.enum(["tiv_taam", "freshmarket"]).describe("Supermarket chain"),
      city: z.string().default("").describe("City name in Hebrew (e.g. 'תל אביב')"),
    },
    wrap(({ chain, city }) => sp.findSelfpointBranches(chain, city)),
  );

  server.tool(
    "grocery_live_search",
    "Search a supermarket's live online catalog for real-time prices, stock status, product codes/IDs, and active sales.",
    {
      chain: z.enum(["rami_levy", "shufersal", "hazi_hinam", "victory", "tiv_taam", "freshmarket", "wolt_market"]).describe("Target online store"),
      query: z.string().min(1).describe("Product name, barcode, or Rami Levy numeric product ID"),
      store: z.string().optional().describe("Optional Rami Levy store ID override (defaults to your account's assigned store, RAMI_LEVY_STORE_ID, or '331') or Wolt Market venue slug (defaults to WOLT_MARKET_VENUE_SLUG)"),
      branchId: z.number().int().optional().describe("Optional Tiv Taam / Freshmarket branch ID"),
      limit: z.number().int().min(1).max(50).default(15),
    },
    wrap(async ({ chain, query, store, branchId, limit }) => {
      const search = () => {
        if (chain === "rami_levy") return rl.searchRamiLevyCatalog(query, { store, limit });
        if (chain === "shufersal") return sh.searchShufersalOnline(query, { limit });
        if (chain === "hazi_hinam") return hh.searchHaziHinamOnline(query, { limit });
        if (chain === "victory") return vic.searchVictoryOnline(query, { limit });
        if (chain === "wolt_market") return wolt.searchWoltMarket(query, { venueSlug: store, limit });
        return sp.searchSelfpointCatalog(chain, query, { branchId, limit });
      };
      const res = await search();
      return Array.isArray(res?.items) ? { ...res, items: filterByKind(query, res.items) } : res;
    }),
  );

  server.tool(
    "selfpoint_my_coupons",
    "View your personal coupons on Tiv Taam or Freshmarket (requires connected account).",
    { chain: z.enum(["tiv_taam", "freshmarket"]) },
    wrap(({ chain }) => sp.getSelfpointCoupons(chain)),
  );

  return server;
}

const isMain = Boolean(process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain && process.env.MCP_TRANSPORT === "http") {
  const staticToken = process.env.MCP_AUTH_TOKEN && process.env.MCP_AUTH_TOKEN.length >= 16 ? process.env.MCP_AUTH_TOKEN : null;
  const expectedStatic = staticToken ? Buffer.from(`Bearer ${staticToken}`) : null;
  const expectedPath = staticToken ? Buffer.from(`/mcp/${staticToken}`) : null;
  if (process.env.MCP_AUTH_TOKEN && !staticToken) console.error("MCP_AUTH_TOKEN is shorter than 16 characters and is ignored.");
  if (!process.env.PUBLIC_URL) console.error("PUBLIC_URL is not set: OAuth links are built from the request's Host / X-Forwarded-Host headers. Set it when the server is reachable by others.");
  const port = Number(process.env.PORT ?? 3000);
  const faviconPng = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "favicon.png"));
  const MAX_BODY = 1024 * 1024;

  const syncHourRaw = process.env.SYNC_HOUR_IL ?? "1";
  const syncHour = syncHourRaw === "off" || syncHourRaw === "false" ? -1 : Number(syncHourRaw);
  const runBgSync = () => {
    syncAll()
      .then((res) => console.error(`Background ${ALL_CHAINS.length}-chain sync:`, JSON.stringify(res.map((r) => ({ chain: r.chain, items: r.itemCount, promos: r.promoCount, promoError: r.promoError, error: r.error })))))
      .catch((e) => console.error("Background sync error:", e));
  };
  if (getSyncStatus(getDb()).length < ALL_CHAINS.length) setTimeout(runBgSync, 2000).unref();
  if (Number.isInteger(syncHour) && syncHour >= 0 && syncHour <= 23) {
    const ilFmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jerusalem",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hour12: false,
    });
    const getIlDayHour = () => {
      const parts = Object.fromEntries(ilFmt.formatToParts(new Date()).map((p) => [p.type, p.value]));
      return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24 };
    };
    let lastScheduledDay = getIlDayHour().hour >= syncHour ? getIlDayHour().day : "";
    console.error(`Daily auto-sync scheduled at ${String(syncHour).padStart(2, "0")}:00 Asia/Jerusalem`);
    setInterval(() => {
      const { day, hour } = getIlDayHour();
      if (hour === syncHour && lastScheduledDay !== day) {
        lastScheduledDay = day;
        runBgSync();
      }
    }, 60_000).unref();
  }

  http
    .createServer(async (req, res) => {
      const start = Date.now();
      res.on("finish", () => {
        const rawPath = (req.url || "/").split("?")[0];
        const safePath = rawPath.startsWith("/mcp/") ? "/mcp/[redacted]" : rawPath;
        console.error(`${req.method} ${safePath} -> ${res.statusCode} (${Date.now() - start}ms) ua=${req.headers["user-agent"] ?? "-"}`);
      });
      try {
        const url = new URL(req.url, "http://x");
        if (url.pathname === "/healthz") {
          res.writeHead(200, { "X-Build-Sha": BUILD_SHA, "X-Started-At": STARTED_AT });
          return void res.end("ok");
        }
        if (
          (req.method === "GET" || req.method === "HEAD") &&
          (url.pathname === "/favicon.ico" || url.pathname === "/favicon.png" || url.pathname === "/apple-touch-icon.png")
        ) {
          res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400", "Content-Length": faviconPng.length });
          return void res.end(req.method === "HEAD" ? undefined : faviconPng);
        }
        if (await oauth.handleOAuthRequest(req, res, url)) return;

        const givenPath = Buffer.from(url.pathname);
        const isStaticPath = Boolean(expectedPath && givenPath.length === expectedPath.length && crypto.timingSafeEqual(givenPath, expectedPath));
        if (!isStaticPath && url.pathname !== "/mcp") return void res.writeHead(404).end();

        const authHeader = req.headers.authorization ?? "";
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const oauthCtx = bearer ? oauth.lookupAccessToken(bearer, req) : null;
        const staticHeaderOk =
          expectedStatic &&
          Buffer.byteLength(authHeader) === expectedStatic.length &&
          crypto.timingSafeEqual(Buffer.from(authHeader), expectedStatic);

        if (!oauthCtx && !staticHeaderOk && !isStaticPath) {
          res.writeHead(401, {
            "WWW-Authenticate": oauth.wwwAuthenticateHeader(req),
            ...oauth.corsHeaders(),
            "Content-Type": "application/json",
          });
          return void res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "unauthorized" }));
        }

        // Attach CORS & build metadata headers to all authenticated /mcp responses
        for (const [k, v] of Object.entries(oauth.corsHeaders())) res.setHeader(k, v);
        res.setHeader("X-Build-Sha", BUILD_SHA);
        res.setHeader("X-Started-At", STARTED_AT);

        if (req.method === "HEAD" || req.method === "DELETE") {
          return void res.writeHead(200).end();
        }
        if (req.method !== "POST" && req.method !== "GET") {
          return void res.writeHead(405, { Allow: "GET, POST, DELETE, HEAD, OPTIONS" }).end();
        }

        // Normalize Accept header for non-SDK clients (e.g. Grok) that send Accept: application/json or */*
        if (req.method === "POST") {
          const acc = (req.headers.accept || "").toLowerCase();
          if (!acc.includes("application/json") || !acc.includes("text/event-stream")) {
            req.headers.accept = "application/json, text/event-stream";
          }
        }

        const body = req.method === "POST" ? await oauth.readJson(req, MAX_BODY) : undefined;
        const runMcp = async () => {
          const server = createServer();
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          res.on("close", () => { transport.close(); server.close(); });
          await server.connect(transport);
          await transport.handleRequest(req, res, body);
        };
        await runWithUserSession(oauthCtx ?? oauth.staticSession(req), runMcp);
      } catch (e) {
        if (e?.status && !res.headersSent) {
          return void res.writeHead(e.status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: e.message }));
        }
        console.error(e);
        if (!res.headersSent) res.writeHead(500).end("error");
      }
    })
    .listen(port, () => console.error(`il-grocery-mcp (streamable http + oauth 2.1) on :${port}`));
} else if (isMain) {
  await createServer().connect(new StdioServerTransport());
}
