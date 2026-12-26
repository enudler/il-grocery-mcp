import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { filterByKind, initDb, matchesKind, normalizeText, upsertChainPrices } from "../src/db.js";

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

test("matchesKind reads whole words of the product name, never a brand", () => {
  const yes = [
    ["שמן זית 750 מ\"ל", "שמן זית כתית 750 מל"],
    ["שמן זית", "שמן עץ הזית כתית 750"],
    ["שמן זית", "שמן ז.כתית 750מל"],
    ["שמן זית", "שמן כתית מעולה"],
    ["שמן כתית", "שמן זית"],
    ["שמן", "שמן קנולה"],
    ["שמן קנולה", "שמן קנולה+נוגד חמצון750"],
    ["טונה בשמן זית", "טונה בשמן זית כתית"],
    ["חלב שוקולד", "חלב סויה שוקולד"],
    ["חלב", "חלב תנובה 3%"],
    ["קפה ללא קפאין", "קפה נטול"],
    ["קמח מלא", "קמח חיטה מלאה"],
    ["אורז בסמטי מלא", "אורז בסמטי מלא"],
  ];
  const no = [
    ["שמן זית", "שמן קנולה+נוגד חמצון750"],
    ["שמן זית", "שמן קנולה עץ הזית 750 מל"],
    ["שמן זית", "שמן קנולה+זית"],
    ["שמן זית", "שמן עץ הזית"],
    ["שמן זית", "טונה בשמן זית"],
    ["שמן זית", "טונה בשמן זית כתית"],
    ["שמן זית", "זיתים בשמן"],
    ["אורז", "אורז מלא"],
    ["קמח", "קמח חיטה מלאה"],
    ["קפה", "קפה ללא קפאין"],
    ["שמן זית", ""],
    ["שמן זית", undefined],
  ];
  for (const [q, name] of yes) assert.equal(matchesKind(q, name), true, `${q} / ${name}`);
  for (const [q, name] of no) assert.equal(matchesKind(q, name), false, `${q} / ${name}`);
});

test("a query that names no kind of product matches anything", () => {
  for (const q of ["", "   ", undefined, "750", "7290000243566", "עץ הזית", "רוסטביף בקר"]) {
    assert.equal(matchesKind(q, "שמן קנולה"), true, String(q));
    assert.equal(matchesKind(q, undefined), true, String(q));
  }
  const items = [{ name: "שמן קנולה" }, { name: "שמן זית" }, {}];
  assert.equal(filterByKind("עגבניות", items), items);
  assert.deepEqual(filterByKind("שמן זית", items), [{ name: "שמן זית" }]);
  assert.deepEqual(filterByKind("שמן זית", undefined), []);
});
