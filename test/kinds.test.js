import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compareBasket,
  filterByKind,
  findCheaperAlternatives,
  findDeals,
  initDb,
  matchesKind,
  normalizeText,
  searchProducts,
  upsertChainPrices,
} from "../src/db.js";

test("shortened olive oil names are written out", () => {
  const cases = [
    ["ש.זית כתית 750", "שמן זית כתית 750"],
    ["ש. זית", "שמן זית"],
    ["שזית 750 מל", "שמן זית 750 ml"],
    ["שמןזית 750 מל", "שמן זית 750 ml"],
    ["שמן ז.כתית 750מל", "שמן זית כתית 750 ml"],
    ["שזיף מיובש", "שזיף מיובש"],
    ["דבש זית", "דבש זית"],
  ];
  for (const [from, to] of cases) assert.equal(normalizeText(from), to, from);
});

test("a version 4 database gets its stored names rebuilt", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "grocery-kinds-")), "prices.sqlite");
  const db = initDb(file);
  upsertChainPrices(db, { chain: "shufersal", storeId: "1", fileName: "t.xml", items: [{ barcode: "7290000001001", name: "ש.זית כתית 750", price: 30 }] });
  db.exec("UPDATE prices SET norm_name = 'ש זית כתית 750'; PRAGMA user_version = 4");
  db.close();
  const upgraded = initDb(file);
  assert.equal(upgraded.prepare("SELECT norm_name FROM prices").get().norm_name, "שמן זית כתית 750");
  assert.equal(upgraded.prepare("PRAGMA user_version").get().user_version, 5);
  upgraded.close();
});

test("matchesKind reads whole words of the product name, never a brand", () => {
  const yes = [
    ["שמן זית 750 מ\"ל", "שמן זית כתית 750 מל"],
    ["שמן זית", "שמן עץ הזית כתית 750"],
    ["שמן זית", "שמן ז.כתית 750מל"],
    ["שמן זית", "שמן כתית מעולה"],
    ["שמן כתית", "שמן זית"],
    ["שמן", "שמן קנולה"],
    ["שמן קנולה", "שמן קנולה+נוגד חמצון750"],
    ["טונה בשמן זית", "טונה בשמן זית כתית"],
    ["חלב שוקולד", "חלב סויה שוקולד"],
    ["חלב", "חלב תנובה 3%"],
    ["קפה ללא קפאין", "קפה נטול"],
    ["קמח מלא", "קמח חיטה מלאה"],
    ["אורז בסמטי מלא", "אורז בסמטי מלא"],
  ];
  const no = [
    ["שמן זית", "שמן קנולה+נוגד חמצון750"],
    ["שמן זית", "שמן קנולה עץ הזית 750 מל"],
    ["שמן זית", "שמן קנולה+זית"],
    ["שמן זית", "שמן עץ הזית"],
    ["שמן זית", "טונה בשמן זית"],
    ["שמן זית", "טונה בשמן זית כתית"],
    ["שמן זית", "זיתים בשמן"],
    ["אורז", "אורז מלא"],
    ["קמח", "קמח חיטה מלאה"],
    ["קפה", "קפה ללא קפאין"],
    ["שמן זית", ""],
    ["שמן זית", undefined],
  ];
  for (const [q, name] of yes) assert.equal(matchesKind(q, name), true, `${q} / ${name}`);
  for (const [q, name] of no) assert.equal(matchesKind(q, name), false, `${q} / ${name}`);
});

test("a query that names no kind of product matches anything", () => {
  for (const q of ["", "   ", undefined, "750", "7290000243566", "עץ הזית", "רוסטביף בקר"]) {
    assert.equal(matchesKind(q, "שמן קנולה"), true, String(q));
    assert.equal(matchesKind(q, undefined), true, String(q));
  }
  const items = [{ name: "שמן קנולה" }, { name: "שמן זית" }, {}];
  assert.equal(filterByKind("עגבניות", items), items);
  assert.deepEqual(filterByKind("שמן זית", items), [{ name: "שמן זית" }]);
  assert.deepEqual(filterByKind("שמן זית", undefined), []);
});

const MODES = ["exact", "cheapest_alternative"];
const OIL_QUERY = 'שמן זית 750 מ"ל';
const canola = { barcode: "7290000243566", name: "שמן קנולה+נוגד חמצון750", manufacturer: "עץ הזית", price: 10 };
const namedCanola = { ...canola, name: "שמן קנולה עץ הזית 750 מל" };
const sunflower = { barcode: "7290000002001", name: "שמן חמניות 750 מל", price: 9 };
const soy = { barcode: "7290000002002", name: "שמן סויה 750 מל", price: 8 };
const olive = { barcode: "7290000002003", name: "שמן זית כתית 750 מל", price: 35 };

