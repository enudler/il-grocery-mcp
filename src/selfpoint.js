import { getUserSession, getConnectLink } from "./session.js";
import { isDummyPromoSku } from "./db.js";

const UA = "Mozilla/5.0 (il-grocery-mcp)";
const TIMEOUT_MS = 15_000;

export const SELFPOINT_CHAINS = {
  tiv_taam: {
    retailerId: 1062,
    baseUrl: "https://www.tivtaam.co.il",
    defaultBranch: Number(process.env.TIV_TAAM_BRANCH_ID) || 943,
    name: "Tiv Taam",
    checkoutUrl: "https://www.tivtaam.co.il/checkout",
  },
  freshmarket: {
    retailerId: 1522,
    baseUrl: "https://www.freshmarket.co.il",
    defaultBranch: Number(process.env.FRESHMARKET_BRANCH_ID) || 2792,
    name: "Freshmarket",
    checkoutUrl: "https://www.freshmarket.co.il/checkout",
  },
};

const branchCache = new Map();

function cfgFor(chain) {
  const cfg = SELFPOINT_CHAINS[chain];
  if (!cfg) throw new Error(`Unsupported SelfPoint chain: ${chain}`);
  return cfg;
}

function authError(chain, reason) {
  const cfg = cfgFor(chain);
  const link = getConnectLink();
  const action = link
    ? `Open this one-time link to sign in to ${cfg.name} (no need to re-add the MCP): ${link}`
    : `Connect your ${cfg.name} session in the MCP settings.`;
  return new Error(`${reason} ${action}`);
}

function getAuth(chain) {
  const sess = getUserSession()?.[chain] ?? {};
  if (!sess.token && !sess.cookie) {
    throw authError(chain, `${cfgFor(chain).name} is not connected for this session.`);
  }
  return sess;
}

async function spRequest(chain, path, { method = "GET", body, requireAuth = true, authOverride = null } = {}) {
  const cfg = cfgFor(chain);
  const auth = authOverride ?? (requireAuth ? getAuth(chain) : {});
  const headers = {
    "User-Agent": UA,
    accept: "application/json, text/plain, */*",
    ...(body !== undefined ? { "Content-Type": "application/json;charset=UTF-8" } : {}),
    ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
    ...(auth.cookie ? { cookie: auth.cookie } : {}),
  };
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON
  }
  if (!res.ok) {
    if ((res.status === 401 || res.status === 403) && requireAuth && !authOverride) {
      throw authError(chain, `Your ${cfg.name} session expired or was rejected.`);
    }
    throw new Error(`${cfg.name} API HTTP ${res.status}: ${json?.error ?? json?.message ?? text.slice(0, 120)}`);
  }
  return { json, res };
}

export async function loginSelfpoint(chain, username, password) {
  const cfg = cfgFor(chain);
  const { json, res } = await spRequest(chain, `/v2/retailers/${cfg.retailerId}/sessions`, {
    method: "POST",
    requireAuth: false,
    body: { username, password },
  });
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const token = json?.token ?? json?.accessToken ?? json?.sessionToken ?? "";
  const userId = json?.user?.id ?? json?.userId ?? json?.id ?? null;
  if (!token && !cookie) {
    throw new Error(`${cfg.name} login did not return a session token (site may require CAPTCHA or OTP).`);
  }
  return {
    token,
    cookie,
    userId,
    branchId: json?.branchId ?? json?.user?.branchId ?? cfg.defaultBranch,
  };
}

export async function verifySelfpointToken(chain, rawToken, { userId: explicitUserId = null } = {}) {
  const cfg = cfgFor(chain);
  let cleaned = String(rawToken || "").trim();
  let parsedUserId = explicitUserId ? Number(explicitUserId) || String(explicitUserId).trim() : null;
  // Support pasting JSON object {"token":"...","userId":12345} from DevTools
  if (cleaned.startsWith("{")) {
    try {
      const obj = JSON.parse(cleaned);
      cleaned = String(obj.token ?? obj.accessToken ?? obj.sessionToken ?? "").trim();
      if (!parsedUserId && (obj.userId ?? obj.id)) parsedUserId = obj.userId ?? obj.id;
    } catch {}
  }
  cleaned = cleaned.replace(/^Bearer\s+/i, "");
  if (!cleaned) throw new Error(`Missing ${cfg.name} session token.`);
  const isCookie = cleaned.includes("=") && !cleaned.startsWith("eyJ") && cleaned.includes(";");
  const auth = isCookie ? { token: "", cookie: cleaned } : { token: cleaned, cookie: "" };
  let userId = parsedUserId;
  if (!userId && !isCookie && cleaned.split(".").length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(cleaned.split(".")[1], "base64url").toString("utf8"));
      userId = payload.userId ?? payload.user_id ?? payload.sub ?? payload.id ?? null;
    } catch {}
  }
  const { json } = await spRequest(chain, `/v2/retailers/${cfg.retailerId}/branches/${cfg.defaultBranch}/carts`, {
    authOverride: auth,
  });
  const cart = Array.isArray(json) ? json[0] : json?.carts?.[0] ?? json?.cart ?? json;
  return {
    ...auth,
    userId: userId ?? cart?.userId ?? null,
    branchId: cart?.branchId ?? cfg.defaultBranch,
  };
}

