import { getUserSession, getConnectLink, getSessionId } from "./session.js";
import { detectProteinFamily, filterByKind, normalizeText } from "./db.js";

const CATALOG_URL = "https://www.rami-levy.co.il/api/catalog";
const ITEMS_URL = "https://www.rami-levy.co.il/api/items";
const CART_URL = "https://www.rami-levy.co.il/api/v2/cart";
const API_URL = "https://www-api.rami-levy.co.il/api";
export const RAMI_LEVY_CHECKOUT_URL = "https://www.rami-levy.co.il/he/online/checkout";
const TIMEOUT_MS = 15_000;

function decodeJwtPayload(token) {
  const parts = String(token || "").trim().split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function getCustomerIdFromSession() {
  const sess = getUserSession().ramiLevy ?? {};
  const allowEnv = process.env.MCP_TRANSPORT !== "http";
  const apiKey = sess.apiKey || (allowEnv ? process.env.RAMI_LEVY_API_KEY || "" : "");
  const payload = decodeJwtPayload(apiKey);
  return payload?.id ?? payload?.sub ?? payload?.user_id ?? null;
}

function authError(reason) {
  const link = getConnectLink();
  const action = link
    ? `Open this one-time link to connect Rami Levy (no need to re-add the MCP): ${link}`
    : "Set RAMI_LEVY_API_KEY in your environment (local mode).";
  return new Error(`${reason} ${action}`);
}

function getAuthHeaders(requireAuth = true, override = null) {
  const sess = override ?? getUserSession().ramiLevy ?? {};
  const allowEnv = process.env.MCP_TRANSPORT !== "http";
  const apiKey = sess.apiKey || (allowEnv ? process.env.RAMI_LEVY_API_KEY || "" : "");
  const ecomToken = sess.ecomToken || apiKey || (allowEnv ? process.env.RAMI_LEVY_ECOM_TOKEN || "" : "");
  const cookie = sess.cookie || (allowEnv ? process.env.RAMI_LEVY_COOKIE || "" : "");

  if (requireAuth && !apiKey) {
    throw authError("Rami Levy cart is not connected for this session.");
  }

  return {
    accept: "application/json, text/plain, */*",
    "content-type": "application/json;charset=UTF-8",
    locale: "he",
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(ecomToken ? { ecomtoken: ecomToken } : {}),
    ...(cookie ? { cookie } : {}),
  };
}

// `strict` (grocery_fill_cart): a 2xx reply that is not JSON throws instead of reading as an empty answer.
async function rlRequest(url, { method = "GET", body, requireAuth = true, override = null, strict = false } = {}) {
  const res = await fetch(url, {
    method,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: getAuthHeaders(requireAuth, override),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON response
  }
  if (!res.ok) {
    if ((res.status === 401 || res.status === 403) && !override) {
      throw authError("Your Rami Levy session expired.");
    }
    throw new Error(`Rami Levy API HTTP ${res.status}: ${json?.message ?? text.slice(0, 120)}`);
  }
  if (strict && (json === null || typeof json !== "object")) throw new Error("Rami Levy sent an unexpected reply.");
  return json;
}

/** Validate a Rami Levy JWT format & expiry (GET /api/v2/cart returns 404 on rami-levy.co.il). */
export async function verifyRamiLevyCredentials({ apiKey }) {
  const tok = String(apiKey || "").trim();
  const parts = tok.split(".");
  if (parts.length !== 3) {
    throw new Error("That doesn't look like a Rami Levy JWT token (expected eyJ... with 3 dot-separated parts).");
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (payload.exp && Date.now() / 1000 > payload.exp) {
      throw new Error("That Rami Levy token is expired — refresh rami-levy.co.il and copy a fresh one.");
    }
    return { ok: true, id: payload.id ?? payload.sub ?? null };
  } catch (e) {
    if (e.message.includes("expired")) throw e;
    throw new Error("Could not decode Rami Levy JWT token.");
  }
}

const barcodeCache = new Map();
const customerCache = new Map();
const CUSTOMER_CACHE_TTL_MS = 5 * 60_000;

async function getCachedRamiLevyCustomer() {
  const customerId = getCustomerIdFromSession();
  if (!customerId) return null;
  const cacheKey = `${getSessionId()}:${customerId}`;
  const cached = customerCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CUSTOMER_CACHE_TTL_MS) return cached.data;
  try {
    const data = await loadRamiLevyCustomer();
    customerCache.set(cacheKey, { at: Date.now(), data });
    return data;
  } catch {
    return null;
  }
}

export function extractRamiLevyAddresses(customer) {
  const out = [];
  const collect = (val) => {
    if (!val || typeof val !== "object") return;
    if (Array.isArray(val)) {
      for (const a of val) if (a && typeof a === "object") out.push(a);
    } else if ("city_id" in val || "street_id" in val || "street" in val || "store_id" in val) {
      out.push(val);
    } else {
      // Dictionary keyed by address ID, e.g. customer.user.addresses = { "100001": { city_id, street_id, ... } }
      for (const a of Object.values(val)) if (a && typeof a === "object") out.push(a);
    }
  };
  collect(customer?.addresses);
  collect(customer?.user?.addresses);
  collect(customer?.address);
  collect(customer?.user?.address);
  collect(customer?.deliveryTimesCustomer?.address);
  return out;
}

export function resolveRamiLevyStore({ paramStore, customer } = {}) {
  const explicit = paramStore !== undefined && paramStore !== null && String(paramStore).trim() !== "" ? String(paramStore).trim() : null;
  if (explicit) return { storeId: explicit, storeSource: "param" };

  const addresses = extractRamiLevyAddresses(customer);
  const defAddr = addresses.find((a) => a?.default || a?.is_default || a?.isDefault) ?? addresses[0];
  const fromAccount =
    customer?.storeId ??
    customer?.store_id ??
    customer?.deliveryTimesCustomer?.store_id ??
    customer?.deliveryTimesCustomer?.storeId ??
    customer?.user?.store_id ??
    customer?.user?.storeId ??
    defAddr?.store_id ??
    defAddr?.storeId ??
    null;
  if (fromAccount !== null && fromAccount !== undefined && String(fromAccount).trim() !== "") {
    return { storeId: String(fromAccount).trim(), storeSource: "account" };
  }

  const fromEnv = process.env.RAMI_LEVY_STORE_ID ? String(process.env.RAMI_LEVY_STORE_ID).trim() : "";
  if (fromEnv) return { storeId: fromEnv, storeSource: "env" };

  return { storeId: "331", storeSource: "default_331" };
}

export function resolveRamiLevyCustomerStore(customer, fallback = "331") {
  const res = resolveRamiLevyStore({ customer });
  return res.storeSource === "default_331" ? String(fallback || "331") : res.storeId;
}

export function extractRamiLevyStock(it, storeId) {
  const storeNum = Number(storeId);
  const availArr = Array.isArray(it?.available_in) ? it.available_in.map(Number) : null;
  const availableInStore = availArr && Number.isFinite(storeNum) ? availArr.includes(storeNum) : null;
  const propStatus = it?.prop?.status ?? it?.status ?? null;
  const explicitOos = it?.out_of_stock === true || it?.is_out_of_stock === true || it?.isOutOfStock === true;
  const rawStockStatus = { propStatus, availableInStore, ...(explicitOos ? { explicitOos: true } : {}) };

  let inStock = "unknown";
  if (explicitOos || availableInStore === false || propStatus === 0) {
    inStock = false;
  } else if (availableInStore === true && (propStatus === 2 || propStatus === 1 || propStatus === null)) {
    inStock = true;
  }
  return { inStock, stockSource: "live_api", rawStockStatus };
}

const mapCatalogItem = (it, storeId) => {
  const bc = it.barcode ? String(it.barcode).trim() : "";
  if (it.id && bc) barcodeCache.set(String(it.id), bc);
  const stock = extractRamiLevyStock(it, storeId);
  return {
    id: it.id,
    barcode: bc,
    name: it.name,
    price: it.price?.price ?? null,
    isClub: Boolean(it.isClub),
    ...stock,
  };
};

const RL_SOFT_STOPWORDS = new Set(["טרי", "טריים", "טרייה", "טריה", "פילה", "נתח", "נתחים", "קפוא", "קפואה", "מארז", "שלם"]);

export function filterAndRankRamiLevyLiveItems(query, items = []) {
  const q = String(query ?? "").trim();
  if (!q || /^\d+$/.test(q) || !items.length) return items;
  const qNorm = normalizeText(q);
  const qProtein = detectProteinFamily(q);
  const qTokens = qNorm.split(" ").filter((t) => t.length >= 2 && !/^\d+(?:\.\d+)?$/.test(t));
  const coreTokens = qTokens.filter((t) => !RL_SOFT_STOPWORDS.has(t));
  const effectiveCore = coreTokens.length ? coreTokens : qTokens;

  // Another kind of product is never a fallback: an empty result is the right answer.
  const filtered = filterByKind(q, items).filter((it) => {
    if (qProtein) {
      const candProt = detectProteinFamily(it.name || "");
      if (candProt && candProt !== qProtein) return false;
    }
    return true;
  });

  const scored = filtered.map((it) => {
    const n = normalizeText(it.name || "");
    const coreHits = effectiveCore.filter((t) => n.includes(t)).length;
    const allHits = qTokens.filter((t) => n.includes(t)).length;
    return { it, coreHits, allHits };
  });

  const withCore = scored.filter((s) => s.coreHits > 0);
  const pool = withCore.length ? withCore : scored;
  pool.sort((a, b) => b.coreHits - a.coreHits || b.allHits - a.allHits);
  return filterByKind(q, pool.map((s) => s.it));
}

export async function searchRamiLevyCatalog(query, { store, limit = 15, customer = null, strict = false } = {}) {
  // The extra lookups below are best effort, except under `strict`, where no failure may read as "not found".
  const bestEffort = (e) => {
    if (strict) throw e;
    return null;
  };
  const resolvedCustomer = !store && !customer ? await getCachedRamiLevyCustomer() : customer;
  const { storeId, storeSource } = resolveRamiLevyStore({ paramStore: store, customer: resolvedCustomer });
  const q = String(query ?? "").trim();
  const res = await rlRequest(CATALOG_URL, {
    method: "POST",
    requireAuth: false,
    body: { q, store: storeId, aggs: 1 },
    strict,
  });
  let rawItems = res?.data ?? [];
  // Direct numeric internal product ID lookup fallback (e.g. "359120")
  if (!rawItems.length && /^\d{4,6}$/.test(q)) {
    const byId = await rlRequest(ITEMS_URL, {
      method: "POST",
      requireAuth: false,
      body: { ids: q, type: "id", store: storeId },
      strict,
    }).catch(bestEffort);
    if (Array.isArray(byId?.data) && byId.data.length) rawItems = byId.data;
  }
  let mapped = filterAndRankRamiLevyLiveItems(q, rawItems.map((it) => mapCatalogItem(it, storeId)));
  // If multi-word Hebrew query returned 0 hits containing the core noun (e.g. "פילה סלמון טרי" returned beef), retry with core noun ("סלמון")
  if (!/^\d+$/.test(q)) {
    const qTokens = normalizeText(q).split(" ").filter((t) => t.length >= 2 && !RL_SOFT_STOPWORDS.has(t));
    const hasCoreHit = qTokens.length > 0 && mapped.some((it) => qTokens.some((t) => normalizeText(it.name).includes(t)));
    if (!hasCoreHit && qTokens.length > 0 && qTokens.join(" ") !== normalizeText(q)) {
      const retryRes = await rlRequest(CATALOG_URL, {
        method: "POST",
        requireAuth: false,
        body: { q: qTokens.join(" "), store: storeId, aggs: 1 },
        strict,
      }).catch(bestEffort);
      if (Array.isArray(retryRes?.data) && retryRes.data.length) {
        mapped = filterAndRankRamiLevyLiveItems(q, retryRes.data.map((it) => mapCatalogItem(it, storeId)));
      }
    }
  }
  const items = mapped.slice(0, limit);
  return { store: storeId, storeId, storeSource, total: mapped.length || (res?.total ?? 0), items };
}

/** Resolve missing EAN/GTIN barcodes for Rami Levy cart items using cached catalog lookups (bounded concurrency). */
export async function resolveRamiLevyBarcodes(items, store = "331", { lookup = searchRamiLevyCatalog } = {}) {
  const missing = [];
  for (const it of items ?? []) {
    if (it.barcode) continue;
    const cached = it.id !== undefined ? barcodeCache.get(String(it.id)) : null;
    if (cached) {
      it.barcode = cached;
    } else if (it.name) {
      missing.push(it);
    }
  }
  const CONCURRENCY = 6;
  for (let i = 0; i < missing.length; i += CONCURRENCY) {
    await Promise.all(
      missing.slice(i, i + CONCURRENCY).map(async (it) => {
        try {
          const res = await lookup(it.name, { store, limit: 8 });
          const exact = (res?.items ?? []).find((c) => String(c.id) === String(it.id)) ?? res?.items?.[0];
          if (exact?.barcode) {
            it.barcode = String(exact.barcode).trim();
            if (it.id !== undefined) barcodeCache.set(String(it.id), it.barcode);
          }
        } catch {
          // best effort — never fail cart read if catalog lookup fails
        }
      }),
    );
  }
  return items;
}

export async function loadRamiLevyCustomer({ strict = false } = {}) {
  const customerId = getCustomerIdFromSession();
  if (!customerId) throw authError("Rami Levy cart is not connected for this session.");
  const res = await rlRequest(`${API_URL}/v2/site/clubs/customer/${encodeURIComponent(customerId)}`, {
    method: "GET",
    requireAuth: true,
    strict,
  });
  return res?.data ?? res;
}

const round2 = (n) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 100) / 100 : n);

