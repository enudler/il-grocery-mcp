import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A data folder of its own: these tests seed prices, and test files run at the same time.
process.env.GROCERY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "grocery-hh-"));

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer } = await import("../src/index.js");
const { getDb, upsertChainPrices } = await import("../src/db.js");
const { runWithUserSession } = await import("../src/session.js");
const { verifyHaziHinamCookie, haziHinamCookieExpiry } = await import("../src/hazihinam.js");

upsertChainPrices(getDb(), {
  chain: "hazi_hinam",
  storeId: "103",
  fileName: "hh.gz",
  items: [
    { barcode: "7290000011111", name: "קוטג תנובה 5% 250 גרם", price: 6.0, quantity: 250, unitQty: "גרם" },
    { barcode: "7290000022222", name: "קוטג טרה 5% 250 גרם", price: 4.5, quantity: 250, unitQty: "גרם" },
  ],
});

const MARKER = "SECRETMARKER123";
const LINK = "https://x.test/connect?t=1";
const DAY = 24 * 3600 * 1000;
const encode = (data) => encodeURIComponent(JSON.stringify(data));
const cookieWith = (fields = {}) => encode({ access_token: MARKER, ...fields });
const expiringIn = (ms) => cookieWith({ ".expires": new Date(Date.now() + ms).toUTCString() });
const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

const logged = [];
for (const name of ["log", "error"]) {
  const real = console[name];
  console[name] = (...args) => {
    logged.push(args.map(String).join(" "));
    real(...args);
  };
}

const reply = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

const SITE = {
  "user/info": () => reply({ Results: { UserInfo: { Id: 1 } } }),
  "item/getItemsInCart": () => reply({ Results: { CartItems: { Items: [] } } }),
  "item/getItemsBySearch": () => reply({ Results: { Items: [{ Id: 7, BarKod: "7290000022222", Name: "קוטג", Price_NET: 4.5, IsInStock: true }] } }),
  "item/addItemToCart": () => reply({ IsOK: true }),
  "item/removeItemsInCart": () => reply(""),
  "order/history": () => reply({ Results: [] }),
  "delivery/getNextDeliveries": () => reply({ Results: [] }),
};

const SIGNED_OUT = {
  "no user data": { "user/info": () => reply({ Results: {} }) },
  "HTTP 401": { "user/info": () => reply("", 401) },
};

/** Replaces the network with a fake Hazi Hinam; returns the requests it received. */
function site(t, overrides = {}) {
  const realFetch = globalThis.fetch;
  const requests = [];
  const unexpected = [];
  globalThis.fetch = async (url, init) => {
    const route = String(url).replace("https://shop.hazi-hinam.co.il/proxy/api/", "");
    const handler = overrides[route] ?? SITE[route];
    if (!handler) {
      unexpected.push(String(url));
      throw new Error("unexpected URL");
    }
    new Headers(init.headers); // the same header validation real fetch applies
    requests.push(`${init.method} ${route}`);
    return handler();
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    assert.deepEqual(unexpected, []);
  });
  return requests;
}

const answers = [];

async function callTool(name, args, authCookie = cookieWith()) {
  const data = authCookie === null ? {} : { hazi_hinam: { authCookie } };
  return runWithUserSession({ data, createConnectUrl: () => LINK }, async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([createServer().connect(a), client.connect(b)]);
    const r = await client.callTool({ name, arguments: args });
    await client.close();
    const text = r.content[0].text;
    answers.push(text);
    return { isError: Boolean(r.isError), text, json: () => JSON.parse(text) };
  });
}

const chain = "hazi_hinam";
const CALLS = [
  ["grocery_get_cart", { chain }],
  ["grocery_compare_cart", { chain }],
  ["grocery_my_orders", { chain }],
  ["grocery_delivery_slots", { chain }],
  ["grocery_live_search", { chain, query: "קוטג" }],
  ["grocery_fill_cart", { chain, items: [{ query: "קוטג" }] }],
  ["grocery_fill_cart", { chain, items: [{ query: "x", productId: "7" }] }],
  ["grocery_fill_cart", { chain, mode: "replace", items: [{ query: "קוטג" }] }],
  ["grocery_remove_from_cart", { chain, productCodes: ["7"] }],
  ["grocery_clear_cart", { chain }],
];

function allowWrites(t) {
  process.env.GROCERY_ALLOW_WRITES = "true";
  t.after(() => delete process.env.GROCERY_ALLOW_WRITES);
}