export async function findSelfpointBranches(chain, cityQuery = "") {
  const cfg = cfgFor(chain);
  const now = Date.now();
  const cached = branchCache.get(chain);
  let branches = cached?.branches;
  if (!branches || now - cached.at > 6 * 3600 * 1000) {
    const { json } = await spRequest(chain, `/v2/retailers/${cfg.retailerId}/branches`, { requireAuth: false });
    branches = json?.branches ?? [];
    if (branches.length) branchCache.set(chain, { at: now, branches });
  }
  const q = String(cityQuery || "").trim().toLowerCase();
  const list = q
    ? branches.filter((b) => {
        const areaText = Array.isArray(b.areas)
          ? b.areas.map((a) => (typeof a === "string" ? a : [a?.name, a?.city].filter(Boolean).join(" "))).join(" ")
          : "";
        const haystack = [b.name, b.city, b.location, areaText].filter(Boolean).join(" ").toLowerCase();
        return haystack.includes(q);
      })
    : branches;
  return {
    chain,
    totalBranches: branches.length,
    matched: list.length,
    ...(branches.length <= 3
      ? { note: `${cfg.name}'s upstream SelfPoint API currently exposes only ${branches.length} online delivery fulfillment hub(s).` }
      : {}),
    branches: list.slice(0, 10).map((b) => ({
      id: b.id,
      name: b.name,
      city: b.city,
      location: b.location,
      phone: b.phone,
      url: cfg.baseUrl,
    })),
  };
}

const extractSpName = (p) => {
  const n1 = p?.names?.["1"] ?? p?.names?.[1];
  if (typeof n1 === "string" && n1.trim()) return n1.trim();
  if (n1 && typeof n1 === "object") {
    const s = n1.short ?? n1.long;
    if (typeof s === "string" && s.trim()) return s.trim();
  }
  const n0 = p?.names?.[0];
  if (typeof n0 === "string" && n0.trim()) return n0.trim();
  return String(p?.localName ?? p?.name ?? "").trim();
};

export function parseSelfpointProduct(p) {
  const br = p?.branch ?? {};
  const rawStockStatus = {
    isOutOfStock: br.isOutOfStock ?? br.outOfStock ?? null,
    isActive: br.isActive ?? null,
    isVisible: br.isVisible ?? null,
    isAvailable: br.isAvailable ?? null,
    inStock: br.inStock ?? null,
  };
  let inStock = "unknown";
  if (br.isOutOfStock === true || br.outOfStock === true || br.isAvailable === false || br.inStock === false) {
    inStock = false;
  } else if (br.isOutOfStock === false || br.outOfStock === false || br.isAvailable === true || br.inStock === true) {
    inStock = true;
  }
  return {
    id: p.id,
    barcode: String(p.localBarcode ?? p.barcode ?? p.externalId ?? ""),
    name: extractSpName(p),
    price: br.regularPrice ?? p.price ?? null,
    salePrice: br.salePrice ?? null,
    isWeighable: Boolean(p.isWeighable),
    inStock,
    stockSource: "live_api",
    rawStockStatus,
  };
}

export function pickBestSelfpointMatch(query, items = [], { isBarcode = false } = {}) {
  const cleanPrice = (x) => x.price === null || x.price > 0.5;
  const valid = items.filter((x) => x && x.id && cleanPrice(x));
  if (!valid.length) return null;
  if (isBarcode) {
    const target = String(query || "").trim().replace(/^0+/, "");
    const exact = valid.filter((x) => String(x.barcode || "").trim().replace(/^0+/, "") === target);
    if (!exact.length) return null;
    return exact.find((x) => x.inStock === true) ?? exact.find((x) => x.inStock !== false) ?? exact[0];
  }
  const q = String(query || "");
  const FLAVOR_DERIV_RE = /בטעם|אבקת\s*חלבון|חלבון|משקה|מיץ|יוגורט|מעדן|גלידה|סוכרי|מסטיק/;
  const wantsDeriv = FLAVOR_DERIV_RE.test(q);
  const nonDeriv = wantsDeriv ? valid : valid.filter((x) => !FLAVOR_DERIV_RE.test(String(x.name || "")));
  const basePool = nonDeriv.length ? nonDeriv : valid;
  const wantsOrganic = /אורגני/.test(q);
  const nonOrg = wantsOrganic ? basePool : basePool.filter((x) => !/אורגני/.test(String(x.name || "")));
  const candidates = nonOrg.length ? nonOrg : basePool;
  return candidates.find((x) => x.inStock === true) ?? candidates.find((x) => x.inStock !== false) ?? candidates[0];
}

