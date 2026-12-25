import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

// A data folder of its own: the registration flood below fills the client table, and test files run at the same time.
process.env.GROCERY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "grocery-auth-"));

const { DATA_DIR } = await import("../src/db.js");
const { createConnectLink, handleOAuthRequest, lookupAccessToken, rateLimited } = await import("../src/oauth.js");

test("tests never touch the real data folder", () => {
  assert.ok(DATA_DIR.startsWith(os.tmpdir()) || DATA_DIR.startsWith("/tmp") || DATA_DIR.startsWith("/var/folders"), DATA_DIR);
});

test("a bearer token that names an Object built-in is not a session", () => {
  for (const token of ["constructor", "toString", "valueOf", "__proto__", "hasOwnProperty", "unknown"]) {
    assert.equal(lookupAccessToken(token, { headers: {} }), null, token);
  }
});

const socketReq = (ip, headers = {}) => ({ headers, socket: { remoteAddress: ip } });

test("requests are limited per caller address, and the window resets", () => {
  const t0 = 1_000_000;
  for (let i = 0; i < 40; i++) assert.equal(rateLimited(socketReq("203.0.113.7"), t0), false);
  assert.equal(rateLimited(socketReq("203.0.113.7"), t0), true);
  assert.equal(rateLimited(socketReq("203.0.113.8"), t0), false);
  assert.equal(rateLimited(socketReq("203.0.113.7"), t0 + 10 * 60 * 1000 + 1), false);
});

test("an address header is ignored unless CLIENT_IP_HEADER names it", (t) => {
  const spoof = (i) => socketReq("198.51.100.1", { "cf-connecting-ip": `10.0.0.${i}`, "x-forwarded-for": `10.0.1.${i}` });
  for (let i = 0; i < 40; i++) rateLimited(spoof(i));
  assert.equal(rateLimited(spoof(41)), true);

  process.env.CLIENT_IP_HEADER = "CF-Connecting-IP";
  t.after(() => delete process.env.CLIENT_IP_HEADER);
  for (let i = 0; i < 60; i++) assert.equal(rateLimited(spoof(i)), false);
});

const REDIRECT = "http://localhost/cb";

