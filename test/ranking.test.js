import test from "node:test";
import assert from "node:assert/strict";
import {
  CHAIN_PROFILES,
  compareBasket,
  hasKnownSize,
  initDb,
  normalizeUnit,
  packSize,
  rankChains,
  searchProducts,
  upsertChainPrices,
  upsertChainPromos,
} from "../src/db.js";

// shufersal and rami_levy charge the same delivery fee (35.9), so item prices decide.
const FEE = 35.9;

const code = (i) => String(7290000001000 + i);

function dbWith(chains) {
  const db = initDb(":memory:");
  for (const [chain, items] of Object.entries(chains)) {
    upsertChainPrices(db, { chain, storeId: "1", channel: "online", fileName: "test.xml", items });
  }
  return db;
}

/** Barcode products: `prices` maps a product index to its price. */
const shelf = (prices) => Object.entries(prices).map(([i, price]) => ({ barcode: code(Number(i)), name: `מוצר בדיקה ${i}`, price }));
const range = (from, to, price) => Object.fromEntries(Array.from({ length: to - from }, (_, k) => [from + k, price]));
const basket = (n) => Array.from({ length: n }, (_, i) => ({ query: code(i), quantity: 1 }));
const entry = (res, chain) => res.chains.find((c) => c.chain === chain);

const COFFEE = "קפה טחון";
const coffee = (chain, size, price, extra = {}) => ({
  [chain]: [{ barcode: code(chain === "shufersal" ? 1 : 2), name: `${COFFEE} ${size}`.trim(), price, ...extra }],
});
const compareCoffee = (a, b, quantity = 1) => compareBasket(dbWith({ ...a, ...b }), [{ query: COFFEE, quantity }]);

test("pack sizes are formatted, and only real sizes count as known", () => {
  const cases = [
    [{ baseKind: "weight", baseSize: 500 }, "500 g"],
    [{ baseKind: "weight", baseSize: 1000 }, "1 kg"],
    [{ baseKind: "volume", baseSize: 750 }, "750 ml"],
    [{ baseKind: "volume", baseSize: 1500 }, "1.5 l"],
    [{ baseKind: "unit", baseSize: 12 }, "12 units"],
    [{ baseKind: "count", baseSize: 48 }, "48 rolls"],
    [{ baseKind: "weight", baseSize: 1000, weighted: true }, "per kg (weighed)"],
    [{ baseKind: "unit", baseSize: 1 }, "unknown"],
    [{ baseKind: "unit", baseSize: 12, sizeAssumed: true }, "unknown"],
  ];
  for (const [cell, label] of cases) {
    assert.equal(packSize(cell), label);
    assert.equal(hasKnownSize(cell), label !== "unknown");
  }
});

test("an egg carton with no count is assumed, not known", () => {
  assert.equal(normalizeUnit({ name: "ביצים גדולות", price: 12 }).sizeAssumed, true);
  assert.equal(normalizeUnit({ name: "ביצים גדולות 12 יחידות", price: 12 }).sizeAssumed, undefined);
  const db = dbWith({ shufersal: [{ barcode: code(1), name: "ביצים גדולות", price: 12 }] });
  assert.equal(searchProducts(db, code(1))[0].sizeAssumed, true);
});

test("a chain with 1 of 20 items never wins, however cheap it is", () => {
  const db = dbWith({
    shufersal: shelf(range(0, 20, 10)),
    rami_levy: shelf(range(0, 19, 9)),
    victory: shelf({ 0: 0.5 }),
  });
  const res = compareBasket(db, basket(20));
  assert.equal(res.cheapestChain, "rami_levy");
  assert.equal(res.cheapestCommonChain, "rami_levy");
  assert.equal(res.commonItemsCount, 19);
  const small = entry(res, "victory");
  assert.equal(small.comparedLandedTotal, null);
  assert.equal(small.commonItemsCount, 0);
  assert.equal(small.commonItemsTotal, null);
  assert.match(res.cheapestChainNote, /victory \(1 of 20 items\) was not compared/);
  assert.equal(res.splitBasketTip, undefined);
});

test("16 of 20 is near enough to compare, 15 is not", () => {
  const run = (n) => compareBasket(dbWith({ shufersal: shelf(range(0, 20, 10)), rami_levy: shelf(range(0, n, 5)) }), basket(20));
  assert.equal(run(16).cheapestChain, "rami_levy");
  assert.equal(run(16).commonItemsCount, 16);
  assert.equal(run(15).cheapestChain, "shufersal");
  assert.match(run(15).cheapestChainNote, /rami_levy \(15 of 20 items\) was not compared.*No other chain came close/);
});

