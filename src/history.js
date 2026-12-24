/**
 * Daily price history for the products behind saved staples, and the "is this really low?" verdict.
 */
import {
  compareBasket,
  computeBestLineTotal,
  normalizePromo,
  getPromosForBarcodes,
  getIsraelDateTimeIso,
  isUniversalBarcode,
  isShortPlu,
} from "./db.js";

export const RETENTION_DAYS = 180;
export const MAX_QUERIES = 200;
export const MAX_TRACKED = 6; // per (query, chain)
const MAX_QUANTITIES = 3; // per query: the pick can differ with the quantity (multi-buy)
export const MIN_DAYS = 14;
export const LOOKBACK = 90;
export const RAISE_WINDOW = 30;

const round2 = (n) => Math.round(n * 100) / 100;
const israelDay = (date) => getIsraelDateTimeIso(date).slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const isExactQuery = (q) => isUniversalBarcode(q) || isShortPlu(q);

/** Distinct saved queries of all users, most saved first. */
function stapleQueries(db) {
  const all = db
    .prepare("SELECT query FROM user_staples GROUP BY query ORDER BY COUNT(*) DESC, MAX(updated_at) DESC, query")
    .all()
    .map((r) => r.query);
  if (all.length > MAX_QUERIES) {
    console.error(`Price history: ${all.length - MAX_QUERIES} staple queries over the limit of ${MAX_QUERIES} are not tracked.`);
  }
  return all.slice(0, MAX_QUERIES);
}

/** Remember the products `query` resolves to today: the same picks grocery_staples_deals shows. */
function trackPicks(db, query, day) {
  const quantities = db
    .prepare("SELECT quantity FROM user_staples WHERE query = ? GROUP BY quantity ORDER BY COUNT(*) DESC, quantity LIMIT ?")
    .all(query, MAX_QUANTITIES);
  const picks = new Map(); // chain -> barcode -> rank (0 = chosen, 1 = alternative)
  for (const { quantity } of quantities) {
    const comp = compareBasket(db, [{ query, quantity }], { mode: "cheapest_alternative", deliveryOnly: true });
    for (const [chain, cell] of Object.entries(comp.items[0]?.perChain ?? {})) {
      if (!cell?.barcode) continue;
      if (!picks.has(chain)) picks.set(chain, new Map());
      const ranks = picks.get(chain);
      ranks.set(cell.barcode, 0);
      for (const alt of cell.alternatives ?? []) if (!ranks.has(alt.barcode)) ranks.set(alt.barcode, 1);
    }
  }

  const select = db.prepare("SELECT barcode, last_picked AS lastPicked FROM staple_tracked WHERE query = ? AND chain = ?");
  const remove = db.prepare("DELETE FROM staple_tracked WHERE query = ? AND chain = ? AND barcode = ?");
  const upsert = db.prepare(`
    INSERT INTO staple_tracked (query, chain, barcode, last_picked) VALUES (?, ?, ?, ?)
    ON CONFLICT(query, chain, barcode) DO UPDATE SET last_picked = excluded.last_picked
  `);
  for (const [chain, ranks] of picks) {
    const merged = new Map(select.all(query, chain).map((r) => [r.barcode, r.lastPicked]));
    for (const barcode of ranks.keys()) merged.set(barcode, day);
    const ordered = [...merged].sort(
      ([a, dayA], [b, dayB]) => dayB.localeCompare(dayA) || (ranks.get(a) ?? 2) - (ranks.get(b) ?? 2),
    );
    for (const [i, [barcode, lastPicked]] of ordered.entries()) {
      if (i >= MAX_TRACKED) remove.run(query, chain, barcode);
      else if (ranks.has(barcode)) upsert.run(query, chain, barcode, lastPicked);
    }
  }
}

/** Lowest public per-unit promo price for one product, or null. Club, coupon and minimum-purchase promos don't count. */
function publicPromoPrice(row, promos, now) {
  let best = null;
  for (const promo of promos) {
    const normalized = normalizePromo(promo, { price: row.price });
    const qty = Math.max(1, normalized.minQty);
    const result = computeBestLineTotal(row.price, qty, [normalized], { regularUnitMeasurePrice: row.unit_price, now });
    const unit = round2(result.lineTotal / qty);
    if (!result.appliedPromo || !(unit < row.price && unit > row.price * 0.05)) continue;
    if (!best || unit < best.price) best = { price: unit, minQty: qty };
  }
  return best;
}

function writeRows(db, chain, exactBarcodes, now) {
  const meta = db.prepare("SELECT synced_at AS syncedAt, history_ready AS ready FROM sync_meta WHERE chain = ?").get(chain);
  if (!meta?.ready) return;
  const day = israelDay(new Date(meta.syncedAt));
  const tracked = db.prepare("SELECT DISTINCT barcode FROM staple_tracked WHERE chain = ?").all(chain);
  const barcodes = [...new Set([...exactBarcodes, ...tracked.map((r) => r.barcode)])];
  const select = db.prepare("SELECT store_id, price, unit_price FROM prices WHERE chain = ? AND barcode = ?");
  const upsert = db.prepare(`
    INSERT INTO price_history (chain, barcode, day, store_id, regular_price, promo_price, promo_min_qty)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain, barcode, day) DO UPDATE SET
      store_id = excluded.store_id,
      regular_price = excluded.regular_price,
      promo_price = excluded.promo_price,
      promo_min_qty = excluded.promo_min_qty
  `);
  const promos = getPromosForBarcodes(db, barcodes);
  for (const barcode of barcodes) {
    // A product missing from today's feed gets no row: an earlier price is never copied forward.
    const row = select.get(chain, barcode);
    if (!row) continue;
    const promo = publicPromoPrice(row, promos.get(`${chain}:${barcode}`) ?? [], now);
    upsert.run(chain, barcode, day, row.store_id, row.price, promo?.price ?? null, promo?.minQty ?? null);
  }
}

/**
 * Write today's history rows for the given freshly synced chains and drop rows past retention.
 * Yields between staples: node:sqlite is synchronous and the hosted server must stay responsive.
 */
export async function recordStapleHistory(db, chains, { now = new Date() } = {}) {
  const today = israelDay(now);
  const queries = chains.length ? stapleQueries(db) : [];
  if (chains.length) {
    for (const query of queries) {
      await new Promise((resolve) => setImmediate(resolve));
      try {
        trackPicks(db, query, today);
      } catch (e) {
        // One bad saved query must not stop everyone else's history.
        console.error("Price history: could not resolve a staple:", e);
      }
    }
  }

  db.exec("BEGIN");
  try {
    if (chains.length) {
      const wanted = new Set(queries);
      const forget = db.prepare("DELETE FROM staple_tracked WHERE query = ?");
      for (const { query } of db.prepare("SELECT DISTINCT query FROM staple_tracked").all()) {
        if (!wanted.has(query)) forget.run(query);
      }
      const exactBarcodes = queries.filter(isExactQuery);
      for (const chain of chains) writeRows(db, chain, exactBarcodes, now);
    }
    db.prepare("DELETE FROM price_history WHERE day < ?").run(addDays(today, -RETENTION_DAYS));
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
