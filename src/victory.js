const BASE = "https://www.victoryonline.co.il";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const TIMEOUT_MS = 15_000;

export const VICTORY_CHECKOUT_URL = "https://www.victoryonline.co.il/checkout";

/**
 * Parse live product cards embedded in Victory Online's Next.js RSC search payload.
 * Exported for unit testing.
 */
export function parseVictorySearchHtml(html, limit = 15) {
  const items = [];
  const seen = new Set();
  // Next.js RSC stream escapes quotes as \" inside self.__next_f.push([...])
  const unescaped = html.replace(/\\"/g, '"');
  const re = /"id":"(\d+)","name":"([^"]+)"[\s\S]{0,1500}?"price":([\d.]+),"weightText":"([^"]*)","sales":(\[[^\]]*\]),"containsAlcohol":(?:true|false),"sku":"([^"]+)","brand":"([^"]*)","pricePerUnit":"([^"]*)","inStock":(true|false)/g;
  for (const m of unescaped.matchAll(re)) {
    const [, id, name, priceStr, weightText, salesJson, sku, brand, pricePerUnit, inStockStr] = m;
    if (seen.has(sku || id)) continue;
    seen.add(sku || id);
    let sales = [];
    try {
      sales = JSON.parse(salesJson).map((s) => ({
        name: s.name ?? "",
        description: s.description ?? "",
        expiresAt: s.expiresAt ?? null,
      }));
    } catch {
      // ignore malformed sales snippet
    }
    items.push({
      id,
      barcode: sku,
      name,
      brand,
      weightText,
      price: Number(priceStr) || null,
      unitPrice: pricePerUnit || null,
      inStock: inStockStr === "true",
      stockSource: "live_api",
      rawStockStatus: inStockStr,
      ...(sales.length ? { sales } : {}),
      url: `${BASE}/product/${id}`,
    });
    if (items.length >= limit) break;
  }
  return items;
}

/** Search Victory Online's live catalog & real-time stock (no login required). */
export async function searchVictoryOnline(query, { limit = 15 } = {}) {
  const url = `${BASE}/search?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { "User-Agent": UA, accept: "text/html,application/xhtml+xml" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Victory Online search HTTP ${res.status}`);
  const html = await res.text();
  const items = parseVictorySearchHtml(html, limit);
  return { chain: "victory", total: items.length, items, storeUrl: BASE };
}
