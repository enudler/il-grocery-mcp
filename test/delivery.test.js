import test from "node:test";
import assert from "node:assert/strict";
import { CHAIN_PROFILES, compareBasket, estimateDeliveryFee, initDb, quoteDelivery, rankChains, upsertChainPrices } from "../src/db.js";
import { formatRamiLevyCart } from "../src/ramilevy.js";

function setMinOrder(t, chain, minOrder) {
  const original = CHAIN_PROFILES[chain];
  CHAIN_PROFILES[chain] = { ...original, minOrder, minOrderSource: "https://example.test/terms", minOrderCheckedAt: "2026-12-24" };
  t.after(() => {
    CHAIN_PROFILES[chain] = original;
  });
}

test("fee tiers apply only strictly above their threshold", () => {
  assert.equal(estimateDeliveryFee("keshet", 749.99), 29.9);
  assert.equal(estimateDeliveryFee("keshet", 750), 29.9);
  assert.equal(estimateDeliveryFee("keshet", 750.01), 14.9);
  assert.equal(estimateDeliveryFee("tiv_taam", 750), 29.9);
  assert.equal(estimateDeliveryFee("tiv_taam", 750.01), 0);
});

test("every profile has sound tiers, and every number has a source and date or says unverified", () => {
  for (const [chain, p] of Object.entries(CHAIN_PROFILES)) {
    if (p.minOrder !== null) assert.ok(p.minOrderSource && p.minOrderCheckedAt, chain);
    if (!p.onlineDelivery) continue;
    assert.equal(p.feeTiers[0].above, undefined, chain);
    p.feeTiers.forEach((tier, i) => {
      assert.ok(tier.fee >= 0, chain);
      if (i >= 1) assert.ok(tier.above > 0, chain);
      if (i > 1) assert.ok(tier.above > p.feeTiers[i - 1].above, chain);
    });
    assert.equal(quoteDelivery(chain, 100).deliveryFeeVerified, Boolean(p.feeSource && p.feeCheckedAt), chain);
  }
});

test("unverified, unknown and in-store chains", () => {
  const unverified = quoteDelivery("hazi_hinam", 100);
  assert.equal(unverified.estimatedDeliveryFee, 29.9);
  assert.equal(unverified.deliveryFeeBasis, "unverified");
  assert.equal(unverified.deliveryFeeVerified, false);
  assert.equal(unverified.deliveryFeeCheckedAt, null);
  assert.equal(unverified.deliveryFeeSource, null);

  const unknown = quoteDelivery("no_such_chain", 100);
  assert.equal(unknown.estimatedDeliveryFee, 29.9);
  assert.equal(unknown.deliveryFeeBasis, "unverified");
  assert.equal(unknown.minOrder, null);
  assert.equal(unknown.belowMinOrder, null);

  const inStore = quoteDelivery("osher_ad", 100);
  assert.equal(inStore.estimatedDeliveryFee, 0);
  assert.equal(inStore.deliveryFeeBasis, "none");
  assert.equal(inStore.belowMinOrder, null);
});

test("minimum order: below, equal and unknown", (t) => {
  assert.equal(quoteDelivery("keshet", 10).belowMinOrder, null);
  setMinOrder(t, "keshet", 200);
  assert.equal(quoteDelivery("keshet", 199.99).belowMinOrder, true);
  assert.equal(quoteDelivery("keshet", 200).belowMinOrder, false);
  assert.equal(quoteDelivery("keshet", 0).belowMinOrder, true);
});

