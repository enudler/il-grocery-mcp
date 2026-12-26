import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { parsePromoXml } from "../src/feeds.js";
import {
  compareBasket,
  computeBestLineTotal,
  extractQuerySize,
  findCheaperAlternatives,
  findDeals,
  initDb,
  isDummyPromoSku,
  normalizePromo,
  normalizeUnit,
  parsePayFor,
  searchProducts,
  upsertChainPrices,
  upsertChainPromos,
} from "../src/db.js";
import { getPriceHistoryVerdict, recordStapleHistory } from "../src/history.js";

test("pack sizes: a space is not times, and a stated total is not multiplied again", () => {
  const cases = [
    ["מלפפון חמוץ 7-9 560 גרם", 560],
    ["מלפפונים במלח 13-17 560 גר", 560],
    ["מלפפון חמוץ מס' 7-9 540 גרם", 540],
    ["זיתים ירוקים 18-20 700 גרם", 700],
    ["סבון מוצק 6*90 גרם", 540],
    ["סבון מוצק 6X90 ג' 540 גרם", 540],
    ["סבון 90 גרם*6", 540],
    ["סבון 6×90 גרם", 540],
    ["קוקה קולה 6*1.5 ליטר", 9000],
    ["בירה סינגה 6*330 מל", 1980],
    ['קוקה קולה 150 מ"ל * 12', 1800],
    ["במבה 10x25 גרם", 250],
    ["סודה מארז 6 330 מל", 1980],
    ["טונה מארז 4 x 160 גרם", 640],
    ["שישיית מים 1.5 ליטר", 9000],
    ["רביעיית מעדן 125 גרם", 500],
    ["שישיית סבון 6*90 540 גרם", 540],
    ["שישיית סבון 540 גרם (6*90)", 540],
    ["מארז סבון 6 540 גרם", 540, 540, "גרם"],
    ["פיתות 10 יחידות 750 גרם", 750],
    ["חטיף 6 יחידות 90 גרם", 540, 540, "גרם"],
    ["חטיף 6 יחידות 25 גרם", 150, 150, "גרם"],
    ["ספגטי מס' 7 500 גרם", 500],
    ["קפה טורקי 3 200 גרם", 200],
    ["קולה זירו 6 1.5 ליטר", 9000, 9000, 'מ"ל'],
    // Other forms of the same rules.
    ["מארז 6 540 גרם", 540, 540, "גרם"],
    ["חטיף 6 יחידות של 25 גרם", 150],
    ["חטיף 25 גרם 6 יחידות", 150, 150, "גרם"],
    ['שישיית חטיף 25 גרם סה"כ 150 גרם', 150],
    ["שישיית מים 1.5 ליטר 9 ליטר", 9000],
    ["מארז 7-9 560 גרם", 560],
  ];
  for (const [name, size, quantity = 0, unit_qty = ""] of cases) {
    assert.equal(normalizeUnit({ name, price: 10, quantity, unit_qty }).baseSize, size, name);
  }
  assert.equal(extractQuerySize("מלפפון 7-9 560 גרם").isMultipack, false);
});

const xmlPromo = (description, groups = [""], header = "") =>
  `<Root><Promotions><Promotion><PromotionID>1</PromotionID><PromotionDescription>${description}</PromotionDescription>${header}<Groups>${groups
    .map(
      (min, i) => `<Group>${min === null ? "" : `<MinPurchaseAmount>${min}</MinPurchaseAmount>`}<PromotionItems><PromotionItem>
      <ItemCode>729000000000${i}</ItemCode><DiscountedPrice>29.90</DiscountedPrice></PromotionItem></PromotionItems></Group>`,
    )
    .join("")}</Groups></Promotion></Promotions></Root>`;
const minimums = (...args) => parsePromoXml(xmlPromo(...args)).map((p) => p.minPurchaseAmt);