// Every call comes from a new address, so the limiter stays out of the way.
async function oauthServer(t) {
  process.env.CLIENT_IP_HEADER = "x-test-ip";
  const server = http.createServer(async (req, res) => {
    if (!(await handleOAuthRequest(req, res, new URL(req.url, "http://x")))) res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    delete process.env.CLIENT_IP_HEADER;
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return (path, form, json) =>
    fetch(base + path, {
      redirect: "manual",
      method: form || json ? "POST" : "GET",
      headers: { "x-test-ip": crypto.randomUUID(), ...(json ? { "content-type": "application/json" } : {}) },
      body: json ? JSON.stringify(json) : form ? new URLSearchParams(form) : undefined,
    });
}

const register = (call) => call("/register", null, { redirect_uris: [REDIRECT] });

async function signInAsGuest(call) {
  const { client_id } = await (await register(call)).json();
  const code_verifier = "v".repeat(43);
  const challenge = crypto.createHash("sha256").update(code_verifier).digest("base64url");
  const page = await call(`/authorize?response_type=code&client_id=${client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${challenge}&code_challenge_method=S256`);
  const flow_id = (await page.text()).match(/name="flow_id" value="([^"]+)"/)[1];
  const done = await call("/authorize/complete", { flow_id, mode: "guest" });
  const code = new URL(done.headers.get("location")).searchParams.get("code");
  const tokens = await (await call("/token", { grant_type: "authorization_code", code, client_id, code_verifier })).json();
  return { client_id, ...tokens };
}

test("a signed-in client survives a registration flood, and a refresh retires its older access token", async (t) => {
  const call = await oauthServer(t);
  const me = await signInAsGuest(call);
  for (let i = 0; i < 205; i++) assert.equal((await register(call)).status, 201);

  const refreshed = await call("/token", { grant_type: "refresh_token", refresh_token: me.refresh_token, client_id: me.client_id });
  assert.equal(refreshed.status, 200);
  const { access_token } = await refreshed.json();
  assert.equal(lookupAccessToken(me.access_token, { headers: {} }), null);
  assert.equal(lookupAccessToken(access_token, { headers: {} })?.sessionId.startsWith("s_"), true);

  for (let i = 0; i < 199; i++) await signInAsGuest(call);
  assert.equal((await register(call)).status, 503);
});

test("a store-linking link dies after 5 failed attempts", async (t) => {
  const call = await oauthServer(t);
  const token = new URL(createConnectLink("s_test", { headers: { host: "x" } })).searchParams.get("t");
  for (let i = 0; i < 4; i++) assert.equal((await call("/connect", { t: token })).status, 400);
  assert.equal((await call(`/connect?t=${token}`)).status, 200);
  await call("/connect", { t: token });
  assert.equal((await call(`/connect?t=${token}`)).status, 400);
});

test("the server answers when launched through a symlink, as npx does", async (t) => {
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bin-")), "il-grocery-mcp");
  fs.symlinkSync(fileURLToPath(new URL("../src/index.js", import.meta.url)), link);
  const child = spawn(process.execPath, [link], { env: { ...process.env, MCP_TRANSPORT: "" }, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
  child.stdin.write(JSON.stringify(init) + "\n");
  const reply = await Promise.race([
    once(child.stdout, "data").then(([d]) => JSON.parse(String(d).split("\n")[0])),
    once(child, "exit").then(() => null),
  ]);
  assert.equal(reply?.result?.serverInfo?.name, "il-grocery-mcp");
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

test("tools that change a supermarket account refuse unless GROCERY_ALLOW_WRITES=true", async (t) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createServer } = await import("../src/index.js");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("no network in tests");
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    delete process.env.GROCERY_ALLOW_WRITES;
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([createServer().connect(a), client.connect(b)]);
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: r.isError, text: r.content[0].text };
  };
  const writes = [
    ["grocery_clear_cart", { chain: "shufersal" }],
    ["grocery_fill_cart", { chain: "shufersal", items: [{ query: "חלב" }] }],
    ["grocery_remove_from_cart", { chain: "shufersal", productCodes: ["P_1"] }],
    ["grocery_update_cart_item", { chain: "shufersal", productCode: "P_1", quantity: 2 }],
    ["grocery_delivery_slots", { chain: "shufersal", selectSlotCode: "123" }],
    ["grocery_order_details", { chain: "shufersal", orderId: "1", action: "open_for_edit" }],
  ];

  for (const [name, args] of writes) {
    const r = await call(name, args);
    assert.equal(r.isError, true, name);
    assert.match(r.text, /GROCERY_ALLOW_WRITES/, name);
  }
  assert.doesNotMatch((await call("grocery_order_details", { chain: "shufersal", orderId: "1" })).text, /GROCERY_ALLOW_WRITES/);

  process.env.GROCERY_ALLOW_WRITES = "true";
  assert.doesNotMatch((await call("grocery_clear_cart", { chain: "shufersal" })).text, /GROCERY_ALLOW_WRITES/);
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

test("a token file from before hashing keeps working and is rewritten without the tokens", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "grocery-old-"));
  const file = path.join(dir, "oauth.json");
  const live = { sessionId: "s1", clientId: "c1", scope: "mcp", expiresAt: Date.now() + 60_000 };
  fs.writeFileSync(file, JSON.stringify({ clients: {}, sessions: { s1: { linked: true } }, tokens: { "old-access-token": live }, refreshes: { "old-refresh-token": live } }));
  const oauthPath = fileURLToPath(new URL("../src/oauth.js", import.meta.url));
  const script = `const o = await import(${JSON.stringify(oauthPath)}); process.stdout.write(JSON.stringify(o.lookupAccessToken("old-access-token", { headers: {} })?.data ?? null));`;
  const run = () => execFileSync(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, GROCERY_DATA_DIR: dir }, encoding: "utf8" });
  assert.equal(run(), '{"linked":true}');
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /old-(access|refresh)-token/);
  assert.equal(run(), '{"linked":true}');
  fs.rmSync(dir, { recursive: true, force: true });
});
