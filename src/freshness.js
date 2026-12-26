import { getSyncStatus } from "./db.js";

const HOUR = 3600 * 1000;
const STALE_AFTER = 48 * HOUR;

/** A warning naming the listed chains whose last promotions download failed. */
export function promoNotes(status, chains) {
  const listed = new Set(chains);
  const failed = status.filter((s) => listed.has(s.chain) && s.promoStatus === "failed").map((s) => s.chain).sort();
  return failed.length
    ? { promoWarning: `Promotions could not be downloaded for ${failed.join(", ")}. ${failed.length > 1 ? "Their" : "Its"} totals use regular prices.` }
    : {};
}

/**
 * How old the prices in an answer are: the sync date per chain, and one warning for those over 48 hours.
 * `live` chains were read from the store just now. `synced` adds `{label: chain}` entries that always
 * use the stored date. `status` is the sync status the prices were read under; a caller that awaits between
 * reading prices and calling this must take it before the first await. It only reads: nothing is filtered or re-ranked.
 */
export function priceFreshness(db, chains, { live = [], synced = {}, now = Date.now(), status = getSyncStatus(db) } = {}) {
  const syncedAt = new Map(status.map((s) => [s.chain, s.syncedAt]));
  const pricesSyncedAt = {};
  const stale = [];
  const add = (label, chain) => {
    const at = syncedAt.get(chain);
    const age = now - Date.parse(at);
    pricesSyncedAt[label] = Number.isNaN(age) ? "unknown" : at;
    if (Number.isNaN(age)) stale.push(`${label} (unknown age)`);
    else if (age > STALE_AFTER) stale.push(`${label} (${Math.floor(age / (24 * HOUR))} days)`);
  };
  for (const chain of [...new Set(chains)].sort()) {
    if (live.includes(chain)) pricesSyncedAt[chain] = "live";
    else add(chain, chain);
  }
  for (const [label, chain] of Object.entries(synced)) add(label, chain);
  const stored = [...new Set([...chains.filter((c) => !live.includes(c)), ...Object.values(synced)])];
  return {
    ...promoNotes(status, stored),
    ...(stale.length ? { stalePricesWarning: `Prices older than 48 hours: ${stale.join(", ")}. They may have changed.` } : {}),
    pricesSyncedAt,
  };
}
