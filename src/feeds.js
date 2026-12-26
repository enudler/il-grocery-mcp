import zlib from "node:zlib";
import { getDb, upsertChainPrices, isPromoExpired, isDummyPromoSku } from "./db.js";
import { recordStapleHistoryShared } from "./history.js";

const FETCH_TIMEOUT_MS = 30_000;
const UA = "Mozilla/5.0 (il-grocery-mcp)";

/**
 * All supported Israeli supermarket chains under the Food Price Transparency Law.
 * CerberusFTP chains share url.publishedprices.co.il with chain-specific usernames.
 */
export const CERBERUS_CHAINS = {
  rami_levy: { user: "RamiLevi", chainCode: "7290058140886", defaultStore: "001", onlineStores: ["039", "331"] },
  tiv_taam: { user: "TivTaam", chainCode: "7290873255550", defaultStore: "002", onlineStores: ["502", "503", "512"] },
  ampm: { user: "doralon", chainCode: "7290492000005", defaultStore: "401", onlineStores: ["668"] },
  keshet: { user: "Keshet", chainCode: "7290785400000", defaultStore: "001", onlineStores: ["120", "116"] },
};

export const ALL_CHAINS = [
  "rami_levy",
  "shufersal",
  "carrefour",
  "tiv_taam",
  "ampm",
  "hazi_hinam",
  "keshet",
  "wolt_market",
];

const CARREFOUR_ONLINE_STORES = ["471", "472", "473"];

/** Known Eilat / VAT-free branch IDs per chain (normalized to 3-digit strings). */
export const KNOWN_EILAT_STORES = {
  shufersal: new Set(["065", "169", "195", "225", "345"]),
  rami_levy: new Set(["025", "057"]),
  tiv_taam: new Set(["028"]),
};

const ONLINE_STORE_NAME_RE = /אונליין|אינטרנט|ישיר|משלוחים|איקומרס|ליקוט|ממ"?ר|online|ecommerce/i;

export function normalizeStoreId(id) {
  const s = String(id ?? "").trim();
  if (!s) return "";
  return /^\d+$/.test(s) ? s.padStart(3, "0") : s;
}

/**
 * Extract the actual StoreId from a PriceFull/PromoFull filename.
 * Handles both 3-segment (Chain-SubChain-Store-Date...) and 2-segment (Chain-Store-DateTime...) formats.
 */
export function extractStoreIdFromFileName(fileName) {
  const base = String(fileName || "").split("/").pop() || "";
  const threeSeg = base.match(/(?:PriceFull|PromoFull|StoresFull)\d+-\d{1,3}-(\d{1,4})-\d{8}/i);
  if (threeSeg) return normalizeStoreId(threeSeg[1]);
  const twoSeg = base.match(/(?:PriceFull|PromoFull|StoresFull)\d+-(\d{1,4})-\d{8,14}/i);
  if (twoSeg) return normalizeStoreId(twoSeg[1]);
  return null;
}

/** Extract SubChainId from a 3-segment filename (Chain-SubChain-Store-Date...). */
export function extractSubChainIdFromFileName(fileName) {
  const base = String(fileName || "").split("/").pop() || "";
  const threeSeg = base.match(/(?:PriceFull|PromoFull|StoresFull)\d+-(\d{1,3})-\d{1,4}-\d{8}/i);
  return threeSeg ? normalizeStoreId(threeSeg[1]) : null;
}

/** Extract <StoreId> from the XML header (before <Items> or <Promotions>). */
export function extractStoreIdFromXml(xml) {
  const head = String(xml || "").slice(0, 2000);
  const m = head.match(/<StoreId>\s*(\d+)\s*<\/StoreId>/i);
  return m ? normalizeStoreId(m[1]) : null;
}

/** Extract <SubChainId> from the XML header. */
export function extractSubChainIdFromXml(xml) {
  const head = String(xml || "").slice(0, 2000);
  const m = head.match(/<SubChainId>\s*(\d+)\s*<\/SubChainId>/i);
  return m ? normalizeStoreId(m[1]) : null;
}

/**
 * Parse StoresFull XML into a rich catalog:
 * - stores: Map<storeId, { storeId, subChainId, storeName, city, address, storeType, isOnline, isEilat }>
 * - eilatStores: Set<storeId>
 * - onlineStores: string[] (normalized StoreIds of StoreType=2 or online-named stores, excluding Eilat)
 */
export function parseStoresCatalog(xml) {
  const stores = new Map();
  const eilatStores = new Set();
  const onlineStores = [];
  for (const m of String(xml || "").matchAll(/<(?:Store|Branch)>([\s\S]*?)<\/(?:Store|Branch)>/gi)) {
    const b = m[1];
    const rawSid = tagVal(b, "StoreId") || tagVal(b, "StoreID");
    if (!rawSid) continue;
    const storeId = normalizeStoreId(rawSid);
    const subChainId = normalizeStoreId(tagVal(b, "SubChainId") || tagVal(b, "SubChainID"));
    const storeName = tagVal(b, "StoreName") || tagVal(b, "StoreNm");
    const city = tagVal(b, "City");
    const address = tagVal(b, "Address");
    const storeType = tagVal(b, "StoreType");
    const isEilat = /אילת|eilat/i.test([city, storeName, address].join(" "));
    const isOnline = !isEilat && (storeType === "2" || ONLINE_STORE_NAME_RE.test(storeName));
    if (isEilat) eilatStores.add(storeId);
    if (isOnline) onlineStores.push(storeId);
    stores.set(storeId, { storeId, subChainId, storeName, city, address, storeType, isOnline, isEilat });
  }
  return { stores, eilatStores, onlineStores };
}

