import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { DATA_DIR } from "../src/db.js";
import { lookupAccessToken } from "../src/oauth.js";

test("tests never touch the real data folder", () => {
  assert.ok(DATA_DIR.startsWith(os.tmpdir()) || DATA_DIR.startsWith("/tmp") || DATA_DIR.startsWith("/var/folders"), DATA_DIR);
});

test("a bearer token that names an Object built-in is not a session", () => {
  for (const token of ["constructor", "toString", "valueOf", "__proto__", "hasOwnProperty", "unknown"]) {
    assert.equal(lookupAccessToken(token, { headers: {} }), null, token);
  }
});

test("sign-up and sign-in requests are limited per caller, and the window resets", async () => {
  const { rateLimited } = await import("../src/oauth.js");
  const from = (ip) => ({ headers: { "cf-connecting-ip": ip } });
  const t0 = 1_000_000;
  for (let i = 0; i < 40; i++) assert.equal(rateLimited(from("203.0.113.7"), t0), false);
  assert.equal(rateLimited(from("203.0.113.7"), t0), true);
  assert.equal(rateLimited(from("203.0.113.8"), t0), false);
  assert.equal(rateLimited(from("203.0.113.7"), t0 + 10 * 60 * 1000 + 1), false);
});

test("tools that can change a delivery window or an order are not advertised as read-only", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createServer } = await import("../src/index.js");
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  const hint = (name) => tools.find((t) => t.name === name).annotations.readOnlyHint;
  for (const name of ["grocery_delivery_slots", "grocery_order_details", "grocery_fill_cart", "grocery_clear_cart"]) assert.equal(hint(name), false, name);
  assert.equal(hint("grocery_search"), true);
  // every schema survives conversion (guards the zod major)
  for (const t of tools) assert.equal(t.inputSchema.type, "object", t.name);
  assert.equal(tools.find((t) => t.name === "grocery_fill_cart").inputSchema.properties.items.maxItems, 200);
  await client.close();
});

test("the token store is capped by dropping what expires soonest", async () => {
  const { dropSoonestToExpire } = await import("../src/oauth.js");
  const map = { old: { expiresAt: 1 }, newest: { expiresAt: 3 }, mid: { expiresAt: 2 } };
  dropSoonestToExpire(map, 2);
  assert.deepEqual(Object.keys(map).sort(), ["mid", "newest"]);
  dropSoonestToExpire(map, 5);
  assert.equal(Object.keys(map).length, 2);
});
