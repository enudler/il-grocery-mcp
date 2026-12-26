import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.GROCERY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "grocery-kinds-live-"));
process.env.GROCERY_ALLOW_WRITES = "true";

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer, findSameStoreAlternatives } = await import("../src/index.js");
const { filterAndRankRamiLevyLiveItems } = await import("../src/ramilevy.js");
const { runWithUserSession } = await import("../src/session.js");

const QUERY = 'שמן זית 750 מ"ל';
const CANOLA = { id: 1, name: "שמן קנולה עץ הזית 750 מל" };
const OLIVE = { id: 2, name: "שמן זית כתית 750 מל" };
const jwt = `h.${Buffer.from(JSON.stringify({ id: 1 })).toString("base64url")}.s`;
const reply = (body) => new Response(typeof body === "string" ? body : JSON.stringify(body));

test("Rami Levy live results keep only the kind asked for, even when that leaves none", () => {
  assert.deepEqual(filterAndRankRamiLevyLiveItems(QUERY, [CANOLA]), []);
  assert.deepEqual(filterAndRankRamiLevyLiveItems(QUERY, [CANOLA, OLIVE]), [OLIVE]);
});

test("same-store suggestions keep the kind asked for, whatever name the request carries", async () => {
  const liveSearch = async () => [CANOLA, OLIVE].map((it) => ({ ...it, inStock: true, price: 5 }));
  for (const req of [{ query: QUERY }, { query: QUERY, name: "עץ הזית 750" }]) {
    const { alternatives } = await findSameStoreAlternatives(null, "shufersal", req, { liveSearch });
    assert.deepEqual(alternatives.map((a) => a.name), [OLIVE.name]);
  }
});

// Each store answers every search with `shelf`, in that order, and accepts whatever is sent to its cart.
const selfpoint = (chain) => ({
  session: { [chain]: { token: "fake" } },
  search: (url) => url.pathname.endsWith("/products"),
  found: (shelf) => ({ products: shelf.map((p) => ({ id: p.id, names: { 1: p.name }, branch: { regularPrice: 5 } })) }),
  other: () => ({ id: 9, lines: [] }),
  added: (url, body) => body?.lines?.filter((l) => !l.delete).map((l) => l.retailerProductId) ?? [],
});

const STORES = {
  shufersal: {
    session: { shufersal: { cookie: "c=1", csrfToken: "t" } },
    search: (url) => url.pathname.endsWith("/search/results"),
    found: (shelf) => ({ results: shelf.map((p) => ({ code: `P_${p.id}`, name: p.name, stock: { stockLevelStatus: "inStock" } })) }),
    other: () => ({ entries: [] }),
    added: (url, body) => (url.pathname.endsWith("/cart/add") ? [Number(body.productCode.slice(2))] : []),
  },
  hazi_hinam: {
    session: { hazi_hinam: { authCookie: "fake" } },
    search: (url) => url.pathname.endsWith("/getItemsBySearch"),
    found: (shelf) => ({ Results: { Items: shelf.map((p) => ({ Id: p.id, Name: p.name, IsInStock: true })) } }),
    other: () => ({ IsOK: true, Results: { UserInfo: { Id: 1 }, CartItems: { Items: [] } } }),
    added: (url, body) => (url.pathname.endsWith("/addItemToCart") ? [body.Object.ItemId] : []),
  },
  rami_levy: {
    session: { ramiLevy: { apiKey: jwt } },
    search: (url) => url.pathname === "/api/catalog",
    found: (shelf) => ({ data: shelf.map((p) => ({ id: p.id, barcode: `b${p.id}`, name: p.name, available_in: [331], prop: { status: 2 } })) }),
    other: () => ({ data: { cart: { items: {} } }, items: [] }),
    added: (url, body) => (url.pathname === "/api/v2/cart" ? Object.keys(body.items).map(Number) : []),
  },
  tiv_taam: selfpoint("tiv_taam"),
  freshmarket: selfpoint("freshmarket"),
};

async function callTool(t, chain, shelf, name, args) {
  const store = STORES[chain];
  const added = [];
  const writes = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (raw, init = {}) => {
    const url = new URL(String(raw));
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (store.search(url)) return reply(store.found(shelf));
    if (init.method && init.method !== "GET" && /cart|removeItems|addItem/i.test(url.pathname)) writes.push(url.pathname);
    added.push(...store.added(url, body));
    return reply(store.other());
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const result = await runWithUserSession({ data: store.session }, async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([createServer().connect(a), client.connect(b)]);
    const r = await client.callTool({ name, arguments: args });
    await client.close();
    return r;
  });
  globalThis.fetch = realFetch;
  assert.ok(!result.isError, result.content[0].text);
  return { json: JSON.parse(result.content[0].text), added, writes };
}

const fill = (t, chain, shelf, mode = "merge") =>
  callTool(t, chain, shelf, "grocery_fill_cart", { chain, mode, items: [{ query: QUERY }], ...(chain === "rami_levy" ? { store: "331" } : {}) });

for (const chain of Object.keys(STORES)) {
  test(`${chain}: the cart gets the olive oil although the store lists canola first`, async (t) => {
    const { json, added } = await fill(t, chain, [CANOLA, OLIVE]);
    assert.deepEqual(added, [OLIVE.id]);
    assert.deepEqual(json.added.map((a) => a.matched), [OLIVE.name]);
  });

  test(`${chain}: with only canola the item is not found and a replace leaves the cart`, async (t) => {
    const { json, writes } = await fill(t, chain, [CANOLA], "replace");
    assert.deepEqual(writes, []);
    assert.deepEqual(json.added, []);
    assert.deepEqual(json.notFound.map((n) => [n.query, n.alternatives]), [[QUERY, []]]);
  });

  test(`${chain}: live search returns only the kind asked for`, async (t) => {
    const { json } = await callTool(t, chain, [CANOLA, OLIVE], "grocery_live_search", { chain, query: QUERY });
    assert.deepEqual(json.items.map((i) => i.name), [OLIVE.name]);
  });
}
