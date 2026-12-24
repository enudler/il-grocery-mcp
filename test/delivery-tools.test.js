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
