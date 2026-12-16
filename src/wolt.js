const UA = "Mozilla/5.0 (il-grocery-mcp)";
const TIMEOUT_MS = 15_000;

export const WOLT_MARKET_BASE_URL = "https://wolt.com/he/isr/tel-aviv/venue";

const round2 = (n) => Math.round(n * 100) / 100;

export function normalizeWoltBarcode(gtin) {
  const s = String(gtin ?? "").trim();
  if (!s) return "";
  // Wolt returns GTIN-14 with a leading "0" for standard EAN-13 barcodes
  return s.length === 14 && s.startsWith("0") ? s.slice(1) : s;
}

export function parseWoltItem(it) {
  const balance = typeof it?.purchasable_balance === "number" ? it.purchasable_balance : null;
  const disabled = Boolean(it?.disabled_info);
  let inStock = "unknown";
  if (disabled || balance === 0) inStock = false;
  else if (!disabled && (balance === null || balance > 0)) inStock = true;
  const price = typeof it?.price === "number" ? round2(it.price / 100) : null;
  const originalPrice = typeof it?.original_price === "number" ? round2(it.original_price / 100) : null;
  return {
    id: String(it?.id ?? ""),
    barcode: normalizeWoltBarcode(it?.barcode_gtin ?? it?.gtin),
    name: String(it?.name ?? "").trim(),
    price,
    ...(originalPrice && originalPrice > (price ?? 0) ? { originalPrice } : {}),
    unitInfo: it?.unit_info ?? null,
    inStock,
    stockSource: "live_api",
    rawStockStatus: { purchasableBalance: balance, disabled },
  };
}

export async function searchWoltMarket(query, { venueSlug, limit = 15 } = {}) {
  const slug = String(venueSlug || process.env.WOLT_MARKET_VENUE_SLUG || "").trim();
  if (!slug) throw new Error("No Wolt Market venue: pass `store` with the venue slug from its wolt.com URL, or set WOLT_MARKET_VENUE_SLUG on the server.");
  const url = `https://consumer-api.wolt.com/consumer-api/consumer-assortment/v1/venues/slug/${encodeURIComponent(slug)}/assortment/items/search?language=he`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ q: String(query ?? "").trim() }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Wolt Market search HTTP ${res.status}`);
  const json = await res.json();
  const raw = Array.isArray(json?.items) ? json.items : [];
  const items = raw.slice(0, limit).map(parseWoltItem);
  return {
    chain: "wolt_market",
    venueSlug: slug,
    venueUrl: `${WOLT_MARKET_BASE_URL}/${slug}`,
    total: raw.length,
    items,
  };
}