const isDeliveryFeeItem = (it) =>
  Number(it?.id) === 164854 || /מחיר\s*משלוח|דמי\s*משלוח/.test(String(it?.name || ""));

export function resolveRamiLevyIsClub(customer) {
  const raw = customer?.isClub ?? customer?.is_club ?? customer?.user?.isClub ?? customer?.user?.is_club ?? 0;
  return raw === true || raw === 1 || raw === "1" ? 1 : 0;
}

/**
 * Diff requested cart mutations against server-returned cart items to detect OOS / dropped / partial quantities.
 */
export function diffCartMutation(requested, prevItems, nextItems, rawResponse = null, { mode = "add" } = {}) {
  const prevQty = new Map((prevItems ?? []).map((it) => [String(it.id), Number(it.quantity) || 0]));
  const nextById = new Map((nextItems ?? []).map((it) => [String(it.id), it]));
  const outOfStock = [];
  const partialQty = [];

  for (const req of requested ?? []) {
    const id = String(req.id);
    const reqQty = Number(req.quantity) || 0;
    const expected = mode === "add" ? (prevQty.get(id) ?? 0) + reqQty : reqQty;
    if (expected <= 0) continue;
    const actualItem = nextById.get(id);
    const actual = Number(actualItem?.quantity ?? 0);
    if (actual === 0) {
      outOfStock.push({
        id: req.id,
        ...(req.name ? { name: req.name } : {}),
        requestedQty: expected,
        actualQty: 0,
        inStock: false,
        stockSource: "cart_check",
      });
    } else if (actual < expected - 1e-6) {
      partialQty.push({
        id: req.id,
        name: actualItem?.name ?? req.name ?? "",
        requestedQty: expected,
        actualQty: actual,
        stockSource: "cart_check",
      });
    }
  }

  // Capture any explicit unavailable/error entries returned in raw server payload
  const rawUnavailable = [
    ...(Array.isArray(rawResponse?.outOfStock) ? rawResponse.outOfStock : []),
    ...(Array.isArray(rawResponse?.unavailable) ? rawResponse.unavailable : []),
    ...(Array.isArray(rawResponse?.notAvailable) ? rawResponse.notAvailable : []),
  ];
  const seenOos = new Set(outOfStock.map((x) => String(x.id)));
  for (const u of rawUnavailable) {
    const uid = String(u?.id ?? u?.item_id ?? u);
    if (!uid || seenOos.has(uid)) continue;
    seenOos.add(uid);
    outOfStock.push({
      id: u?.id ?? uid,
      ...(u?.name ? { name: u.name } : {}),
      inStock: false,
      stockSource: "cart_check",
      rawStockStatus: u,
    });
  }

  return { outOfStock, partialQty };
}