test("minimum purchase comes from the item's group, then the header, then the text", () => {
  for (const text of ["מעל 150", "בקניה מעל ₪150", "מות-150", "מות 150", "בקניה מ 150", "בקנייה מ-150", "מ-150 ש", "מ 150 שח", 'מ-150 ש"ח', "מ-150 ₪", "מעל 150."]) {
    assert.deepEqual(minimums(`תמל ב 29.90 ${text}`), [150], text);
  }
  for (const text of ["מעל 1000 גרם", "מ-100 שקיות", '250 מ"ל', "39.90מו9", "מותג 150", "מות-20"]) {
    assert.deepEqual(minimums(`מבצע ${text}`), [0], text);
  }
  assert.deepEqual(minimums("מבצע מות-150", ["100.00", "200"]), [100, 200]);
  assert.deepEqual(minimums("מבצע", ["0.00", "", null]), [0, 0, 0]);
  assert.deepEqual(minimums("מבצע מות-150", ["0.00"], "<MinPurchaseAmnt>80</MinPurchaseAmnt>"), [80]);
});

const line = (price, qty, promo, options = {}) =>
  computeBestLineTotal(price, qty, [{ minQty: 1, description: "מבצע", ...promo }], options);
const payLess = { description: "קנה 400 גרם שלם 300 גרם", discountedPrice: 0.01 };

test("buy 400 g, pay for 300 g is worked out from the text", () => {
  for (const [qty, expected] of [[0.3, 3], [0.4, 3], [1, 8], [1.2, 9]]) {
    assert.equal(line(10, qty, payLess, { weighted: true }).lineTotal, expected, `${qty} kg`);
  }
  assert.equal(line(10, 1, { ...payLess, redemptionLimit: 1 }, { weighted: true }).lineTotal, 9);
  assert.equal(line(10, 1, { ...payLess, minQty: 0.01 }, { weighted: true }).appliedPromo.discountedPrice, 8);
  const three = { description: "3 במחיר 2", minQty: 3, discountedPrice: 0.01 };
  assert.deepEqual([2, 3, 7].map((q) => line(10, q, three).lineTotal), [20, 20, 50]);
  assert.equal(line(10, 3, three).appliedPromo.discountedPrice, 20);
  const packaged = line(10, 1, payLess);
  assert.equal(packaged.lineTotal, 10);
  assert.equal(packaged.promoNote.reason, "unreadable_price");

  assert.deepEqual(parsePayFor('קנה 1 ק"ג ושלם רק על 750 גר\''), { buy: 1, pay: 0.75, kind: "weight" });
  assert.deepEqual(parsePayFor("400 גרם במחיר של 300 גרם"), { buy: 0.4, pay: 0.3, kind: "weight" });
  assert.deepEqual(parsePayFor("קנה 3 יח' שלם עבור 2"), { buy: 3, pay: 2, kind: "units" });
  for (const text of ["3 ב 10", "2 ב 4.90", '400 גרם במחיר 10 ש"ח', "קנה 1 קילו שלם 30", "3 במחיר 20 ₪"]) {
    assert.equal(parsePayFor(text), null, text);
  }
});

test("placeholder and doubtful prices are left out, with a note", () => {
  for (const minQty of [1, 2]) {
    const r = line(10, 3, { minQty, discountedPrice: 0.01 });
    assert.equal(r.lineTotal, 30);
    assert.equal(r.appliedPromo, null);
    assert.equal(r.stockUpTip, undefined);
    assert.equal(r.promoNote.reason, "unreadable_price");
  }
  const onePlusOne = line(10, 2, { description: "1+1", minQty: 2, discountedPrice: 0.01, discountRate: 99.9 });
  assert.equal(onePlusOne.lineTotal, 10);
  assert.equal(onePlusOne.appliedPromo.discountedPrice, 10);
  assert.equal(line(10, 2, { description: "השני ב-50%", minQty: 2, discountedPrice: 0.01 }).lineTotal, 15);
  assert.equal(line(10, 2, { description: "השני מתנה", minQty: 2, discountedPrice: 0.01 }).lineTotal, 10);
  assert.equal(line(10, 2, { description: "השני ב 5", discountedPrice: 0.01 }).promoNote.reason, "unreadable_price");
  const perMida = line(10, 1, { discountedPricePerMida: 0.01 }, { regularUnitMeasurePrice: 5 });
  assert.equal(perMida.lineTotal, 10);
  assert.equal(perMida.promoNote.reason, "unreadable_price");

  for (const discountedPrice of [5.01, 4.01]) {
    const r = line(19.9, 1, { discountedPrice });
    assert.equal(r.lineTotal, 19.9);
    assert.equal(r.promoNote.reason, "doubtful_price");
  }
  const conditional = { discountedPrice: 5.01, minPurchaseAmt: 100 };
  assert.equal(line(19.9, 1, conditional, { basketSubtotal: 99 }).promoNote.reason, "min_purchase");
  assert.equal(line(19.9, 1, conditional, { basketSubtotal: 100 }).lineTotal, 5.01);
  assert.equal(line(5.8, 1, { discountedPrice: 4.9 }).lineTotal, 4.9);
  assert.equal(line(19.9, 1, { discountedPrice: 19.01 }).lineTotal, 19.01);

  assert.equal(isDummyPromoSku({ barcode: "7290000000001", name: "מוצר", price: 0.01 }), true);
  assert.equal(isDummyPromoSku({ barcode: "7290000000001", name: "שקית", price: 0.1 }), false);
});

