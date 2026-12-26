import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDb, normalizeText, upsertChainPrices } from "../src/db.js";

test("shortened olive oil names are written out", () => {
  const cases = [
    ["ש.זית כתית 750", "שמן זית כתית 750"],
    ["ש. זית", "שמן זית"],
    ["שזית 750 מל", "שמן זית 750 ml"],
    ["שמןזית 750 מל", "שמן זית 750 ml"],
    ["שמן ז.כתית 750מל", "שמן זית כתית 750 ml"],
    ["שזיף מיובש", "שזיף מיובש"],
    ["דבש זית", "דבש זית"],
  ];
  for (const [from, to] of cases) assert.equal(normalizeText(from), to, from);
});

test("a version 4 database gets its stored names rebuilt", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "grocery-kinds-")), "prices.sqlite");
  const db = initDb(file);
  upsertChainPrices(db, { chain: "shufersal", storeId: "1", fileName: "t.xml", items: [{ barcode: "7290000001001", name: "ש.זית כתית 750", price: 30 }] });
  db.exec("UPDATE prices SET norm_name = 'ש זית כתית 750'; PRAGMA user_version = 4");
  db.close();
  const upgraded = initDb(file);
  assert.equal(upgraded.prepare("SELECT norm_name FROM prices").get().norm_name, "שמן זית כתית 750");
  assert.equal(upgraded.prepare("PRAGMA user_version").get().user_version, 5);
  upgraded.close();
});