export function formatRamiLevyCart(res, { storeId = null, storeSource = null, isClub = false } = {}) {
  const rawItems = Array.isArray(res?.items) ? res.items : [];
  let deliveryFee = null; // stays null when the reply has no priced fee line: unknown, not free
  let deliveryCount = 0;
  const items = [];

  for (const it of rawItems) {
    const rawFinal = it.finalPrice ?? it.FormatedTotalPrice ?? null;
    const finalPrice = rawFinal !== null && rawFinal !== "" ? round2(Number(rawFinal)) : null;
    const price = it.price !== undefined && it.price !== null ? round2(Number(it.price)) : null;
    if (isDeliveryFeeItem(it)) {
      const amount = finalPrice ?? price;
      if (amount !== null) deliveryFee = round2((deliveryFee ?? 0) + amount);
      deliveryCount += Number(it.quantity) || 1;
      continue;
    }
    const barcode = String(it.barcode ?? it.item_barcode ?? "").trim();
    const isOos = it.out_of_stock === true || it.isOutOfStock === true || Number(it.quantity) === 0;
    items.push({
      id: it.id,
      ...(barcode ? { barcode } : {}),
      name: it.name,
      quantity: it.quantity,
      price,
      finalPrice,
      inStock: isOos ? false : true,
      stockSource: "cart_check",
    });
  }

  const subtotal = round2(Number(res?.price ?? 0));
  const totalWithDelivery = round2(subtotal + (deliveryFee ?? 0));
  const rawQty = Number(res?.quantity ?? 0);
  const quantity = deliveryCount > 0 ? Math.max(0, rawQty - deliveryCount) : rawQty || items.length;

  return {
    chain: "rami_levy",
    ...(storeId ? { storeId: String(storeId) } : {}),
    ...(storeSource ? { storeSource } : {}),
    isClub: Boolean(isClub),
    subtotal,
    deliveryFee,
    totalWithDelivery,
    price: subtotal,
    discount: round2(Number(res?.discount ?? 0)),
    quantity,
    checkoutUrl: RAMI_LEVY_CHECKOUT_URL,
    items,
  };
}

