import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";

// A private data dir for the tool test, set before db.js reads it.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "history-data-"));
process.env.GROCERY_DATA_DIR = dataDir;
test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
const { initDb, getDb, upsertChainPrices, upsertChainPromos, upsertUserStaples, removeUserStaples } = await import("../src/db.js");
const { syncAll } = await import("../src/feeds.js");
const { recordStapleHistory, recordStapleHistoryShared, getPriceHistoryVerdict, MAX_QUERIES, MAX_TRACKED } = await import("../src/history.js");

const tmpFile = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "prices.sqlite");
};

test("an existing database upgrades by itself and keeps its data", (t) => {
  const file = tmpFile(t);
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE prices (chain TEXT NOT NULL, store_id TEXT NOT NULL, barcode TEXT NOT NULL, name TEXT NOT NULL,
      norm_name TEXT NOT NULL DEFAULT '', manufacturer TEXT NOT NULL DEFAULT '', unit_qty TEXT NOT NULL DEFAULT '',
      quantity REAL NOT NULL DEFAULT 0, unit_measure TEXT NOT NULL DEFAULT '', price REAL NOT NULL,
      unit_price REAL NOT NULL DEFAULT 0, is_weighted INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
      PRIMARY KEY (chain, barcode));
    CREATE TABLE promos (chain TEXT NOT NULL, barcode TEXT NOT NULL, promo_id TEXT NOT NULL, description TEXT NOT NULL,
      min_qty REAL NOT NULL DEFAULT 1, discounted_price REAL NOT NULL DEFAULT 0, discount_rate REAL NOT NULL DEFAULT 0,
      end_date TEXT NOT NULL DEFAULT '', PRIMARY KEY (chain, barcode, promo_id));
    CREATE TABLE sync_meta (chain TEXT PRIMARY KEY, store_id TEXT NOT NULL, file_name TEXT NOT NULL,
      item_count INTEGER NOT NULL, promo_count INTEGER NOT NULL DEFAULT 0, synced_at TEXT NOT NULL);
    CREATE TABLE user_staples (user_key TEXT NOT NULL, query TEXT NOT NULL, quantity REAL NOT NULL DEFAULT 1,
      notes TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (user_key, query));
    INSERT INTO prices (chain, store_id, barcode, name, price, updated_at) VALUES ('shufersal', '413', '7290000041445', 'קוטג', 5.9, 'x');
    INSERT INTO promos (chain, barcode, promo_id, description, discounted_price) VALUES ('shufersal', '7290000041445', '1', 'מבצע', 4.9);
    INSERT INTO sync_meta VALUES ('shufersal', '413', 'f.gz', 1, 1, '2026-12-01T00:00:00Z');
    INSERT INTO user_staples VALUES ('local', 'קוטג', 2, 'n', '2026-12-01T00:00:00Z');
  `);
  const tables = ["prices", "promos", "sync_meta", "user_staples"];
  const dump = (db) => Object.fromEntries(tables.map((n) => [n, db.prepare(`SELECT * FROM ${n}`).all()]));
  const before = dump(old);
  old.close();

  initDb(file).close();
  const db = initDb(file);
  const after = dump(db);
  for (const n of tables) {
    assert.equal(after[n].length, before[n].length, n);
    for (const [col, value] of Object.entries(before[n][0])) {
      if (col !== "norm_name") assert.equal(after[n][0][col], value, `${n}.${col}`);
    }
  }
  assert.equal(after.sync_meta[0].history_ready, 0);
  const added = ({ start_at, days, day_hours, max_qty, redemption_limit }) => [start_at, days, day_hours, max_qty, redemption_limit];
  assert.deepEqual(added(after.promos[0]), ["", "", "", 0, 0]);
  const { promo_status, promo_synced_at, promo_store_id } = after.sync_meta[0];
  assert.deepEqual([promo_status, promo_synced_at, promo_store_id], ["", "", ""]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM price_history").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM staple_tracked").get().n, 0);
  db.close();
});

const MILK = "7290000041445";
const OTHER = "7290116936307";
const NOON = new Date("2026-12-24T10:00:00Z");

/** A successful chain sync at `at`, without the network. */
function seedChain(db, chain, items, { promos = [], at = NOON, storeId = "413" } = {}) {
  upsertChainPrices(db, { chain, storeId, fileName: "f.gz", items });
  if (promos.length) upsertChainPromos(db, { chain, promos });
  db.prepare("UPDATE sync_meta SET synced_at = ?, history_ready = 1 WHERE chain = ?").run(at.toISOString(), chain);
}

const history = (db) => db.prepare("SELECT * FROM price_history ORDER BY chain, barcode, day").all();
const tracked = (db) => db.prepare("SELECT * FROM staple_tracked ORDER BY query, chain, barcode").all();
const item = (barcode, price, name = "חלב תנובה 3% 1 ליטר") => ({ barcode, name, price });
const promo = (barcode, extra) => ({ barcode, promoId: "p1", description: "מבצע", minQty: 1, ...extra });

test("barcode and text staples are recorded per chain; other products are not", async () => {
  const db = initDb(":memory:");
  const items = [item(MILK, 6), item(OTHER, 9, "שמן זית כתית 750 מל")];
  seedChain(db, "shufersal", items);
  seedChain(db, "rami_levy", items);
  upsertUserStaples(db, "a", [{ query: MILK }]);
  upsertUserStaples(db, "b", [{ query: MILK }, { query: "חלב תנובה 3%" }]);
  await recordStapleHistory(db, ["shufersal", "rami_levy"], { now: NOON });
  assert.deepEqual(history(db).map((r) => `${r.chain}:${r.barcode}:${r.day}`), [
    `rami_levy:${MILK}:2026-12-24`,
    `shufersal:${MILK}:2026-12-24`,
  ]);
});

test("two records on one day keep the later price; Israel midnight starts a new day", async () => {
  const db = initDb(":memory:");
  upsertUserStaples(db, "a", [{ query: MILK }]);
  const at = async (iso, price) => {
    const now = new Date(iso);
    seedChain(db, "shufersal", [item(MILK, price)], { at: now });
    await recordStapleHistory(db, ["shufersal"], { now });
  };
  await at("2026-12-24T08:00:00Z", 6);
  await at("2026-12-24T21:30:00Z", 7); // 23:30 in Israel
  assert.deepEqual(history(db).map((r) => [r.day, r.regular_price]), [["2026-12-24", 7]]);
  await at("2026-12-24T22:30:00Z", 8); // 00:30 the next day
  assert.deepEqual(history(db).map((r) => [r.day, r.regular_price]), [["2026-12-24", 7], ["2026-12-25", 8]]);
});

test("only public promos give a promo price, per unit", async () => {
  const cases = [
    [{ description: "2 ב-15", minQty: 2, discountedPrice: 15 }, 7.5, 2],
    [{ description: "השני ב-50%", minQty: 2, discountRate: 50 }, 7.5, 2],
    [{ discountedPrice: 8 }, 8, 1],
    [{ discountedPrice: 8, clubOnly: 1 }, null, null],
    [{ discountedPrice: 8, isCoupon: 1 }, null, null],
    [{ discountedPrice: 8, endDate: "2026-12-01" }, null, null],
    [{ discountedPrice: 8, minPurchaseAmt: 100 }, null, null],
  ];
  for (const [extra, price, minQty] of cases) {
    const db = initDb(":memory:");
    upsertUserStaples(db, "a", [{ query: MILK }]);
    seedChain(db, "shufersal", [item(MILK, 10)], { promos: [promo(MILK, extra)] });
    await recordStapleHistory(db, ["shufersal"], { now: NOON });
    const [row] = history(db);
    assert.deepEqual([row.regular_price, row.promo_price, row.promo_min_qty], [10, price, minQty], JSON.stringify(extra));
  }
});

test("a tracked product stays recorded after it stops being the pick; removing the staple stops it", async () => {
  const db = initDb(":memory:");
  upsertUserStaples(db, "a", [{ query: "חלב תנובה 3%" }]);
  seedChain(db, "shufersal", [item(MILK, 6)]);
  await recordStapleHistory(db, ["shufersal"], { now: NOON });

  const next = new Date("2026-12-25T10:00:00Z");
  const cheaper = Array.from({ length: 8 }, (_, i) => item(`72900000000${i}0`, 2 + i / 10));
  seedChain(db, "shufersal", [item(MILK, 20), ...cheaper], { at: next });
  await recordStapleHistory(db, ["shufersal"], { now: next });
  assert.ok(history(db).some((r) => r.barcode === MILK && r.day === "2026-12-25"));
  assert.ok(tracked(db).length <= MAX_TRACKED);

  removeUserStaples(db, "a", ["חלב תנובה 3%"]);
  await recordStapleHistory(db, ["shufersal"], { now: next });
  assert.deepEqual(tracked(db), []);
});

test("the per-query and staple-count caps hold", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = initDb(":memory:");
  upsertUserStaples(db, "a", [{ query: "חלב תנובה 3%" }]);
  for (let day = 1; day <= 3; day++) {
    const now = new Date(`2026-12-0${day}T10:00:00Z`);
    seedChain(db, "shufersal", Array.from({ length: 6 }, (_, i) => item(`72900000${day}0${i}00`, 5 + i)), { at: now });
    await recordStapleHistory(db, ["shufersal"], { now });
    assert.ok(tracked(db).length <= MAX_TRACKED, `day ${day}: ${tracked(db).length}`);
  }
  assert.equal(tracked(db).length, MAX_TRACKED);

  const many = initDb(":memory:");
  const barcodes = Array.from({ length: MAX_QUERIES + 5 }, (_, i) => String(7290000100000 + i));
  seedChain(many, "shufersal", barcodes.map((b, i) => item(b, 5, `מוצר ${i}`)));
  upsertUserStaples(many, "a", barcodes.map((query) => ({ query })));
  // Track nothing extra: only the barcodes inside the cap may get rows.
  await recordStapleHistory(many, ["shufersal"], { now: NOON });
  const exact = new Set(history(many).map((r) => r.barcode));
  assert.ok(exact.size >= MAX_QUERIES && exact.size < barcodes.length, String(exact.size));
  assert.equal(many.prepare("SELECT COUNT(DISTINCT query) AS n FROM staple_tracked").get().n, MAX_QUERIES);
});

test("no staples, an empty query and an unmatched query write nothing", async () => {
  const db = initDb(":memory:");
  seedChain(db, "shufersal", [item(MILK, 6)]);
  await recordStapleHistory(db, ["shufersal"], { now: NOON });
  db.prepare("INSERT INTO user_staples (user_key, query, updated_at) VALUES ('a', '', 'x')").run();
  upsertUserStaples(db, "a", [{ query: "אבטיח" }]);
  await recordStapleHistory(db, ["shufersal"], { now: NOON });
  assert.deepEqual(history(db), []);
});

test("rows older than 180 days are removed, also when no chain synced", async () => {
  const db = initDb(":memory:");
  const insert = db.prepare("INSERT INTO price_history VALUES ('shufersal', ?, ?, '413', 5, NULL, NULL)");
  insert.run(MILK, "2026-06-27"); // 180 days before 2026-12-24
  insert.run(MILK, "2026-06-26");
  await recordStapleHistory(db, [], { now: NOON });
  assert.deepEqual(history(db).map((r) => r.day), ["2026-06-27"]);
});

/**
 * Stub the Shufersal and Wolt Market feeds. Each mode is "ok", "fail", "timeout", "empty",
 * or for promos "empty" (a valid file) or "otherStore" (a file from another branch).
 */
function stubFeeds(t, modes) {
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  t.mock.method(console, "error", () => {});
  const gz = (xml) => new Response(zlib.gzipSync(Buffer.from(xml)));
  const priceXml = (price, mode) =>
    mode === "empty" ? "<Items></Items>" : `<Items><Item><ItemCode>${MILK}</ItemCode><ItemName>חלב</ItemName><ItemPrice>${price}</ItemPrice></Item></Items>`;
  const promoXml = (mode) =>
    mode === "empty"
      ? "<Promotions></Promotions>"
      : `<Promotions><Promotion><PromotionID>1</PromotionID><PromotionDescription>מבצע</PromotionDescription><DiscountedPrice>5</DiscountedPrice><PromotionItems><Item><ItemCode>${MILK}</ItemCode></Item></PromotionItems></Promotion></Promotions>`;
  const check = (mode) => {
    if (mode === "timeout") throw new DOMException("timed out", "TimeoutError");
    if (mode === "fail") throw new Error("network down");
  };
  globalThis.fetch = async (input) => {
    const url = String(input);
    const chain = url.includes("shufersal") ? "shufersal" : "wolt_market";
    const m = { price: "ok", promo: "ok", value: 6, ...modes[chain] };
    const isPromo = /PromoFull|catID=4/.test(url);
    if (url.endsWith("index.html")) return new Response('<a href="2026-12-24.html">d</a>');
    if (url.endsWith("2026-12-24.html")) {
      const promoStore = m.promo === "otherStore" ? "002" : "001";
      return new Response(`<a href="PriceFull7290-001-202612240000.gz">p</a><a href="PromoFull7290-${promoStore}-202612240000.gz">q</a>`);
    }
    check(isPromo ? m.promo : m.price);
    if (url.includes("catID=")) {
      const kind = isPromo ? "PromoFull" : "PriceFull";
      return new Response(`<a href="https://files.shufersal.test/${kind}7290-413-202612240000.gz">f</a>`);
    }
    return gz(isPromo ? promoXml(m.promo) : priceXml(m.value, m.price));
  };
}

const CHAINS = ["shufersal", "wolt_market"];
const stapleDb = (file = ":memory:") => {
  const db = initDb(file);
  upsertUserStaples(db, "a", [{ query: MILK }]);
  return db;
};
const recorded = (db) => history(db).map((r) => `${r.chain}:${r.regular_price}:${r.promo_price}`);

test("a failed or partial sync writes no row, and the other chain is still recorded", async (t) => {
  const modes = {};
  stubFeeds(t, modes);
  const bad = [
    { price: "fail" },
    { price: "timeout" },
    { price: "empty" },
    { promo: "fail" },
    { promo: "timeout" },
  ];
  for (const mode of bad) {
    const db = stapleDb();
    // Old promos from an earlier sync are still in the table.
    upsertChainPromos(db, { chain: "shufersal", promos: [promo(MILK, { discountedPrice: 1 })] });
    modes.shufersal = mode;
    await syncAll({ chains: CHAINS, db });
    assert.deepEqual(recorded(db), ["wolt_market:6:5"], JSON.stringify(mode));
  }
  // A valid empty promotions file means the regular price is the truth.
  const emptyDb = stapleDb();
  modes.shufersal = { promo: "empty" };
  await syncAll({ chains: CHAINS, db: emptyDb });
  assert.deepEqual(recorded(emptyDb), ["shufersal:6:null", "wolt_market:6:5"]);
  const db = stapleDb();
  modes.shufersal = {};
  modes.wolt_market = { promo: "otherStore" };
  await syncAll({ chains: CHAINS, db });
  assert.deepEqual(recorded(db), ["shufersal:6:5"]);
});

test("a later failed sync leaves the day's row alone, and a retry records once", async (t) => {
  const modes = { shufersal: { price: "fail" } };
  stubFeeds(t, modes);
  const db = stapleDb();
  await syncAll({ chains: ["shufersal"], db });
  assert.deepEqual(recorded(db), []);
  modes.shufersal = {};
  await syncAll({ chains: ["shufersal"], db });
  assert.deepEqual(recorded(db), ["shufersal:6:5"]);
  modes.shufersal = { value: 9, promo: "fail" };
  await syncAll({ chains: ["shufersal"], db });
  assert.deepEqual(recorded(db), ["shufersal:6:5"]);
});

test("concurrent syncs keep one row, and history survives a restart", async (t) => {
  stubFeeds(t, {});
  const file = tmpFile(t);
  const db = stapleDb(file);
  await Promise.all([syncAll({ chains: ["shufersal"], db }), syncAll({ chains: ["shufersal"], db })]);
  const rows = history(db);
  const picks = tracked(db);
  assert.equal(rows.length, 1);
  db.close();
  const reopened = initDb(file);
  assert.deepEqual(history(reopened), rows);
  assert.deepEqual(tracked(reopened), picks);
  reopened.close();
});

/** Count recording passes: each one reads the saved queries once. */
function countPasses(t, db) {
  const prepare = db.prepare.bind(db);
  const spy = t.mock.method(db, "prepare", prepare);
  return () => spy.mock.calls.filter((c) => c.arguments[0].includes("FROM user_staples GROUP BY query")).length;
}

test("concurrent syncs share one recording pass", async (t) => {
  stubFeeds(t, {});
  const db = stapleDb();
  const passes = countPasses(t, db);
  await Promise.all(Array.from({ length: 5 }, () => syncAll({ chains: ["shufersal"], db })));
  assert.equal(passes(), 1);
  assert.deepEqual(recorded(db), ["shufersal:6:5"]);
});

test("callers arriving during a pass share one follow-up that covers all their chains", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = stapleDb();
  for (const chain of ["shufersal", "wolt_market", "rami_levy"]) seedChain(db, chain, [item(MILK, 6)], { at: new Date() });
  const passes = countPasses(t, db);
  const first = recordStapleHistoryShared(db, ["shufersal"]);
  while (passes() === 0) await new Promise((resolve) => setImmediate(resolve));
  const late = [["wolt_market"], ["rami_levy"], ["wolt_market"]].map((chains) => recordStapleHistoryShared(db, chains));
  await Promise.all([first, ...late]);
  assert.equal(passes(), 2);
  assert.deepEqual(history(db).map((r) => r.chain), ["rami_levy", "shufersal", "wolt_market"]);

  // A failed pass reaches every caller that shared it and does not block the next one.
  db.exec("ALTER TABLE price_history RENAME TO gone");
  const failed = await Promise.allSettled([recordStapleHistoryShared(db, []), recordStapleHistoryShared(db, [])]);
  assert.deepEqual(failed.map((r) => r.status), ["rejected", "rejected"]);
  db.exec("ALTER TABLE gone RENAME TO price_history");
  await recordStapleHistoryShared(db, ["shufersal"]);
});

test("a history failure does not fail the sync", async (t) => {
  stubFeeds(t, {});
  const db = stapleDb();
  db.exec("DROP TABLE price_history");
  const [result] = await syncAll({ chains: ["shufersal"], db });
  assert.equal(result.error, undefined);
  assert.equal(result.itemCount, 1);
  assert.match(result.historyError, /price_history/);
});

/**
 * A database holding one history row per day, the last one today.
 * Each entry is [regular, promo?]; the array runs from the oldest day to today.
 */
function pastDays(days, { storeId = "413" } = {}) {
  const db = initDb(":memory:");
  seedChain(db, "shufersal", [item(MILK, 10)]);
  addDays(db, days, { storeId });
  return db;
}
const dayBefore = (n) => new Date(NOON.getTime() - n * 86_400_000).toISOString().slice(0, 10);
function addDays(db, days, { storeId = "413", endsDaysAgo = 0 } = {}) {
  const insert = db.prepare("INSERT INTO price_history VALUES ('shufersal', ?, ?, ?, ?, ?, ?)");
  days.forEach(([regular, promoPrice = null], i) => {
    insert.run(MILK, dayBefore(endsDaysAgo + days.length - 1 - i), storeId, regular, promoPrice, promoPrice === null ? null : 1);
  });
}
const verdict = (db) => getPriceHistoryVerdict(db, { chain: "shufersal", barcode: MILK, now: NOON });
const repeat = (n, row) => Array.from({ length: n }, () => row);

test("fewer than 14 recorded days claims nothing", () => {
  for (const n of [0, 13]) {
    const v = verdict(pastDays(repeat(n, [10])));
    assert.deepEqual(Object.keys(v).sort(), ["daysRecorded", "note", "status"]);
    assert.deepEqual([v.status, v.daysRecorded], ["not_enough_history", n]);
  }
  assert.equal(verdict(pastDays(repeat(14, [10]))).status, "ok");
});

test("today is a low only when nothing earlier was cheaper", () => {
  const low = verdict(pastDays([...repeat(14, [10]), [10, 8]]));
  assert.deepEqual([low.isLowToday, low.lowest90d, low.todayPrice, low.regularRaisedBeforePromo], [true, 8, 8, false]);
  assert.match(low.note, /lowest of 15 recorded days in the last 90/);

  const notLow = verdict(pastDays([[10, 7], ...repeat(14, [10]), [10, 8]]));
  assert.deepEqual([notLow.isLowToday, notLow.lowest90d, notLow.lowestOn], [false, 7, dayBefore(15)]);

  const plain = verdict(pastDays(repeat(90, [10])));
  assert.equal("regularRaisedBeforePromo" in plain, false);
  assert.match(plain.note, /lowest in 90 days/);
});

test("a raised regular price is reported apart from whether today is the lowest price", () => {
  const notLow = verdict(pastDays([...repeat(20, [10]), ...repeat(5, [15]), ...repeat(3, [15, 12])]));
  assert.deepEqual(
    [notLow.isLowToday, notLow.regularRaisedBeforePromo, notLow.regularRaisedDuringPromo, notLow.regularBefore, notLow.regularNow],
    [false, true, false, 10, 15],
  );
  assert.match(notLow.note, /^Not the lowest.*from ₪10 to ₪15 before this promo\./);

  const low = verdict(pastDays([...repeat(20, [10]), [10.1, 5]]));
  assert.deepEqual([low.isLowToday, low.regularRaisedBeforePromo, low.lowest90d, low.todayPrice], [true, true, 5, 5]);
  assert.match(low.note, /^Today's ₪5 is the lowest.*from ₪10 to ₪10\.10 before this promo\./);

  const old = verdict(pastDays([...repeat(10, [10]), ...repeat(31, [15]), [15, 9.5]]));
  assert.deepEqual([old.regularRaisedBeforePromo, old.isLowToday], [false, true]);
});

test("a rise in the middle of a promo is not said to be before it", () => {
  const v = verdict(pastDays([...repeat(20, [10]), ...repeat(3, [10, 8]), ...repeat(2, [11, 8])]));
  assert.deepEqual([v.regularRaisedBeforePromo, v.regularRaisedDuringPromo, v.isLowToday], [false, true, true]);
  assert.match(v.note, /from ₪10 to ₪11 during this promo/);
  assert.doesNotMatch(v.note, /before this promo/);
});

test("a promo through the whole history leaves the earlier price unknown", () => {
  const v = verdict(pastDays(repeat(20, [10, 8])));
  assert.deepEqual([v.status, v.regularRaisedBeforePromo, v.isLowToday], ["ok", null, true]);
  assert.match(v.note, /price before this promo is unknown/);
});

test("other stores and rows older than 90 days are ignored", () => {
  const db = pastDays(repeat(20, [10]));
  addDays(db, repeat(5, [1]), { endsDaysAgo: 90 });
  addDays(db, repeat(5, [1]), { endsDaysAgo: 40, storeId: "001" });
  const v = verdict(db);
  assert.deepEqual([v.daysRecorded, v.lowest90d], [20, 10]);
});

test("a promo longer than 60 days does not hide an earlier price rise", () => {
  const v = verdict(pastDays([...repeat(20, [10]), ...repeat(16, [15]), ...repeat(80, [15, 12])]));
  assert.deepEqual(
    [v.regularRaisedBeforePromo, v.regularBefore, v.regularAtPromoStart, v.regularRaisedDuringPromo],
    [true, 10, 15, false],
  );
  assert.match(v.note, /from ₪10 to ₪15 before this promo/);
});

test("a promo longer than 90 days finds the earlier price; the 90-day figures stay at 90 days", () => {
  const v = verdict(pastDays([...repeat(30, [10]), ...repeat(10, [10, 5]), ...repeat(90, [10, 8])]));
  assert.deepEqual([v.regularBefore, v.regularRaisedBeforePromo], [10, false]);
  assert.deepEqual([v.daysRecorded, v.since, v.lowest90d], [90, dayBefore(89), 8]);
  assert.ok(v.lowestOn >= dayBefore(89), v.lowestOn);
});

test("a row past retention that is not yet removed is not read", () => {
  const db = pastDays(repeat(181, [10, 8]));
  addDays(db, [[5]], { endsDaysAgo: 181 });
  const v = verdict(db);
  assert.equal(v.regularRaisedBeforePromo, null);
  assert.equal("regularBefore" in v, false);
});

test("without a complete record for today there is no verdict", () => {
  const stale = pastDays([]);
  addDays(stale, repeat(20, [10]), { endsDaysAgo: 1 });
  assert.equal(verdict(stale).status, "no_price_today");

  const partial = pastDays(repeat(20, [10]));
  partial.exec("UPDATE sync_meta SET history_ready = 0");
  assert.equal(verdict(partial).status, "no_price_today");
});

test("grocery_staples_deals carries a verdict per deal", async (t) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createServer } = await import("../src/index.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  t.after(() => client.close());
  const call = async (args = {}) => (await client.callTool({ name: "grocery_staples_deals", arguments: args })).content[0].text;

  assert.match(await call(), /staples list is empty/);

  const db = getDb();
  const COUPON = "7290000000017";
  const BULK = "7290000000024";
  seedChain(db, "shufersal", [item(MILK, 10), item(COUPON, 20, "קפה טחון 200 גרם"), item(BULK, 10, "אורז בסמטי 1 קג")], {
    at: new Date(),
    promos: [
      promo(MILK, { discountedPrice: 8 }),
      { ...promo(COUPON, { discountedPrice: 15, isCoupon: 1 }), promoId: "p2" },
      { ...promo(BULK, { discountedPrice: 6, minPurchaseAmt: 30 }), promoId: "p3" },
    ],
  });
  upsertUserStaples(db, "local", [{ query: MILK }, { query: COUPON }, { query: BULK }]);
  const { deals } = JSON.parse(await call({ includeCoupons: true }));
  const byStaple = Object.fromEntries(deals.map((d) => [d.staple, d.priceHistory]));
  assert.equal(byStaple[MILK].status, "not_enough_history");
  assert.equal(byStaple[COUPON].status, "not_tracked");
  // The basket (₪40) unlocks the "over ₪30" price, which history never records.
  assert.equal(deals.find((d) => d.staple === BULK).lineTotal, 6);
  assert.equal(byStaple[BULK].status, "not_tracked");
});