test("promotions that were already right stay right", () => {
  assert.equal(line(2.9, 2, { description: "2 ב 4.90", minQty: 2, discountedPrice: 4.9 }).lineTotal, 4.9);
  assert.equal(line(20, 1.5, { discountedPrice: 15, minQty: 0.01 }, { weighted: true }).lineTotal, 22.5);
  assert.equal(line(10, 2, { description: "1+1", minQty: 2 }).lineTotal, 10);
  assert.deepEqual(computeBestLineTotal(10, 2, []), { regularTotal: 20, lineTotal: 20, appliedPromo: null });
});

const formula = { barcode: "7290000000017", name: "תמל לתינוק 700 גרם", price: 64.9, quantity: 700, unitQty: "גרם" };
const filler = { barcode: "7290000000024", name: "שמן זית 750 מל", price: 50, quantity: 750, unitQty: 'מ"ל' };
const cucumber = { barcode: "101", name: "מלפפון", price: 10, isWeighted: 1, unitQty: 'ק"ג' };
const coffee = { barcode: "7290000000031", name: "קפה נמס 200 גרם", price: 19.9, quantity: 200, unitQty: "גרם" };

function shop() {
  const db = initDb(":memory:");
  for (const chain of ["shufersal", "rami_levy"]) {
    upsertChainPrices(db, {
      chain,
      storeId: "1",
      fileName: "f.gz",
      channel: "online",
      priceSource: "online_xml",
      items: [formula, filler, coffee, { ...cucumber, price: chain === "shufersal" ? 10 : 9 }],
    });
  }
  const base = { minQty: 1, discountedPrice: 0 };
  upsertChainPromos(db, {
    chain: "shufersal",
    promos: [
      { ...base, ...payLess, promoId: "p", barcode: "101" },
      { ...base, promoId: "f", barcode: formula.barcode, description: "תמל ב 29.90 מות-150", discountedPrice: 29.9, minPurchaseAmt: 150 },
      { ...base, promoId: "c", barcode: coffee.barcode, description: "קפה 5 שח", discountedPrice: 5.01 },
    ],
  });
  return db;
}

test("a minimum purchase counts only when the basket reaches it", () => {
  const db = shop();
  const small = compareBasket(db, [{ query: formula.barcode, quantity: 1 }]).items[0].perChain.shufersal;
  assert.equal(small.lineTotal, 64.9);
  assert.equal(small.promoNote.reason, "min_purchase");
  assert.equal(small.promoNote.minPurchaseAmt, 150);
  const big = compareBasket(db, [{ query: formula.barcode, quantity: 1 }, { query: filler.barcode, quantity: 2 }]);
  assert.equal(big.items[0].perChain.shufersal.lineTotal, 29.9);
  assert.equal(big.items[0].perChain.shufersal.promoNote, undefined);
});

