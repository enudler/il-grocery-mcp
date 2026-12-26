import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

// A data folder of its own: the tool tests use the shared database, and test files run at the same time.
process.env.GROCERY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "grocery-promo-"));

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer } = await import("../src/index.js");
const { syncAll } = await import("../src/feeds.js");
const { getDb, initDb, upsertChainPrices, upsertUserStaples, getSyncStatus, getPromosForBarcodes, searchProducts, findDeals, compareBasket } =
  await import("../src/db.js");

const MILK = "7290000041445";
// One chain per fetch style, with its store.
const STORES = { shufersal: "413", carrefour: "471", rami_levy: "001", wolt_market: "001" };
const CHAINS = Object.keys(STORES);

const promoDoc = (body) => `<Root><Promotions>${body}</Promotions></Root>`;
const PROMO = promoDoc(
  `<Promotion><PromotionID>1</PromotionID><PromotionDescription>מבצע</PromotionDescription><PromotionItems><PromotionItem><ItemCode>${MILK}</ItemCode><DiscountedPrice>5</DiscountedPrice></PromotionItem></PromotionItems></Promotion>`,
);

const BROKEN = {
  "http 500": () => new Response("no", { status: 500 }),
  timeout: () => {
    throw new DOMException("timed out", "TimeoutError");
  },
  "network error": () => {
    throw new Error("network down");
  },
  "zero bytes": () => new Response(""),
  "broken gzip": () => new Response(Buffer.from([0x1f, 0x8b, 1, 2, 3])),
  "html page": () => new Response("<html><body>Sign in</body></html>"),
  "truncated xml": () => new Response(PROMO.slice(0, -30)),
  "unknown layout": () => new Response(promoDoc("<Sale><Id>1</Id></Sale>")),
};

/** `modes[chain]`: { price: "fail", value, promo: a BROKEN key | "none" | "empty" | "otherStore" } */
function stubFeeds(t, modes) {
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  t.mock.method(console, "error", () => {});
  let cerberusChain = "rami_levy";
  const fileName = (chain, kind, mode) => `${kind}7290-001-${mode === "otherStore" ? "002" : STORES[chain]}-20261224-0000.gz`;
  const listed = (chain) => {
    const { promo } = modes[chain] ?? {};
    return [fileName(chain, "PriceFull"), ...(promo === "none" ? [] : [fileName(chain, "PromoFull", promo)])];
  };
  const links = (names, base = "") => names.map((n) => `<a href="${base}${n}">f</a>`).join("");
  const download = (chain, isPromo) => {
    const m = modes[chain] ?? {};
    if (isPromo) {
      if (BROKEN[m.promo]) return BROKEN[m.promo]();
      return new Response(zlib.gzipSync(m.promo === "empty" ? promoDoc("") : PROMO));
    }
    if (m.price === "fail") throw new Error("network down");
    const xml = `<Items><Item><ItemCode>${MILK}</ItemCode><ItemName>חלב</ItemName><ItemPrice>${m.value ?? 10}</ItemPrice></Item></Items>`;
    return new Response(zlib.gzipSync(xml));
  };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const isPromo = url.includes("PromoFull");
    if (url.includes("publishedprices")) {
      if (url.endsWith("/file/json/dir")) {
        const search = new URLSearchParams(init.body).get("sSearch");
        return Response.json({ aaData: listed(cerberusChain).filter((n) => n.startsWith(search.slice(0, 5))).map((name) => ({ name })) });
      }
      if (url.includes("/file/d/")) return download(cerberusChain, isPromo);
      return new Response('<meta name="csrftoken" content="x">');
    }
    if (url.includes("shufersal")) {
      const isList = url.includes("catID=");
      const promoList = url.includes("catID=4");
      if (!isList) return download("shufersal", isPromo);
      const name = listed("shufersal").find((n) => n.startsWith(promoList ? "Promo" : "Price"));
      return new Response(name ? links([name], "https://files.shufersal.test/") : "");
    }
    if (url === "https://prices.carrefour.co.il/") return new Response(`const path = '20261224'; ${listed("carrefour").join(" ")}`);
    if (url.includes("carrefour")) return download("carrefour", isPromo);
    if (url.endsWith("index.html")) return new Response('<a href="2026-12-24.html">d</a>');
    if (url.endsWith("2026-12-24.html")) return new Response(links(listed("wolt_market")));
    return download("wolt_market", isPromo);
  };
}

const freshDb = (file = ":memory:") => {
  const db = initDb(file);
  upsertUserStaples(db, "a", [{ query: MILK }]);
  return db;
};
const meta = (db, chain) => getSyncStatus(db).find((s) => s.chain === chain);
const state = (db, chain) => ({
  price: db.prepare("SELECT price FROM prices WHERE chain = ?").get(chain)?.price,
  promos: db.prepare("SELECT COUNT(*) AS n FROM promos WHERE chain = ?").get(chain).n,
  status: meta(db, chain).promoStatus,
});
const historyRows = (db, chain) => db.prepare("SELECT COUNT(*) AS n FROM price_history WHERE chain = ?").get(chain).n;
const sync = (db, chains = CHAINS) => syncAll({ chains, db });