/** Parse StoresFull XML and return a Set of normalized StoreIds located in Eilat (VAT-free). */
export function parseStoresXml(xml) {
  return parseStoresCatalog(xml).eilatStores;
}

/**
 * Pick the best feed file for a chain:
 * - Matches exact StoreId (never SubChainId!)
 * - Excludes Eilat / VAT-free branches (from StoresFull + KNOWN_EILAT_STORES)
 * - Prefers dedicated online stores when onlineStoreIds are provided
 * - Falls back to the lowest non-Eilat store ID rather than the lexicographically highest filename.
 */
export function pickStoreFile(
  files,
  preferredStoreId,
  { chain, eilatStores = new Set(), onlineStoreIds = [], getName = (f) => f, withMeta = false } = {},
) {
  const list = (files ?? []).filter((f) => Boolean(getName(f)));
  if (!list.length) return withMeta ? { item: null, isOnlineFeed: false } : null;
  const knownEilat = KNOWN_EILAT_STORES[chain] ?? new Set();
  const isEilat = (sid) => Boolean(sid) && (eilatStores.has(sid) || knownEilat.has(sid));
  const onlineSet = new Set(onlineStoreIds.map(normalizeStoreId).filter(Boolean));
  const preferredList = (Array.isArray(preferredStoreId) ? preferredStoreId : [preferredStoreId])
    .map(normalizeStoreId)
    .filter(Boolean);

  const annotated = list.map((f) => ({
    item: f,
    name: String(getName(f)),
    storeId: extractStoreIdFromFileName(getName(f)),
  }));

  const ret = (entry, isOnlineFeed) => (withMeta ? { item: entry.item, isOnlineFeed } : entry.item);

  // 1. Try explicit preferred store IDs in priority order (never Eilat)
  for (const pref of preferredList) {
    if (isEilat(pref)) continue;
    const exact = annotated.filter((x) => x.storeId === pref);
    if (exact.length) {
      const picked = exact.sort((a, b) => a.name.localeCompare(b.name)).pop();
      return ret(picked, onlineSet.has(pref));
    }
  }

  // 2. Try any known online store IDs (StoreType=2 / online-named)
  for (const osid of onlineSet) {
    if (isEilat(osid)) continue;
    const exact = annotated.filter((x) => x.storeId === osid);
    if (exact.length) {
      const picked = exact.sort((a, b) => a.name.localeCompare(b.name)).pop();
      return ret(picked, true);
    }
  }

  // 3. Filter out Eilat stores, then pick the latest file from the lowest non-Eilat store ID
  const nonEilat = annotated.filter((x) => !isEilat(x.storeId));
  const pool = nonEilat.length ? nonEilat : annotated;
  const withSid = pool.filter((x) => x.storeId);
  if (withSid.length) {
    withSid.sort((a, b) => Number(a.storeId) - Number(b.storeId) || b.name.localeCompare(a.name));
    return ret(withSid[0], onlineSet.has(withSid[0].storeId));
  }
  const picked = pool.sort((a, b) => a.name.localeCompare(b.name)).pop();
  return ret(picked, false);
}

/** Extract the first file entry from a ZIP buffer (handles data-descriptor ZIPs via Central Directory). */
function unzipFirstEntry(buf) {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  let method, compSize, localOff;
  if (eocd >= 0) {
    const cdOff = buf.readUInt32LE(eocd + 16);
    if (cdOff + 46 <= buf.length && buf.readUInt32LE(cdOff) === 0x02014b50) {
      method = buf.readUInt16LE(cdOff + 10);
      compSize = buf.readUInt32LE(cdOff + 20);
      localOff = buf.readUInt32LE(cdOff + 42);
    }
  }
  if (localOff === undefined) {
    localOff = 0;
    method = buf.readUInt16LE(8);
    compSize = buf.readUInt32LE(18);
  }
  const nameLen = buf.readUInt16LE(localOff + 26);
  const extraLen = buf.readUInt16LE(localOff + 28);
  const dataStart = localOff + 30 + nameLen + extraLen;
  const slice = compSize > 0 ? buf.subarray(dataStart, dataStart + compSize) : buf.subarray(dataStart);
  if (method === 0) return slice;
  if (method === 8) return zlib.inflateRawSync(slice, { maxOutputLength: MAX_XML_BYTES });
  throw new Error(`Unsupported ZIP compression method ${method}`);
}

// ponytail: generous unmeasured cap; it only stops a tiny archive from inflating to gigabytes. Raise it if a real feed hits it.
const MAX_XML_BYTES = 256 * 1024 * 1024;

