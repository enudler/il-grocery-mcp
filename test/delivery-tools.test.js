import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A private data folder, set before the server modules load: these tests write prices and staples.
process.env.GROCERY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-tools-"));

test("plan_shop and staples_deals say why a cheaper chain was passed over", async (t) => {
  const { CHAIN_PROFILES, getDb, upsertChainPrices } = await import("../src/db.js");
  const { createServer } = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  const original = CHAIN_PROFILES.hazi_hinam;
  CHAIN_PROFILES.hazi_hinam = { ...original, minOrder: 100, minOrderSource: "https://example.test/terms", minOrderCheckedAt: "2026-12-24" };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("no network in tests");
  };
  t.after(() => {
    CHAIN_PROFILES.hazi_hinam = original;
    globalThis.fetch = realFetch;
  });

  for (const [chain, price] of [["hazi_hinam", 90], ["shufersal", 110]]) {
    upsertChainPrices(getDb(), {
      chain,
      storeId: "1",
      channel: "online",
      fileName: "test.xml",
      items: [{ barcode: "7290000000017", name: "קפה שחור טחון", price }],
    });
  }

  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  t.after(() => client.close());
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const items = [{ query: "קפה שחור טחון", quantity: 1 }];
  const passedOver = /hazi_hinam was cheaper.*minimum order/;

  const plan = await call("grocery_plan_shop", { items });
  assert.equal(plan.recommended.chain, "shufersal");
  assert.match(plan.cheapestChainNote, passedOver);

  await call("grocery_staples_save", { items });
  const deals = await call("grocery_staples_deals", {});
  assert.equal(deals.cheapestDeliveryChain, "shufersal");
  assert.match(deals.cheapestChainNote, passedOver);
});

