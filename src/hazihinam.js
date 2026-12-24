import { getUserSession, getConnectLink } from "./session.js";

const PROXY_BASE = "https://shop.hazi-hinam.co.il/proxy";
const API_BASE = `${PROXY_BASE}/api`;
export const HAZI_HINAM_CHECKOUT_URL = "https://shop.hazi-hinam.co.il/checkout";
const UA = "Mozilla/5.0 (il-grocery-mcp)";
const TIMEOUT_MS = 15_000;
const DAY_MS = 24 * 3600 * 1000;
const WARN_BEFORE_MS = 14 * DAY_MS;

export class HaziHinamSignInError extends Error {}

function connectAction() {
  const link = getConnectLink();
  return link
    ? `Open this one-time link to sign in to Hazi Hinam (no need to re-add the MCP): ${link}`
    : "Connect your Hazi Hinam account via OAuth.";
}

function renewalSteps() {
  const link = getConnectLink();
  return [
    "To renew it:",
    link ? `1. Open this one-time link (valid 15 minutes): ${link}` : "1. Open the server's sign-in page",
    "2. Log in on https://shop.hazi-hinam.co.il",
    "3. In DevTools > Application > Cookies, copy the value of H_Authentication",
    "4. Paste it in the Hazi Hinam tab of that page. Do not paste it in the chat.",
  ].join("\n");
}

const expiredError = () => new HaziHinamSignInError(`Your Hazi Hinam sign-in has expired. ${renewalSteps()}`);

// The expiry date the cookie itself states, or null. Never estimated: `expires_in` alone has no known start.
// The field names are an assumption about the cookie (URL-encoded JSON); an unknown shape gives null.
export function haziHinamCookieExpiry(cookie) {
  try {
    const data = JSON.parse(decodeURIComponent(cookie));
    for (const value of [data[".expires"], data.expires, data.expires_at]) {
      // Date.parse also takes bare numbers ("3600" is a year to it), so ask for a year and something beside it.
      if (typeof value !== "string" || !/\d{4}/.test(value) || !/\D/.test(value)) continue;
      const time = Date.parse(value);
      if (!Number.isNaN(time)) return new Date(time);
    }
    const { exp } = JSON.parse(Buffer.from(data.access_token.split(".")[1], "base64url").toString("utf8"));
    const date = new Date(typeof exp === "number" ? exp * 1000 : NaN);
    return Number.isNaN(date.getTime()) ? null : date;
  } catch {
    // Not that shape. The error is dropped: JSON.parse quotes its input.
    return null;
  }
}

function getAuth() {
  const sess = getUserSession().hazi_hinam ?? {};
  if (!sess.authCookie) throw new Error(`Hazi Hinam is not connected for this session. ${connectAction()}`);
  return sess;
}

// Password login needs a browser-solved reCAPTCHA, so the user pastes the site's HttpOnly H_Authentication cookie.
// ponytail: no refresh; the cookie lasts ~6 months, re-paste when it expires.
export async function verifyHaziHinamCookie(pasted) {
  // Checked before fetch: its "invalid header value" error quotes the whole cookie.
  if (/[^\x20-\x7e]/.test(pasted)) throw new Error("That is not a valid cookie value.");
  const auth = { authCookie: pasted.match(/H_Authentication=([^;\s]+)/)?.[1] ?? pasted };
  try {
    return await requireSignedIn(auth);
  } catch (e) {
    if (!(e instanceof HaziHinamSignInError)) throw e;
    throw new Error("That Hazi Hinam cookie is not from a logged-in session (it may have expired). Log in on the site and copy H_Authentication again.");
  }
}

// Every operation asks who is signed in first, so an empty cart is only believed, and a change only sent, for a
// live sign-in. A request with no cookie gets 401; what an expired one gets is unseen, so a reply without UserInfo
// counts as signed out too.
async function requireSignedIn(auth = getAuth()) {
  const expiry = haziHinamCookieExpiry(auth.authCookie);
  if (expiry && expiry.getTime() <= Date.now()) throw expiredError();
  const info = await hhRequest("user/info", { auth });
  if (!info?.Results?.UserInfo) throw expiredError();
  return auth;
}