// `strict` (grocery_fill_cart): a 2xx reply that is not JSON throws instead of reading as no results.
export async function searchSelfpointCatalog(chain, query, { branchId, limit = 15, strict = false } = {}) {
  const cfg = cfgFor(chain);
  const sessBranch = getUserSession()?.[chain]?.branchId;
  const bid = branchId ?? sessBranch ?? cfg.defaultBranch;
  const fetchSize = Math.min(50, Math.max(limit * 3, 20));
  const { json } = await spRequest(
    chain,
    `/v2/retailers/${cfg.retailerId}/branches/${bid}/products?from=0&size=${encodeURIComponent(fetchSize)}&query=${encodeURIComponent(query)}`,
    { requireAuth: false },
  );
  if (strict && (json === null || typeof json !== "object")) throw new Error(`${cfg.name} sent an unexpected reply.`);
  const raw = json?.products ?? json?.items ?? (Array.isArray(json) ? json : []);
  const parsed = raw
    .map(parseSelfpointProduct)
    .filter((it) => {
      if (isDummyPromoSku({ barcode: it.barcode, name: it.name, price: it.price ?? 0 })) return false;
      if (it.price !== null && it.price <= 0.5) return false;
      if (it.rawStockStatus.isActive === false || it.rawStockStatus.isVisible === false) return false;
      return true;
    });
  const items = (parsed.length ? parsed : raw.map(parseSelfpointProduct)).slice(0, limit);
  return { chain, branchId: bid, total: json?.total ?? items.length, items };
}

export async function getSelfpointOrders(chain, { limit = 10 } = {}) {
  const cfg = cfgFor(chain);
  const auth = getAuth(chain);
  if (!auth.userId) throw authError(chain, `${cfg.name} userId missing from session.`);
  const { json } = await spRequest(
    chain,
    `/v2/retailers/${cfg.retailerId}/users/${encodeURIComponent(auth.userId)}/orders?size=${encodeURIComponent(limit)}&getLiveResults=true`,
  );
  const rows = json?.orders ?? json?.items ?? (Array.isArray(json) ? json : []);
  return {
    chain,
    total: rows.length,
    orders: rows.slice(0, limit).map((o) => ({
      orderId: String(o.id ?? o.orderId ?? ""),
      status: o.status ?? o.orderStatus ?? null,
      createdAt: o.createdAt ?? o.date ?? null,
      totalPrice: o.totalPrice ?? o.total ?? null,
      itemCount: o.lines?.length ?? o.itemsCount ?? null,
    })),
  };
}

export async function getSelfpointOrderDetails(chain, orderId) {
  const cfg = cfgFor(chain);
  const auth = getAuth(chain);
  if (!auth.userId) throw authError(chain, `${cfg.name} userId missing from session.`);
  const bid = auth.branchId ?? cfg.defaultBranch;
  const { json } = await spRequest(
    chain,
    `/v2/retailers/${cfg.retailerId}/branches/${bid}/users/${encodeURIComponent(auth.userId)}/orders/${encodeURIComponent(orderId)}`,
  );
  const lines = json?.lines ?? json?.items ?? [];
  return {
    chain,
    orderId: String(json?.id ?? orderId),
    status: json?.status ?? null,
    createdAt: json?.createdAt ?? null,
    totalPrice: json?.totalPrice ?? null,
    items: lines.map((l) => ({
      productId: String(l.product?.id ?? l.productId ?? ""),
      barcode: String(l.product?.localBarcode ?? l.barcode ?? ""),
      name: l.product?.names?.[1] ?? l.product?.names?.[0] ?? l.name ?? "",
      quantity: Number(l.quantity ?? 1),
      price: Number(l.price ?? l.unitPrice ?? 0) || null,
      totalPrice: Number(l.totalPrice ?? 0) || null,
    })),
  };
}