for (const [kind, overrides] of Object.entries(SIGNED_OUT)) {
  test(`signed out (${kind}): every tool says the sign-in expired and changes nothing`, async (t) => {
    allowWrites(t);
    const requests = site(t, overrides);
    for (const [name, args] of CALLS) {
      const r = await callTool(name, args);
      assert.equal(r.isError, true, name);
      assert.match(r.text, /sign-in has expired/, name);
      assert.match(r.text, /H_Authentication/, name);
      assert.ok(r.text.includes(LINK), name);
    }
    assert.deepEqual([...new Set(requests)], ["GET user/info"]);
  });
}

test("signed in: an empty cart is empty, not expired", async (t) => {
  site(t);
  const cart = await callTool("grocery_get_cart", { chain });
  assert.equal(cart.isError, false);
  assert.equal(cart.json().itemCount, 0);
  const compared = await callTool("grocery_compare_cart", { chain });
  assert.match(compared.text, /cart is currently empty/);
  assert.doesNotMatch(cart.text + compared.text, /expired/i);
});

test("not connected says so, and sends nothing", async (t) => {
  const requests = site(t);
  const r = await callTool("grocery_get_cart", { chain }, null);
  assert.equal(r.isError, true);
  assert.match(r.text, /not connected/);
  assert.doesNotMatch(r.text, /expired/i);
  assert.equal((await callTool("grocery_sync_status", {}, null)).json().haziHinamSignIn, undefined);
  assert.deepEqual(requests, []);
});

const FAILURES = {
  timeout: [{ "user/info": () => { throw new DOMException(MARKER, "TimeoutError"); } }, /did not answer in time/],
  "network error": [{ "user/info": () => { throw new TypeError(MARKER); } }, /Could not reach/],
  "HTTP 500": [{ "user/info": () => reply(`<html>${MARKER}</html>`, 500) }, /HTTP 500/],
  "HTML from user/info": [{ "user/info": () => reply("<html></html>") }, /unexpected reply/],
  "HTML from the cart": [{ "item/getItemsInCart": () => reply("<html></html>") }, /unexpected reply/],
  "empty cart reply": [{ "item/getItemsInCart": () => reply("") }, /unexpected reply/],
};

for (const [kind, [overrides, expected]] of Object.entries(FAILURES)) {
  test(`${kind}: an error, neither expired nor an empty cart`, async (t) => {
    site(t, overrides);
    const r = await callTool("grocery_get_cart", { chain });
    assert.equal(r.isError, true);
    assert.match(r.text, expected);
    assert.doesNotMatch(r.text, /expired|itemCount/i);
  });
}

test("clearing the cart accepts an empty reply", async (t) => {
  allowWrites(t);
  const requests = site(t);
  assert.equal((await callTool("grocery_clear_cart", { chain })).json().cleared, true);
  assert.deepEqual(requests, ["GET user/info", "DELETE item/removeItemsInCart"]);
});

test("the expiry date is read only when the cookie states one", () => {
  const iso = "2027-01-03T10:00:00.000Z";
  for (const key of [".expires", "expires", "expires_at"]) {
    assert.equal(haziHinamCookieExpiry(cookieWith({ [key]: iso }))?.toISOString(), iso, key);
  }
  assert.equal(haziHinamCookieExpiry(encode({ access_token: jwt({ exp: Date.parse(iso) / 1000 }) }))?.toISOString(), iso);
  assert.equal(haziHinamCookieExpiry(cookieWith({ ".expires": "Sun, 03 Jan 2027 10:00:00 GMT" }))?.toISOString(), iso);
  assert.ok(haziHinamCookieExpiry(cookieWith({ expires: "2020-01-01T00:00:00Z" })) < Date.now());
  const none = [
    cookieWith(),
    cookieWith({ expires_in: 15_552_000 }),
    cookieWith({ expires: "3600" }),
    cookieWith({ expires: "never" }),
    encode({ access_token: jwt({ exp: 1e20 }) }),
    encode(null),
    "%E0%A4%A",
    "not-json",
  ];
  for (const cookie of none) assert.equal(haziHinamCookieExpiry(cookie), null, cookie);
});

const status = async (cookie) => {
  const r = await callTool("grocery_sync_status", {}, cookie);
  assert.equal(r.isError, false);
  assert.ok(r.json().chains.length, "price data is always returned");
  return r.json().haziHinamSignIn;
};

test("status: state, date, and a warning from 14 days before", async (t) => {
  site(t);
  assert.deepEqual(await status(cookieWith()), { state: "signed_in", expiresAt: null, daysLeft: null });

  const far = await status(expiringIn(14 * DAY + 60_000));
  assert.equal(far.daysLeft, 14);
  assert.ok(far.expiresAt);
  assert.equal(far.warning, undefined);

  const near = await status(expiringIn(14 * DAY));
  assert.match(near.warning, /expires in 13 days/);
  assert.ok(near.warning.includes(LINK));

  assert.match((await status(expiringIn(DAY / 2))).warning, /expires today/);
});

