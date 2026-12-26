import test from "node:test";
import assert from "node:assert/strict";
import { compareBasket, findCheaperAlternatives, initDb, judgeLiveItem, pickForCart, upsertChainPrices } from "../src/db.js";
import { judge, parseIntent, wordForms } from "../src/match.js";

const verdict = (query, name, extra = {}) =>
  judge(parseIntent(query), { ownName: name, baseKind: "volume", baseSize: 1000, ...extra }).verdict;

test("wordForms covers singular and plural, and never cuts a word to one letter", () => {
  assert.ok(wordForms("עגבניות").includes("עגבניה"));
  assert.ok(wordForms("מלפפון").includes("מלפפונימ"));
  assert.ok(!wordForms("תה").includes("ת"));
});

test("judge gives each of its verdicts", () => {
  assert.equal(verdict("חלב 3%", "חלב טרי 3% 1 ליטר"), "ok");
  assert.equal(verdict("חלב 3%", "חלב טרי 1 ליטר"), "unconfirmed");
  assert.equal(verdict("חלב 3%", "חלב טרי 1% 1 ליטר"), "reject");
  assert.equal(verdict("אקונומיקה 4 ליטר", "אקונומיקה 750 מל", { baseSize: 750 }), "other_size");
  assert.equal(verdict("חלב", "חלב מרוכז וממותק"), "reject");
  assert.equal(verdict("חלב מרוכז", "חלב מרוכז 370 גרם", { baseKind: "weight", baseSize: 370 }), "ok");
});

test("a pack of two named by one chain does not double the others' carton", () => {
  const db = initDb(":memory:");
  const chains = ["shufersal", "tiv_taam", "rami_levy"];
  for (const chain of chains) {
    const two = chain === "rami_levy";
    const item = { barcode: "7290110325619", name: two ? "מאגדת זוג משקה שקדים 2*1 ליטר" : "משקה שקדים 1 ל", price: 10, unitQty: "ליטר", quantity: 1 };
    upsertChainPrices(db, { chain, storeId: "1", channel: "online", fileName: "t.xml", items: [item] });
  }
  const { perChain } = compareBasket(db, [{ query: "7290110325619" }]).items[0];
  assert.equal(perChain.shufersal.baseSize, 1000);
  assert.equal(perChain.tiv_taam.baseSize, 1000);
  assert.equal(perChain.rami_levy.baseSize, 2000);
});

test("the name of one can is not the size of the pack the feed counts", () => {
  const db = initDb(":memory:");
  const names = { shufersal: "בירה 6*330 מל", tiv_taam: "בירה 330 מל", rami_levy: "בירה 330 מל" };
  for (const [chain, name] of Object.entries(names)) {
    const item = { barcode: "7290000004001", name, price: 40, unitQty: "מיליליטר", quantity: 1980 };
    upsertChainPrices(db, { chain, storeId: "1", channel: "online", fileName: "t.xml", items: [item] });
  }
  const { perChain } = compareBasket(db, [{ query: "7290000004001" }]).items[0];
  for (const chain of Object.keys(names)) assert.equal(perChain[chain].baseSize, 1980, chain);
});

test("one can's name keeps the pack total when the chain's row has no quantity", () => {
  const db = initDb(":memory:");
  const rows = { shufersal: ["בירה 6*330 מל", 1980, "מיליליטר"], rami_levy: ["בירה 330 מל", 0, ""] };
  for (const [chain, [name, quantity, unitQty]] of Object.entries(rows)) {
    const item = { barcode: "7290000004002", name, price: 40, unitQty, quantity };
    upsertChainPrices(db, { chain, storeId: "1", channel: "online", fileName: "t.xml", items: [item] });
  }
  for (const query of ["7290000004002", "בירה 6*330 מל"]) {
    for (const mode of ["exact", "cheapest_alternative"]) {
      const { perChain } = compareBasket(db, [{ query }], { mode }).items[0];
      for (const chain of Object.keys(rows)) assert.equal(perChain[chain]?.baseSize, 1980, `${query} ${mode} ${chain}`);
    }
  }
});

test("a clear size with no quantity beats a pack that fewer names state", () => {
  const db = initDb(":memory:");
  const singles = ["shufersal", "rami_levy", "victory", "tiv_taam", "osher_ad", "yohananof", "hazi_hinam"];
  for (const chain of [...singles, "carrefour"]) {
    const name = chain === "carrefour" ? "מאגדת זוג משקה שקדים 2*1 ליטר" : "משקה שיבולת שועל 1 ל";
    const item = { barcode: "7290110325619", name, price: 10, unitQty: "", quantity: 0 };
    upsertChainPrices(db, { chain, storeId: "1", channel: "online", fileName: "t.xml", items: [item] });
  }
  for (const query of ["7290110325619", "משקה שיבולת שועל 1 ליטר"]) {
    for (const mode of ["exact", "cheapest_alternative"]) {
      const { perChain } = compareBasket(db, [{ query }], { mode }).items[0];
      for (const chain of singles) assert.equal(perChain[chain]?.baseSize, 1000, `${query} ${mode} ${chain}`);
    }
  }
});