test("a live cart fee comes first, including 0; a missing one falls back to the tiers", () => {
  const live = quoteDelivery("victory", 100, { liveFee: 0 });
  assert.equal(live.estimatedDeliveryFee, 0);
  assert.equal(live.deliveryFeeBasis, "cart");
  assert.equal(live.deliveryFeeVerified, true);
  assert.match(live.deliveryFeeCheckedAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(live.deliveryFeeSource, null);
  assert.equal(live.belowMinOrder, true);
  for (const liveFee of [null, undefined]) {
    assert.equal(quoteDelivery("victory", 100, { liveFee }).estimatedDeliveryFee, 35.9);
  }
});

test("a Rami Levy cart without a fee line has no live fee, so the published fee applies; zero stays zero", () => {
  const item = { id: 1, name: "קפה", quantity: 1, price: 300, finalPrice: 300 };
  const feeLine = (price) => ({ id: 2, name: "מחיר משלוח", quantity: 1, price, finalPrice: price });
  const quoteFor = (items) => {
    const cart = formatRamiLevyCart({ price: 300, items });
    assert.equal(cart.totalWithDelivery, 300 + (cart.deliveryFee ?? 0));
    return { cart, quote: quoteDelivery("rami_levy", cart.subtotal, { liveFee: cart.deliveryFee }) };
  };

  for (const items of [[item], [item, feeLine(null)]]) {
    const { cart, quote } = quoteFor(items);
    assert.equal(cart.deliveryFee, null);
    assert.equal(quote.deliveryFeeBasis, "published");
    assert.equal(quote.estimatedDeliveryFee, 35.9);
  }
  const free = quoteFor([item, feeLine(0)]);
  assert.equal(free.cart.deliveryFee, 0);
  assert.equal(free.quote.deliveryFeeBasis, "cart");
  assert.equal(free.quote.estimatedDeliveryFee, 0);
});

const PRODUCTS = [
  ["7290000000017", "קפה שחור טחון"],
  ["7290000000024", "שמן זית כתית"],
  ["7290000000031", "אורז בסמטי"],
];

/** `prices` maps a chain to one price per product; null means the chain does not carry it. */
function dbWith(prices) {
  const db = initDb(":memory:");
  for (const [chain, list] of Object.entries(prices)) {
    upsertChainPrices(db, {
      chain,
      storeId: "1",
      channel: "online",
      fileName: "test.xml",
      items: PRODUCTS.flatMap(([barcode, name], i) => (list[i] ? [{ barcode, name, price: list[i] }] : [])),
    });
  }
  return db;
}
const basket = (n) => PRODUCTS.slice(0, n).map(([query]) => ({ query, quantity: 1 }));

test("a cheaper chain below its minimum loses to an eligible one, and the note names it", (t) => {
  setMinOrder(t, "hazi_hinam", 100);
  const res = compareBasket(dbWith({ hazi_hinam: [90], shufersal: [110] }), basket(1));
  assert.equal(res.cheapestChain, "shufersal");
  assert.deepEqual(res.chains.map((c) => c.chain), ["shufersal", "hazi_hinam"]);
  assert.equal(res.chains[1].belowMinOrder, true);
  assert.match(res.cheapestChainNote, /hazi_hinam was cheaper.*₪90 .*₪100 minimum/);
  assert.equal(res.cheapestCommonChain, "shufersal");
});

test("when every chain is below its minimum there is still a winner, with a note", (t) => {
  setMinOrder(t, "hazi_hinam", 100);
  setMinOrder(t, "shufersal", 100);
  const res = compareBasket(dbWith({ hazi_hinam: [50], shufersal: [60] }), basket(1));
  assert.equal(res.cheapestChain, "hazi_hinam");
  assert.match(res.cheapestChainNote, /hazi_hinam cannot be ordered as is/);
  assert.match(res.cheapestChainNote, /hazi_hinam is unverified/);
});

test("coverage comes before the minimum, and the note says the winner cannot be ordered", (t) => {
  setMinOrder(t, "hazi_hinam", 500);
  const res = compareBasket(dbWith({ hazi_hinam: [20, 20], keshet: [20, 20], shufersal: [20] }), basket(2));
  assert.equal(res.chains[2].chain, "shufersal");
  assert.equal(res.cheapestChain, "keshet");
  setMinOrder(t, "keshet", 500);
  const all = compareBasket(dbWith({ hazi_hinam: [20, 20], keshet: [20, 20], shufersal: [20] }), basket(2));
  assert.equal(all.chains[2].chain, "shufersal");
  assert.equal(all.cheapestChain, "hazi_hinam");
  assert.match(all.cheapestChainNote, /hazi_hinam cannot be ordered as is/);
});

test("split basket is not suggested when a part is below its chain's minimum", (t) => {
  const db = dbWith({ hazi_hinam: [20, 200, 200], shufersal: [200, 20, 20] });
  const tip = compareBasket(db, basket(3)).splitBasketTip;
  assert.deepEqual(tip.chains.sort(), ["hazi_hinam", "shufersal"]);
  assert.equal(tip.deliveryFees.shufersal.estimatedDeliveryFee, 35.9);
  setMinOrder(t, "hazi_hinam", 100);
  assert.equal(compareBasket(db, basket(3)).splitBasketTip, undefined);
});

test("a live cart fee beats the tiers, and a small cart is still flagged", () => {
  const res = compareBasket(dbWith({ victory: [40] }), basket(1), {
    sourceCart: { chain: "victory", subtotal: 40, deliveryFee: 12 },
  });
  const [entry] = res.chains;
  assert.equal(entry.estimatedDeliveryFee, 12);
  assert.equal(entry.deliveryFeeBasis, "cart");
  assert.equal(entry.landedTotal, 52);
  assert.equal(entry.belowMinOrder, true);
  assert.match(res.cheapestChainNote, /victory cannot be ordered as is/);
});

test("an empty basket does not throw", () => {
  assert.doesNotThrow(() => compareBasket(dbWith({ victory: [40] }), []));
  assert.equal(rankChains([], [], 0).cheapestChain, null);
});

test("rankChains on live-style entries, as the Rami Levy merge builds them", (t) => {
  setMinOrder(t, "rami_levy", 100);
  const entry = (chain, total) => {
    const quote = quoteDelivery(chain, total);
    return { chain, total, matched: 1, ...quote, landedTotal: total + quote.estimatedDeliveryFee };
  };
  const cell = (lineTotal) => ({ barcode: "7290000000017", lineTotal });
  const rows = [{ perChain: { rami_levy: cell(80), shufersal: cell(110) } }];
  const res = rankChains([entry("rami_levy", 80), entry("shufersal", 110)], rows, 1);
  assert.deepEqual(res.chains.map((c) => c.chain), ["shufersal", "rami_levy"]);
  assert.equal(res.cheapestChain, "shufersal");
  assert.match(res.cheapestChainNote, /rami_levy was cheaper/);
});