export async function getRamiLevyCart(store) {
  // Always read saved cart items from customer profile so we NEVER risk overwriting an existing cart with {}
  const customer = await loadRamiLevyCustomer();
  const existingMap = customer?.cart?.items && typeof customer.cart.items === "object" ? customer.cart.items : {};
  const { storeId: resolvedStore, storeSource } = resolveRamiLevyStore({ paramStore: store, customer });
  const isClub = resolveRamiLevyIsClub(customer);
  if (Object.keys(existingMap).length === 0) {
    return {
      chain: "rami_levy",
      storeId: resolvedStore,
      storeSource,
      isClub: Boolean(isClub),
      subtotal: 0,
      deliveryFee: null,
      totalWithDelivery: 0,
      price: 0,
      discount: 0,
      quantity: 0,
      checkoutUrl: RAMI_LEVY_CHECKOUT_URL,
      items: [],
    };
  }
  const res = await rlRequest(CART_URL, {
    method: "POST",
    requireAuth: true,
    body: {
      store: resolvedStore,
      isClub,
      supplyAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      items: Object.fromEntries(Object.entries(existingMap).map(([id, qty]) => [String(id), String(qty)])),
      meta: null,
    },
  });
  const cart = formatRamiLevyCart(res, { storeId: resolvedStore, storeSource, isClub });
  await resolveRamiLevyBarcodes(cart.items, resolvedStore);
  return cart;
}