function dbWith(chains) {
  const db = initDb(":memory:");
  for (const [chain, items] of Object.entries(chains)) {
    upsertChainPrices(db, { chain, storeId: "1", channel: "online", fileName: "t.xml", items });
  }
  return db;
}

const barcodes = (entries) => entries.map((e) => e.barcode);
const cell = (db, query, mode, chain = "shufersal") => compareBasket(db, [query], { mode }).items[0].perChain[chain];
/** Every product a basket row offers: the choice, the swap and the alternatives. */
const offered = (c) => [c, c.cheaperSwap, ...(c.alternatives ?? [])].filter(Boolean).map((x) => x.barcode);

test("with no olive oil on the shelf, nothing else is offered in its place", () => {
  for (const shelf of [[canola], [namedCanola], [sunflower], [soy], [canola, sunflower, soy]]) {
    const db = dbWith({ shufersal: shelf });
    assert.deepEqual(searchProducts(db, OIL_QUERY), []);
    assert.deepEqual(searchProducts(db, OIL_QUERY, { relaxed: true }), []);
    assert.equal(findCheaperAlternatives(db, OIL_QUERY).reference, null);
    for (const mode of MODES) {
      const res = compareBasket(db, [{ query: OIL_QUERY }], { mode });
      assert.equal(res.items[0].perChain.shufersal, null);
      assert.deepEqual(res.chains[0].missing, [OIL_QUERY]);
    }
  }
});

test("olive oil is chosen over cheaper canola, which appears nowhere", () => {
  for (const wrong of [canola, namedCanola]) {
    const db = dbWith({ shufersal: [wrong, olive] });
    for (const mode of MODES) assert.deepEqual(offered(cell(db, { query: OIL_QUERY }, mode)), [olive.barcode]);
    assert.deepEqual(findCheaperAlternatives(db, OIL_QUERY).alternatives, []);
    for (const req of [{ query: olive.barcode }, { query: olive.barcode, name: olive.name }]) {
      for (const mode of MODES) assert.deepEqual(offered(cell(db, req, mode)), [olive.barcode]);
    }
  }
});

test("a barcode request for olive oil a chain lacks never falls to canola", () => {
  const db = dbWith({ shufersal: [olive], rami_levy: [canola] });
  for (const mode of MODES) {
    for (const req of [{ query: olive.barcode }, { query: olive.barcode, name: olive.name }]) {
      assert.equal(cell(db, req, mode, "rami_levy"), null);
    }
  }
});

test("olive oil of any brand and under shortened names is still found", () => {
  const names = [
    ["שמן זית כתית 750 מל", "עץ הזית"],
    ["שמן זית כתית 750 מל", "יצרן אחר"],
    ["שמן עץ הזית כתית 750", ""],
    ["ש.זית כתית 750", ""],
    ["שמן ז.כתית 750מל", ""],
    ["שמןזית 750 מל", ""],
  ];
  for (const [name, manufacturer] of names) {
    const db = dbWith({ shufersal: [canola, { ...olive, name, manufacturer }] });
    assert.deepEqual(barcodes(searchProducts(db, OIL_QUERY)), [olive.barcode], name);
    for (const mode of MODES) assert.equal(cell(db, { query: OIL_QUERY }, mode)?.barcode, olive.barcode, name);
  }
});

test("canola of the עץ הזית brand is still found as canola", () => {
  const db = dbWith({ shufersal: [canola, olive] });
  for (const mode of MODES) assert.equal(cell(db, { query: 'שמן קנולה 750 מ"ל' }, mode).barcode, canola.barcode);
});

test("a chain with only canola misses the olive oil, so the two are never compared", () => {
  const db = dbWith({ shufersal: [olive], rami_levy: [canola] });
  for (const mode of MODES) {
    const res = compareBasket(db, [{ query: OIL_QUERY }], { mode });
    assert.equal(res.items[0].perChain.rami_levy, null);
    assert.equal(res.cheapestChain, "shufersal");
  }
});

test("many oils of other kinds do not crowd out an olive oil found only by the fallback", () => {
  const others = Array.from({ length: 250 }, (_, i) => ({ barcode: String(7290000010000 + i), name: "שמן חמניות 750 מל", price: 5 }));
  const virgin = { ...olive, name: "שמן כתית מעולה 750 מל", price: 60 };
  const db = dbWith({ shufersal: [...others, virgin] });
  assert.deepEqual(barcodes(searchProducts(db, OIL_QUERY)), [virgin.barcode]);
});

