import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A data folder of its own: these tests seed prices, and test files run at the same time.
process.env.GROCERY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "grocery-fresh-"));

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer } = await import("../src/index.js");
const { getDb, upsertChainPrices } = await import("../src/db.js");
const { priceFreshness } = await import("../src/freshness.js");

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const MILK = "7290000000101";
const BREAD = "7290000000102";
const EGGS = "7290000000103";
const BASKET = [{ query: MILK }, { query: BREAD }, { query: EGGS }];

function seed(chain, [milk, bread, eggs], [milkCode, breadCode, eggsCode] = [MILK, BREAD, EGGS]) {
  upsertChainPrices(getDb(), {
    chain,
    storeId: "1",
    fileName: "made-up.gz",
    items: [
      { barcode: milkCode, name: "חלב בדיקה 1 ליטר", price: milk, quantity: 1, unitQty: "ליטר" },
      { barcode: breadCode, name: "לחם בדיקה 750 גרם", price: bread, quantity: 750, unitQty: "גרם" },
      { barcode: eggsCode, name: "ביצים בדיקה 12 יחידות", price: eggs, quantity: 12, unitQty: "יחידות" },
    ],
  });
}

const setSyncedAt = (chain, at) => getDb().prepare("UPDATE sync_meta SET synced_at = ? WHERE chain = ?").run(at, chain);
const age = (chain, ms) => setSyncedAt(chain, new Date(Date.now() - ms).toISOString());

/** Every test starts from fresh prices and no network. */
function setup(t, fetchFake) {
  getDb().exec("DELETE FROM prices; DELETE FROM sync_meta");
  seed("shufersal", [5, 7, 12]);
  seed("victory", [6, 8, 13]);
  seed("tiv_taam", [7, 9, 14]);
  const realFetch = globalThis.fetch;
  const unexpected = [];
  globalThis.fetch = async (url, init) => {
    if (fetchFake) return fetchFake(String(url), init);
    unexpected.push(String(url));
    throw new Error("unexpected URL");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    assert.deepEqual(unexpected, []);
  });
}

async function call(name, args) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([createServer().connect(b), client.connect(a)]);
  const res = await client.callTool({ name, arguments: args });
  await client.close();
  assert.ok(!res.isError, res.content[0].text);
  const { text } = res.content[0];
  return text.startsWith("{") ? JSON.parse(text) : text;
}

const TOOLS = [
  ["grocery_search", { query: MILK }],
  ["grocery_compare_basket", { items: BASKET }],
  ["grocery_plan_shop", { items: BASKET }],
];

test("fresh prices: a date per chain and no warning", async (t) => {
  setup(t);
  for (const [name, args] of TOOLS) {
    const r = await call(name, args);
    assert.deepEqual(Object.keys(r.pricesSyncedAt), ["shufersal", "tiv_taam", "victory"], name);
    for (const at of Object.values(r.pricesSyncedAt)) assert.ok(Date.now() - Date.parse(at) < HOUR, name);
    assert.equal(r.stalePricesWarning, undefined, name);
  }
});

test("an old chain is named with its age, and the ranking does not change", async (t) => {
  setup(t);
  const before = [];
  for (const [name, args] of TOOLS) before.push(await call(name, args));
  age("shufersal", 3 * DAY + HOUR); // the cheapest one
  for (const [i, [name, args]] of TOOLS.entries()) {
    const r = await call(name, args);
    assert.equal(r.stalePricesWarning, "Prices older than 48 hours: shufersal (3 days). They may have changed.", name);
    assert.equal(Object.keys(r)[0], "stalePricesWarning", name);
    for (const key of ["results", "chains", "cheapestChain", "items", "recommended", "topDeliveryChains"]) {
      assert.deepEqual(r[key], before[i][key], `${name} ${key}`);
    }
  }
});

test("48 hours is the limit, and an unreadable date is unknown", (t) => {
  setup(t);
  const now = Date.parse("2026-01-10T12:00:00.000Z");
  const check = (at) => {
    setSyncedAt("shufersal", at);
    return priceFreshness(getDb(), ["shufersal"], { now });
  };
  assert.equal(check(new Date(now - 48 * HOUR).toISOString()).stalePricesWarning, undefined);
  assert.match(check(new Date(now - 48 * HOUR - 60_000).toISOString()).stalePricesWarning, /shufersal \(2 days\)/);
  const bad = check("not a date");
  assert.equal(bad.pricesSyncedAt.shufersal, "unknown");
  assert.match(bad.stalePricesWarning, /shufersal \(unknown age\)/);
});