test("search, comparison, alternatives, deals and history ignore prices that cannot be real", async () => {
  const db = shop();
  const [hit] = searchProducts(db, coffee.barcode);
  assert.equal(hit.cheapestPrice, 19.9);
  assert.equal(hit.prices.shufersal.promos[0].priceNote, "doubtful_price");
  assert.equal(hit.prices.shufersal.promos[0].discountedPrice, 5.01);

  const comp = compareBasket(db, [{ query: "מלפפון", quantity: 1 }]);
  assert.equal(comp.items[0].perChain.shufersal.lineTotal, 8);
  assert.equal(comp.cheapestChain, "shufersal");
  // Without the weight offer's text, the 0.01 row decides nothing.
  upsertChainPromos(db, { chain: "shufersal", promos: [{ promoId: "p", barcode: "101", description: "מבצע", minQty: 1, discountedPrice: 0.01 }] });
  const plain = compareBasket(db, [{ query: "מלפפון", quantity: 1 }]);
  assert.equal(plain.items[0].perChain.shufersal.lineTotal, 10);
  assert.equal(plain.items[0].perChain.shufersal.promoNote.reason, "unreadable_price");
  assert.equal(plain.cheapestChain, "rami_levy");
  assert.equal(findCheaperAlternatives(db, "101", { chain: "shufersal" }).reference.promoNote.reason, "unreadable_price");
  assert.deepEqual(findDeals(db), []);

  upsertChainPromos(db, { chain: "shufersal", promos: [{ ...payLess, promoId: "p", barcode: "101", minQty: 1 }] });
  const [deal] = findDeals(db);
  assert.deepEqual([deal.minQty, deal.promoTotal, deal.discountPercent], [0.4, 3, 25]);

  db.prepare("UPDATE sync_meta SET history_ready = 1").run();
  upsertChainPromos(db, { chain: "rami_levy", promos: [{ promoId: "c", barcode: coffee.barcode, description: "קפה 4 שח", minQty: 1, discountedPrice: 4.01 }] });
  db.prepare("INSERT INTO user_staples (user_key, query, quantity, updated_at) VALUES ('u', ?, 1, '')").run(coffee.barcode);
  await recordStapleHistory(db, ["rami_levy"]);
  assert.equal(db.prepare("SELECT promo_price AS p FROM price_history WHERE chain = 'rami_levy'").get().p, null);
});

test('"ציפר N שח" is N off with a voucher: shown, never counted', async () => {
  const db = initDb(":memory:");
  const tuna = { barcode: "7290000000048", name: "מארז טונה", price: 9.9 };
  const pan = { barcode: "7290000000055", name: "מחבת", price: 134.9 };
  const stub = { barcode: "7290000000062", name: "פריט", price: 0.01 };
  for (const [chain, price] of [["keshet", 9.9], ["rami_levy", 8.9]]) {
    upsertChainPrices(db, { chain, storeId: "1", fileName: "f.gz", channel: "online", priceSource: "online_xml", items: [{ ...tuna, price }, pan, stub] });
  }
  upsertChainPromos(db, {
    chain: "keshet",
    promos: [
      { promoId: "a", barcode: tuna.barcode, description: "ציפר 5 שח", minQty: 1, discountedPrice: 5.01 },
      { promoId: "b", barcode: pan.barcode, description: "ציפר 15 שח", minQty: 2, discountedPrice: 15.01, minPurchaseAmt: 100 },
      { promoId: "c", barcode: stub.barcode, description: "ציפר 5 שח", minQty: 1, discountedPrice: 5.01 },
    ],
  });

  const comp = compareBasket(db, [{ query: tuna.barcode, quantity: 10 }]);
  const cell = comp.items[0].perChain.keshet;
  assert.equal(cell.lineTotal, 99);
  assert.equal(cell.appliedPromo, undefined);
  assert.deepEqual([cell.promoNote.reason, cell.promoNote.voucherAmount, cell.promoNote.priceWithVoucher], ["voucher", 5, 4.9]);
  assert.equal(comp.cheapestChain, "rami_levy");
  // A basket that reaches the minimum purchase still does not count it.
  const big = compareBasket(db, [{ query: pan.barcode, quantity: 2 }]).items[0].perChain.keshet;
  assert.equal(big.lineTotal, 269.8);
  assert.equal(big.promoNote.priceWithVoucher, 119.9);

  const [hit] = searchProducts(db, pan.barcode);
  assert.equal(hit.cheapestPrice, 134.9);
  const [shown] = hit.prices.keshet.promos;
  assert.deepEqual([shown.discountedPrice, shown.requiresVoucher, shown.priceNote], [119.9, true, "voucher"]);

  const deals = findDeals(db);
  assert.deepEqual(
    deals.map((d) => [d.name, d.promoTotal, d.discountPercent, d.requiresVoucher, d.minQty]),
    [["מארז טונה", 4.9, 51, true, 1], ["מחבת", 119.9, 11, true, 2]],
  );

  db.prepare("UPDATE sync_meta SET history_ready = 1").run();
  db.prepare("INSERT INTO user_staples (user_key, query, quantity, updated_at) VALUES ('u', ?, 1, '')").run(tuna.barcode);
  await recordStapleHistory(db, ["keshet"]);
  assert.equal(db.prepare("SELECT promo_price AS p FROM price_history").get().p, null);
});

