import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.GROCERY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "grocery-fill-"));
process.env.GROCERY_ALLOW_WRITES = "true";

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer } = await import("../src/index.js");
const { runWithUserSession } = await import("../src/session.js");

// Made-up products "one", "two", "three" have IDs 1, 2, 3. The old cart holds two of "one" and one other item.
const NAMES = ["one", "two", "three"];
const idOf = (name) => NAMES.indexOf(name) + 1;
const OLD = { 1: 2, 100: 1 };
const reply = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const jwt = `h.${Buffer.from(JSON.stringify({ id: 1 })).toString("base64url")}.s`;

// Each fake names a request ("search", "clear", "add", "read") and says what the site would answer.
const shufersal = {
  session: { shufersal: { cookie: "c=1", csrfToken: "t" } },
  productId: (id) => `P_${id}`,
  route(method, url, body, fake) {
    const at = url.replace("https://www.shufersal.co.il/online/he", "");
    if (at.startsWith("/search/results?")) {
      const q = new URL(url).searchParams.get("q");
      return ["search", () => fake.found(q, (stock) => ({ results: [{ code: `P_${idOf(q)}`, name: q, stock: { stockLevelStatus: stock ? "inStock" : "outOfStock" } }] }), { results: [] })];
    }
    if (at === "/cart/remove") return ["clear", () => reply("")];
    if (at === "/cart/add") return ["add", () => reply({})];
    if (at === "/cart/load?restoreCart=true") return ["read", () => reply({ entries: [] })];
  },
  sent: (body) => [[Number(body.productCode.slice(2)), body.qty]],
};

const haziHinam = {
  session: { hazi_hinam: { authCookie: "fake" } },
  productId: (id) => String(id),
  route(method, url, body, fake) {
    const at = url.replace("https://shop.hazi-hinam.co.il/proxy/api/", "");
    if (at === "user/info") return ["auth", () => reply({ Results: { UserInfo: { Id: 1 } } })];
    if (at === "item/getItemsBySearch") {
      const q = body.Object.SearchPhrase;
      return ["search", () => fake.found(q, (stock) => ({ Results: { Items: [{ Id: idOf(q), Name: q, IsInStock: stock }] } }), { Results: { Items: [] } })];
    }
    if (at === "item/removeItemsInCart") return ["clear", () => reply("")];
    if (at === "item/addItemToCart") return ["add", () => reply({ IsOK: true })];
    if (at === "item/getItemsInCart") {
      return ["read", () => reply({ Results: { CartItems: { Items: Object.entries(fake.cart).map(([id, n]) => ({ Id: Number(id), Cart: { Quantity: n } })) } } })];
    }
  },
  sent: (body) => [[body.Object.ItemId, body.Object.Quantity]],
};

const ramiLevy = {
  session: { ramiLevy: { apiKey: jwt } },
  args: { store: "331" },
  productId: (id) => String(id),
  batch: true,
  route(method, url, body, fake) {
    if (url === "https://www-api.rami-levy.co.il/api/v2/site/clubs/customer/1") return ["auth", () => reply({ data: { cart: { items: fake.cart } } })];
    if (url === "https://www-api.rami-levy.co.il/api/v2/site/cart/delete") return ["clear", () => reply({})];
    // The lookup by numeric product ID, tried when a 4-6 digit query finds nothing.
    if (url === "https://www.rami-levy.co.il/api/items") return ["search", () => fake.found(`id:${body.ids}`, () => ({}), { data: [] })];
    if (url === "https://www.rami-levy.co.il/api/catalog") {
      const item = (stock) => ({ data: [{ id: idOf(body.q), barcode: `b${idOf(body.q)}`, name: body.q, available_in: [331], prop: { status: stock ? 2 : 0 } }] });
      return ["search", () => fake.found(body.q, item, { data: [] })];
    }
    if (url === "https://www.rami-levy.co.il/api/v2/cart") {
      // Sending the saved items back unchanged is how the site prices a cart: a read.
      const unchanged = JSON.stringify(body.items) === JSON.stringify(Object.fromEntries(Object.entries(fake.cart).map(([id, n]) => [id, String(n)])));
      return [unchanged ? "read" : "add", () => reply({ items: Object.entries(body.items).map(([id, n]) => ({ id: Number(id), barcode: `b${id}`, name: "x", quantity: Number(n) })) })];
    }
  },
  sent: (body) => Object.entries(body.items).map(([id, n]) => [Number(id), Number(n)]),
};