test("chains missing different items are decided on the shared ones", () => {
  const db = dbWith({
    // shufersal misses item 18 and has an expensive item 19; raw totals favour rami_levy.
    shufersal: shelf({ ...range(0, 18, 10), 19: 100 }),
    rami_levy: shelf({ ...range(0, 18, 11), 18: 1 }),
  });
  const res = compareBasket(db, basket(20));
  assert.ok(entry(res, "rami_levy").total < entry(res, "shufersal").total);
  assert.equal(res.commonItemsCount, 18);
  assert.equal(res.cheapestChain, "shufersal");
  assert.equal(entry(res, "shufersal").comparedLandedTotal, 180 + FEE);
  assert.equal(entry(res, "shufersal").total, 280);
  assert.match(res.cheapestChainNote, /Compared on 18 shared items/);
  assert.match(res.cheapestChainNote, /מוצר בדיקה 18|7290000001018/);
  assert.match(res.cheapestChainNote, /7290000001019 \(missing at rami_levy\)/);
});

test("full coverage against 19 of 20 is compared on 19", () => {
  const db = dbWith({ shufersal: shelf({ ...range(0, 19, 10), 19: 500 }), rami_levy: shelf(range(0, 19, 11)) });
  const res = compareBasket(db, basket(20));
  assert.equal(res.commonItemsCount, 19);
  assert.equal(res.cheapestChain, "shufersal");
  assert.equal(res.chains[0].chain, "shufersal");
});

test("half the basket shared names a winner; one fewer does not", () => {
  // Both find 5 of 6, so both are compared.
  const half = compareBasket(dbWith({ shufersal: shelf(range(0, 4, 10)), rami_levy: shelf(range(1, 5, 9)) }), basket(6));
  assert.equal(half.commonItemsCount, 3);
  assert.equal(half.cheapestChain, "rami_levy");

  const less = compareBasket(dbWith({ shufersal: shelf(range(0, 4, 10)), rami_levy: shelf(range(2, 6, 9)) }), basket(6));
  assert.equal(less.commonItemsCount, 2);
  assert.equal(less.cheapestChain, null);
  assert.equal(less.cheapestCommonChain, undefined);
  assert.match(less.cheapestChainNote, /No cheapest chain: .*share only 2 of 6 items.*at least 3 are needed.*Missing:/);
  assert.ok(less.chains.every((c) => c.comparedLandedTotal === null));
});

test("nothing found gives no winner; an empty basket gives no note", () => {
  const db = dbWith({ shufersal: shelf({ 0: 10 }) });
  const none = compareBasket(db, [{ query: code(99), quantity: 1 }]);
  assert.equal(none.cheapestChain, null);
  assert.equal(none.cheapestChainNote, "No cheapest chain: none of the items were found.");
  const empty = compareBasket(db, []);
  assert.equal(empty.cheapestChain, null);
  assert.equal(empty.cheapestChainNote, undefined);
});

test("a chain below its minimum still ranks after the others on a shared subset", (t) => {
  const original = CHAIN_PROFILES.rami_levy;
  CHAIN_PROFILES.rami_levy = { ...original, minOrder: 1000, minOrderSource: "https://example.test/terms", minOrderCheckedAt: "2026-12-24" };
  t.after(() => {
    CHAIN_PROFILES.rami_levy = original;
  });
  const res = compareBasket(dbWith({ shufersal: shelf(range(0, 5, 10)), rami_levy: shelf(range(1, 6, 5)) }), basket(6));
  assert.equal(res.cheapestChain, "shufersal");
  assert.match(res.cheapestChainNote, /rami_levy was cheaper.*minimum order/);
});

test("500 g at 8 does not beat 1 kg at 12", () => {
  const res = compareCoffee(coffee("shufersal", "500 גרם", 8), coffee("rami_levy", '1 ק"ג', 12));
  const cells = res.items[0].perChain;
  assert.equal(cells.shufersal.packSize, "500 g");
  assert.equal(cells.rami_levy.packSize, "1 kg");
  assert.equal(res.cheapestChain, "rami_levy");
  assert.equal(entry(res, "shufersal").total, 8);
  assert.equal(entry(res, "rami_levy").total, 12);
  assert.equal(cells.shufersal.sizeAdjustedLineTotal, 16);
  assert.equal(entry(res, "shufersal").sizeAdjustedTotal, 16);
  assert.equal(entry(res, "shufersal").comparedLandedTotal, 16 + FEE);
  assert.match(res.cheapestChainNote, /size-adjusted.*shufersal 500 g for ₪8 \(₪16 per 1 kg\)/);
  assert.match(res.cheapestChainNote, /rami_levy 1 kg for ₪12/);
});