test("tools answer without a cheapest chain, and the live merge re-ranks cleanly", async (t) => {
  const { getDb, upsertChainPrices } = await import("../src/db.js");
  const { createServer } = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  // Rami Levy's catalog search answers with `live`, keyed by the query; `null` means the lookup fails.
  let live = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!live || url !== "https://www.rami-levy.co.il/api/catalog") throw new Error("no network in tests");
    const { q } = JSON.parse(init.body);
    const p = live[q];
    const data = p ? [{ id: p.id, barcode: String(7290000002000 + p.id), name: p.name, price: { price: p.price }, available_in: [331], prop: { status: 2 } }] : [];
    return new Response(JSON.stringify({ data }));
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const db = getDb();
  db.exec("DELETE FROM prices; DELETE FROM sync_meta");
  const names = ["קפה בשקית", "שמן בבקבוק", "רוטב עגבניות"];
  const seed = (chain, first, sizes, prices) =>
    upsertChainPrices(db, {
      chain,
      storeId: "1",
      channel: "online",
      fileName: "test.xml",
      items: names.map((name, i) => ({ barcode: String(7290000003000 + first + i), name: `${name} ${sizes[i]}`.trim(), price: prices[i] })),
    });

  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  t.after(() => client.close());
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, undefined, res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  const items = names.map((query) => ({ query, quantity: 1 }));

  // No sizes at all and different barcodes: nothing can be compared. wolt_market is an express chain.
  seed("shufersal", 10, ["", "", ""], [10, 10, 10]);
  seed("wolt_market", 20, ["", "", ""], [11, 11, 11]);
  for (const priority of ["balanced", "cheapest"]) {
    const plan = await call("grocery_plan_shop", { items, priority });
    assert.equal(plan.recommended, null, priority);
    assert.equal(plan.savingsSummary.bestWithSwaps, null);
    assert.equal(plan.savingsSummary.bestExactSingle, null);
    assert.equal(plan.savingsSummary.swapSavings, null);
    assert.equal(plan.savingsSummary.fastestExpress.premiumVsCheapest, null);
    assert.equal(plan.stockUpTips, undefined);
    assert.match(plan.cheapestChainNote, /No cheapest chain/);
  }
  const fast = await call("grocery_plan_shop", { items, priority: "fastest" });
  assert.equal(fast.recommended.chain, "wolt_market");
  assert.match(fast.recommended.reason, /^Fastest express delivery/);

  await call("grocery_staples_save", { items });
  const deals = await call("grocery_staples_deals", {});
  assert.equal(deals.cheapestDeliveryChain, null);
  assert.match(deals.cheapestChainNote, /No cheapest chain/);

  // Live merge: synced prices give a winner and a split tip; the live sizes are unknown.
  db.exec("DELETE FROM prices; DELETE FROM sync_meta");
  const kg = ["1000 גרם", "1000 גרם", "1000 גרם"];
  seed("rami_levy", 30, kg, [1, 100, 1]);
  seed("shufersal", 40, kg, [100, 1, 100]);
  const args = { items, includeLiveRamiLevy: true, store: "331" };
  assert.ok((await call("grocery_compare_basket", { items })).splitBasketTip);

  live = Object.fromEntries(names.map((name, i) => [name, { id: i + 1, name, price: 5 }]));
  const unknown = await call("grocery_compare_basket", args);
  assert.equal(unknown.cheapestChain, null);
  assert.equal(unknown.cheapestCommonChain, undefined);
  assert.equal(unknown.splitBasketTip, undefined);
  for (const row of unknown.items) {
    assert.equal(row.perChain.rami_levy.packSize, "unknown");
    assert.equal(row.perChain.shufersal.packSize, "1 kg");
    assert.equal(row.perChain.shufersal.sizeAdjustedLineTotal, undefined);
  }

  live = Object.fromEntries(names.map((name, i) => [name, { id: i + 1, name: `${name} 500 גרם`, price: 5 }]));
  const sized = await call("grocery_compare_basket", args);
  assert.equal(sized.items[0].perChain.rami_levy.packSize, "500 g");
  assert.equal(sized.items[0].perChain.rami_levy.sizeAdjustedLineTotal, 10);
  assert.equal(sized.items[0].sizeUnknown, undefined);

  // Every lookup fails: Rami Levy has nothing, so it is not the winner.
  live = null;
  const failed = await call("grocery_compare_basket", args);
  assert.equal(failed.chains.find((c) => c.chain === "rami_levy").matched, 0);
  assert.equal(failed.cheapestChain, "shufersal");
});

test("the live merge keeps loose produce weighed", async (t) => {
  const { getDb, upsertChainPrices } = await import("../src/db.js");
  const { createServer } = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  let live = {};
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (url !== "https://www.rami-levy.co.il/api/catalog") throw new Error("no network in tests");
    const p = live[JSON.parse(init.body).q];
    const data = p ? [{ id: p.id, barcode: p.barcode, name: p.name, price: { price: p.price }, available_in: [331], prop: { status: 2 } }] : [];
    return new Response(JSON.stringify({ data }));
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  t.after(() => client.close());
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const db = getDb();
  const seed = (chains) => {
    db.exec("DELETE FROM prices; DELETE FROM sync_meta");
    for (const [chain, items] of Object.entries(chains)) {
      upsertChainPrices(db, { chain, storeId: "1", channel: "online", fileName: "test.xml", items });
    }
  };

  const produce = (tomato, cucumber) => [
    { barcode: "3", name: "עגבניות", price: tomato, isWeighted: true },
    { barcode: "4", name: "מלפפונים", price: cucumber, isWeighted: true },
  ];
  seed({ rami_levy: produce(5, 5), shufersal: produce(8, 8) });
  live = {
    "עגבניות": { id: 1, barcode: "3", name: "עגבניות", price: 6 },
    "מלפפונים": { id: 2, barcode: "4", name: "מלפפונים", price: 6 },
  };
  const merged = await call("grocery_compare_basket", {
    items: [{ query: "עגבניות" }, { query: "מלפפונים" }],
    includeLiveRamiLevy: true,
    store: "331",
  });
  assert.equal(merged.cheapestChain, "rami_levy");
  for (const row of merged.items) {
    const cell = row.perChain.rami_levy;
    assert.equal(cell.stockSource, "live_api");
    assert.equal(cell.weighted, true);
    assert.equal(cell.packSize, "per kg (weighed)");
    assert.equal(cell.unitPrice, 6);
  }
});