export async function clearRamiLevyCart() {
  await rlRequest(`${API_URL}/v2/site/cart/delete`, {
    method: "DELETE",
    requireAuth: true,
  });
  return { chain: "rami_levy", cleared: true, checkoutUrl: RAMI_LEVY_CHECKOUT_URL };
}

export async function getRamiLevyOrders({ limit = 10 } = {}) {
  const res = await rlRequest(`${API_URL}/v3/site/orders?page=1&activeFilter=0`, {
    method: "GET",
    requireAuth: true,
  });
  const rows = res?.data?.data?.data ?? res?.data?.data ?? [];
  const orders = rows.slice(0, limit).map((o) => ({
    orderId: String(o.id ?? o.order_id ?? ""),
    status: o.status_name ?? o.status_api ?? o.status ?? null,
    createdAt: o.created_at ?? o.date ?? null,
    deliveryDate: o.supply_at ?? o.supply_date ?? null,
    ...(o.from_hour && o.to_hour ? { deliveryWindow: `${String(o.from_hour).slice(0, 5)}-${String(o.to_hour).slice(0, 5)}` } : {}),
    totalPrice: o.final_price ?? o.total_price ?? o.price ?? null,
    itemCount: o.items_count ?? (Array.isArray(o.items) ? o.items.length : o.quantity ?? null),
  }));
  return { chain: "rami_levy", total: rows.length, orders };
}