test("stored history points that came from a voucher price are not a low price", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prices-"));
  const file = path.join(dir, "p.sqlite");
  const now = new Date("2026-12-26T10:00:00Z");
  let db = initDb(file);
  upsertChainPrices(db, { chain: "keshet", storeId: "1", fileName: "f.gz", items: [coffee] });
  db.prepare("UPDATE sync_meta SET history_ready = 1, synced_at = ?").run(now.toISOString());
  const add = db.prepare("INSERT INTO price_history VALUES ('keshet', ?, ?, '1', 19.9, ?, ?)");
  for (let i = 0; i < 20; i++) {
    const day = new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10);
    add.run(coffee.barcode, day, i === 5 ? 5.01 : null, i === 5 ? 1 : null);
  }
  db.exec("DROP TABLE price_history_voided"); // as an earlier version left it
  db.close();
  db = initDb(file);
  const verdict = getPriceHistoryVerdict(db, { chain: "keshet", barcode: coffee.barcode, now });
  assert.deepEqual([verdict.lowest90d, verdict.isLowToday], [19.9, true]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM price_history WHERE promo_price = 5.01").get().n, 1);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("voucher history points stored per unit of a minimum quantity are voided, and no others", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prices-"));
  const file = path.join(dir, "p.sqlite");
  let db = initDb(file);
  const add = db.prepare("INSERT INTO price_history VALUES (?, ?, '2026-12-20', '1', 19.9, ?, ?)");
  const points = [
    ["keshet", "voucher of 5, two units", 2.51, 2],
    ["keshet", "voucher of 10, three units", 3.34, 3],
    ["keshet", "voucher, one unit", 5.01, 1],
    ["keshet", "2 for 5", 2.5, 2],
    ["keshet", "3 for 10", 3.33, 3],
    ["keshet", "3 for 5", 1.67, 3],
    ["keshet", "4 for 10", 2.5, 4],
    ["keshet", "2 for 9.90", 4.95, 2],
    ["rami_levy", "another chain", 2.51, 2],
  ];
  for (const p of points) add.run(...p);
  db.exec("DROP TABLE price_history_voided");
  db.close();
  db = initDb(file);
  assert.deepEqual(
    db.prepare("SELECT barcode FROM price_history_voided ORDER BY barcode").all().map((r) => r.barcode),
    ["voucher of 10, three units", "voucher of 5, two units", "voucher, one unit"],
  );
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an amount off stays one when the name says "3 ב 1"', () => {
  for (const promo of [
    { description: 'אבקה 3 ש"ח הנחה' },
    { description: 'אבקה 3 ב 1 - 3 ש"ח הנחה' },
  ]) {
    assert.equal(line(15.9, 1, { ...promo, discountedPrice: 3 }).lineTotal, 12.9, promo.description);
  }
});

test('"ב N" without a currency is a price only in the form of an offer', () => {
  // The stored price equals regular minus N, so only the text tells which it is.
  const total = (description) => line(15.9, 1, { description, discountedPrice: 12.9 }).lineTotal;
  assert.equal(total("מגוון ב 3 ניחוחות"), 12.9);
  assert.equal(total("אבקה ב 3"), 3);
  assert.equal(total("אבקה ב 3 - מגוון"), 3);
  assert.equal(total('אבקה ב 3 ש"ח'), 3);
  assert.equal(line(25, 1, { description: "שמפו ב 10", discountedPrice: 15 }).lineTotal, 10);
  // A price with agorot is read as one.
  assert.equal(line(15.9, 1, { description: "אבקה ב 12.90 מגוון", discountedPrice: 12.9, rewardType: 3 }).lineTotal, 12.9);
});

