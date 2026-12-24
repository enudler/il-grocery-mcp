import test from "node:test";
import assert from "node:assert/strict";
import { CHAIN_PROFILES, estimateDeliveryFee, quoteDelivery } from "../src/db.js";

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