// [query, must not return, right product, result on 9a3edb1 with only the wrong product on the shelf]
const PAIRS = [
  [OIL_QUERY, canola, olive.name, "fails"],
  [OIL_QUERY, sunflower.name, olive.name, "fails"],
  [OIL_QUERY, soy.name, olive.name, "fails"],
  [OIL_QUERY, "טונה בשמן זית 750 גרם", olive.name, "fails (search only)"],
  ['שמן קנולה 750 מ"ל', olive.name, "שמן קנולה 750 מל", "fails"],
  ['אורז בסמטי 1 ק"ג', "אורז עגול 1 קג", "אורז בסמטי 1 קג", "fails"],
  ['אורז עגול 1 ק"ג', "אורז בסמטי 1 קג", "אורז עגול 1 קג", "fails"],
  ['אורז יסמין 1 ק"ג', "אורז בסמטי 1 קג", "אורז יסמין 1 קג", "fails"],
  ["חלב שיבולת שועל 1 ליטר", "חלב 3% 1 ליטר", "חלב שיבולת שועל 1 ליטר", "already worked"],
  ["חלב 1 ליטר", "חלב שיבולת שועל 1 ליטר", "חלב 3% 1 ליטר", "fails"],
  ["חלב 1 ליטר", "חלב סויה 1 ליטר", "חלב 3% 1 ליטר", "fails"],
  ["חלב שקדים 1 ליטר", "חלב סויה 1 ליטר", "חלב שקדים 1 ליטר", "fails"],
  ["חלב 1 ליטר", "חלב עיזים 1 ליטר", "חלב 3% 1 ליטר", "fails"],
  ['קמח לבן 1 ק"ג', "קמח חיטה מלא 1 קג", "קמח לבן 1 קג", "fails"],
  ['קמח מלא 1 ק"ג', "קמח לבן 1 קג", "קמח מלא 1 קג", "fails"],
  ['קמח כוסמין 1 ק"ג', "קמח לבן 1 קג", "קמח כוסמין 1 קג", "fails"],
  ["טונה בשמן", "טונה במים", "טונה בשמן", "fails"],
  ["טונה במים", "טונה בשמן", "טונה במים", "fails"],
  ["טונה בשמן זית", "טונה בשמן קנולה", "טונה בשמן זית", "fails"],
  ["קפה נטול קפאין 200 גרם", "קפה נמס 200 גרם", "קפה נמס נטול קפאין 200 גרם", "already worked"],
  ["קפה נמס 200 גרם", "קפה נמס נטול קפאין 200 גרם", "קפה נמס 200 גרם", "fails"],
  ["חלב 3% 1 ליטר", "חלב 1% 1 ליטר", "חלב 3% 1 ליטר", "already worked"],
  ["ביצים L 12", "ביצים M 12", "ביצים L 12", "already worked"],
  ["קולה זירו 1.5 ליטר", "קולה 1.5 ליטר", "קולה זירו 1.5 ליטר", "already worked"],
  ["פילה סלמון", "פילה עוף", "פילה סלמון", "already worked"],
  ["פפריקה מתוקה", "פפריקה חריפה", "פפריקה מתוקה", "already worked"],
];

PAIRS.forEach(([query, wrong, right, before], i) => {
  test(`pair ${i + 1} (${before} before): ${query}`, () => {
    const bad = { ...(typeof wrong === "string" ? { name: wrong } : wrong), barcode: "7290000003001", price: 5 };
    const good = { barcode: "7290000003002", name: right, price: 20 };

    const only = dbWith({ shufersal: [bad] });
    assert.deepEqual(searchProducts(only, query), []);
    for (const mode of MODES) assert.equal(cell(only, { query }, mode), null, mode);

    const both = dbWith({ shufersal: [bad, good] });
    assert.deepEqual(barcodes(searchProducts(both, query)), [good.barcode]);
    for (const mode of MODES) assert.deepEqual(offered(cell(both, { query }, mode)), [good.barcode], mode);
    assert.ok(!barcodes(findCheaperAlternatives(both, query).alternatives).includes(bad.barcode));
  });
});

test("deals: a promotion text naming olive does not make canola an olive oil deal", () => {
  const db = initDb(":memory:");
  const promo = (barcode, description) => ({ barcode, promoId: barcode, description, minQty: 1, discountedPrice: 7 });
  upsertChainPrices(
    db,
    { chain: "shufersal", storeId: "1", channel: "online", fileName: "t.xml", items: [canola, olive] },
    { status: "ok", promos: [promo(canola.barcode, "שמן עץ הזית במבצע"), promo(olive.barcode, "שמן במבצע")] },
  );
  assert.deepEqual(barcodes(findDeals(db, { query: "שמן זית" })), [olive.barcode]);
  assert.equal(findDeals(db).length, 2);
});