test("balanced picks express only on what is really paid, size-adjusted too", async (t) => {
  const { getDb, upsertChainPrices } = await import("../src/db.js");
  const { createServer } = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  let live = {};
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (url !== "https://www.rami-levy.co.il/api/catalog") throw new Error("no network in tests");
    const p = live[JSON.parse(init.body).q];
    const data = p ? [{ id: p.id, barcode: p.barcode, name: p.name, price: { price: p.price }, available_in: [331], prop: { status: 2 } }] : [];
    return new Response(JSON.stringify({ data }));
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  t.after(() => client.close());
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const db = getDb();
  const seed = (chains) => {
    db.exec("DELETE FROM prices; DELETE FROM sync_meta");
    for (const [chain, items] of Object.entries(chains)) {
      upsertChainPrices(db, { chain, storeId: "1", channel: "online", fileName: "test.xml", items });
    }
  };

  const items = [{ query: "קפה טחון" }, { query: "עוגיות" }];
  const shop = (first, coffee, coffeeSize, cookies) => [
    { barcode: String(7290000004000 + first), name: `קפה טחון ${coffeeSize}`, price: coffee },
    { barcode: String(7290000004001 + first), name: "עוגיות", price: cookies },
  ];
  // The unsized item is left out of the ranking, but it is very much paid for. Express ranks first here on
  // its lower delivery fee (first case), or close behind on the one shared item (second case).
  for (const coffee of [40, 65]) {
    seed({ shufersal: shop(0, 40, "1000 גרם", 10), wolt_market: shop(10, coffee, "1000 גרם", 200) });
    const dear = await call("grocery_plan_shop", { items });
    assert.equal(dear.recommended.chain, "shufersal", `coffee ${coffee}`);
    assert.doesNotMatch(dear.recommended.reason, /Express/);
  }

  // Cheaper to pay, but only because the pack is smaller: size-adjusted it is more than ₪20 dearer.
  seed({ shufersal: shop(0, 80, "1000 גרם", 10), wolt_market: shop(10, 65, "500 גרם", 10) });
  const smaller = await call("grocery_plan_shop", { items });
  assert.equal(smaller.recommended.chain, "shufersal");

  // Paid: 65 + 15 + 14 against 40 + 10 + 35.9, so ₪8.1 more. On the shared coffee alone it would be ₪3.1.
  seed({ shufersal: shop(0, 40, "1000 גרם", 10), wolt_market: shop(10, 65, "1000 גרם", 15) });
  const close = await call("grocery_plan_shop", { items });
  assert.equal(close.cheapestChainNote.includes("Left out, pack size unknown"), true);
  assert.equal(close.recommended.chain, "wolt_market");
  assert.equal(close.savingsSummary.fastestExpress.premiumVsCheapest, 8.1);
  assert.match(close.recommended.reason, /only ₪8\.1 more/);
});

async function planShop(t) {
  const { getDb, upsertChainPrices } = await import("../src/db.js");
  const { createServer } = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("no network in tests");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  t.after(() => client.close());
  const db = getDb();
  return {
    // Each chain gets a list of [product name, price]; the same name has the same barcode everywhere.
    seed: (chains) => {
      db.exec("DELETE FROM prices; DELETE FROM sync_meta");
      for (const [n, [chain, rows]] of Object.entries(chains).entries()) {
        const items = rows.map(([name, price]) => {
          // Unsized products get a barcode of their own at each chain, so they cannot be compared.
          const code = [...name].reduce((sum, ch) => sum + ch.codePointAt(0), 0);
          const barcode = String(7290000000000 + code * 100 + (name.includes("גרם") ? 0 : n + 1));
          return { barcode, name, price };
        });
        upsertChainPrices(db, { chain, storeId: "1", channel: "online", fileName: "test.xml", items });
      }
    },
    call: async (args) => JSON.parse((await client.callTool({ name: "grocery_plan_shop", arguments: args })).content[0].text),
  };
}