export async function getRamiLevyOrderDetails(orderId) {
  const res = await rlRequest(`${API_URL}/v3/site/orders/${encodeURIComponent(orderId)}`, {
    method: "GET",
    requireAuth: true,
  });
  const d = res?.data ?? res;
  const lines = d?.lines ?? d?.items ?? [];
  return {
    chain: "rami_levy",
    orderId: String(d?.id ?? orderId),
    status: d?.status_name ?? d?.status_api ?? d?.status ?? null,
    createdAt: d?.created_at ?? null,
    deliveryDate: d?.supply_at ?? d?.supply_date ?? null,
    ...(d?.from_hour && d?.to_hour ? { deliveryWindow: `${String(d.from_hour).slice(0, 5)}-${String(d.to_hour).slice(0, 5)}` } : {}),
    ...(typeof d?.delivery_price === "number" ? { deliveryFee: d.delivery_price } : {}),
    totalPrice: d?.final_price ?? d?.total_price ?? d?.price ?? null,
    ...(typeof d?.isCanUpdate === "boolean" ? { canEdit: d.isCanUpdate } : {}),
    ...(typeof d?.isCanCancel === "boolean" ? { canCancel: d.isCanCancel } : {}),
    items: lines.map((l) => ({
      productId: String(l.item_id ?? l.id ?? ""),
      barcode: String(l.barcode ?? ""),
      name: l.name ?? l.item_name ?? "",
      quantity: Number(l.quantity ?? l.qty ?? 1),
      price: Number(l.price ?? 0) || null,
      totalPrice: Number(l.total_price ?? l.finalPrice ?? 0) || null,
    })),
  };
}

