import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A data folder of its own: these tests seed prices, and test files run at the same time.
process.env.GROCERY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "grocery-compare-"));

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer } = await import("../src/index.js");
const { getDb, upsertChainPrices } = await import("../src/db.js");
const { runWithUserSession } = await import("../src/session.js");

// Made-up products, at the same price in both chains.
const PRODUCTS = Array.from({ length: 205 }, (_, i) => ({
  barcode: String(7290009000001 + i),
  name: `מוצר בדיקה ${i + 1}`,
  price: 10 + (i % 5),
}));
for (const chain of ["shufersal", "rami_levy"]) {
  upsertChainPrices(getDb(), { chain, storeId: "1", fileName: "test.gz", items: PRODUCTS });
}

const CART_URL = "https://www.shufersal.co.il/online/he/cart/load?restoreCart=true";

const entry = (p, quantity = 1) => ({
  product: { code: `P_${p.barcode}`, name: p.name },
  quantity,
  basePrice: { value: p.price },
  totalPrice: { value: p.price * quantity },
});
const sum = (products) => products.reduce((s, p) => s + p.price, 0);
const jsonCart = (entries, subtotal) => ({ entries, subTotal: { value: subtotal } });

/** Replaces the network with a fake Shufersal cart and calls the tool. */
async function compare(t, answer) {
  const realFetch = globalThis.fetch;
  const unexpected = [];
  globalThis.fetch = async (url) => {
    if (String(url) !== CART_URL) {
      unexpected.push(String(url));
      throw new Error("unexpected URL");
    }
    return answer();
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    assert.deepEqual(unexpected, []);
  });
  return runWithUserSession({ data: { shufersal: { cookie: "test=1", csrfToken: "t" } } }, async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([createServer().connect(a), client.connect(b)]);
    const r = await client.callTool({ name: "grocery_compare_cart", arguments: { chain: "shufersal" } });
    await client.close();
    const text = r.content[0].text;
    return { isError: Boolean(r.isError), text, json: () => JSON.parse(text) };
  });
}

const json = (body) => () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const html = (body) => () => new Response(body, { headers: { "content-type": "text/html" } });

const htmlEntry = (code, name, n, qty = "1.0") =>
  `<div class="miglog-prod" data-product-code="P_${code}" data-entry-number="${n}" data-entry-qty="${qty}">
    <h3 class="miglog-prod-name"><a title="${name}">${name}</a></h3>
  </div>`;

const totals = (j) => Object.fromEntries(j.comparison.chains.map((c) => [c.chain, c]));

test("a Shufersal JSON cart is compared", async (t) => {
  const [a, b, c] = PRODUCTS;
  const expected = a.price * 2 + b.price + c.price;
  const j = (await compare(t, json(jsonCart([entry(a, 2), entry(b), entry(c)], expected)))).json();
  assert.equal(j.error, undefined);
  assert.equal(j.itemCount, 3);
  assert.equal(j.sourceSubtotal, expected);
  for (const chain of ["shufersal", "rami_levy"]) {
    assert.equal(totals(j)[chain].matched, 3, chain);
    assert.equal(totals(j)[chain].total, expected, chain);
  }
  assert.deepEqual(j.comparison.items.map((r) => [r.query, r.quantity]), [[a.name, 2], [b.name, 1], [c.name, 1]]);
});

test("a Shufersal HTML cart is compared, with weighted items in kg", async (t) => {
  const [a, b] = PRODUCTS;
  const dy = {
    properties: {
      value: "40",
      cart: [
        { quantity: 1, productId: `P_${a.barcode}`, itemPrice: a.price },
        { quantity: 600, productId: `P_${b.barcode}`, itemPrice: 30 },
      ],
    },
  };
  const page = htmlEntry(a.barcode, a.name, 0) + htmlEntry(b.barcode, b.name, 1) + `<script>var dySyncCart = ${JSON.stringify(dy)};</script>`;
  const j = (await compare(t, html(page))).json();
  assert.equal(j.itemCount, 2);
  assert.equal(totals(j).shufersal.total, 40);
  assert.equal(j.comparison.items[1].quantity, 0.6);
});

test("a line with no feed price stays in the Shufersal total", async (t) => {
  const only = { barcode: "4321", name: "פריט שקיים רק בעגלה", price: 7 };
  const j = (await compare(t, json(jsonCart([entry(PRODUCTS[0]), entry(only)], PRODUCTS[0].price + 7)))).json();
  assert.equal(totals(j).shufersal.total, PRODUCTS[0].price + 7);
  assert.deepEqual(totals(j).rami_levy.missing, [only.name]);
});

test("a page without prices is not shown as 0", async (t) => {
  const [a, b] = PRODUCTS;
  const j = (await compare(t, html(htmlEntry(a.barcode, a.name, 0) + htmlEntry(b.barcode, b.name, 1)))).json();
  assert.equal(j.sourceSubtotal, null);
  assert.equal(j.sourceTotalWithDelivery, null);
  assert.equal(totals(j).shufersal.total, sum([a, b]));
});

for (const count of [80, 200]) {
  test(`${count} lines are all compared`, async (t) => {
    const products = PRODUCTS.slice(0, count);
    const j = (await compare(t, json(jsonCart(products.map((p) => entry(p)), sum(products))))).json();
    assert.equal(j.itemCount, count);
    assert.equal(j.itemsLeftOut, undefined);
    assert.equal(j.note, undefined);
    for (const chain of ["shufersal", "rami_levy"]) {
      assert.equal(totals(j)[chain].matched, count, chain);
      assert.equal(totals(j)[chain].total, sum(products), chain);
    }
  });
}

test("above 200 lines, every total covers the same 200", async (t) => {
  const body = { ...jsonCart(PRODUCTS.map((p) => entry(p)), sum(PRODUCTS)), deliveryCost: { value: 30 } };
  const j = (await compare(t, json(body))).json();
  const expected = sum(PRODUCTS.slice(0, 200));
  assert.equal(j.itemCount, 200);
  assert.equal(j.itemsLeftOut, 5);
  assert.match(j.note, /^5 cart lines were left out/);
  assert.equal(j.sourceSubtotal, expected);
  assert.equal(j.sourceTotalWithDelivery, expected + 30);
  assert.equal(totals(j).shufersal.total, expected);
  assert.equal(totals(j).rami_levy.total, expected);
});

test("above 200 lines with an unpriced compared line, the cart's subtotal is not used", async (t) => {
  const entries = PRODUCTS.map((p) => entry(p));
  delete entries[3].basePrice;
  delete entries[3].totalPrice;
  const j = (await compare(t, json(jsonCart(entries, sum(PRODUCTS))))).json();
  assert.equal(j.itemsLeftOut, 5);
  assert.equal(j.sourceSubtotal, null);
  assert.equal(j.sourceTotalWithDelivery, null);
  assert.equal(totals(j).shufersal.total, sum(PRODUCTS.slice(0, 200)));
  assert.equal(totals(j).rami_levy.total, sum(PRODUCTS.slice(0, 200)));
});

test("an empty cart is said to be empty", async (t) => {
  const r = await compare(t, json({ entries: [] }));
  assert.equal(r.json().error, "Your cart is currently empty.");
});

const FAILURES = {
  "HTTP 401": () => new Response("", { status: 401 }),
  timeout: () => {
    throw new DOMException("timed out", "TimeoutError");
  },
};

for (const [kind, answer] of Object.entries(FAILURES)) {
  test(`${kind}: an error, not an empty cart`, async (t) => {
    const r = await compare(t, answer);
    assert.equal(r.isError, true);
    assert.doesNotMatch(r.text, /cart is currently empty/);
  });
}
