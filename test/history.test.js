import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initDb, upsertChainPrices, upsertChainPromos, upsertUserStaples, removeUserStaples } from "../src/db.js";
import { recordStapleHistory, MAX_QUERIES, MAX_TRACKED } from "../src/history.js";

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

  const many = initDb(":memory:");
  const barcodes = Array.from({ length: MAX_QUERIES + 5 }, (_, i) => String(7290000100000 + i));
  seedChain(many, "shufersal", barcodes.map((b, i) => item(b, 5, `מוצר ${i}`)));
  upsertUserStaples(many, "a", barcodes.map((query) => ({ query })));
  // Track nothing extra: only the barcodes inside the cap may get rows.
  await recordStapleHistory(many, ["shufersal"], { now: NOON });
  const exact = new Set(history(many).map((r) => r.barcode));
  assert.ok(exact.size >= MAX_QUERIES && exact.size < barcodes.length, String(exact.size));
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