test("plan_shop says lowest total cost only when that is true", async (t) => {
  const { CHAIN_PROFILES } = await import("../src/db.js");
  const { seed, call } = await planShop(t);
  const items = [{ query: "קפה טחון" }, { query: "עוגיות" }];
  const shop = (coffee, cookies) => [["קפה טחון 1000 גרם", coffee], ["עוגיות", cookies]];
  const lowest = /^Lowest total landed cost/;

  // The express winner is cheapest on the coffee alone; the unsized cookies make it far dearer to pay.
  seed({ shufersal: shop(40, 10), wolt_market: shop(40, 200) });
  const express = await call({ items, priority: "cheapest" });
  assert.equal(express.recommended.chain, "wolt_market");
  assert.doesNotMatch(express.recommended.reason, lowest);
  assert.match(express.recommended.reason, /^wolt_market is cheapest on the items that could be compared.*shufersal costs ₪168\.1 less in total/);
  assert.match(express.cheapestChainNote, /shufersal costs ₪168\.1 less in total/);

  seed({ shufersal: shop(40, 10), rami_levy: shop(39, 200) });
  for (const priority of ["cheapest", "balanced"]) {
    const plan = await call({ items, priority });
    assert.equal(plan.recommended.chain, "rami_levy", priority);
    assert.match(plan.recommended.reason, /shufersal costs ₪189 less in total/, priority);
  }

  seed({ shufersal: shop(40, 10), rami_levy: shop(39, 10) });
  const truly = await call({ items, priority: "cheapest" });
  assert.match(truly.recommended.reason, lowest);
  assert.doesNotMatch(truly.cheapestChainNote, /less in total/);

  // A chain that costs less but cannot be ordered from does not count.
  const original = CHAIN_PROFILES.shufersal;
  CHAIN_PROFILES.shufersal = { ...original, minOrder: 100, minOrderSource: "https://example.test/terms", minOrderCheckedAt: "2026-12-24" };
  t.after(() => {
    CHAIN_PROFILES.shufersal = original;
  });
  seed({ shufersal: shop(40, 10), rami_levy: shop(39, 200) });
  const unorderable = await call({ items, priority: "cheapest" });
  assert.match(unorderable.recommended.reason, lowest);
});

test("plan_shop quotes express only against a supermarket matching as many items", async (t) => {
  const { seed, call } = await planShop(t);
  const names = ["קפה", "שמן", "אורז", "קמח", "סוכר"].map((name) => `${name} 1000 גרם`);
  const items = names.map((name) => ({ query: name.split(" ")[0] }));
  const shop = (count, price) => names.slice(0, count).map((name) => [name, price]);
  const bare = /^Express delivery \([^)]*\)\.$/;

  // A compared supermarket with more of the items, then one with too few to be compared.
  for (const count of [5, 2]) {
    seed({ wolt_market: shop(4, 16), shufersal: shop(count, 22) });
    const plan = await call({ items });
    assert.equal(plan.recommended.chain, "wolt_market", `${count} items`);
    assert.match(plan.recommended.reason, bare, `${count} items`);
  }

  // rami_levy is the cheapest compared supermarket but has fewer items: shufersal is the one quoted.
  seed({ wolt_market: shop(5, 16), shufersal: shop(5, 20), rami_levy: shop(4, 17) });
  const peer = await call({ items });
  assert.equal(peer.recommended.chain, "wolt_market");
  assert.match(peer.recommended.reason, /\) costs no more than the cheapest supermarket\.$/);
});