const COUPON_FIELDS = ["id", "code", "title", "description", "value", "discount", "discountType", "minPurchase", "startDate", "endDate", "expirationDate", "isActive", "isUsed"];

export async function getSelfpointCoupons(chain) {
  const cfg = cfgFor(chain);
  const auth = getAuth(chain);
  if (!auth.userId) throw authError(chain, `${cfg.name} userId missing from session.`);
  const bid = auth.branchId ?? cfg.defaultBranch;
  const { json } = await spRequest(
    chain,
    `/v2/retailers/${cfg.retailerId}/branches/${bid}/users/${encodeURIComponent(auth.userId)}/coupons`,
  );
  const list = json?.coupons ?? (Array.isArray(json) ? json : []);
  // ponytail: field names are unverified against a real response; widen COUPON_FIELDS if a coupon comes back bare.
  const coupons = list.map((c) => ({
    name: extractSpName(c),
    ...Object.fromEntries(COUPON_FIELDS.filter((k) => c?.[k] != null && typeof c[k] !== "object").map((k) => [k, c[k]])),
  }));
  return { chain, count: coupons.length, coupons };
}

function formatSelfpointCart(chain, cfg, cart) {
  const lines = (cart?.lines ?? cart?.items ?? []).filter((l) => l && !l.removed && l.type !== 2 && l.type !== 4);
  return {
    chain,
    cartId: cart?.id ?? null,
    totalPrice: cart?.totalPrice ?? cart?.total ?? null,
    itemCount: lines.length,
    items: lines.map((l) => ({
      productId: String(l.product?.id ?? l.retailerProductId ?? l.productId ?? ""),
      barcode: String(l.product?.localBarcode ?? l.product?.barcode ?? l.barcode ?? ""),
      name: extractSpName(l.product) || String(l.name ?? l.text ?? ""),
      quantity: Number(l.quantity ?? 1),
      price: Number(l.price ?? l.unitPrice ?? l.product?.branch?.regularPrice ?? 0) || null,
    })),
    checkoutUrl: cfg.checkoutUrl,
  };
}

export async function getSelfpointCart(chain) {
  const cfg = cfgFor(chain);
  const auth = getAuth(chain);
  const bid = auth.branchId ?? cfg.defaultBranch;
  const { json } = await spRequest(chain, `/v2/retailers/${cfg.retailerId}/branches/${bid}/carts`);
  const cart = Array.isArray(json) ? json[0] : json?.carts?.[0] ?? json?.cart ?? json;
  return formatSelfpointCart(chain, cfg, cart);
}

/**
 * Add or merge items into a SelfPoint (Tiv Taam / Freshmarket) cart using POST/PATCH /v2/retailers/:rid/branches/:bid/carts.
 */
export async function addToSelfpointCart(chain, items = []) {
  const cfg = cfgFor(chain);
  const auth = getAuth(chain);
  const bid = auth.branchId ?? cfg.defaultBranch;
  const current = await getSelfpointCart(chain).catch(() => ({ cartId: null, items: [] }));
  const existingQty = new Map((current.items ?? []).map((it) => [String(it.productId), Number(it.quantity) || 0]));

  const lines = items.map((it) => {
    const pid = Number(it.id ?? it.productId);
    const nextQty = (existingQty.get(String(pid)) ?? 0) + (Number(it.quantity) || 1);
    return {
      retailerProductId: pid,
      quantity: nextQty,
      soldBy: it.isWeighable ? "Weight" : "Unit",
      isCase: false,
      type: 1,
    };
  });

  const method = current.cartId ? "PATCH" : "POST";
  const path = `/v2/retailers/${cfg.retailerId}/branches/${bid}/carts${current.cartId ? `/${current.cartId}` : ""}`;
  const { json } = await spRequest(chain, path, { method, body: { lines } });
  const cart = Array.isArray(json) ? json[0] : json?.cart ?? json;
  return formatSelfpointCart(chain, cfg, cart);
}

export async function updateSelfpointCartItem(chain, productId, quantity) {
  const cfg = cfgFor(chain);
  const auth = getAuth(chain);
  const bid = auth.branchId ?? cfg.defaultBranch;
  const current = await getSelfpointCart(chain);
  const pid = Number(productId);
  const line =
    Number(quantity) <= 0
      ? { retailerProductId: pid, isCase: false, type: 1, delete: true }
      : { retailerProductId: pid, quantity: Number(quantity), soldBy: "Unit", isCase: false, type: 1 };
  const method = current.cartId ? "PATCH" : "POST";
  const path = `/v2/retailers/${cfg.retailerId}/branches/${bid}/carts${current.cartId ? `/${current.cartId}` : ""}`;
  const { json } = await spRequest(chain, path, { method, body: { lines: [line] } });
  const cart = Array.isArray(json) ? json[0] : json?.cart ?? json;
  return formatSelfpointCart(chain, cfg, cart);
}

