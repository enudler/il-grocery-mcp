import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parsePromoXml } from "../src/feeds.js";
import { computeBestLineTotal, initDb, upsertChainPrices, upsertChainPromos, compareBasket, findDeals } from "../src/db.js";

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/promos/${name}.xml`, import.meta.url), "utf8");
const ids = (promos) => new Set(promos.map((p) => p.promoId)).size;

test("every chain's sample file parses with its start, days and limits", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-25T12:00:00Z") });
  const parsed = {};
  for (const [name, count] of Object.entries({
    shufersal: 2, rami_levy: 2, carrefour: 3, ampm: 2, keshet: 2, hazi_hinam: 2, wolt_market: 2, "tiv_taam.synthetic": 1,
  })) {
    parsed[name] = parsePromoXml(fixture(name));
    assert.equal(ids(parsed[name]), count, name);
    assert.ok(parsed[name].every((p) => p.startAt), name);
  }
  const friday = parsed.carrefour.find((p) => p.days);
  assert.deepEqual([friday.days, friday.dayHours], ["5", "12:00:00-23:59:00"]);
  assert.ok(parsed.hazi_hinam.some((p) => p.maxQty === 8 && p.redemptionLimit === 4));
  assert.ok(parsed.wolt_market.some((p) => p.startAt === "2026-12-16T16:30:00" && p.endDate === "2026-12-31T23:59:00"));
});

const sale = (over = {}) => ({ promoId: "1", barcode: "7290000000001", description: "מבצע", minQty: 1, discountedPrice: 6, ...over });
const total = (promo, qty, at = "2026-12-25T10:00:00Z", price = 10) =>
  computeBestLineTotal(price, qty, [promo], { now: new Date(at) }).lineTotal;

const xml = (header, item = "") => `<Root><Promotions><Promotion><PromotionID>1</PromotionID>
  <PromotionDescription>מבצע</PromotionDescription>${header}<PromotionItems><PromotionItem>
  <ItemCode>7290000000001</ItemCode><DiscountedPrice>6</DiscountedPrice>${item}</PromotionItem></PromotionItems></Promotion></Promotions></Root>`;
const parseOne = (header, item) => parsePromoXml(xml(header, item), new Date("2026-01-01T00:00:00Z"))[0];

test("a sale starts and ends on the Israel clock", () => {
  // Israel is UTC+2 in winter and UTC+3 in summer.
  const winter = parseOne("<PromotionStartDate>2026-12-26</PromotionStartDate>");
  assert.equal(total(winter, 1, "2026-12-25T21:59:00Z"), 10);
  assert.equal(total(winter, 1, "2026-12-25T22:00:00Z"), 6);
  const summer = parseOne("<PromotionStartDateTime>01/07/2026</PromotionStartDateTime>");
  assert.equal(total(summer, 1, "2026-06-30T20:59:00Z"), 10);
  assert.equal(total(summer, 1, "2026-06-30T21:00:00Z"), 6);
  const hours = parseOne(`<PromotionStartDate>2026-12-25</PromotionStartDate><PromotionStartHour>14:00:00.000</PromotionStartHour>
    <PromotionEndDate>2026-12-25</PromotionEndDate><PromotionEndHour>16:00:00.000</PromotionEndHour>`);
  assert.deepEqual(["11:59", "12:00", "13:59", "14:00"].map((h) => total(hours, 1, `2026-12-25T${h}:30Z`)), [10, 6, 6, 10]);
});

test("a weekday sale applies only on its Israel weekday and hours", () => {
  const sunday = parseOne("<PromotionDays>1</PromotionDays>");
  assert.equal(total(sunday, 1, "2026-12-26T21:59:00Z"), 10); // Saturday 23:59 in Israel
  assert.equal(total(sunday, 1, "2026-12-26T22:00:00Z"), 6); // Sunday 00:00 in Israel
  const friday = parseOne(`<PromotionDays>6</PromotionDays><PromotionStartHour>12:00:00.000</PromotionStartHour>`);
  assert.equal(total(friday, 1, "2026-12-25T09:59:00Z"), 10);
  assert.equal(total(friday, 1, "2026-12-25T10:00:00Z"), 6);
  assert.equal(total(friday, 1, "2026-12-24T12:00:00Z"), 10);
});

test("a weekday window that crosses midnight belongs to the day it opened", () => {
  const friday = parseOne(`<PromotionDays>6</PromotionDays><PromotionStartHour>22:00:00.000</PromotionStartHour>
    <PromotionEndHour>02:00:00.000</PromotionEndHour>`);
  for (const [at, expected] of [
    ["2026-12-24T23:00:00Z", 10], // Friday 01:00 in Israel: Thursday's window does not exist
    ["2026-12-25T19:59:00Z", 10], // Friday 21:59
    ["2026-12-25T20:00:00Z", 6], // Friday 22:00
    ["2026-12-25T21:59:00Z", 6], // Friday 23:59
    ["2026-12-25T22:00:00Z", 6], // Saturday 00:00
    ["2026-12-26T00:00:00Z", 6], // Saturday 02:00
    ["2026-12-26T00:01:00Z", 10], // Saturday 02:01
    ["2026-12-26T20:00:00Z", 10], // Saturday 22:00
  ]) assert.equal(total(friday, 1, at), expected, at);
});

test("unrecognised start, days and limits leave the promotion unrestricted", (t) => {
  t.mock.method(console, "error", () => {});
  const p = parseOne(
    "<PromotionStartDate>soon</PromotionStartDate><PromotionDays>weekend</PromotionDays><RedemptionLimit>abc</RedemptionLimit>",
    "<MaxQty>-1</MaxQty>",
  );
  assert.deepEqual([p.startAt, p.days, p.maxQty, p.redemptionLimit], ["", "", 0, 0]);
  for (const raw of ["", "0", "0.00"]) assert.equal(total(parseOne("", `<MaxQty>${raw}</MaxQty>`), 6), 36, raw);
});

test("a limit caps the units sold at the sale price", () => {
  assert.equal(total(sale({ maxQty: 1 }), 6), 56);
  assert.equal(total(sale({ redemptionLimit: 1 }), 6), 56);
  const pair = (over) => sale({ description: "2 ב 15", minQty: 2, discountedPrice: 15, ...over });
  assert.equal(total(pair({ redemptionLimit: 1 }), 6), 55);
  assert.equal(total(pair({ maxQty: 4 }), 6), 50);
  assert.equal(total(pair({ maxQty: 1 }), 6), 55);
  assert.equal(total(pair({ maxQty: 4, redemptionLimit: 1 }), 6), 55);
  assert.equal(total(sale({ discountedPrice: 0, discountRate: 50, maxQty: 2 }), 6), 50);
  assert.equal(total(sale({ description: "1+1", minQty: 2, discountedPrice: 0, redemptionLimit: 1 }), 6), 50);
  assert.equal(total(sale({ discountedPrice: 0, discountedPricePerMida: 6, maxQty: 2 }), 6), 52);
  // Weighted item: nominal MinQty 0.01, limit in kg.
  assert.equal(total(sale({ minQty: 0.01, maxQty: 3, redemptionLimit: 3 }), 4.5), 33);
});

test("a capped sale reports the price of the capped units, not the average", () => {
  const apply = (promo) => computeBestLineTotal(10, 6, [promo], { now: new Date("2026-12-25T10:00:00Z") });
  const one = apply(sale({ maxQty: 1 }));
  assert.deepEqual([one.lineTotal, one.appliedPromo.discountedPrice, one.appliedPromo.limitQty], [56, 6, 1]);
  const half = apply(sale({ discountedPrice: 0, discountRate: 50, maxQty: 2 }));
  assert.deepEqual([half.lineTotal, half.appliedPromo.discountedPrice, half.appliedPromo.limitQty], [50, 5, 2]);
});

test("limits and future sales reach the basket and the deals list", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-25T10:00:00Z") });
  const db = initDb(":memory:");
  const barcode = "7290000000001";
  upsertChainPrices(db, { chain: "rami_levy", storeId: "001", fileName: "f", items: [{ barcode, name: "חלב", price: 10 }] });
  const basket = () => compareBasket(db, [{ query: barcode, quantity: 6 }], { chains: ["rami_levy"] });
  const lineTotal = () => basket().items[0].perChain.rami_levy.lineTotal;

  upsertChainPromos(db, { chain: "rami_levy", promos: [sale({ redemptionLimit: 1 })] });
  assert.equal(lineTotal(), 56);

  upsertChainPromos(db, { chain: "rami_levy", promos: [sale({ startAt: "2026-12-27T00:00:00" })] });
  assert.equal(lineTotal(), 60);
  assert.deepEqual(findDeals(db), []);
  t.mock.timers.setTime(Date.parse("2026-12-26T22:00:00Z"));
  assert.equal(lineTotal(), 36);
  assert.equal(findDeals(db).length, 1);
});

test("deals without a query look past more than 2000 useless promotions", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-25T10:00:00Z") }); // a Friday
  const db = initDb(":memory:");
  assert.deepEqual(findDeals(db), []);

  const barcode = "7290000000001";
  const chains = ["rami_levy", "shufersal"];
  for (const chain of chains) {
    upsertChainPrices(db, { chain, storeId: "001", fileName: "f", items: [{ barcode, name: "חלב", price: 10 }] });
  }
  // All of these sorted before any real deal: coupons first, then the highest discount rate.
  const kinds = [
    { description: "הנחת עובד" },
    { description: "מוצר במתנה" },
    { days: "0" },
    { discountedPrice: 10 },
    { discountedPrice: 0.4 },
  ];
  const useless = Array.from({ length: 2500 }, (_, i) =>
    sale({ promoId: `u${i}`, discountRate: 100, isCoupon: i % 2, ...kinds[i % kinds.length] }));
  const load = (chain, real) => upsertChainPromos(db, { chain, promos: [...useless, ...real] });
  for (const chain of chains) load(chain, []);
  assert.deepEqual(findDeals(db), []);

  const real = (promoId, over) => sale({ promoId, description: promoId, discountRate: 1, ...over });
  load("rami_levy", [
    real("half", { discountedPrice: 5 }),
    real("fifth", { discountedPrice: 8 }),
    real("fifth for two", { minQty: 2, discountedPrice: 8 }),
    real("coupon", { discountedPrice: 9, isCoupon: 1 }),
    real("club", { discountedPrice: 7, clubOnly: 1 }),
  ]);
  load("shufersal", [real("other chain", { discountedPrice: 4 })]);

  const names = (opts) => findDeals(db, opts).map((d) => d.description);
  assert.deepEqual(names(), ["other chain", "half", "club", "fifth for two", "fifth", "coupon"]);
  assert.deepEqual(names({ chain: "rami_levy" }), ["half", "club", "fifth for two", "fifth", "coupon"]);
  assert.deepEqual(names({ limit: 2 }), ["other chain", "half"]);
  assert.deepEqual(names({ couponsOnly: true }), ["coupon"]);
  assert.deepEqual(names({ includeClubPromos: false }), ["other chain", "half", "fifth for two", "fifth", "coupon"]);
  // A query still ranks only the first 2000 rows in the old order.
  assert.deepEqual(names({ query: "חלב" }), []);
});

test("a weekday sale that crosses midnight still applies on its last night", () => {
  const header = ({ days = "6", endDate = "2026-12-25", from = "22:00", to = "02:00" } = {}) =>
    (days ? `<PromotionDays>${days}</PromotionDays>` : "") +
    (from ? `<PromotionStartHour>${from}:00.000</PromotionStartHour>` : "") +
    (to ? `<PromotionEndHour>${to}:00.000</PromotionEndHour>` : "") +
    `<PromotionEndDate>${endDate}</PromotionEndDate>`;
  const last = parseOne(header());
  assert.equal(last.endDate, "2026-12-26T02:00:00");
  for (const [at, expected] of [
    ["2026-12-25T20:00:00Z", 6], // Friday 22:00 in Israel
    ["2026-12-25T21:59:00Z", 6], // Friday 23:59
    ["2026-12-25T23:00:00Z", 6], // Saturday 01:00
    ["2026-12-26T00:01:00Z", 10], // Saturday 02:01
    ["2026-12-26T20:00:00Z", 10], // Saturday 22:00
  ]) assert.equal(total(last, 1, at), expected, at);
  // A sync during the last night keeps the sale.
  assert.equal(parsePromoXml(xml(header()), new Date("2026-12-25T23:00:00Z")).length, 1);

  assert.equal(parseOne(header({ endDate: "2026-12-31" })).endDate, "2027-01-01T02:00:00");
  for (const [over, expected] of [
    [{ days: "" }, "2026-12-25T02:00:00"],
    [{ from: "12:00", to: "16:00" }, "2026-12-25T16:00:00"],
    [{ from: "" }, "2026-12-25T02:00:00"],
    [{ to: "" }, "2026-12-25"],
    [{ endDate: "2026-13-45" }, "2026-13-45T02:00:00"],
  ]) assert.equal(parseOne(header(over)).endDate, expected, JSON.stringify(over));
});