export async function openRamiLevyOrderForEdit(orderId) {
  const id = Number(orderId);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`Invalid Rami Levy orderId: ${orderId}`);
  const res = await rlRequest(`${API_URL}/v3/site/orders/open-order`, {
    method: "POST",
    requireAuth: true,
    body: { id },
  });
  const cart = await getRamiLevyCart().catch(() => null);
  return {
    chain: "rami_levy",
    orderId: String(id),
    editMode: true,
    note: "Order loaded into your Rami Levy cart for editing. Use grocery_fill_cart / grocery_update_cart_item / grocery_remove_from_cart to modify items, then confirm changes at checkoutUrl (or call grocery_order_details with action='cancel_edit' to discard).",
    ...(cart ? { cart } : {}),
    ...(res?.data?.order ? { order: { id: res.data.order.id, finalPrice: res.data.order.final_price ?? null } } : {}),
    checkoutUrl: RAMI_LEVY_CHECKOUT_URL,
  };
}

export async function cancelRamiLevyOrderEdit(orderId) {
  const id = Number(orderId);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`Invalid Rami Levy orderId: ${orderId}`);
  await rlRequest(`${API_URL}/v3/site/orders/cancel-edit-order`, {
    method: "POST",
    requireAuth: true,
    body: { id },
  });
  return { chain: "rami_levy", orderId: String(id), editMode: false, canceledEdit: true };
}

export async function getRamiLevyDeliverySlots() {
  const customer = await loadRamiLevyCustomer();
  const rawAddresses = extractRamiLevyAddresses(customer);
  const addr = rawAddresses.find((a) => a.default || a.is_default || a.isDefault) ?? rawAddresses[0];
  if (!addr) {
    throw new Error("No saved delivery address found on your Rami Levy account. Add an address on rami-levy.co.il first.");
  }
  const user = customer?.user ?? {};
  const res = await rlRequest(`${API_URL}/v2/site/supply/get-supply-date`, {
    method: "POST",
    requireAuth: true,
    body: {
      only_area_availability: false,
      city_id: addr.city_id,
      street_id: addr.street_id,
      street_name: addr.street,
      home_num: addr.street_number,
      entrance: addr.entrance ?? "",
      user_id: user.id,
      name: user.name ?? "",
      email: user.email ?? "",
      city: addr.city,
      street: addr.street,
      street_number: addr.street_number,
      showStreet: true,
    },
  });
  const strips = Object.values(res?.data ?? {})
    .flat()
    .filter((s) => s && s.active)
    .slice(0, 40)
    .map((s) => ({
      code: `${s.supply_date ?? s.date ?? ""}|${s.stripId ?? s.strip_id ?? s.id ?? ""}`,
      date: s.supply_date ?? s.date ?? null,
      from: s.fromHour ?? s.from_hour ?? s.from ?? null,
      to: s.toHour ?? s.to_hour ?? s.to ?? null,
      fee: s.deliveryCost ?? s.price ?? s.delivery_price ?? null,
      ...(s.orderUntilHour ? { orderUntil: s.orderUntilHour } : {}),
    }));
  return {
    chain: "rami_levy",
    city: addr.city ?? null,
    selectedSlot: formatSavedSlot(customer?.deliveryTimesCustomer),
    availableCount: strips.length,
    slots: strips,
  };
}

// The saved slot record also carries the customer's full address: only the slot goes out.
const formatSavedSlot = (saved) =>
  saved?.strip_id || saved?.id
    ? {
        id: saved.id ?? null,
        ...(saved.supply_date_no_time || saved.supply_date ? { date: saved.supply_date_no_time ?? saved.supply_date } : {}),
        hour: saved.hour ?? null,
        ...(saved.strip_id ? { stripId: saved.strip_id } : {}),
        fee: saved.price ?? null,
        orderUntil: saved.order_until_hour ?? null,
      }
    : null;

export function parseRamiLevySlotCode(slotCode) {
  const raw = String(slotCode || "").trim();
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})\|(\d+)$/);
  if (!m) {
    throw new Error(`Invalid Rami Levy slotCode "${slotCode}". Expected "YYYY-MM-DD|<stripId>" from grocery_delivery_slots.`);
  }
  return { supplyDate: m[1], stripId: Number(m[2]) };
}

