import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { initDb } from "../src/db.js";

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