test("several old chains share one warning; a chain filter leaves the others out", async (t) => {
  setup(t);
  age("victory", 12 * DAY + HOUR);
  age("shufersal", 3 * DAY + HOUR);
  const all = await call("grocery_compare_basket", { items: BASKET });
  assert.equal(all.stalePricesWarning, "Prices older than 48 hours: shufersal (3 days), victory (12 days). They may have changed.");
  const one = await call("grocery_search", { query: MILK, chain: "tiv_taam" });
  assert.deepEqual(Object.keys(one.pricesSyncedAt), ["tiv_taam"]);
  assert.equal(one.stalePricesWarning, undefined);
});

test("compact answers carry the dates only in the top-level map", async (t) => {
  setup(t);
  const text = JSON.stringify(await call("grocery_compare_basket", { items: BASKET, compact: true }));
  assert.equal(text.includes('"alternatives"'), false);
  assert.equal(text.match(/syncedAt/gi).length, 1);
});

test("an empty search and no synced data", async (t) => {
  setup(t);
  assert.deepEqual(await call("grocery_search", { query: "7290000000999" }), { pricesSyncedAt: {}, results: [] });
  getDb().exec("DELETE FROM prices; DELETE FROM sync_meta");
  for (const [name, args] of TOOLS) {
    assert.equal(await call(name, args), "No price data synced yet. Call grocery_sync_prices first.", name);
  }
});

const PRODUCTS = {
  [MILK]: { id: 1001, name: "חלב בדיקה 1 ליטר", price: 4 },
  [BREAD]: { id: 1002, name: "לחם בדיקה 750 גרם", price: 6 },
  [EGGS]: { id: 1003, name: "ביצים בדיקה 12 יחידות", price: 11 },
};

/** Answers the Rami Levy catalog search with made-up products; anything else fails. */
async function ramiLevy(url, init) {
  assert.equal(url, "https://www.rami-levy.co.il/api/catalog");
  const { q } = JSON.parse(init.body);
  const p = PRODUCTS[q];
  const data = p ? [{ id: p.id, barcode: q, name: p.name, price: { price: p.price }, available_in: [331], prop: { status: 2 } }] : [];
  return new Response(JSON.stringify({ data }));
}

const liveCompare = () => call("grocery_compare_basket", { items: BASKET, includeLiveRamiLevy: true, store: "331" });

test("live Rami Levy prices are marked live and get no warning", async (t) => {
  setup(t, ramiLevy);
  seed("rami_levy", [50, 70, 90]);
  age("rami_levy", 300 * DAY);
  age("victory", 3 * DAY + HOUR);
  const r = await liveCompare();
  assert.equal(r.splitBasketTip, undefined);
  assert.equal(r.pricesSyncedAt.rami_levy, "live");
  assert.equal(r.stalePricesWarning, "Prices older than 48 hours: victory (3 days). They may have changed.");
});

test("live Rami Levy with no synced row is live, not unknown", async (t) => {
  setup(t, ramiLevy);
  const r = await liveCompare();
  assert.equal(r.pricesSyncedAt.rami_levy, "live");
  assert.equal(r.stalePricesWarning, undefined);
});

test("failed live lookups do not mark Rami Levy live", async (t) => {
  setup(t, async () => {
    throw new Error("offline");
  });
  seed("rami_levy", [5, 7, 12]);
  age("rami_levy", 300 * DAY);
  const r = await liveCompare();
  assert.equal(r.pricesSyncedAt.rami_levy, undefined);
  assert.equal(r.stalePricesWarning, undefined);
});