export function decodeXmlBuffer(buf) {
  let raw = buf;
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    raw = zlib.gunzipSync(buf, { maxOutputLength: MAX_XML_BYTES });
  } else if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    raw = unzipFirstEntry(buf);
  }
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) return raw.subarray(2).toString("utf16le");
  return raw.toString("utf8");
}

function unescapeXml(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

const tagVal = (block, tag) => {
  const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? unescapeXml(m[1]) : "";
};

/** Parse standard Israeli PriceFull XML into normalized item objects. */
export function parsePriceXml(xml) {
  const items = [];
  const re = /<Item>([\s\S]*?)<\/Item>/gi;
  for (const m of xml.matchAll(re)) {
    const b = m[1];
    const barcode = tagVal(b, "ItemCode");
    const name = tagVal(b, "ItemName") || tagVal(b, "ItemNm");
    const price = parseFloat(tagVal(b, "ItemPrice"));
    if (!barcode || !name || !(price > 0) || isDummyPromoSku({ barcode, name, price })) continue;
    const unitQty = tagVal(b, "UnitQty");
    const unitMeasure = tagVal(b, "UnitOfMeasure");
    const quantity = parseFloat(tagVal(b, "Quantity")) || 0;
    const rawWeighted = tagVal(b, "bIsWeighted") || tagVal(b, "IsWeighted");
    const isWeighted =
      rawWeighted === "1" ||
      /^true$/i.test(rawWeighted) ||
      (!rawWeighted && /^\d{1,6}$/.test(barcode) && /ק"?ג|קילוגרם/i.test(unitQty || unitMeasure) && (quantity === 0 || quantity === 1))
        ? 1
        : 0;
    items.push({
      barcode,
      name,
      manufacturer: tagVal(b, "ManufacturerName"),
      unitQty,
      quantity,
      unitMeasure,
      price,
      unitPrice: parseFloat(tagVal(b, "UnitOfMeasurePrice")) || 0,
      isWeighted,
      updatedAt: tagVal(b, "PriceUpdateDate"),
    });
  }
  return items;
}

const pad2 = (n) => String(n).padStart(2, "0");
const parseHour = (raw) => {
  const m = String(raw).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/);
  return m && m[1] < 24 && m[2] < 60 ? `${pad2(m[1])}:${m[2]}:${m[3] ?? "00"}` : "";
};

/** `YYYY-MM-DD` and the time, if any, from an ISO or DD/MM/YYYY date; null when unrecognised. */
function parseDateTime(raw) {
  const s = String(raw).trim();
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?/);
  if (iso) return { date: iso[1], time: iso[2] ? parseHour(iso[2]) : "" };
  const dmy = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return dmy ? { date: `${dmy[3]}-${dmy[2]}-${dmy[1]}`, time: "" } : null;
}