const selfpoint = (chain, host) => ({
  session: { [chain]: { token: "fake" } },
  productId: (id) => String(id),
  batch: true,
  route(method, url, body, fake) {
    const { origin, pathname, searchParams } = new URL(url);
    if (origin !== `https://www.${host}.co.il`) return;
    if (pathname.endsWith("/products")) {
      const q = searchParams.get("query");
      const item = (stock) => ({ products: [{ id: idOf(q), names: { 1: q }, branch: { regularPrice: 5, isOutOfStock: !stock } }] });
      return ["search", () => fake.found(q, item, { products: [] })];
    }
    const cart = () => reply({ id: 9, lines: Object.entries(fake.cart).map(([id, n]) => ({ product: { id: Number(id) }, quantity: n })) });
    if (method === "GET" && pathname.endsWith("/carts")) return ["read", cart];
    if (/\/carts(\/9)?$/.test(pathname)) return [body.lines.some((l) => l.delete) ? "clear" : "add", cart];
  },
  sent: (body) => body.lines.map((l) => [l.retailerProductId, l.quantity]),
});

const CHAINS = {
  shufersal,
  hazi_hinam: haziHinam,
  rami_levy: ramiLevy,
  tiv_taam: selfpoint("tiv_taam", "tivtaam"),
  freshmarket: selfpoint("freshmarket", "freshmarket"),
};

const timeout = () => {
  throw new DOMException("timed out", "TimeoutError");
};

/**
 * Fill a cart against a fake site. `search` maps a lookup to "503", "timeout", "html", "not-ok", "missing" or "oos";
 * `auth` takes "html"; `clear` takes "503"; `add` is { at: n, how } to fail the n-th add request; `readFailsAfter`
 * fails cart reads once n adds were sent.
 */
async function fill(t, chain, { mode = "replace", items = NAMES.slice(0, 2), search = {}, auth, clear, add, readFailsAfter } = {}) {
  const site = CHAINS[chain];
  const log = [];
  const unexpected = [];
  const fake = {
    cart: { ...OLD },
    found(q, item, nothing) {
      if (search[q] === "503") return reply("", 503);
      if (search[q] === "timeout") timeout();
      if (search[q] === "html") return reply("<html>busy</html>");
      if (search[q] === "not-ok") return reply({ IsOK: false, ErrorResponse: { ErrorDescription: "busy" } });
      // Fallback searches for alternatives use other words or the same name; both get the same answer.
      if (!NAMES.includes(q) || search[q] === "missing") return reply(nothing);
      return reply(item(search[q] !== "oos"));
    },
  };
  let adds = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    let body = init.body;
    if (body) body = JSON.parse(body);
    const route = site.route(method, String(url), body, fake);
    if (!route) {
      unexpected.push(`${method} ${url}`);
      throw new Error("unexpected URL");
    }
    const [kind, answer] = route;
    log.push({ kind, body });
    if (kind === "auth" && auth === "html") return reply("<html>busy</html>");
    if (kind === "clear") {
      if (clear) return reply("", 503);
      fake.cart = {};
    }
    if (kind === "add" && ++adds === add?.at) return add.how === "timeout" ? timeout() : reply("", 503);
    if (kind === "read" && adds >= readFailsAfter) return reply("", 503);
    return answer();
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const list = items.map((it) => (typeof it === "string" ? { query: it } : it));
  const result = await runWithUserSession({ data: site.session }, async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([createServer().connect(a), client.connect(b)]);
    const r = await client.callTool({ name: "grocery_fill_cart", arguments: { chain, mode, items: list, ...site.args } });
    await client.close();
    return r;
  });
  globalThis.fetch = realFetch;
  assert.deepEqual(unexpected, []);

  const text = result.content[0].text;
  const kinds = log.map((e) => e.kind);
  return {
    isError: Boolean(result.isError),
    text,
    json: () => JSON.parse(text),
    log,
    kinds,
    writes: kinds.filter((k) => k === "clear" || k === "add"),
    sent: () => log.filter((e) => e.kind === "add").flatMap((e) => site.sent(e.body)),
  };
}

const names = (entries) => entries.map((e) => e.query);