/** The session's sign-in state for grocery_sync_status, or null when Hazi Hinam is not linked. Never throws. */
export async function getHaziHinamSignInStatus() {
  const auth = getUserSession().hazi_hinam;
  if (!auth?.authCookie) return null;
  let state = "signed_in";
  let message;
  try {
    await requireSignedIn(auth);
  } catch (e) {
    state = e instanceof HaziHinamSignInError ? "expired" : "unknown";
    message = e.message;
  }
  const expiry = haziHinamCookieExpiry(auth.authCookie);
  const left = expiry ? expiry.getTime() - Date.now() : null;
  const days = expiry ? Math.floor(left / DAY_MS) : null;
  const when = days < 1 ? "today" : `in ${days} day${days === 1 ? "" : "s"}`;
  const warn = state !== "expired" && expiry && left <= WARN_BEFORE_MS;
  return {
    state,
    expiresAt: expiry?.toISOString() ?? null,
    daysLeft: days,
    ...(warn ? { warning: `Your Hazi Hinam sign-in expires ${when}. ${renewalSteps()}` } : {}),
    ...(message ? { message } : {}),
  };
}

// Server text can echo the request back, so the cookie is cut out of it before it reaches an error.
function redact(text, cookie) {
  let decoded = "";
  let token = "";
  try {
    decoded = decodeURIComponent(cookie);
    token = JSON.parse(decoded).access_token;
  } catch {
    // Not URL-encoded JSON (and JSON.parse errors quote their input, so they stop here).
  }
  return [cookie, decoded, token]
    .filter((secret) => typeof secret === "string" && secret)
    .reduce((out, secret) => out.replaceAll(secret, "[redacted]"), String(text));
}

