import { getSyncStatus } from "./db.js";

const HOUR = 3600 * 1000;
const STALE_AFTER = 48 * HOUR;

/**
 * How old the prices in an answer are: the sync date per chain, and one warning for those over 48 hours.
 * `live` chains were read from the store just now. `synced` adds `{label: chain}` entries that always
 * use the stored date. It only reads: nothing is filtered or re-ranked.
 */
export function priceFreshness(db, chains, { live = [], synced = {}, now = Date.now() } = {}) {
  const syncedAt = new Map(getSyncStatus(db).map((s) => [s.chain, s.syncedAt]));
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
  return {
    ...(stale.length ? { stalePricesWarning: `Prices older than 48 hours: ${stale.join(", ")}. They may have changed.` } : {}),
    pricesSyncedAt,
  };
}
