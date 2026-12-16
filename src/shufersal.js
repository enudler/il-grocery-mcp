import { getUserSession, getConnectLink } from "./session.js";

const BASE = "https://www.shufersal.co.il/online/he";
export const SHUFERSAL_CHECKOUT_URL = "https://www.shufersal.co.il/online/he/checkout";
const UA = "Mozilla/5.0 (il-grocery-mcp)";
const TIMEOUT_MS = 15_000;

function authError(reason) {
  const link = getConnectLink();
  const action = link
    ? `Open this one-time link to sign in to Shufersal Online (no need to re-add the MCP): ${link}`
    : "Set SHUFERSAL_COOKIE and SHUFERSAL_CSRF_TOKEN in your environment (local mode).";
  return new Error(`${reason} ${action}`);
}

export async function loginShufersal(email, password) {
  const jar = new Map();
  const absorb = (res) => {
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const [kv] = sc.split(";");
      const i = kv.indexOf("=");
      if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
    }
  };
  const cookieHdr = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");

  const r1 = await fetch(`${BASE}/login`, {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  absorb(r1);
  const html1 = await r1.text();
  const csrf1 = html1.match(/name="_csrf"\s+content="([^"]+)"/)?.[1];
  if (!csrf1) throw new Error("Could not read CSRF token from Shufersal login page");

  const r2 = await fetch(`${BASE}/j_spring_security_check`, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      "User-Agent": UA,
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookieHdr(),
    },
    body: new URLSearchParams({
      j_username: email,
      j_password: password,
      CSRFToken: csrf1,
      fail_url: "/login/?error=true",
    }).toString(),
  });
  absorb(r2);
  const loc = r2.headers.get("location") || "";
  if (/error=true|\/login\b/i.test(loc)) {
    throw new Error("Invalid Shufersal email or password");
  }

  const nextUrl = loc ? new URL(loc, `${BASE}/`).toString() : `${BASE}/`;
  const r3 = await fetch(nextUrl, {
    headers: { "User-Agent": UA, Cookie: cookieHdr() },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  absorb(r3);
  const html3 = await r3.text();
  if (/"isLoggedIn":"no"/i.test(html3)) {
    throw new Error("Shufersal login did not complete (check credentials or 2FA)");
  }
  const csrf2 = html3.match(/name="_csrf"\s+content="([^"]+)"/)?.[1] || csrf1;
  return { cookie: cookieHdr(), csrfToken: csrf2, email };
}

function getShufersalAuth() {
  const sess = getUserSession().shufersal ?? {};
  const allowEnv = process.env.MCP_TRANSPORT !== "http";
  const cookie = sess.cookie || (allowEnv ? process.env.SHUFERSAL_COOKIE || "" : "");
  const csrf = sess.csrfToken || (allowEnv ? process.env.SHUFERSAL_CSRF_TOKEN || "" : "");
  if (!cookie) throw authError("Shufersal cart is not connected for this session.");
  return { cookie, csrf };
}