test("a rewardType 3 price is the price, not an amount off", () => {
  for (const [description, regular, stored = 10] of [
    ["אבקת כביסה 3 ב 1", 15.9, 14.9],
    ["אבקה 3 ב 1", 15.9, 3],
    ["שמפו ב 10 מגוון", 25],
    ["שמפו ב 10 מגוון", 15.9],
    ["שמפו ב 10 מוגבל ל-2", 15.9],
    ["שמפו ב 10 לחברי מועדון", 15.9],
  ]) {
    assert.equal(line(regular, 1, { description, discountedPrice: stored, rewardType: 3 }).lineTotal, stored, `${description} at ${regular}`);
  }
});

test("RewardType is read from the item, then from the header", () => {
  const xml = (header, item) =>
    `<Root><Promotions><Promotion><PromotionID>1</PromotionID><PromotionDescription>מבצע</PromotionDescription>${header}` +
    `<PromotionItems><PromotionItem><ItemCode>1</ItemCode>${item}<DiscountedPrice>5</DiscountedPrice></PromotionItem></PromotionItems></Promotion></Promotions></Root>`;
  const type = (...args) => parsePromoXml(xml(...args))[0].rewardType;
  assert.equal(type("", "<RewardType>3</RewardType>"), 3);
  assert.equal(type("<RewardType>1</RewardType>", "<RewardType>3</RewardType>"), 3);
  assert.equal(type("<RewardType>2</RewardType>", ""), 2);
});

// Weighed rows where the stored price is for the minimum weight: [text, per kg, minQty, stored, fields, right per kg]
const MINIMUM_TOTALS = [
  ["250ב20 פסטרמות במשקל", 96, 0.25, 20, { discountedPricePerMida: 80 }, 80],
  ["300ב22 פסטרמה/חזה הודו במשקל", 106, 0.3, 22, {}, 73.33],
  ["200ב30 גבינת גאודה עיזים", 159, 0.2, 30, {}, 150],
  ["נקניק סלמי תה", 60, 0.3, 17, { discountRate: 5.55 }, 56.67],
];

test("a weighed price for a minimum below 1 kg is turned into a price per kilo", () => {
  for (const [description, price, minQty, discountedPrice, fields, perKilo] of MINIMUM_TOTALS) {
    const promo = { description, minQty, discountedPrice, ...fields };
    const atMinimum = line(price, minQty, promo, { weighted: true });
    assert.equal(atMinimum.lineTotal, discountedPrice, description);
    assert.equal(atMinimum.appliedPromo.discountedPrice, perKilo, description);
    assert.equal(line(price, 1, promo, { weighted: true }).lineTotal, perKilo, description);
    // Converting an already converted promotion changes nothing.
    const normalized = normalizePromo(promo, { price, rowIsWeighted: true });
    assert.equal(normalized.discountedPrice, perKilo, description);
    assert.equal(line(price, 1, normalized, { weighted: true }).lineTotal, perKilo, description);
  }
  // One redemption is the minimum weight.
  const limited = { description: "250ב20", minQty: 0.25, discountedPrice: 20, redemptionLimit: 1 };
  assert.equal(line(96, 1, limited, { weighted: true }).lineTotal, 92);
});

test("a weighed price that is already per kilo stays", () => {
  for (const [description, price, minQty, discountedPrice, fields] of [
    ["פסטרמה במשקל", 96, 0.25, 80, { discountedPricePerMida: 80 }],
    ["סלמי במשקל", 60, 0.3, 50, { discountRate: 16.67 }],
    ["גבינה במשקל", 159, 0.2, 30, {}],
    ["300ב30 גבינה", 159, 0.2, 30, {}],
    ["200ב30 גבינה", 159, 0.2, 30, { discountedPricePerMida: 30 }],
  ]) {
    const r = line(price, 1, { description, minQty, discountedPrice, ...fields }, { weighted: true });
    assert.equal(r.lineTotal, discountedPrice, description);
  }
});

