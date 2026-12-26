/**
 * Daily price history for the products behind saved staples, and the "is this really low?" verdict.
 */
import {
  compareBasket,
  computeBestLineTotal,
  normalizePromo,
  getPromosForBarcodes,
  parsePayFor,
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

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

/** Remember the products `query` resolves to today: the same picks grocery_staples_deals shows. */
async function trackPicks(db, query, day) {
  const quantities = db
    .prepare("SELECT quantity FROM user_staples WHERE query = ? GROUP BY quantity ORDER BY COUNT(*) DESC, quantity LIMIT ?")
    .all(query, MAX_QUANTITIES);
  const picks = new Map(); // chain -> barcode -> rank (0 = chosen, 1 = alternative)
  for (const [i, { quantity }] of quantities.entries()) {
    if (i > 0) await nextTick(); // one basket comparison is the longest block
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
    const payFor = parsePayFor(normalized.description);
    // A weight offer is priced per kg bought; a count offer needs its whole set.
    const qty = Math.max(1, payFor ? payFor.buy : normalized.minQty);
    const result = computeBestLineTotal(row.price, qty, [normalized], {
      regularUnitMeasurePrice: row.unit_price,
      weighted: Boolean(row.is_weighted),
      now,
    });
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
  const select = db.prepare("SELECT store_id, price, unit_price, is_weighted FROM prices WHERE chain = ? AND barcode = ?");
  const upsert = db.prepare(`
    INSERT INTO price_history (chain, barcode, day, store_id, regular_price, promo_price, promo_min_qty)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain, barcode, day) DO UPDATE SET
      store_id = excluded.store_id,
      regular_price = excluded.regular_price,
      promo_price = excluded.promo_price,
      promo_min_qty = excluded.promo_min_qty
  `);
  const unvoid = db.prepare("DELETE FROM price_history_voided WHERE chain = ? AND barcode = ? AND day = ?");
  const promos = getPromosForBarcodes(db, barcodes);
  for (const barcode of barcodes) {
    // A product missing from today's feed gets no row: an earlier price is never copied forward.
    const row = select.get(chain, barcode);
    if (!row) continue;
    const promo = publicPromoPrice(row, promos.get(`${chain}:${barcode}`) ?? [], now);
    unvoid.run(chain, barcode, day);
    upsert.run(chain, barcode, day, row.store_id, row.price, promo?.price ?? null, promo?.minQty ?? null);
  }
}

/**
 * Write today's history rows for the given freshly synced chains and drop rows past retention.
 * Yields between comparisons: node:sqlite is synchronous and the hosted server must stay responsive.
 */
export async function recordStapleHistory(db, chains, { now = new Date() } = {}) {
  const today = israelDay(now);
  const queries = chains.length ? stapleQueries(db) : [];
  if (chains.length) {
    for (const query of queries) {
      await nextTick();
      try {
        await trackPicks(db, query, today);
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
    for (const table of ["price_history", "price_history_voided"]) {
      db.prepare(`DELETE FROM ${table} WHERE day < ?`).run(addDays(today, -RETENTION_DAYS));
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

const passes = new WeakMap(); // db -> { tail, next }

/**
 * recordStapleHistory for concurrent syncs: at most one pass runs and one waits to follow it.
 * Callers that arrive before the waiting pass starts add their chains to it and share its outcome.
 */
export function recordStapleHistoryShared(db, chains) {
  if (!passes.has(db)) passes.set(db, { tail: Promise.resolve(), next: null });
  const state = passes.get(db);
  if (!state.next) {
    const next = { chains: new Set() };
    // The tick lets callers released by the same chain sync join before the pass starts.
    next.done = state.tail.then(nextTick).then(() => {
      state.next = null;
      return recordStapleHistory(db, [...next.chains]);
    });
    state.tail = next.done.catch(() => {}); // a failed pass must not block the one after it
    state.next = next;
  }
  for (const chain of chains) state.next.chains.add(chain);
  return state.next.done;
}

const shekels = (n) => `₪${Number.isInteger(n) ? n : n.toFixed(2)}`;
const whenBuying = (qty) => (qty > 1 ? ` when buying ${qty}` : "");

/** Is today's public price of one product at one chain really low? Claims nothing without enough history. */
export function getPriceHistoryVerdict(db, { chain, barcode, now = new Date() }) {
  const today = israelDay(now);
  const meta = db
    .prepare("SELECT store_id AS storeId, synced_at AS syncedAt, history_ready AS ready FROM sync_meta WHERE chain = ?")
    .get(chain);
  // Only the current store's rows: another branch's price is not comparable.
  // The whole retained history: a long promo started before the 90 days judged below.
  const stored = db
    .prepare(
      `SELECT day, regular_price AS regular, CASE WHEN v.day IS NULL THEN promo_price END AS promo,
         promo_min_qty AS minQty FROM price_history AS h LEFT JOIN price_history_voided AS v USING (chain, barcode, day)
       WHERE chain = ? AND barcode = ? AND store_id = ? AND day BETWEEN ? AND ? ORDER BY day`,
    )
    .all(chain, barcode, meta?.storeId ?? "", addDays(today, -RETENTION_DAYS), today);
  const from90 = addDays(today, 1 - LOOKBACK);
  const rows = stored.filter((r) => r.day >= from90);
  const daysRecorded = rows.length;
  if (daysRecorded < MIN_DAYS) {
    return {
      status: "not_enough_history",
      daysRecorded,
      note: `Not enough price history yet (${daysRecorded} of ${MIN_DAYS} days needed) to judge this price.`,
    };
  }
  const last = rows[daysRecorded - 1];
  if (last.day !== today || !meta.ready || israelDay(new Date(meta.syncedAt)) !== today) {
    return { status: "no_price_today", daysRecorded, note: "No complete price record for today, so this price is not judged." };
  }

  const effective = (r) => r.promo ?? r.regular;
  const minQtyOf = (r) => (r.promo === null ? 1 : r.minQty);
  const lowest = Math.min(...rows.map(effective));
  const lowestRow = rows.findLast((r) => effective(r) <= lowest + 0.005);
  const todayPrice = effective(last);

  // Did the regular price go up shortly before the current promo started, or while it ran?
  let promoRise = {};
  const remarks = [];
  if (last.promo !== null) {
    const startIndex = stored.findLastIndex((r) => r.promo === null) + 1;
    const start = stored[startIndex].day;
    const atStart = stored[startIndex].regular;
    const from = addDays(start, -RAISE_WINDOW);
    const before = stored.filter((r) => r.day >= from && r.day < start);
    const regularBefore = before.length ? Math.min(...before.map((r) => r.regular)) : null;
    const raisedBefore = regularBefore === null ? null : atStart > regularBefore + 0.005;
    const raisedDuring = last.regular > atStart + 0.005;
    promoRise = {
      regularRaisedBeforePromo: raisedBefore,
      regularRaisedDuringPromo: raisedDuring,
      ...(regularBefore === null ? {} : { regularBefore }),
      regularAtPromoStart: atStart,
      regularNow: last.regular,
    };
    if (raisedBefore) remarks.push(`The regular price went up from ${shekels(regularBefore)} to ${shekels(atStart)} before this promo.`);
    if (raisedBefore === null) remarks.push("The price before this promo is unknown.");
    if (raisedDuring) remarks.push(`The regular price went up from ${shekels(atStart)} to ${shekels(last.regular)} during this promo.`);
  }
  const isLowToday = todayPrice <= lowest + 0.005;

  const period = daysRecorded === LOOKBACK ? `in ${LOOKBACK} days` : `of ${daysRecorded} recorded days in the last ${LOOKBACK}`;
  const todayText = `${shekels(todayPrice)}${whenBuying(minQtyOf(last))}`;
  const lowestText = `${shekels(lowest)}${whenBuying(minQtyOf(lowestRow))}`;
  const priceNote = isLowToday
    ? `Today's ${todayText} is the lowest ${period}.`
    : `Not the lowest: ${lowestText} on ${lowestRow.day} was the lowest ${period}; today is ${todayText}.`;

  return {
    status: "ok",
    daysRecorded,
    since: rows[0].day,
    lowest90d: lowest,
    lowestOn: lowestRow.day,
    todayPrice,
    todayMinQty: minQtyOf(last),
    isLowToday,
    ...promoRise,
    note: [priceNote, ...remarks].join(" "),
  };
}