test("a split tip built on synced Rami Levy prices says how old they are", async (t) => {
  setup(t, ramiLevy);
  seed("rami_levy", [100, 1, 100]);
  seed("shufersal", [1, 100, 1]);
  seed("victory", [100, 100, 100]);
  seed("tiv_taam", [100, 100, 100]);
  age("rami_levy", 3 * DAY + HOUR);
  const r = await liveCompare();
  assert.ok(r.splitBasketTip.chains.includes("rami_levy"));
  assert.equal(r.pricesSyncedAt.rami_levy, "live");
  assert.ok(Date.now() - Date.parse(r.pricesSyncedAt["rami_levy (splitBasketTip)"]) > 3 * DAY);
  assert.match(r.stalePricesWarning, /rami_levy \(splitBasketTip\) \(3 days\)/);
});

test("a re-sync that finishes during a network call does not give old prices a new date", async (t) => {
  let resynced = 0;
  setup(t, async (url, init) => {
    seed("victory", [60, 80, 130]);
    seed("rami_levy", [50, 70, 90]);
    resynced += 1;
    return url === "https://www.rami-levy.co.il/api/catalog" ? ramiLevy(url, init) : new Response("{}");
  });
  for (const [name, args] of [
    ["grocery_compare_basket", { items: BASKET, includeLiveRamiLevy: true, store: "331" }],
    ["grocery_plan_shop", { items: BASKET, city: "עיר בדיקה" }],
  ]) {
    seed("victory", [6, 8, 13]);
    age("victory", 300 * DAY + HOUR);
    const before = resynced;
    const r = await call(name, args);
    assert.ok(resynced > before, `${name} made no network call`);
    assert.ok(Date.now() - Date.parse(r.pricesSyncedAt.victory) > 300 * DAY, name);
    assert.match(r.stalePricesWarning, /victory \(300 days\)/, name);
  }
});

// The split tip draws only on the five best delivery chains, so bestExact is the way to get outside the first six.
test("the plan dates a chain that appears only as bestExact, outside the first six", async (t) => {
  setup(t);
  // Six chains sell only cheaper equivalents, under other barcodes; one sells the exact ones at a higher price.
  const equivalents = ["7290000000201", "7290000000202", "7290000000203"];
  for (const chain of ["shufersal", "victory", "tiv_taam", "rami_levy", "carrefour", "keshet"]) {
    seed(chain, [400, 400, 400], equivalents);
  }
  seed("hazi_hinam", [500, 500, 500]);
  age("hazi_hinam", 3 * DAY + HOUR);
  const r = await call("grocery_plan_shop", { items: BASKET, allowInStoreFallback: true });
  assert.equal(r.savingsSummary.bestExactSingle.chain, "hazi_hinam");
  assert.equal(r.topDeliveryChains.length, 6);
  const elsewhere = [
    r.recommended,
    r.savingsSummary.bestWithSwaps,
    r.savingsSummary.fastestExpress,
    ...r.topDeliveryChains,
  ].map((c) => c?.chain);
  assert.equal(elsewhere.includes("hazi_hinam"), false);
  assert.equal(r.splitBasketTip, undefined);
  assert.ok(Date.now() - Date.parse(r.pricesSyncedAt.hazi_hinam) > 3 * DAY);
  assert.equal(r.stalePricesWarning, "Prices older than 48 hours: hazi_hinam (3 days). They may have changed.");
});

test("the plan dates a cheaper chain that only the note names, outside the first six", async (t) => {
  setup(t);
  for (const chain of ["shufersal", "tiv_taam", "rami_levy", "carrefour", "keshet", "hazi_hinam"]) {
    seed(chain, [400, 400, 400]);
  }
  seed("victory", [6, 8, 10]); // the cheapest, but below its minimum order, so it is ranked last
  age("victory", 300 * DAY + HOUR);
  const r = await call("grocery_plan_shop", { items: BASKET, allowInStoreFallback: true });
  assert.match(r.cheapestChainNote, /victory was cheaper, but its basket of ₪24 is below/);
  const elsewhere = [
    r.recommended,
    r.savingsSummary.bestExactSingle,
    r.savingsSummary.bestWithSwaps,
    r.savingsSummary.fastestExpress,
    ...r.topDeliveryChains,
  ].map((c) => c?.chain);
  assert.equal(elsewhere.includes("victory"), false);
  assert.equal(r.splitBasketTip, undefined);
  assert.ok(Date.now() - Date.parse(r.pricesSyncedAt.victory) > 300 * DAY);
  assert.equal(r.stalePricesWarning, "Prices older than 48 hours: victory (300 days). They may have changed.");
});