export async function removeFromSelfpointCart(chain, productIds = []) {
  const cfg = cfgFor(chain);
  const auth = getAuth(chain);
  const bid = auth.branchId ?? cfg.defaultBranch;
  const current = await getSelfpointCart(chain);
  if (!current.cartId) return current;
  const lines = productIds.map((pid) => ({
    retailerProductId: Number(pid),
    isCase: false,
    type: 1,
    delete: true,
  }));
  const { json } = await spRequest(chain, `/v2/retailers/${cfg.retailerId}/branches/${bid}/carts/${current.cartId}`, {
    method: "PATCH",
    body: { lines },
  });
  const cart = Array.isArray(json) ? json[0] : json?.cart ?? json;
  return formatSelfpointCart(chain, cfg, cart);
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function parseSelfpointDeliverySlot(s) {
  const fmtHm = (iso) => {
    const m = String(iso || "").match(/T(\d{2}:\d{2})/);
    return m ? m[1] : null;
  };
  const dayIdx = Number(s.dayInWeek ?? s.day);
  return {
    code: String(s.id ?? ""),
    dayOfWeek: Number.isInteger(dayIdx) && dayIdx >= 0 && dayIdx <= 6 ? DAY_NAMES[dayIdx] : null,
    from: fmtHm(s.from ?? s.fromDisplay),
    to: fmtHm(s.to),
    fee: typeof s.deliveryTimePrice === "number" ? s.deliveryTimePrice : null,
    deliveryProductId: s.deliveryTimeProductId ?? s.deliveryProductId ?? null,
    areaId: s.branchAreaId ?? null,
  };
}

export async function getSelfpointDeliverySlots(chain, { city = "", branchId } = {}) {
  const cfg = cfgFor(chain);
  const now = Date.now();
  const cached = branchCache.get(chain);
  let branches = cached?.branches;
  if (!branches || now - cached.at > 6 * 3600 * 1000) {
    const { json } = await spRequest(chain, `/v2/retailers/${cfg.retailerId}/branches`, { requireAuth: false });
    branches = json?.branches ?? [];
    if (branches.length) branchCache.set(chain, { at: now, branches });
  }
  const q = String(city || "").trim().toLowerCase();
  let chosenBranch = null;
  let chosenArea = null;
  if (q) {
    for (const b of branches) {
      const hitArea = (b.areas ?? []).find((a) => String(a?.name || "").toLowerCase().includes(q));
      if (hitArea) {
        chosenBranch = b;
        chosenArea = hitArea;
        break;
      }
    }
  }
  if (!chosenBranch) {
    const targetBid = branchId ?? getUserSession()?.[chain]?.branchId ?? cfg.defaultBranch;
    chosenBranch = branches.find((b) => b.id === targetBid) ?? branches[0];
    chosenArea = (chosenBranch?.areas ?? []).find((a) => a?.id) ?? null;
  }
  if (!chosenBranch || !chosenArea?.id) {
    return { chain, city: city || null, branchId: chosenBranch?.id ?? null, availableCount: 0, slots: [] };
  }
  const { json } = await spRequest(
    chain,
    `/v2/retailers/${cfg.retailerId}/branches/${chosenBranch.id}/areas/${chosenArea.id}/delivery-times`,
    { requireAuth: false },
  );
  const raw = Array.isArray(json) ? json : json?.deliveryTimes ?? json?.slots ?? [];
  const slots = raw
    .filter((s) => s && s.isActive !== false && s.id)
    .map(parseSelfpointDeliverySlot)
    .filter((s) => s.from && s.to)
    .slice(0, 40);
  return {
    chain,
    branchId: chosenBranch.id,
    branchName: chosenBranch.name ?? null,
    areaId: chosenArea.id,
    areaName: chosenArea.name ?? null,
    availableCount: slots.length,
    slots,
  };
}

export async function clearSelfpointCart(chain) {
  const cfg = cfgFor(chain);
  const current = await getSelfpointCart(chain);
  if (!current.cartId || !(current.items?.length > 0)) {
    return { chain, cleared: true, checkoutUrl: cfg.checkoutUrl };
  }
  const pids = current.items.map((it) => it.productId).filter(Boolean);
  if (pids.length) {
    await removeFromSelfpointCart(chain, pids);
  }
  return { chain, cleared: true, checkoutUrl: cfg.checkoutUrl };
}