export async function searchShufersalOnline(query, { limit = 15 } = {}) {
  const url = `${BASE}/search/results?q=${encodeURIComponent(query)}&limit=${encodeURIComponent(limit)}`;
  const res = await fetch(url, {
    headers: { "User-Agent": UA, accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Shufersal search HTTP ${res.status}`);
  const data = await res.json();
  const items = (data?.results ?? []).slice(0, limit).map((it) => {
    const rawStockStatus =
      typeof it.stock?.stockLevelStatus === "string"
        ? it.stock.stockLevelStatus
        : it.stock?.stockLevelStatus?.code ?? null;
    const inStock =
      rawStockStatus === "outOfStock"
        ? false
        : rawStockStatus === "inStock" || rawStockStatus === "lowStock"
          ? true
          : "unknown";
    return {
      code: it.code,
      barcode: String(it.code ?? "").replace(/^P_/, ""),
      name: it.name,
      brand: it.brandName ?? it.brand?.name ?? "",
      price: it.price?.value ?? null,
      formattedPrice: it.price?.formattedValue ?? null,
      unitPrice: it.pricePerUnit?.formattedValue ?? null,
      inStock,
      stockSource: "live_api",
      rawStockStatus,
      url: it.url ? `${BASE}${it.url}` : null,
    };
  });
  return { total: data?.pagination?.totalResults ?? items.length, items };
}

const round2 = (n) => Math.round(n * 100) / 100;

function extractHtmlTitle(html) {
  const m = String(html || "").match(/<title[^>]*>([^<]*)<\/title>/i);
  return m ? m[1].replace(/\s+/g, " ").trim() : null;
}

function isShufersalLoginHtml(html, urlPath = "") {
  if (/\/login\b|\/j_spring_security/i.test(urlPath)) return true;
  const s = String(html || "");
  if (/name=["']j_username["']|action=["'][^"']*j_spring_security_check/i.test(s)) return true;
  const title = extractHtmlTitle(s) || "";
  return /התחברות|כניסה לחשבון|\blogin\b|\bsign in\b/i.test(title);
}

function isWafOrChallengeHtml(html, status) {
  const s = String(html || "");
  const title = extractHtmlTitle(s) || "";
  if (status === 403) return true;
  return /access denied|attention required|just a moment|incapsula|imperva|cloudflare|akamai|request unsuccessful|robot|captcha/i.test(
    `${title} ${s.slice(0, 1200)}`,
  );
}

/**
 * Parse a Shufersal HTTP response (exported for deterministic unit testing).
 * Distinguishes:
 * - 302 redirect to /login or 401 or login HTML -> session expired (authError)
 * - 403 / WAF HTML -> distinct blocked/WAF error without invalidating session
 * - 200 JSON -> parsed JSON object
 * - 200 HTML fragment (when allowHtml=true) -> { __html, status, contentType }
 */
export function classifyShufersalResponse({ status, url = "", location = "", contentType = "", text = "", method = "GET", path = "", allowHtml = false }) {
  const ct = String(contentType || "").split(";")[0].trim() || "unknown";
  let finalPath = path;
  try {
    if (url) finalPath = new URL(url).pathname;
  } catch {}
  const title = /^\s*</.test(text) ? extractHtmlTitle(text) : null;
  const diag = `HTTP ${status}, path=${finalPath}, contentType=${ct}${title ? `, title="${title.slice(0, 80)}"` : ""}`;

  // 3xx redirect
  if (status >= 300 && status < 400) {
    if (/\/login\b|\/j_spring_security/i.test(location)) {
      throw authError(`Your Shufersal session expired (redirected to login: ${diag}).`);
    }
    throw new Error(`Shufersal ${method} ${path} unexpected redirect (${diag}, location=${location || "none"})`);
  }

  // 401 Unauthorized -> session expired
  if (status === 401) {
    throw authError(`Your Shufersal session expired (${diag}).`);
  }

  // 403 Forbidden / WAF -> distinct blocked error (do NOT claim session expired or wipe session)
  if (status === 403) {
    throw new Error(`Shufersal request blocked by WAF/access control (${diag}). Your saved session was kept.`);
  }

  if (status < 200 || status >= 300) {
    throw new Error(`Shufersal ${method} ${path} failed (${diag}): ${text.slice(0, 120)}`);
  }

  if (!text) return null;

  if (/^\s*</.test(text)) {
    if (isShufersalLoginHtml(text, finalPath)) {
      throw authError(`Your Shufersal session expired (login page returned: ${diag}).`);
    }
    if (isWafOrChallengeHtml(text, status)) {
      throw new Error(`Shufersal request blocked by WAF/challenge page (${diag}). Your saved session was kept.`);
    }
    if (allowHtml) {
      return { __html: text, status, contentType: ct };
    }
    throw new Error(`Shufersal ${method} ${path} returned HTML instead of JSON (${diag}).`);
  }

  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

/**
 * Parse Shufersal's SAP Hybris `/cart/load?restoreCart=true` HTML mini-cart fragment
 * (or JSON cart payload if returned) into normalized cart items and totals.
 */
export function parseShufersalCartPayload(data) {
  // JSON cart payload path
  if (data && typeof data === "object" && !data.__html) {
    const entries = (data.entries ?? []).map((e, idx) => {
      const code = e.product?.code ?? e.code ?? null;
      const qty = Number(e.quantity ?? 1) || 1;
      const totalPrice = e.totalPrice?.value ?? null;
      const price = e.basePrice?.value ?? e.price?.value ?? (totalPrice != null ? round2(totalPrice / qty) : null);
      return {
        entryNumber: e.entryNumber ?? idx,
        productCode: code,
        barcode: code ? String(code).replace(/^P_/, "") : "",
        name: e.product?.name ?? e.name ?? "",
        quantity: qty,
        price,
        totalPrice: totalPrice ?? (price != null ? round2(price * qty) : null),
      };
    });
    const subtotal = data.subTotal?.value ?? data.totalPrice?.value ?? round2(entries.reduce((s, e) => s + (e.totalPrice ?? 0), 0));
    const deliveryFee = data.deliveryCost?.value ?? null;
    const totalWithDelivery =
      data.totalPriceWithTax?.value ??
      (deliveryFee != null ? round2(subtotal + deliveryFee) : data.totalPrice?.value ?? subtotal);
    return {
      chain: "shufersal",
      itemCount: entries.length,
      subtotal,
      deliveryFee,
      totalPrice: totalWithDelivery,
      totalWithDelivery,
      entries,
      checkoutUrl: SHUFERSAL_CHECKOUT_URL,
    };
  }

  // HTML mini-cart fragment path (what Shufersal /cart/load?restoreCart=true returns)
  const html = String(data?.__html || "");
  // 1. Parse embedded dySyncCart JSON for exact prices and subtotal
  const dyPriceByCode = new Map();
  let dySubtotal = null;
  const dyMatch = html.match(/var\s+dySyncCart\s*=\s*(\{[\s\S]*?\});/);
  if (dyMatch) {
    try {
      const dy = JSON.parse(dyMatch[1]);
      const val = parseFloat(dy?.properties?.value);
      if (Number.isFinite(val)) dySubtotal = round2(val);
      for (const it of dy?.properties?.cart ?? []) {
        if (!it?.productId) continue;
        dyPriceByCode.set(String(it.productId), {
          dyQty: Number(it.quantity) || 1,
          itemPrice: Number(it.itemPrice) || 0,
        });
      }
    } catch {}
  }

  // 2. Parse HTML cart entries (data-product-code, data-entry-number, data-entry-qty, title)
  const entries = [];
  const seenEntries = new Set();
  const entryRe = /data-product-code="(P_[^"]+)"[^>]*data-entry-number="(\d+)"[^>]*data-entry-qty="([^"]+)"/g;
  let m;
  while ((m = entryRe.exec(html)) !== null) {
    const productCode = m[1];
    const entryNumber = Number(m[2]);
    const key = `${entryNumber}:${productCode}`;
    if (seenEntries.has(key)) continue;
    seenEntries.add(key);

    const chunk = html.slice(m.index, m.index + 2500);
    const nameMatch =
      chunk.match(/class="[^"]*miglog-prod-name[^"]*"[\s\S]*?<a[^>]*>([^<]+)<\/a>/i) ||
      chunk.match(/title="([^"]+)"[^>]*data-product-code="/i) ||
      chunk.match(/aria-label='הסר מוצר(?:&nbsp;|\s+)([^']+)'/i);
    const name = nameMatch ? nameMatch[1].replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, "&").trim() : "";

    const rawEntryQty = parseFloat(m[3]);
    const dyInfo = dyPriceByCode.get(productCode);
    // For weighted items, dySyncCart stores grams (e.g. 600, 1000) while data-entry-qty is 1.0
    const isWeightedGrams = dyInfo && dyInfo.dyQty >= 100 && Number.isFinite(rawEntryQty) && rawEntryQty <= 10;
    const quantity = isWeightedGrams
      ? round2(dyInfo.dyQty / 1000)
      : Number.isFinite(rawEntryQty) && rawEntryQty > 0
        ? rawEntryQty
        : dyInfo?.dyQty ?? 1;
    const totalPrice = dyInfo ? round2(dyInfo.itemPrice) : null;
    const price = totalPrice != null && quantity > 0 ? round2(totalPrice / quantity) : null;

    entries.push({
      entryNumber,
      productCode,
      barcode: productCode.replace(/^P_/, ""),
      name,
      quantity,
      ...(isWeightedGrams ? { weighted: true } : {}),
      price,
      totalPrice,
    });
  }

  // Fallback: if HTML had dySyncCart items but no data-entry-number attributes
  if (!entries.length && dyPriceByCode.size > 0) {
    let idx = 0;
    for (const [productCode, info] of dyPriceByCode.entries()) {
      const qty = info.dyQty >= 100 ? round2(info.dyQty / 1000) : info.dyQty;
      const totalPrice = round2(info.itemPrice);
      entries.push({
        entryNumber: idx++,
        productCode,
        barcode: productCode.replace(/^P_/, ""),
        name: "",
        quantity: qty,
        price: qty > 0 ? round2(totalPrice / qty) : totalPrice,
        totalPrice,
      });
    }
  }

  // 3. Parse delivery fee from summary HTML (e.g. "דמי שירות במשלוח ... 35.90₪")
  let deliveryFee = null;
  const feeMatch = html.match(/דמי\s*(?:שירות\s*ב)?משלוח[\s\S]{0,400}?class="infoSubText"[^>]*>\s*(\d+(?:\.\d+)?)/i);
  if (feeMatch) {
    const f = parseFloat(feeMatch[1]);
    if (Number.isFinite(f)) deliveryFee = round2(f);
  }

  const subtotal = dySubtotal ?? round2(entries.reduce((s, e) => s + (e.totalPrice ?? 0), 0));
  const totalWithDelivery = deliveryFee != null ? round2(subtotal + deliveryFee) : subtotal;

  return {
    chain: "shufersal",
    itemCount: entries.length,
    subtotal,
    deliveryFee,
    totalPrice: totalWithDelivery,
    totalWithDelivery,
    entries,
    checkoutUrl: SHUFERSAL_CHECKOUT_URL,
  };
}

async function shufersalRequest(path, { method = "GET", body, form, allowHtml = false } = {}) {
  const { cookie, csrf } = getShufersalAuth();
  if (method !== "GET" && !csrf) throw authError("Shufersal CSRF token is missing.");
  const headers = {
    "User-Agent": UA,
    Accept: "application/json, text/javascript, */*; q=0.01",
    "X-Requested-With": "XMLHttpRequest",
    Referer: `${BASE}/`,
    cookie,
    ...(csrf ? { csrftoken: csrf, "X-CSRF-TOKEN": csrf } : {}),
  };
  let payload;
  if (form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
    payload = new URLSearchParams({ ...form, ...(csrf ? { CSRFToken: csrf } : {}) }).toString();
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json; charset=UTF-8";
    payload = JSON.stringify(body);
  }
  let res = await fetch(`${BASE}${path}`, {
    method,
    redirect: "manual",
    headers,
    ...(payload !== undefined ? { body: payload } : {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let location = res.headers.get("location") || "";
  // Follow a single non-login same-origin redirect if needed
  if (res.status >= 300 && res.status < 400 && location && !/\/login\b|\/j_spring_security/i.test(location)) {
    const nextUrl = new URL(location, `${BASE}/`).toString();
    if (nextUrl.startsWith("https://www.shufersal.co.il/")) {
      res = await fetch(nextUrl, {
        method: res.status === 307 || res.status === 308 ? method : "GET",
        redirect: "manual",
        headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      location = res.headers.get("location") || "";
    }
  }
  const text = await res.text();
  return classifyShufersalResponse({
    status: res.status,
    url: res.url || `${BASE}${path}`,
    location,
    contentType: res.headers.get("content-type") || "",
    text,
    method,
    path,
    allowHtml,
  });
}

export async function getShufersalCart() {
  const data = await shufersalRequest("/cart/load?restoreCart=true", { allowHtml: true });
  return parseShufersalCartPayload(data);
}

export async function addToShufersalCart(productCode, quantity = 1) {
  const data = await shufersalRequest("/cart/add", {
    method: "POST",
    body: {
      productCodePost: productCode,
      productCode,
      sellingMethod: "BY_UNIT",
      qty: quantity,
      frontQuantity: quantity,
      comment: "",
      affiliateCode: "",
    },
    allowHtml: true,
  });
  return {
    added: true,
    productCode,
    quantity,
    ...(data && typeof data === "object" && !data.__html ? data : {}),
    checkoutUrl: SHUFERSAL_CHECKOUT_URL,
  };
}

export async function updateShufersalCartItem(productCode, quantity) {
  const cart = await getShufersalCart();
  const entry = cart.entries.find((e) => String(e.productCode) === String(productCode) || String(e.barcode) === String(productCode));
  if (!entry) throw new Error(`Product ${productCode} not found in Shufersal cart`);
  const q = new URLSearchParams({
    entryNumber: String(entry.entryNumber),
    qty: String(quantity),
    "cartContext[openFrom]": "CART",
    "cartContext[recommendationType]": "REGULAR",
  });
  if (quantity <= 0) q.set("cartContext[action]", "remove");
  await shufersalRequest(`/cart/update?${q.toString()}`, {
    method: "POST",
    form: { quantity: String(quantity) },
    allowHtml: true,
  });
  return getShufersalCart();
}

export async function removeFromShufersalCart(productCode) {
  return updateShufersalCartItem(productCode, 0);
}

export async function clearShufersalCart() {
  await shufersalRequest("/cart/remove", { method: "POST", allowHtml: true });
  return { chain: "shufersal", cleared: true, checkoutUrl: SHUFERSAL_CHECKOUT_URL };
}

export async function getShufersalOrders({ limit = 10 } = {}) {
  const data = await shufersalRequest("/my-account/orders");
  const mapOrder = (o) => {
    const c = o.consignments?.[0];
    return {
      orderId: o.code,
      status: o.statusDisplay ?? o.status ?? null,
      createdAt: o.created ?? null,
      deliveryStart: c?.timeSlotStartTime ?? null,
      deliveryEnd: c?.timeSlotEndTime ?? null,
      totalPrice: o.totalPrice?.value ?? o.total?.value ?? null,
      itemCount: o.totalUnitCount ?? o.entries?.length ?? null,
    };
  };
  return {
    chain: "shufersal",
    activeOrders: (data?.activeOrders ?? []).slice(0, limit).map(mapOrder),
    closedOrders: (data?.closedOrders ?? []).slice(0, limit).map(mapOrder),
  };
}

export async function getShufersalOrderDetails(orderId) {
  const data = await shufersalRequest(`/my-account/orders/${encodeURIComponent(orderId)}`);
  if (!data) throw new Error(`Shufersal order ${orderId} not found`);
  return {
    chain: "shufersal",
    orderId: data.code ?? orderId,
    status: data.statusDisplay ?? data.status ?? null,
    createdAt: data.created ?? null,
    totalPrice: data.totalPrice?.value ?? null,
    items: (data.entries ?? []).map((e) => ({
      productCode: e.product?.code ?? null,
      barcode: String(e.product?.code ?? "").replace(/^P_/, ""),
      name: e.product?.name ?? "",
      brand: e.product?.brandName ?? "",
      quantity: e.quantity ?? 1,
      price: e.basePrice?.value ?? null,
      totalPrice: e.totalPrice?.value ?? null,
    })),
  };
}

const ilDateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Jerusalem",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const ilTimeFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Jerusalem",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatSlotEpoch(val) {
  if (typeof val === "number" && val > 1e11) {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) {
      return { date: ilDateFmt.format(d), time: ilTimeFmt.format(d) };
    }
  }
  return null;
}

export function formatShufersalSlot(s) {
  const fromParsed = formatSlotEpoch(s.fromHour ?? s.startTime);
  const toParsed = formatSlotEpoch(s.toHour ?? s.endTime);
  return {
    code: s.code,
    date: s.deliveryDate ?? s.date ?? fromParsed?.date ?? null,
    from: fromParsed?.time ?? s.fromHour ?? s.startTime ?? null,
    to: toParsed?.time ?? s.toHour ?? s.endTime ?? null,
    fee: s.deliveryCost?.value ?? s.price?.value ?? s.cost ?? null,
  };
}

export async function getShufersalDeliverySlots() {
  const fetchSlots = async () => {
    const [avail, selected] = await Promise.all([
      shufersalRequest("/timeSlot/preselection/getHomeDeliverySlots?amount=1.0"),
      shufersalRequest("/timeSlot/preselection/getSelectedTimeslot").catch(() => null),
    ]);
    const rawSlots = [];
    const collect = (obj) => {
      if (!obj || typeof obj !== "object") return;
      if (Array.isArray(obj)) {
        for (const item of obj) collect(item);
        return;
      }
      if (obj.code && (obj.startTime || obj.fromHour || obj.deliveryDate)) {
        rawSlots.push(obj);
        return;
      }
      for (const v of Object.values(obj)) {
        if (v && typeof v === "object") collect(v);
      }
    };
    collect(avail);
    return { rawSlots, selected };
  };

  let { rawSlots, selected } = await fetchSlots();
  // Shufersal occasionally returns empty slots until /cart/load warms the Hybris session
  if (!rawSlots.length) {
    await shufersalRequest("/cart/load?restoreCart=true", { allowHtml: true }).catch(() => null);
    ({ rawSlots, selected } = await fetchSlots());
  }
  const slots = rawSlots
    .filter((s) => s.available !== false && s.status !== "UNAVAILABLE" && s.status !== "FULL")
    .map(formatShufersalSlot)
    .sort((a, b) => `${a.date ?? ""} ${a.from ?? ""}`.localeCompare(`${b.date ?? ""} ${b.from ?? ""}`))
    .slice(0, 40);
  return {
    chain: "shufersal",
    selectedSlot: selected?.code ? formatShufersalSlot(selected) : null,
    availableCount: slots.length,
    slots,
  };
}

export async function openShufersalOrderForEdit(orderId) {
  const code = String(orderId || "").trim();
  if (!code) throw new Error("orderId is required to open a Shufersal order for editing.");
  await shufersalRequest(`/cart/cartFromOrder/${encodeURIComponent(code)}`, { allowHtml: true });
  const cart = await getShufersalCart().catch(() => null);
  return {
    chain: "shufersal",
    orderId: code,
    editMode: true,
    note: "Order loaded into your Shufersal cart for editing. Use grocery_fill_cart / grocery_update_cart_item / grocery_remove_from_cart to modify items, then confirm changes at checkoutUrl (or call grocery_order_details with action='cancel_edit' to discard).",
    ...(cart ? { cart } : {}),
    checkoutUrl: SHUFERSAL_CHECKOUT_URL,
  };
}

export async function cancelShufersalOrderEdit(orderId) {
  await shufersalRequest("/cart/remove", { method: "POST", allowHtml: true });
  return { chain: "shufersal", orderId: String(orderId || ""), editMode: false, canceledEdit: true };
}

export async function selectShufersalDeliverySlot(slotCode, { orderId = null } = {}) {
  const code = String(slotCode || "").trim();
  if (!code) throw new Error("slotCode is required to book/change a Shufersal delivery window.");
  if (orderId) {
    const oid = String(orderId).trim();
    await shufersalRequest(`/my-account/orders/${encodeURIComponent(oid)}/update/time-slot/home-delivery`, {
      method: "POST",
      body: { code, sourceOfSupply: "DIRECT" },
      allowHtml: true,
    });
    return {
      chain: "shufersal",
      orderId: oid,
      selected: true,
      slotCode: code,
    };
  }
  await shufersalRequest("/timeSlot/preselection/postHomeDeliverySlot", {
    method: "POST",
    body: { homeDeliveryTimeSlot: { code, sourceOfSupply: "DIRECT" } },
    allowHtml: true,
  });
  const selected = await shufersalRequest("/timeSlot/preselection/getSelectedTimeslot").catch(() => null);
  return {
    chain: "shufersal",
    selected: true,
    slotCode: code,
    selectedSlot: selected?.code ? formatShufersalSlot(selected) : null,
  };
}