test("status: a date in the past is expired without asking the site", async (t) => {
  const requests = site(t);
  const past = await status(expiringIn(-DAY));
  assert.equal(past.state, "expired");
  assert.match(past.message, /sign-in has expired/);
  assert.equal(past.warning, undefined);
  assert.equal((await callTool("grocery_get_cart", { chain }, expiringIn(-DAY))).isError, true);
  assert.deepEqual(requests, []);
});

test("status: signed out is expired", async (t) => {
  site(t, SIGNED_OUT["no user data"]);
  assert.equal((await status(cookieWith())).state, "expired");
});

test("status: an unreachable site is unknown, and a near date still warns", async (t) => {
  site(t, FAILURES["network error"][0]);
  const r = await status(expiringIn(2 * DAY));
  assert.equal(r.state, "unknown");
  assert.match(r.message, /Could not reach/);
  assert.match(r.warning, /expires in 1 day\./);
});

const PLANS = [
  ["grocery_plan_shop", { items: [{ query: "קוטג" }] }, (j) => j.liveDelivery],
  ["grocery_find_cheaper_alternatives", { query: "קוטג תנובה 5%" }, (j) => j],
  ["grocery_compare_basket", { items: [{ query: "7290000011111" }], verifyStock: true }, (j) => j],
];

test("tools that carry on without Hazi Hinam still say the sign-in expired", async (t) => {
  site(t, SIGNED_OUT["HTTP 401"]);
  for (const [name, args, at] of PLANS) {
    const r = await callTool(name, args);
    assert.equal(r.isError, false, name);
    assert.match(at(r.json()).haziHinamSignIn ?? "", /sign-in has expired/, name);
    assert.ok(Object.keys(r.json()).length > 1, name);
  }
});

test("signed in, those tools add no sign-in note", async (t) => {
  const requests = site(t);
  for (const [name, args, at] of PLANS) {
    const before = requests.length;
    const r = await callTool(name, args);
    assert.equal(r.isError, false, name);
    assert.ok(requests.length > before, `${name} reached Hazi Hinam`);
    assert.equal(at(r.json()).haziHinamSignIn, undefined, name);
  }
});

test("server text that echoes the cookie is redacted", async (t) => {
  allowWrites(t);
  const cookie = cookieWith();
  const echo = `${cookie} ${decodeURIComponent(cookie)} ${MARKER}`;
  const cases = [
    { "item/getItemsInCart": () => reply({ Message: echo }, 400) },
    { "item/getItemsInCart": () => reply(echo, 502) },
    { "item/addItemToCart": () => reply({ IsOK: false, ErrorResponse: { ErrorDescription: echo } }) },
  ];
  for (const overrides of cases) {
    await t.test(Object.keys(overrides)[0], async (t) => {
      site(t, overrides);
      const r = await callTool("grocery_fill_cart", { chain, items: [{ query: "x", productId: "7" }] }, cookie);
      assert.equal(r.isError, true);
      assert.ok(!r.text.includes(MARKER), r.text);
    });
  }
});

test("a stored cookie with a line break is not quoted", async (t) => {
  site(t);
  const r = await callTool("grocery_get_cart", { chain }, `${MARKER}\nX`);
  assert.equal(r.isError, true);
  assert.ok(!r.text.includes(MARKER), r.text);
});

test("linking accepts a live cookie and refuses the others without quoting them", async (t) => {
  await t.test("live", async (t) => {
    site(t);
    const cookie = cookieWith();
    assert.deepEqual(await verifyHaziHinamCookie(`H_Authentication=${cookie}; other=1`), { authCookie: cookie });
  });
  for (const [kind, overrides] of Object.entries(SIGNED_OUT)) {
    await t.test(kind, async (t) => {
      site(t, overrides);
      await assert.rejects(verifyHaziHinamCookie(cookieWith()), /not from a logged-in session/);
    });
  }
  await t.test("past date", async (t) => {
    const requests = site(t);
    await assert.rejects(verifyHaziHinamCookie(expiringIn(-DAY)), /not from a logged-in session/);
    assert.deepEqual(requests, []);
  });
  await t.test("line break", async (t) => {
    site(t);
    await assert.rejects(verifyHaziHinamCookie(`H_Authentication=${MARKER}\nX`), { message: "That is not a valid cookie value." });
  });
});

// Keep last: it looks at everything the tests above produced.
test("no tool answer and no log line shows the cookie", () => {
  assert.ok(answers.length > 40);
  for (const text of [...answers, ...logged]) assert.ok(!text.includes(MARKER), text);
});