test("the adjustment applies to the paid line total, with quantity and multi-buy promos", () => {
  const db = dbWith({ ...coffee("shufersal", "500 גרם", 8), ...coffee("rami_levy", '1 ק"ג', 12) });
  upsertChainPromos(db, {
    chain: "shufersal",
    promos: [{ promoId: "m1", barcode: code(1), description: "2 ב-13", minQty: 2, discountedPrice: 13 }],
  });
  const res = compareBasket(db, [{ query: COFFEE, quantity: 2 }]);
  const cell = res.items[0].perChain.shufersal;
  assert.equal(cell.lineTotal, 13);
  assert.equal(cell.sizeAdjustedLineTotal, 26);
  assert.equal(entry(res, "shufersal").total, 13);
  assert.equal(res.cheapestChain, "rami_levy");
  assert.match(res.cheapestChainNote, /shufersal 2 × 500 g for ₪13 \(₪26 per 2 × 1 kg\)/);
});

test("a weighed item is compared per kg with a 500 g pack", () => {
  const rows = [
    {
      query: COFFEE,
      perChain: {
        shufersal: { barcode: "100", baseKind: "weight", baseSize: 1000, weighted: true, lineTotal: 20 },
        rami_levy: { barcode: code(2), baseKind: "weight", baseSize: 500, lineTotal: 12 },
      },
    },
  ];
  const chain = (name, total) => ({ chain: name, total, landedTotal: total + FEE, matched: 1 });
  const res = rankChains([chain("shufersal", 20), chain("rami_levy", 12)], rows, 1);
  assert.equal(res.cheapestChain, "shufersal");
  assert.equal(rows[0].perChain.shufersal.packSize, "per kg (weighed)");
});

test("an unknown size is marked and left out, never guessed", () => {
  const res = compareCoffee(coffee("shufersal", "", 8), coffee("rami_levy", '1 ק"ג', 12));
  assert.equal(res.items[0].sizeUnknown, true);
  assert.equal(res.items[0].perChain.shufersal.sizeUnknown, true);
  assert.equal(res.items[0].perChain.shufersal.packSize, "unknown");
  assert.equal(res.items[0].perChain.shufersal.sizeAdjustedLineTotal, undefined);
  assert.equal(res.cheapestChain, null);
  assert.match(res.cheapestChainNote, /Left out, pack size unknown: .*\(shufersal\)/);
});

test("one barcode is one product even with no size; a shared short PLU is not", () => {
  const same = compareBasket(dbWith({ shufersal: shelf({ 0: 10 }), rami_levy: shelf({ 0: 9 }) }), basket(1));
  assert.equal(same.cheapestChain, "rami_levy");
  assert.equal(same.items[0].sizeUnknown, undefined);
  assert.equal(same.items[0].perChain.shufersal.packSize, "unknown");

  const rows = [{ query: "x", perChain: { shufersal: { barcode: "134", lineTotal: 10 }, rami_levy: { barcode: "134", lineTotal: 9 } } }];
  const chain = (name, total) => ({ chain: name, total, landedTotal: total + FEE, matched: 1 });
  assert.equal(rankChains([chain("shufersal", 10), chain("rami_levy", 9)], rows, 1).cheapestChain, null);
});

test("a barcode basket with full coverage ranks as before, with a live cart fee and a minimum", (t) => {
  const original = CHAIN_PROFILES.victory;
  CHAIN_PROFILES.victory = { ...original, minOrder: 500, minOrderSource: "https://example.test/terms", minOrderCheckedAt: "2026-12-24" };
  t.after(() => {
    CHAIN_PROFILES.victory = original;
  });
  const db = dbWith({ shufersal: shelf(range(0, 3, 10)), rami_levy: shelf(range(0, 3, 11)), victory: shelf(range(0, 3, 1)) });
  const res = compareBasket(db, basket(3), { sourceCart: { chain: "rami_levy", subtotal: 33, deliveryFee: 10 } });
  assert.deepEqual(res.chains.map((c) => c.chain), ["rami_levy", "shufersal", "victory"]);
  assert.equal(res.cheapestChain, "rami_levy");
  for (const c of res.chains) assert.equal(c.comparedLandedTotal, c.landedTotal);
  assert.equal(entry(res, "rami_levy").landedTotal, 43);
  assert.equal(
    res.cheapestChainNote,
    `victory was cheaper, but its basket of ₪3 is below its ₪500 minimum order.`,
  );
});

test("a split saving that only comes from smaller packs gives no tip", () => {
  const names = ["קפה טחון", "אורז בסמטי", "שמן זית"];
  const make = (first, sizes, prices) =>
    names.map((name, i) => ({ barcode: code(first + i), name: `${name} ${sizes[i]}`, price: prices[i] }));
  const items = names.map((query) => ({ query, quantity: 1 }));
  const kg = "1000 גרם";
  const run = (size) =>
    compareBasket(
      dbWith({
        shufersal: make(10, [kg, kg, kg], [500, 20, 20]),
        rami_levy: make(20, [size, kg, kg], [396, 300, 300]),
      }),
      items,
    );
  // Equal packs: moving the coffee saves real money.
  assert.equal(run(kg).splitBasketTip.netSavings, 68.1);
  // 800 g for ₪396 is dearer per kg than 1 kg for ₪500: the paid saving is only the smaller pack.
  const smaller = run("800 גרם");
  assert.equal(smaller.cheapestChain, "shufersal");
  assert.equal(smaller.items[0].perChain.rami_levy.packSize, "800 g");
  assert.equal(smaller.splitBasketTip, undefined);
});