test("a failed promotions download keeps new prices and drops old promotions", async (t) => {
  for (const chain of CHAINS) {
    for (const mode of [...Object.keys(BROKEN), "none"]) {
      const modes = {};
      stubFeeds(t, modes);
      const db = freshDb();
      await sync(db, [chain]);
      assert.deepEqual(state(db, chain), { price: 10, promos: 1, status: "ok" }, chain);
      const { promoSyncedAt } = meta(db, chain);
      db.exec("DELETE FROM price_history");

      modes[chain] = { promo: mode, value: 11 };
      const [result] = await sync(db, [chain]);
      const label = `${chain}: ${mode}`;
      assert.deepEqual(state(db, chain), { price: 11, promos: 0, status: "failed" }, label);
      assert.deepEqual([result.promoCount, result.promoStatus, Boolean(result.promoError)], [null, "failed", true], label);
      assert.equal(meta(db, chain).promoSyncedAt, promoSyncedAt, label);
      assert.equal(meta(db, chain).promoStoreId, "", label);
      assert.equal(historyRows(db, chain), 0, label);
      db.close();
    }
  }
});

test("a valid empty file clears promotions, and a later success restores them", async (t) => {
  const modes = {};
  stubFeeds(t, modes);
  const db = freshDb();
  await sync(db);
  db.exec("DELETE FROM price_history");
  for (const chain of CHAINS) modes[chain] = { promo: "empty" };
  await sync(db);
  for (const chain of CHAINS) {
    assert.deepEqual(state(db, chain), { price: 10, promos: 0, status: "ok" }, chain);
    assert.equal(historyRows(db, chain), 1, chain);
    modes[chain] = { promo: "http 500" };
  }
  await sync(db);
  for (const chain of CHAINS) modes[chain] = {};
  await sync(db);
  for (const chain of CHAINS) assert.deepEqual(state(db, chain), { price: 10, promos: 1, status: "ok" }, chain);
});

test("prices and promotions change together or not at all, and survive a restart", async (t) => {
  const modes = {};
  stubFeeds(t, modes);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "grocery-promo-db-")), "prices.sqlite");
  const db = freshDb(file);
  await sync(db, ["shufersal"]);
  const before = { ...state(db, "shufersal") };

  modes.shufersal = { price: "fail" };
  await sync(db, ["shufersal"]);
  assert.deepEqual(state(db, "shufersal"), before);

  db.exec("CREATE TRIGGER boom BEFORE INSERT ON promos BEGIN SELECT RAISE(ABORT, 'boom'); END");
  modes.shufersal = { value: 12 };
  const [result] = await sync(db, ["shufersal"]);
  assert.match(result.error, /boom/);
  assert.deepEqual(state(db, "shufersal"), before);
  const saved = meta(db, "shufersal");
  db.close();
  const reopened = initDb(file);
  assert.deepEqual(meta(reopened, "shufersal"), saved);
  assert.deepEqual(state(reopened, "shufersal"), before);
  reopened.close();
});

test("promotions from another branch are labelled and stay out of history", async (t) => {
  const modes = {};
  stubFeeds(t, modes);
  for (const [mode, label] of [["otherStore", "002"], [undefined, undefined]]) {
    for (const chain of CHAINS) {
      modes[chain] = { promo: mode };
      const db = freshDb();
      await sync(db, [chain]);
      assert.equal(getPromosForBarcodes(db, [MILK]).get(`${chain}:${MILK}`)[0].otherBranchStoreId, label, chain);
      assert.equal(searchProducts(db, MILK)[0].prices[chain].promos[0].otherBranchStoreId, label, chain);
      assert.equal(findDeals(db)[0].otherBranchStoreId, label, chain);
      const cell = compareBasket(db, [{ query: MILK }], { chains: [chain] }).items[0].perChain[chain];
      assert.equal(cell.appliedPromo.otherBranchStoreId, label, chain);
      assert.equal(historyRows(db, chain), mode ? 0 : 1, chain);
      db.close();
    }
  }
});

async function call(name, args) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([createServer().connect(b), client.connect(a)]);
  const res = await client.callTool({ name, arguments: args });
  await client.close();
  assert.ok(!res.isError, res.content[0].text);
  return JSON.parse(res.content[0].text);
}

test("answers name the chain whose promotions are missing", async () => {
  const priceData = { chain: "rami_levy", storeId: "001", fileName: "f", items: [{ barcode: MILK, name: "חלב", price: 10 }] };
  upsertUserStaples(getDb(), "local", [{ query: MILK }]);
  const tools = [
    ["grocery_search", { query: MILK }],
    ["grocery_compare_basket", { items: [{ query: MILK }] }],
    ["grocery_plan_shop", { items: [{ query: MILK }] }],
    ["grocery_find_deals", {}],
    ["grocery_staples_deals", {}],
    ["grocery_find_cheaper_alternatives", { query: MILK, verifyStock: false }],
  ];
  upsertChainPrices(getDb(), priceData, { status: "failed", error: "HTTP 500" });
  for (const [name, args] of tools) assert.match((await call(name, args)).promoWarning ?? "", /rami_levy/, name);
  upsertChainPrices(getDb(), priceData, { status: "ok", promos: [], storeId: "001" });
  for (const [name, args] of tools) assert.equal((await call(name, args)).promoWarning, undefined, name);
});