export async function selectRamiLevyDeliverySlot(slotCode) {
  const { supplyDate, stripId } = parseRamiLevySlotCode(slotCode);
  const customer = await loadRamiLevyCustomer();
  const rawAddresses = extractRamiLevyAddresses(customer);
  const addr = rawAddresses.find((a) => a.default || a.is_default || a.isDefault) ?? rawAddresses[0];
  if (!addr) {
    throw new Error("No saved delivery address found on your Rami Levy account. Add an address on rami-levy.co.il first.");
  }
  const res = await rlRequest(`${API_URL}/v3/site/clubs/delivery-times-customer`, {
    method: "POST",
    requireAuth: true,
    body: {
      city_id: addr.city_id,
      street_id: addr.street_id,
      street: addr.street,
      street_number: addr.street_number,
      entrance: addr.entrance ?? "",
      supply_date: supplyDate,
      strip_id: stripId,
      address: addr,
    },
  });
  const saved = res?.data?.data ?? res?.data ?? null;
  if (!saved?.id && res?.data?.success === false) {
    throw new Error(`Rami Levy rejected delivery slot ${slotCode}: ${String(res?.data?.message ?? res?.message ?? "no reason given").slice(0, 120)}`);
  }
  return {
    chain: "rami_levy",
    selected: true,
    slotCode: `${supplyDate}|${stripId}`,
    selectedSlot: { date: supplyDate, stripId, ...formatSavedSlot(saved) },
    checkoutUrl: RAMI_LEVY_CHECKOUT_URL,
  };
}

async function submitCart(store, itemsMap, { isClub = 0, storeSource = null, requested = null, prevItems = null, mode = "add" } = {}) {
  const payload = {
    store: String(store),
    isClub: isClub ? 1 : 0,
    supplyAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    items: Object.fromEntries(Object.entries(itemsMap).map(([id, qty]) => [String(id), String(qty)])),
    meta: null,
  };
  const res = await rlRequest(CART_URL, { method: "POST", body: payload, requireAuth: true });
  const cart = formatRamiLevyCart(res, { storeId: store, storeSource, isClub });
  await resolveRamiLevyBarcodes(cart.items, store);
  if (requested) {
    const { outOfStock, partialQty } = diffCartMutation(requested, prevItems, cart.items, res, { mode });
    return { ...cart, outOfStock, partialQty };
  }
  return cart;
}

export async function addToRamiLevyCart(store, items) {
  const current = await getRamiLevyCart(store);
  const map = Object.fromEntries(current.items.map((it) => [String(it.id), Number(it.quantity)]));
  for (const it of items) {
    const key = String(it.id);
    map[key] = (map[key] ?? 0) + Number(it.quantity);
  }
  return submitCart(current.storeId || store || "331", map, {
    isClub: current.isClub ? 1 : 0,
    storeSource: current.storeSource,
    requested: items,
    prevItems: current.items,
    mode: "add",
  });
}

export async function removeFromRamiLevyCart(store, ids) {
  const current = await getRamiLevyCart(store);
  const removeSet = new Set(ids.map(String));
  const map = {};
  for (const it of current.items) {
    if (!removeSet.has(String(it.id))) map[String(it.id)] = Number(it.quantity);
  }
  return submitCart(current.storeId || store || "331", map, {
    isClub: current.isClub ? 1 : 0,
    storeSource: current.storeSource,
  });
}

export async function updateRamiLevyQuantity(store, id, quantity) {
  const current = await getRamiLevyCart(store);
  const map = Object.fromEntries(current.items.map((it) => [String(it.id), Number(it.quantity)]));
  if (quantity <= 0) delete map[String(id)];
  else map[String(id)] = Number(quantity);
  return submitCart(current.storeId || store || "331", map, {
    isClub: current.isClub ? 1 : 0,
    storeSource: current.storeSource,
    requested: quantity > 0 ? [{ id, quantity }] : null,
    prevItems: current.items,
    mode: "update",
  });
}