test("another chain's \"גבינת שמנת\" does not make this chain's cream a cheese", () => {
  const names = ["שמנת 225 גרם", "גבינת שמנת 225 גרם"];
  assert.equal(verdict("גבינת שמנת", names[0], { names }), "reject");
  assert.equal(verdict("גבינת שמנת", names[1], { names }), "ok");
});

test("a food named first is another food than one named later", () => {
  assert.equal(verdict("תירס שימורים", "לזניה אורז תירס אורגני"), "reject");
  assert.equal(verdict("צימוקים", "טבורוג צימוקים 9%"), "reject");
  assert.equal(verdict("גבינת שמנת", "שמנת 225 גרם"), "reject");
});

test("the chain's own name may not state another kind than the one asked for", () => {
  const db = initDb(":memory:");
  const names = { shufersal: "שמן קנולה", rami_levy: "שמן זית" };
  for (const [chain, name] of Object.entries(names)) {
    upsertChainPrices(db, { chain, storeId: "1", channel: "online", fileName: "t.xml", items: [{ barcode: "7290000004002", name, price: 20 }] });
  }
  for (const mode of ["exact", "cheapest_alternative"]) {
    const { perChain } = compareBasket(db, [{ query: "שמן זית" }], { mode }).items[0];
    assert.equal(perChain.shufersal, null, mode);
    assert.equal(perChain.rami_levy.barcode, "7290000004002", mode);
  }
});

test("a live hit passes the same gate as a synced one", () => {
  const db = initDb(":memory:");
  const live = (query, name) => judgeLiveItem(db, query, { name, price: 5 }, "rami_levy").verdict;
  assert.equal(live("חלב", "חלב מרוכז 370 גרם"), "reject");
  assert.equal(live("מלפפון", "מלפפונים בחומץ 560 גרם"), "reject");
});

test("a cart takes a plain item before a flavoured one, and skips what is out of stock", () => {
  const flavoured = { name: "משקה שקדים וניל", inStock: true };
  const plain = { name: "משקה שקדים", inStock: "unknown" };
  assert.equal(pickForCart("חלב שקדים", [flavoured, plain]), plain);
  assert.equal(pickForCart("חלב שקדים", [flavoured, { ...plain, inStock: false }]), flavoured);
});

test("cheaper alternatives are the same food, and an offered item enters no total", () => {
  const db = initDb(":memory:");
  const items = [
    { barcode: "7290000003001", name: "חלב טרי 3% 1 ליטר", price: 7, unitQty: "ליטר", quantity: 1 },
    { barcode: "7290000003002", name: "חלב מרוכז 370 גרם", price: 2 },
    { barcode: "7290000003003", name: "אקונומיקה 750 מל", price: 6 },
  ];
  upsertChainPrices(db, { chain: "shufersal", storeId: "1", channel: "online", fileName: "t.xml", items });
  const found = JSON.stringify(findCheaperAlternatives(db, "חלב"));
  assert.ok(!found.includes("7290000003002"), found);

  const cmp = compareBasket(db, [{ query: "אקונומיקה 4 ליטר" }, { query: "3%" }, { query: "  " }]);
  assert.equal(cmp.items[0].notPicked.shufersal.offered.barcode, "7290000003003");
  assert.equal(cmp.items[1].notPicked.shufersal.code, "not_found");
  assert.equal(cmp.items[2].notPicked.shufersal.code, "not_found");
  assert.equal(cmp.chains[0].total, 0);
  assert.equal(cmp.chains[0].matched, 0);
});

test("gender and number forms of the accepted produce words stay fresh produce", () => {
  const produce = { baseKind: "unit", baseSize: 1 };
  for (const word of ["שטופה", "שטופים", "נקייה", "נקיה", "נקיים", "ערבית", "מסולסל", "אורגנית", "אורגניים"]) {
    assert.equal(verdict("חסה", `חסה ${word}`, produce), "ok", word);
  }
  // A short cut end is forgiven after lettuce only, and "על האש" is not one.
  assert.equal(verdict("חציל", "חציל במ", produce), "unconfirmed");
  assert.equal(verdict("חסה", "חסה על", produce), "unconfirmed");
});