for (const [chain, site] of Object.entries(CHAINS)) {
  test(`${chain}: a failed search changes nothing`, async (t) => {
    for (const mode of ["replace", "merge"]) {
      for (const how of ["503", "timeout", "html"]) {
        const r = await fill(t, chain, { mode, search: { two: how } });
        assert.equal(r.isError, true, r.text);
        assert.deepEqual(r.writes, [], `${mode} ${how}`);
        assert.ok(!r.kinds.includes("read"));
      }
    }
  });

  test(`${chain}: a bad product ID sends no request`, async (t) => {
    const r = await fill(t, chain, { items: ["one", { query: "two", productId: "abc" }] });
    assert.equal(r.isError, true);
    assert.match(r.text, /Invalid .*"abc"/);
    assert.deepEqual(r.log, []);
  });

  test(`${chain}: a blank product ID falls back to search`, async (t) => {
    const r = await fill(t, chain, { items: [{ query: "one", productId: " " }] });
    assert.equal(r.isError, false, r.text);
    assert.ok(r.kinds.includes("search"));
  });

  test(`${chain}: a replace with nothing to add keeps the old cart`, async (t) => {
    for (const why of ["missing", "oos"]) {
      const r = await fill(t, chain, { search: { one: why, two: why } });
      assert.equal(r.isError, false, r.text);
      assert.deepEqual(r.writes, [], why);
      assert.match(r.json().note, /old cart was kept/);
      assert.equal(r.json()[why === "oos" ? "outOfStock" : "notFound"].length, 2);
    }
  });

  test(`${chain}: a replace looks everything up, clears, then adds what it found`, async (t) => {
    const r = await fill(t, chain, { search: { two: "missing" } });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.writes, ["clear", "add"]);
    assert.ok(r.kinds.lastIndexOf("search") < r.kinds.indexOf("clear"));
    assert.deepEqual(r.sent(), [[1, 1]]);
    assert.deepEqual(names(r.json().notFound), ["two"]);
    assert.equal(r.json().note, undefined);
  });

  test(`${chain}: a merge adds to the old quantities without clearing`, async (t) => {
    const r = await fill(t, chain, { mode: "merge", items: ["one"] });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.writes, ["add"]);
    // Shufersal's add is relative; the others send the new total.
    const sent = r.sent().filter(([id]) => id !== 100);
    assert.deepEqual(sent, [[1, chain === "shufersal" ? 1 : 3]]);
  });

  test(`${chain}: a failed clear adds nothing`, async (t) => {
    const r = await fill(t, chain, { clear: "503" });
    assert.equal(r.isError, true);
    assert.deepEqual(r.writes, ["clear"]);
    const report = r.json();
    assert.equal(report.cleared, "unknown");
    assert.deepEqual([names(report.added), names(report.failed), names(report.notTried)], [[], [], ["one", "two"]]);
  });

  test(`${chain}: a failed add is reported and not sent again`, async (t) => {
    for (const mode of ["replace", "merge"]) {
      const r = await fill(t, chain, { mode, add: { at: 1, how: "timeout" } });
      assert.equal(r.isError, true);
      assert.deepEqual(r.writes, mode === "replace" ? ["clear", "add"] : ["add"]);
      const report = r.json();
      assert.equal(report.cleared, mode === "replace");
      assert.match(report.error, /Nothing was retried/);
      assert.deepEqual(names(report.added), []);
      assert.deepEqual(names(report.failed), site.batch ? ["one", "two"] : ["one"]);
      assert.deepEqual(names(report.notTried), site.batch ? [] : ["two"]);
    }
  });
}

for (const chain of ["shufersal", "hazi_hinam"]) {
  test(`${chain}: a failed second add names what was added, unconfirmed and not tried`, async (t) => {
    const r = await fill(t, chain, { items: NAMES, add: { at: 2, how: "503" } });
    assert.equal(r.isError, true);
    assert.deepEqual(r.writes, ["clear", "add", "add"]);
    const report = r.json();
    assert.deepEqual([names(report.added), names(report.failed), names(report.notTried)], [["one"], ["two"], ["three"]]);
  });
}

// Each of these once read as "not found", so a replace cleared the cart and added the rest.
const FAILED_LOOKUPS = [
  ["hazi_hinam", "a search answering IsOK: false", { search: { two: "not-ok" } }, /search failed: busy/],
  // "two טרי" finds nothing, so the search is retried with the core noun "two".
  ["rami_levy", "a failed core-noun retry", { items: ["one", "two טרי"], search: { two: "503" } }, /HTTP 503/],
  ["rami_levy", "a core-noun retry answering HTML", { items: ["one", "two טרי"], search: { two: "html" } }, /unexpected reply/],
  ["rami_levy", "a failed lookup by product ID", { items: ["one", "4444"], search: { "id:4444": "503" } }, /HTTP 503/],
  ["rami_levy", "a customer lookup answering HTML", { auth: "html" }, /unexpected reply/],
];

for (const [chain, what, options, error] of FAILED_LOOKUPS) {
  test(`${chain}: ${what} changes nothing`, async (t) => {
    const r = await fill(t, chain, options);
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, error);
    assert.deepEqual(r.writes, []);
  });
}

test("hazi_hinam: when only the final cart read fails, every item is reported as added", async (t) => {
  const r = await fill(t, "hazi_hinam", { readFailsAfter: 2 });
  assert.equal(r.isError, true);
  const report = r.json();
  assert.deepEqual([names(report.added), names(report.failed), names(report.notTried)], [["one", "two"], [], []]);
});