test("a live cart line keeps its own pack size, not the searched product's", () => {
  const db = dbWith({ ...coffee("shufersal", "1000 גרם", 12), rami_levy: shelf({ 9: 1 }) });
  const run = (name) =>
    compareBasket(db, [{ query: COFFEE, quantity: 1 }], {
      sourceCart: { chain: "rami_levy", subtotal: 8, items: [{ barcode: code(2), name, quantity: 1, price: 8, finalPrice: 8 }] },
    });
  const sized = run(`${COFFEE} 500 גרם`);
  assert.equal(sized.items[0].perChain.rami_levy.packSize, "500 g");
  assert.equal(sized.cheapestChain, "shufersal");
  const unsized = run(COFFEE);
  assert.equal(unsized.items[0].perChain.rami_levy.packSize, "unknown");
  assert.equal(unsized.cheapestChain, null);
});

test("a chain that is not compared cannot make the compared packs a mismatch", () => {
  const cell = (i, baseSize) => ({ barcode: code(i), baseKind: "weight", baseSize, lineTotal: 10 });
  const rows = [
    { query: "rice", perChain: { a: cell(1, 1000), b: cell(2, 1000), c: cell(3, 150), d: cell(4, 150), e: cell(5, 150) } },
    { query: "other", perChain: { a: cell(6, 500), b: cell(6, 500), c: null, d: null, e: null } },
  ];
  const chain = (name, matched) => ({ chain: name, total: 10 * matched, landedTotal: 10 * matched + FEE, matched });
  const res = rankChains([chain("a", 2), chain("b", 2), chain("c", 1), chain("d", 1), chain("e", 1)], rows, 2);
  assert.ok(res.cheapestChain);
  assert.equal(res.commonItemsCount, 2);
  assert.equal(rows[0].perChain.a.sizeMismatch, undefined);
  assert.equal(rows[0].perChain.b.sizeMismatch, undefined);
  assert.equal(rows[0].perChain.c.sizeMismatch, true);
});

test("an egg carton's count does not depend on which feed came first", () => {
  const egg = (name) => [{ barcode: code(1), name, price: 12 }];
  const bare = egg("ביצים גדולות");
  const counted = egg("ביצים גדולות 12 יחידות");
  for (const chains of [
    { shufersal: bare, rami_levy: counted },
    { shufersal: counted, rami_levy: bare },
  ]) {
    const res = compareBasket(dbWith(chains), [{ query: code(1), quantity: 1 }]);
    for (const c of Object.values(res.items[0].perChain).filter(Boolean)) assert.equal(c.packSize, "12 units");
  }
});

test("a quantity with an unknown measure is not a known size unless the unit counts pieces", () => {
  const herbs = (fields) => normalizeUnit({ name: "עשבי תיבול", price: 10, quantity: 100, ...fields });
  assert.equal(packSize(herbs({ unit_qty: "לא ידוע" })), "unknown");
  assert.equal(packSize(herbs({ unit_qty: "לא ידוע", unit_measure: "יחידה" })), "unknown");
  assert.equal(packSize(herbs({ unit_qty: "מטרים" })), "unknown");
  assert.equal(packSize(herbs({})), "unknown");
  for (const unit of ["יחידה", "יחידות", "יח'"]) assert.equal(packSize(herbs({ unit_qty: unit })), "100 units", unit);
  assert.equal(packSize(herbs({ unit_measure: "יחידה" })), "100 units");
});

test("a third chain does not remove the split tip of two others", () => {
  const names = ["קפה בשקית", "אורז בסמטי", "שמן זית"];
  const make = (first, prices) =>
    names.map((name, i) => ({ barcode: code(first + i), name: i === 0 ? name : `${name} 1000 גרם`, price: prices[i] }));
  const items = names.map((query) => ({ query, quantity: 1 }));
  const two = { shufersal: make(10, [100, 20, 21]), rami_levy: make(10, [20, 100, 20]) };
  const before = compareBasket(dbWith(two), items).splitBasketTip;
  assert.ok(before);
  const res = compareBasket(dbWith({ ...two, keshet: make(30, [900, 900, 900]) }), items);
  assert.equal(res.items[0].sizeUnknown, true);
  // The third chain may change which single store wins, but not what the pair can do together.
  assert.deepEqual(res.splitBasketTip?.chains, before.chains);
  assert.equal(res.splitBasketTip.splitLandedTotal, before.splitLandedTotal);
});