/** The `YYYY-MM-DD` after this one; "" when the date does not exist. */
function nextDay(date) {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Feed days are 1 (Sunday) to 7 (Saturday); stored as 0-6. Null when unrecognised. */
function parseDays(raw) {
  if (!raw) return "";
  if (!/^[1-7](?:[\s,;|]*[1-7])*$/.test(raw)) return null;
  return [...new Set(raw.match(/[1-7]/g).map((d) => d - 1))].sort().join("");
}

const limitValue = (raw) => {
  const n = Number(raw);
  return n > 0 && Number.isFinite(n) ? n : 0;
};

// Text forms of a minimum purchase. The number must be complete and must not be a size or a percentage.
const AMOUNT = `₪?\\s*(\\d+(?:\\.\\d+)?)(?!\\.?\\d)(?!\\s*(?:גר|ג'|מל|מ"ל|ל'|ליטר|ק"ג|קג|קילו|יח|%))`;
const MIN_PURCHASE_TEXT_RES = [
  `מעל\\s*${AMOUNT}`,
  `(?<![א-ת])מות[-\\s]\\s*${AMOUNT}`,
  `בקניי?ה\\s+מ[-\\s]?\\s*${AMOUNT}`,
  `(?<!\\S)מ[-\\s]?\\s*${AMOUNT}\\s*(?:ש(?:["״'׳]{0,2}ח)?|₪)(?![א-ת])`,
].map((source) => new RegExp(source, "g"));
const MIN_PURCHASE_TEXT_FLOOR = 30;

function minPurchaseFromText(description) {
  for (const re of MIN_PURCHASE_TEXT_RES) {
    for (const m of description.matchAll(re)) {
      const amount = parseFloat(m[1]);
      if (amount >= MIN_PURCHASE_TEXT_FLOOR) return amount;
    }
  }
  return 0;
}

/** Parse standard Israeli PromoFull XML (supports both <PromotionItem> and <Item>). */
export function parsePromoXml(xml, now = new Date()) {
  const promos = [];
  const promoRe = /<Promotion>([\s\S]*?)<\/Promotion>/gi;
  const warned = new Set();
  const warnOnce = (field, raw) => {
    if (warned.has(field)) return;
    warned.add(field);
    console.error(`Unrecognised promotion ${field} "${raw}": the restriction is not applied`);
  };
  for (const m of xml.matchAll(promoRe)) {
    const block = m[1];
    const headerBlock = block
      .replace(/<PromotionItems>[\s\S]*?<\/PromotionItems>/gi, "")
      .replace(/<Items>[\s\S]*?<\/Items>/gi, "");
    const promoId = tagVal(headerBlock, "PromotionID") || tagVal(headerBlock, "PromotionId");
    const description = tagVal(headerBlock, "PromotionDescription");
    let endDate = tagVal(headerBlock, "PromotionEndDateTime") || tagVal(headerBlock, "PromotionEndDate");
    const startRaw = tagVal(headerBlock, "PromotionStartDateTime") || tagVal(headerBlock, "PromotionStartDate");
    const startHour = parseHour(tagVal(headerBlock, "PromotionStartHour"));
    const endHour = parseHour(tagVal(headerBlock, "PromotionEndHour"));
    const start = parseDateTime(startRaw);
    if (startRaw && !start) warnOnce("start date", startRaw);
    const startAt = start ? `${start.date}T${startHour || start.time || "00:00:00"}` : "";
    const rawDays = tagVal(headerBlock, "PromotionDays");
    const days = parseDays(rawDays);
    if (days === null) warnOnce("days", rawDays);
    const end = parseDateTime(endDate);
    if (end && !end.time && endHour) {
      // A weekday window that crosses midnight stays open into the day after the end date.
      const crossesMidnight = days && startHour && startHour > endHour;
      endDate = `${(crossesMidnight && nextDay(end.date)) || end.date}T${endHour}`;
    }
    // With weekdays, the hours are a window repeated on each of them (see test/fixtures/promos/README.md).
    const dayHours = days && (startHour || endHour) ? `${startHour || "00:00:00"}-${endHour || "23:59:59"}` : "";
    if (isPromoExpired(endDate, now)) continue;
    if (/משלוח\s*חינם|דמי\s*משלוח|הנח(?:ה|ת)\s*ב?משלוח/.test(description)) continue;
    const isCoupon = tagVal(headerBlock, "AdditionalIsCoupon") === "1" || /קופון/.test(description) ? 1 : 0;

    const clubIds = [...headerBlock.matchAll(/<ClubID>([\s\S]*?)<\/ClubID>/gi)].map((x) => unescapeXml(x[1]).trim());
    const clubOnly = clubIds.length > 0 && !clubIds.some((c) => c === "" || c === "0" || /^0\s*-/.test(c)) ? 1 : 0;
    let minPurchaseAmt =
      parseFloat(
        tagVal(headerBlock, "MinimumOrderAmount") ||
          tagVal(headerBlock, "MinOrderAmount") ||
          tagVal(headerBlock, "MinPurchaseAmnt") ||
          tagVal(headerBlock, "MinPurchaseAmt") ||
          tagVal(headerBlock, "MinimumOrderAmnt"),
      ) || 0;
    if (!(minPurchaseAmt > 0)) minPurchaseAmt = minPurchaseFromText(description);
    // A group's own minimum purchase applies to its items only, and comes before the promotion's.
    const groups = [...block.matchAll(/<Group>([\s\S]*?)<\/Group>/gi)].map((g) => ({
      start: g.index,
      end: g.index + g[0].length,
      minPurchaseAmt: parseFloat(tagVal(g[1], "MinPurchaseAmount")) || 0,
    }));

    const pMinQty = parseFloat(tagVal(headerBlock, "MinQty") || tagVal(headerBlock, "MinNoOfItemOffered") || tagVal(headerBlock, "MinNoOfItemOfered")) || 1;
    const pDiscPrice = parseFloat(tagVal(headerBlock, "DiscountedPrice")) || 0;
    const pDiscMida = parseFloat(tagVal(headerBlock, "DiscountedPricePerMida")) || 0;
    const pDiscRate = parseFloat(tagVal(headerBlock, "DiscountRate")) || 0;

    const itemMatches = [...block.matchAll(/<(?:PromotionItem|Item)>([\s\S]*?)<\/(?:PromotionItem|Item)>/gi)];
    for (const im of itemMatches) {
      const ib = im[1];
      const barcode = tagVal(ib, "ItemCode");
      if (!barcode) continue;
      const groupMin = groups.find((g) => im.index > g.start && im.index < g.end)?.minPurchaseAmt ?? 0;
      let minQty = parseFloat(tagVal(ib, "MinQty") || tagVal(ib, "MinNoOfItemOffered") || tagVal(ib, "MinNoOfItemOfered")) || pMinQty;
      if (minQty < 2 && /(?:ה?שני|ה-?2)\s*(?:ב-?\s*\d|מתנה|חינם)/.test(description)) minQty = 2;
      const discountedPrice = parseFloat(tagVal(ib, "DiscountedPrice")) || pDiscPrice;
      const discountedPricePerMida = parseFloat(tagVal(ib, "DiscountedPricePerMida")) || pDiscMida;
      let discountRate = parseFloat(tagVal(ib, "DiscountRate")) || pDiscRate;
      if (discountRate > 100 && discountRate <= 10000) discountRate /= 100;
      // The files put RewardType on each item; the header is the fallback.
      const rewardType = parseInt(tagVal(ib, "RewardType") || tagVal(headerBlock, "RewardType"), 10) || 0;
      const isGiftOrComp = /פיצוי|במתנה|קופון\s+מתנה/.test(description) && !/1\s*\+\s*1|אחד\s*\+\s*אחד|השני|ה-?2/.test(description);
      const isOnePlusOne = !isGiftOrComp && minQty === 2 && /1\s*\+\s*1|אחד\s*\+\s*אחד|מתנה|חינם/.test(description);
      if (!(discountedPrice > 0) && !(discountedPricePerMida > 0) && !(discountRate > 0 && discountRate <= 100) && !isOnePlusOne) continue;
      promos.push({
        promoId,
        barcode,
        description,
        minQty,
        discountedPrice,
        discountedPricePerMida,
        discountRate,
        rewardType,
        clubOnly,
        isCoupon,
        minPurchaseAmt: groupMin > 0 ? groupMin : minPurchaseAmt,
        endDate,
        startAt,
        days: days ?? "",
        dayHours,
        maxQty: limitValue(tagVal(ib, "MaxQty") || tagVal(headerBlock, "MaxQty")),
        redemptionLimit: limitValue(tagVal(ib, "RedemptionLimit") || tagVal(headerBlock, "RedemptionLimit")),
      });
    }
  }
  return promos;
}

async function fetchChecked(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { "User-Agent": UA, ...(opts.headers ?? {}) },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res;
}

/** A complete <Promotions> container whose content, if any, is <Promotion> elements. */
function isReadablePromoXml(xml) {
  const body = xml.match(/<Promotions(?:\s[^>]*)?>([\s\S]*)<\/Promotions>/i)?.[1];
  if (body === undefined) return /<Promotions(?:\s[^>]*)?\/>/i.test(xml);
  return /<Promotion>[\s\S]*<\/Promotion>/i.test(body) || !body.replace(/<!--[\s\S]*?-->/g, "").trim();
}

/**
 * The promotions half of a sync. `load` returns `{ fileName, buf }`, or null when no file is listed.
 * It never throws: a promotions error must not fail the price sync.
 */
async function loadPromos(priceStoreId, load) {
  try {
    const file = await load();
    if (!file) throw new Error("No PromoFull file listed");
    if (!file.buf.length) throw new Error("Empty PromoFull download");
    const xml = decodeXmlBuffer(file.buf);
    if (!isReadablePromoXml(xml)) throw new Error("Unreadable PromoFull file");
    const storeId = extractStoreIdFromFileName(file.fileName) || extractStoreIdFromXml(xml) || priceStoreId;
    return { status: "ok", promos: parsePromoXml(xml), storeId };
  } catch (e) {
    return { status: "failed", error: String(e?.message ?? e) };
  }
}

const downloadBuffer = async (url) => Buffer.from(await (await fetchChecked(url)).arrayBuffer());

const emptyCatalog = () => ({ stores: new Map(), eilatStores: new Set(), onlineStores: [] });

function buildPriceData({ chain, fileName, xml, fallbackStoreId, catalog = null, isOnlineFeed = false, defaultOnlineName = "", items = null }) {
  const storeId = extractStoreIdFromFileName(fileName) || extractStoreIdFromXml(xml) || normalizeStoreId(fallbackStoreId);
  const subChainId = extractSubChainIdFromFileName(fileName) || extractSubChainIdFromXml(xml) || "";
  const storeMeta = catalog?.stores?.get(storeId);
  const isOnline = isOnlineFeed || Boolean(storeMeta?.isOnline);
  const priceSource = isOnline ? "online_xml" : "in_store_fallback";
  return {
    chain,
    storeId,
    subChainId,
    storeName: storeMeta?.storeName || (isOnline && defaultOnlineName ? defaultOnlineName : `סניף ${storeId}`),
    channel: isOnline ? "online" : "in_store",
    priceSource,
    fileName,
    items: items ?? parsePriceXml(xml),
  };
}

/** Shufersal (default store 413 = Shufersal Online) */
export async function fetchShufersal(storeId = "413") {
  const listUrl = `https://prices.shufersal.co.il/FileObject/UpdateCategory?catID=2&storeId=${encodeURIComponent(storeId)}`;
  const html = await (await fetchChecked(listUrl)).text();
  const match = html.match(/https:\/\/[^"'\s<>]+PriceFull[^"'\s<>]+/i);
  if (!match) throw new Error(`No PriceFull file found for Shufersal store ${storeId}`);
  const fileUrl = match[0].replace(/&amp;/g, "&");
  const fileName = new URL(fileUrl).pathname.split("/").pop();
  const xml = decodeXmlBuffer(Buffer.from(await (await fetchChecked(fileUrl)).arrayBuffer()));
  const sid = extractStoreIdFromFileName(fileName) || extractStoreIdFromXml(xml) || normalizeStoreId(storeId);
  return buildPriceData({ chain: "shufersal", fileName, xml, fallbackStoreId: storeId, isOnlineFeed: sid === "413", defaultOnlineName: "שופרסל אונליין" });
}

export async function fetchShufersalPromos(storeId = "413") {
  return loadPromos(normalizeStoreId(storeId), async () => {
    const listUrl = `https://prices.shufersal.co.il/FileObject/UpdateCategory?catID=4&storeId=${encodeURIComponent(storeId)}`;
    const html = await (await fetchChecked(listUrl)).text();
    const match = html.match(/https:\/\/[^"'\s<>]+PromoFull[^"'\s<>]+/i);
    if (!match) return null;
    const fileUrl = match[0].replace(/&amp;/g, "&");
    return { fileName: new URL(fileUrl).pathname.split("/").pop(), buf: await downloadBuffer(fileUrl) };
  });
}

/** Carrefour Israel (default store 002) */
async function getCarrefourPortal() {
  const html = await (await fetchChecked("https://prices.carrefour.co.il/")).text();
  const datePath = html.match(/const\s+path\s*=\s*['"](\d{8})['"]/)?.[1];
  if (!datePath) throw new Error("Could not find date path on prices.carrefour.co.il");
  return { html, datePath };
}

export async function fetchCarrefour(storeId) {
  const { html, datePath } = await getCarrefourPortal();
  let catalog = emptyCatalog();
  const storesMatch = html.match(/Stores\d+[^"'\s<>]+\.(?:xml|gz)/i)?.[0];
  if (storesMatch) {
    try {
      const sBuf = Buffer.from(await (await fetchChecked(`https://prices.carrefour.co.il/${datePath}/${storesMatch}`)).arrayBuffer());
      catalog = parseStoresCatalog(decodeXmlBuffer(sBuf));
    } catch {
      // best effort
    }
  }
  const onlineIds = [...new Set([...CARREFOUR_ONLINE_STORES, ...catalog.onlineStores])];
  const preferred = storeId ? [storeId] : onlineIds;
  const all = [...html.matchAll(/PriceFull\d+-\d+-\d+-\d+-\d+\.gz/g)].map((m) => m[0]);
  const { item: fileName, isOnlineFeed } = pickStoreFile(all, preferred, {
    chain: "carrefour",
    eilatStores: catalog.eilatStores,
    onlineStoreIds: onlineIds,
    withMeta: true,
  });
  if (!fileName) throw new Error(`No PriceFull file found for Carrefour store ${storeId ?? "online"}`);
  const xml = decodeXmlBuffer(Buffer.from(await (await fetchChecked(`https://prices.carrefour.co.il/${datePath}/${fileName}`)).arrayBuffer()));
  return buildPriceData({ chain: "carrefour", fileName, xml, fallbackStoreId: storeId ?? "471", catalog, isOnlineFeed, defaultOnlineName: "קרפור אונליין" });
}

export async function fetchCarrefourPromos(storeId) {
  return loadPromos(normalizeStoreId(storeId), async () => {
    const { html, datePath } = await getCarrefourPortal();
    const all = [...html.matchAll(/PromoFull\d+-\d+-\d+-\d+-\d+\.gz/g)].map((m) => m[0]);
    const fileName = pickStoreFile(all, storeId ? [storeId] : CARREFOUR_ONLINE_STORES, { chain: "carrefour", onlineStoreIds: CARREFOUR_ONLINE_STORES });
    if (!fileName) return null;
    return { fileName, buf: await downloadBuffer(`https://prices.carrefour.co.il/${datePath}/${fileName}`) };
  });
}

/** Generic CerberusFTP fetcher for publishedprices.co.il chains */
async function fetchCerberusChain(chain, storeId) {
  const cfg = CERBERUS_CHAINS[chain];
  if (!cfg) throw new Error(`Unknown Cerberus chain: ${chain}`);
  const sid = storeId ?? cfg.defaultStore;
  const padded = String(sid).padStart(3, "0");

  const jar = new Map();
  const absorb = (res) => {
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const [kv] = sc.split(";");
      const i = kv.indexOf("=");
      if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
    }
  };
  const cookieHdr = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");

  const r1 = await fetch("https://url.publishedprices.co.il/login", { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  absorb(r1);
  const csrf1 = (await r1.text()).match(/name="csrftoken"\s+content="([^"]+)"/)?.[1];
  if (!csrf1) throw new Error("Could not read CSRF token from publishedprices.co.il");

  const r2 = await fetch("https://url.publishedprices.co.il/login/user", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieHdr() },
    body: new URLSearchParams({ csrftoken: csrf1, username: cfg.user, password: "", Submit: "Sign in" }).toString(),
  });
  absorb(r2);

  const r2b = await fetch("https://url.publishedprices.co.il/file", { headers: { "User-Agent": UA, Cookie: cookieHdr() }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  absorb(r2b);
  const csrf2 = (await r2b.text()).match(/name="csrftoken"\s+content="([^"]+)"/)?.[1] || csrf1;

  const listFiles = async (search, prefixRegex) => {
    const r = await fetch("https://url.publishedprices.co.il/file/json/dir", {
      method: "POST",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieHdr() },
      body: new URLSearchParams({ cd: "/", csrftoken: csrf2, sSearch: search, iDisplayLength: "200" }).toString(),
    });
    if (!r.ok) throw new Error(`Cerberus dir HTTP ${r.status}`);
    const j = await r.json();
    return (j.aaData ?? []).map((x) => x.name).filter((n) => prefixRegex.test(n));
  };

  const downloadFile = async (fileName) => {
    const res = await fetch(`https://url.publishedprices.co.il/file/d/${encodeURIComponent(fileName)}`, {
      headers: { "User-Agent": UA, Cookie: cookieHdr() },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Failed downloading ${fileName}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };

  // Fetch StoresFull XML to identify dedicated online stores (StoreType=2), Eilat stores, and store names
  let catalog = emptyCatalog();
  try {
    const storeFiles = (await listFiles("Stores", /^Stores.*\.(?:xml|gz)$/i)).sort();
    const latestStores = storeFiles.pop();
    if (latestStores) {
      catalog = parseStoresCatalog(decodeXmlBuffer(await downloadFile(latestStores)));
    }
  } catch {
    // fall back to static overrides
  }

  const onlineCandidates = [...new Set([...(cfg.onlineStores ?? []), ...catalog.onlineStores])];
  const preferredOrder = storeId
    ? [normalizeStoreId(storeId)]
    : [...onlineCandidates, normalizeStoreId(cfg.defaultStore)].filter(Boolean);

  let priceFile = null;
  let isOnlineFeed = false;
  let priceXml = "";
  let items = [];
  for (const targetSid of [...preferredOrder, ""]) {
    let priceFiles = [];
    if (targetSid) {
      priceFiles = await listFiles(`PriceFull${cfg.chainCode}-${targetSid}`, /^PriceFull.*\.gz$/i);
      if (!priceFiles.length) priceFiles = await listFiles(`-${targetSid}-`, /^PriceFull.*\.gz$/i);
    } else {
      priceFiles = await listFiles("PriceFull", /^PriceFull.*\.gz$/i);
    }
    if (!priceFiles.length) continue;
    const picked = pickStoreFile(priceFiles, targetSid ? [targetSid] : preferredOrder, {
      chain,
      eilatStores: catalog.eilatStores,
      onlineStoreIds: onlineCandidates,
      withMeta: true,
    });
    if (!picked.item) continue;
    const xml = decodeXmlBuffer(await downloadFile(picked.item));
    const parsed = parsePriceXml(xml);
    if (parsed.length > 0) {
      priceFile = picked.item;
      isOnlineFeed = picked.isOnlineFeed;
      priceXml = xml;
      items = parsed;
      break;
    }
  }
  if (!priceFile || !items.length) throw new Error(`No non-empty PriceFull file found for ${chain} store ${sid}`);
  const priceData = buildPriceData({ chain, fileName: priceFile, xml: priceXml, fallbackStoreId: padded, catalog, isOnlineFeed, items });

  const promoResult = await loadPromos(priceData.storeId, async () => {
    let promoFiles = await listFiles(`PromoFull${cfg.chainCode}-${priceData.storeId}`, /^PromoFull.*\.gz$/i);
    if (!promoFiles.length) promoFiles = await listFiles(`-${priceData.storeId}-`, /^PromoFull.*\.gz$/i);
    if (!promoFiles.length) promoFiles = await listFiles("PromoFull", /^PromoFull.*\.gz$/i);
    const fileName = pickStoreFile(promoFiles, priceData.storeId, { chain, eilatStores: catalog.eilatStores });
    return fileName ? { fileName, buf: await downloadFile(fileName) } : null;
  });

  return { priceData, promoResult };
}

async function fetchHaziHinam(storeId = "103") {
  const padded = normalizeStoreId(storeId);
  const hhBase = "https://shop.hazi-hinam.co.il/Prices";
  const r = await fetchChecked(hhBase);
  const html = await r.text();
  let catalog = { stores: new Map(), eilatStores: new Set(), onlineStores: ["103"] };
  const storesHref = html.match(/href="([^"]*Stores[^"]*\.gz)"/i)?.[1];
  if (storesHref) {
    try {
      const sRes = await fetch(new URL(storesHref, hhBase).toString(), { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (sRes.ok) {
        const parsed = parseStoresCatalog(decodeXmlBuffer(Buffer.from(await sRes.arrayBuffer())));
        catalog = { ...parsed, onlineStores: [...new Set(["103", ...parsed.onlineStores])] };
      }
    } catch {
      // best effort
    }
  }
  const pickLink = (prefix, targetStore) => {
    const all = [...html.matchAll(new RegExp(`href="([^"]*${prefix}[^"]*\\.gz)"`, "gi"))].map((m) => m[1]);
    const res = pickStoreFile(all, targetStore, {
      chain: "hazi_hinam",
      eilatStores: catalog.eilatStores,
      onlineStoreIds: catalog.onlineStores,
      withMeta: true,
    });
    return { url: res.item ? new URL(res.item, hhBase).toString() : null, isOnlineFeed: res.isOnlineFeed };
  };
  const { url: priceUrl, isOnlineFeed } = pickLink("PriceFull", padded);
  if (!priceUrl) throw new Error("No Hazi Hinam PriceFull link found");
  const pRes = await fetch(priceUrl, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!pRes.ok) throw new Error(`Hazi Hinam PriceFull download HTTP ${pRes.status}`);
  const priceXml = decodeXmlBuffer(Buffer.from(await pRes.arrayBuffer()));
  const fileName = priceUrl.split("/").pop() ?? "PriceFull.gz";
  const priceData = buildPriceData({ chain: "hazi_hinam", fileName, xml: priceXml, fallbackStoreId: padded, catalog, isOnlineFeed, defaultOnlineName: "חצי חינם אונליין" });

  const promoResult = await loadPromos(priceData.storeId, async () => {
    const { url } = pickLink("PromoFull", priceData.storeId);
    return url ? { fileName: url.split("/").pop(), buf: await downloadBuffer(url) } : null;
  });
  return { priceData, promoResult };
}

async function fetchWoltMarket(storeId = "001") {
  const base = "https://wm-gateway.wolt.com/isr-prices/public/v1/";
  const idxRes = await fetch(`${base}index.html`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!idxRes.ok) throw new Error(`Wolt Market index HTTP ${idxRes.status}`);
  const idxHtml = await idxRes.text();
  const dayPages = [...idxHtml.matchAll(/href="(\d{4}-\d{2}-\d{2}\.html)"/g)].map((m) => m[1]).sort();
  const dayPage = dayPages.pop();
  if (!dayPage) throw new Error("No Wolt Market daily page found");

  const dayRes = await fetch(`${base}${dayPage}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!dayRes.ok) throw new Error(`Wolt Market day page HTTP ${dayRes.status}`);
  const dayHtml = await dayRes.text();
  const padded = normalizeStoreId(storeId);
  const pick = (prefix, targetStore) => {
    const all = [...dayHtml.matchAll(new RegExp(`href="([^"]*${prefix}[^"]*\\.gz)"`, "gi"))].map((m) => m[1]);
    return pickStoreFile(all, targetStore, { chain: "wolt_market" });
  };
  const priceRel = pick("PriceFull", padded);
  if (!priceRel) throw new Error("No Wolt Market PriceFull link found");
  const pRes = await fetch(new URL(priceRel, base).toString(), { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!pRes.ok) throw new Error(`Wolt Market PriceFull download HTTP ${pRes.status}`);
  const priceXml = decodeXmlBuffer(Buffer.from(await pRes.arrayBuffer()));
  const fileName = priceRel.split("/").pop() ?? "PriceFull.gz";
  const priceData = buildPriceData({ chain: "wolt_market", fileName, xml: priceXml, fallbackStoreId: padded, isOnlineFeed: true, defaultOnlineName: "Wolt Market Online" });

  const promoResult = await loadPromos(priceData.storeId, async () => {
    const rel = pick("PromoFull", priceData.storeId);
    return rel ? { fileName: rel.split("/").pop(), buf: await downloadBuffer(new URL(rel, base).toString()) } : null;
  });
  return { priceData, promoResult };
}

async function fetchChainFeed(chain, storeId) {
  if (CERBERUS_CHAINS[chain]) return fetchCerberusChain(chain, storeId);
  if (chain === "hazi_hinam") return fetchHaziHinam(storeId);
  if (chain === "wolt_market") return fetchWoltMarket(storeId);
  if (chain === "shufersal") {
    const sid = storeId ?? "413";
    const priceData = await fetchShufersal(sid);
    return { priceData, promoResult: await fetchShufersalPromos(priceData.storeId || sid) };
  }
  if (chain === "carrefour") {
    const priceData = await fetchCarrefour(storeId);
    return { priceData, promoResult: await fetchCarrefourPromos(priceData.storeId || storeId) };
  }
  throw new Error(`Unknown chain: ${chain}`);
}

async function syncChain(chain, storeId, db) {
  try {
    const { priceData, promoResult } = await fetchChainFeed(chain, storeId);
    const meta = upsertChainPrices(db, priceData, promoResult);
    const ok = promoResult.status === "ok";
    // No await since the price upsert: prices and promos are both from this sync.
    if (ok && promoResult.storeId === priceData.storeId) db.prepare("UPDATE sync_meta SET history_ready = 1 WHERE chain = ?").run(chain);
    return { ...meta, promoCount: ok ? meta.promoCount : null, promoStatus: promoResult.status, ...(ok ? {} : { promoError: promoResult.error }) };
  } catch (e) {
    return { chain, error: String(e?.message ?? e) };
  }
}

// Any caller (scheduler, every hosted guest) joins a chain sync already running instead of starting another download.
const inFlight = new Map();

export async function syncAll({ chains = ALL_CHAINS, stores = {}, db = getDb() } = {}) {
  const results = [];
  for (const chain of chains) {
    const key = `${chain}:${stores[chain] ?? ""}`;
    if (!inFlight.has(key)) inFlight.set(key, syncChain(chain, stores[chain], db).finally(() => inFlight.delete(key)));
    results.push(await inFlight.get(key));
  }
  try {
    await recordStapleHistoryShared(db, results.filter((r) => !r.error).map((r) => r.chain));
  } catch (e) {
    console.error("Price history was not recorded:", e);
    // Copies: concurrent callers share the chain result objects.
    return results.map((r) => (r.error ? r : { ...r, historyError: String(e?.message ?? e) }));
  }
  return results;
}
