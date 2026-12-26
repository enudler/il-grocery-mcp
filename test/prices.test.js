import test from "node:test";
import assert from "node:assert/strict";
import { parsePromoXml } from "../src/feeds.js";
import { extractQuerySize, normalizeUnit } from "../src/db.js";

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