test("search and deals show a price for the minimum per kilo and with its true discount", () => {
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "keshet",
    storeId: "1",
    fileName: "p.gz",
    items: [{ barcode: "101", name: "פסטרמה במשקל", price: 96, isWeighted: true, unitQty: "קילוגרם", quantity: 1 }],
  });
  upsertChainPromos(db, {
    chain: "keshet",
    storeId: "1",
    promos: [{ promoId: "1", barcode: "101", description: "250ב20 פסטרמות במשקל", minQty: 0.25, discountedPrice: 20, discountedPricePerMida: 80 }],
  });
  const [deal] = findDeals(db);
  assert.equal(deal.minQty, 0.25);
  assert.equal(deal.promoTotal, 20);
  assert.equal(deal.discountPercent, 17);
  const [found] = searchProducts(db, "פסטרמה");
  assert.equal(found.prices.keshet.promos[0].discountedPrice, 80);
});

test('"3 ב 1" is not a price', () => {
  const r = line(15.9, 1, { description: "אבקת כביסה 3 ב 1", discountedPrice: 14.9 });
  assert.equal(r.lineTotal, 14.9);
  assert.equal(line(15.9, 1, { description: "אבקת כביסה 3 ב 1", discountedPrice: 14.9, minQty: 2 }).lineTotal, 15.9);
  assert.equal(line(15.9, 2, { description: "אבקת כביסה 3 ב 1", discountedPrice: 14.9, minQty: 2 }).lineTotal, 29.8);
  // A stated price still wins over a stored amount off.
  assert.equal(line(25, 1, { description: 'שמפו 2 ב 1 ב 10 ש"ח', discountedPrice: 15 }).lineTotal, 10);
  assert.equal(line(25, 1, { description: "שמפו ב 10", discountedPrice: 15 }).lineTotal, 10);
  assert.equal(parsePayFor("3 במחיר 2 שקלים"), null);
});

test("coupons come after ordinary deals, and a real bundle stays", () => {
  const db = initDb(":memory:");
  const milk = { barcode: "7290000000079", name: "חלב קרטון 1 ליטר", price: 7 };
  const soup = { barcode: "7290000000086", name: "קוביות מרק", price: 1.5 };
  upsertChainPrices(db, { chain: "shufersal", storeId: "1", fileName: "f.gz", items: [milk, soup] });
  upsertChainPromos(db, {
    chain: "shufersal",
    promos: [
      { promoId: "k", barcode: milk.barcode, description: "קופון חלב תנובה קרטון 1לי ב1שח", minQty: 1, discountedPrice: 1, isCoupon: 1 },
      { promoId: "s", barcode: soup.barcode, description: "קוביות מרק 10 ב 9.90", minQty: 10, discountedPrice: 9.9 },
    ],
  });
  assert.deepEqual(findDeals(db).map((d) => [d.promoTotal, d.isCoupon]), [[9.9, false], [1, true]]);
  assert.deepEqual(findDeals(db, { query: "ב" }).map((d) => d.isCoupon), [false, true]);
});

test("a plain vegetable query takes a fresh one over a pickled one", () => {
  const db = initDb(":memory:");
  const fresh = { barcode: "101", name: "מלפפון", price: 8, isWeighted: 1, unitQty: 'ק"ג' };
  const pickled = { barcode: "7290000000093", name: "מלפפון יבנה במלח", price: 3, quantity: 560, unitQty: "גרם" };
  const sour = { barcode: "7290000000109", name: "מלפפון חמוץ", price: 2, quantity: 560, unitQty: "גרם" };
  for (const chain of ["keshet", "wolt_market"]) {
    upsertChainPrices(db, { chain, storeId: "1", fileName: "f.gz", channel: "online", priceSource: "online_xml", items: [fresh, pickled, sour] });
  }
  const comp = compareBasket(db, [{ query: "מלפפון", quantity: 1 }], { mode: "cheapest_alternative" });
  for (const chain of ["keshet", "wolt_market"]) assert.equal(comp.items[0].perChain[chain].name, "מלפפון", chain);
  assert.equal(searchProducts(db, "מלפפון חמוץ")[0].name, "מלפפון חמוץ");
  // With no fresh one, the pickled product is still found.
  db.prepare("DELETE FROM prices WHERE barcode = '101'").run();
  assert.equal(searchProducts(db, "מלפפון")[0].name, "מלפפון יבנה במלח");
});