async function hhRequest(path, { method = "GET", body, auth = getAuth() } = {}) {
  let res;
  let text;
  try {
    res = await fetch(`${API_BASE}/${path}`, {
      method,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "User-Agent": UA,
        Accept: "application/json",
        "Content-Type": "application/json; charset=utf-8",
        Cookie: `H_Authentication=${auth.authCookie}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    text = await res.text();
  } catch (e) {
    // The original error is dropped on purpose: it can quote the Cookie header.
    throw new Error(e?.name === "TimeoutError" ? "Hazi Hinam did not answer in time." : "Could not reach Hazi Hinam.");
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON
  }
  if (res.status === 401 || res.status === 403) {
    throw expiredError();
  }
  if (!res.ok) {
    const detail = json?.Message ?? json?.message;
    throw new Error(`Hazi Hinam API HTTP ${res.status}${detail ? `: ${redact(detail, auth.authCookie)}` : ""}`);
  }
  // An unreadable reply must not read as an empty cart or list. The DELETE reply body is unused.
  if (method !== "DELETE" && (json === null || typeof json !== "object")) {
    throw new Error("Hazi Hinam sent an unexpected reply.");
  }
  return json;
}

function mapItem(it) {
  return {
    id: String(it.Id),
    barcode: String(it.BarKod ?? ""),
    name: it.Name ?? "",
    price: Number(it.Price_NET) || null,
    quantityType: it.Cart?.ItemQuantityType ?? it.ItemQuantityTypes?.Types?.[0]?.Type ?? 1,
  };
}

// `strict` (grocery_fill_cart): a reply with IsOK: false throws instead of reading as no results.
export async function searchHaziHinamOnline(query, { limit = 15, strict = false } = {}) {
  const auth = await requireSignedIn();
  const data = await hhRequest("item/getItemsBySearch", {
    method: "POST",
    body: {
      Paging: { Page: 1, PageSize: limit },
      Object: { SearchPhrase: query, SearchPhrases: [], ItemGroupping: false },
    },
  });
  if (strict && data.IsOK === false) {
    throw new Error(`Hazi Hinam search failed: ${redact(data.ErrorResponse?.ErrorDescription ?? "unknown error", auth.authCookie)}`);
  }
  const items = (data?.Results?.Items ?? []).slice(0, limit).map((it) => ({
    ...mapItem(it),
    inStock: it.IsInStock ?? "unknown",
    stockSource: "live_api",
    rawStockStatus: { IsInStock: it.IsInStock ?? null },
  }));
  return { chain: "hazi_hinam", total: items.length, items };
}

export async function getHaziHinamDeliverySlots() {
  await requireSignedIn();
  const data = await hhRequest("delivery/getNextDeliveries");
  const raw = data?.Results ?? data?.Deliveries ?? (Array.isArray(data) ? data : []);
  const list = Array.isArray(raw) ? raw : Object.values(raw).flat();
  const slots = list
    .filter((s) => s && s.IsAvailable !== false && s.Available !== false)
    .slice(0, 40)
    .map((s) => ({
      code: String(s.Id ?? s.DeliveryId ?? s.SlotId ?? ""),
      date: s.Date ?? s.DeliveryDate ?? null,
      from: s.FromHour ?? s.StartTime ?? null,
      to: s.ToHour ?? s.EndTime ?? null,
      fee: s.Price ?? s.DeliveryPrice ?? null,
    }));
  return { chain: "hazi_hinam", availableCount: slots.length, slots };
}

export async function getHaziHinamOrders({ limit = 10 } = {}) {
  await requireSignedIn();
  const data = await hhRequest("order/history");
  const rows = data?.Results ?? data?.Orders ?? (Array.isArray(data) ? data : []);
  return {
    chain: "hazi_hinam",
    total: rows.length,
    orders: rows.slice(0, limit).map((o) => ({
      orderId: String(o.OrderId ?? o.Id ?? ""),
      status: o.StatusName ?? o.Status ?? null,
      createdAt: o.OrderDate ?? o.CreatedDate ?? null,
      deliveryDate: o.DeliveryDate ?? null,
      totalPrice: Number(o.TotalPrice ?? o.Total ?? 0) || null,
      itemCount: o.ItemsCount ?? o.Items?.length ?? null,
    })),
  };
}

export async function getHaziHinamCart() {
  await requireSignedIn();
  const data = await hhRequest("item/getItemsInCart");
  const items = (data?.Results?.CartItems?.Items ?? []).map((it) => ({
    ...mapItem(it),
    quantity: it.Cart?.Quantity ?? 0,
    lineTotal: it.Calculated_Price_NET ?? null,
  }));
  return {
    chain: "hazi_hinam",
    itemCount: items.length,
    subtotal: Math.round(items.reduce((sum, it) => sum + (it.lineTotal ?? 0), 0) * 100) / 100,
    items,
    checkoutUrl: HAZI_HINAM_CHECKOUT_URL,
  };
}

// The site's endpoint sets an absolute quantity; 0 removes the item.
async function setCartQuantity({ id, quantity, quantityType = 1 }) {
  const auth = getAuth();
  const data = await hhRequest("item/addItemToCart", {
    method: "POST",
    auth,
    body: { Object: { ItemId: Number(id), Quantity: quantity, Type: quantityType, IsCalculateCart: true } },
  });
  if (!data?.IsOK) throw new Error(`Hazi Hinam cart update failed: ${redact(data?.ErrorResponse?.ErrorDescription ?? "unknown error", auth.authCookie)}`);
}

export async function addToHaziHinamCart(items, onAdded) {
  const inCart = new Map((await getHaziHinamCart()).items.map((it) => [it.id, it.quantity]));
  for (const it of items) {
    await setCartQuantity({ ...it, quantity: it.quantity + (inCart.get(String(it.id)) ?? 0) });
    onAdded?.();
  }
  return getHaziHinamCart();
}

export async function removeFromHaziHinamCart(ids) {
  const wanted = new Set(ids.map(String));
  for (const it of (await getHaziHinamCart()).items) {
    if (wanted.has(it.id)) await setCartQuantity({ ...it, quantity: 0 });
  }
  return getHaziHinamCart();
}

export async function clearHaziHinamCart() {
  await requireSignedIn();
  await hhRequest("item/removeItemsInCart", { method: "DELETE" });
  return { chain: "hazi_hinam", cleared: true, checkoutUrl: HAZI_HINAM_CHECKOUT_URL };
}
