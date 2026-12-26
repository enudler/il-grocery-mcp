import test from "node:test";
import assert from "node:assert/strict";
import { initDb, upsertChainPrices, upsertChainPromos, computeBestLineTotal, searchProducts, compareBasket, findCheaperAlternatives, findDeals, getSyncStatus } from "../src/db.js";
import { parsePriceXml, parsePromoXml } from "../src/feeds.js";

test("parsePriceXml parses Israeli PriceFull XML items", () => {
  const xml = `
    <Root>
      <Items>
        <Item>
          <ItemCode>7290000041445</ItemCode>
          <ItemName>קוטג' תנובה 5%</ItemName>
          <ManufacturerName>תנובה</ManufacturerName>
          <UnitQty>גרם</UnitQty>
          <Quantity>250</Quantity>
          <UnitOfMeasure>100 גרם</UnitOfMeasure>
          <ItemPrice>5.90</ItemPrice>
          <UnitOfMeasurePrice>2.36</UnitOfMeasurePrice>
          <PriceUpdateDate>2026-12-13 05:00:00</PriceUpdateDate>
        </Item>
      </Items>
    </Root>`;
  const items = parsePriceXml(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0].barcode, "7290000041445");
  assert.equal(items[0].price, 5.9);
  assert.equal(items[0].manufacturer, "תנובה");
});

test("searchProducts and compareBasket match barcodes across all 3 chains", () => {
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "rami_levy",
    storeId: "001",
    fileName: "rl.gz",
    items: [
      { barcode: "7290000041445", name: "קוטג' תנובה 5%", price: 5.9 },
      { barcode: "7290116936307", name: "חלב תנובה 3%", price: 14.4 },
    ],
  });
  upsertChainPrices(db, {
    chain: "shufersal",
    storeId: "413",
    fileName: "sh.gz",
    items: [
      { barcode: "7290000041445", name: "קוטג תנובה 5%", price: 6.1 },
      { barcode: "7290116936307", name: "חלב תנובה 3%", price: 14.7 },
    ],
  });
  upsertChainPrices(db, {
    chain: "carrefour",
    storeId: "002",
    fileName: "cf.gz",
    items: [
      { barcode: "7290000041445", name: "קוטג' תנובה 5%", price: 6.3 },
      { barcode: "7290116936307", name: "חלב תנובה 3%", price: 14.7 },
    ],
  });

  assert.equal(getSyncStatus(db).length, 3);

  // Geresh-insensitive search finds all 3 chains grouped under one barcode
  const res = searchProducts(db, "קוטג תנובה 5%");
  assert.equal(res.length, 1);
  assert.equal(res[0].cheapestChain, "rami_levy");
  assert.equal(res[0].cheapestPrice, 5.9);
  assert.equal(Object.keys(res[0].prices).length, 3);

  // Basket comparison (Rami Levy & Shufersal delivery fee is 35.9 vs Carrefour 29.9)
  const basket = compareBasket(db, [
    { query: "קוטג תנובה 5%", quantity: 2 },
    { query: "חלב תנובה 3%", quantity: 1 },
  ]);
  assert.equal(basket.cheapestChain, "carrefour"); // 27.3 + 29.9 = 57.2 < Rami Levy 26.2 + 35.9 = 62.1 < Shufersal 26.9 + 35.9 = 62.8
  const byChain = Object.fromEntries(basket.chains.map((c) => [c.chain, c]));
  assert.equal(byChain.rami_levy.total, 26.2); // 5.9*2 + 14.4
  assert.equal(byChain.rami_levy.estimatedDeliveryFee, 35.9);
  assert.equal(byChain.shufersal.total, 26.9); // 6.1*2 + 14.7
  assert.equal(byChain.carrefour.total, 27.3); // 6.3*2 + 14.7
});

test("parsePromoXml and promo-aware basket comparison apply multi-buy bundle discounts", () => {
  const promoXml = `
    <Root>
      <Promotions>
        <Promotion>
          <PromotionID>999</PromotionID>
          <PromotionDescription>2 ב-10 ש"ח</PromotionDescription>
          <PromotionEndDateTime>2099-12-31T23:59:00</PromotionEndDateTime>
          <AdditionalIsCoupon>0</AdditionalIsCoupon>
          <Groups><Group><PromotionItems>
            <PromotionItem>
              <ItemCode>7290000041445</ItemCode>
              <MinQty>2</MinQty>
              <DiscountedPrice>10.00</DiscountedPrice>
            </PromotionItem>
          </PromotionItems></Group></Groups>
        </Promotion>
      </Promotions>
    </Root>`;
  const promos = parsePromoXml(promoXml);
  assert.equal(promos.length, 1);
  assert.equal(promos[0].minQty, 2);
  assert.equal(promos[0].discountedPrice, 10);

  // Buying 3 units at 6.30 each with "2 for 10": 10 + 6.30 = 16.30 (saves 2.60)
  const calc = computeBestLineTotal(6.3, 3, promos);
  assert.equal(calc.regularTotal, 18.9);
  assert.equal(calc.lineTotal, 16.3);
  assert.equal(calc.appliedPromo.savings, 2.6);

  const db = initDb(":memory:");
  upsertChainPrices(db, { chain: "rami_levy", storeId: "001", fileName: "rl.gz", items: [{ barcode: "7290000041445", name: "קוטג 5%", price: 5.9 }] });
  upsertChainPrices(db, { chain: "carrefour", storeId: "002", fileName: "cf.gz", items: [{ barcode: "7290000041445", name: "קוטג 5%", price: 6.3 }] });
  upsertChainPromos(db, { chain: "carrefour", promos });

  const basket = compareBasket(db, [{ query: "קוטג 5%", quantity: 2 }]);
  assert.equal(basket.cheapestChain, "carrefour"); // 10.00 vs 11.80!
  assert.equal(basket.chains[0].total, 10);
  assert.equal(basket.chains[0].promoSavings, 2.6);
});

test("OAuth HEAD discovery, /connect magic link, and /link handoff", async () => {
  const { Readable } = await import("node:stream");
  process.env.PUBLIC_URL = "https://grocery.example.com";
  const oauth = await import("../src/oauth.js");

  const run = async (method, urlPath) => {
    const req = Readable.from([]);
    req.method = method;
    req.url = urlPath;
    req.headers = {};
    const res = {
      status: 200,
      headers: {},
      body: "",
      writeHead(s, h = {}) { this.status = s; this.headers = h; return this; },
      end(c = "") { this.body += c ?? ""; },
    };
    const handled = await oauth.handleOAuthRequest(req, res, new URL(urlPath, "http://x"));
    return { handled, res };
  };

  // HEAD on .well-known returns 200 with empty body & CORS
  const headPrm = await run("HEAD", "/.well-known/oauth-protected-resource");
  assert.equal(headPrm.handled, true);
  assert.equal(headPrm.res.status, 200);
  assert.equal(headPrm.res.body, "");
  assert.match(headPrm.res.headers["Access-Control-Allow-Headers"], /MCP-Protocol-Version/);

  // Magic /connect link renders 4-store tabbed form
  const url = oauth.createConnectLink("sess_test", { headers: {} });
  assert.match(url, /^https:\/\/grocery\.example\.com\/connect\?t=/);
  const conn = await run("GET", new URL(url).pathname + new URL(url).search);
  assert.equal(conn.res.status, 200);
  assert.match(conn.res.body, /Rami Levy/);
  assert.match(conn.res.body, /Shufersal/);
  assert.match(conn.res.body, /Hazi Hinam/);
  assert.match(conn.res.body, /Tiv Taam/);
  assert.match(conn.res.body, /Freshmarket/);
});

test("relevance ranking rejects cat food/juice/sardines noise and preserves explicit derivative queries", () => {
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "shufersal",
    storeId: "413",
    fileName: "sh.gz",
    items: [
      { barcode: "7290000000001", name: "מזון לחתולים בטעם סלמון 85 גרם", price: 3.5 },
      { barcode: "1234", name: "פילה סלמון טרי", price: 89.9, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290000000002", name: "מיץ ענבים 1 ליטר", price: 6.9 },
      { barcode: "1235", name: "ענבים ירוקים ללא חרצנים", price: 24.9, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290000000003", name: "סרדינים בשמן צמחי", price: 5.9 },
      { barcode: "7290000000004", name: "שמן קנולה 1 ליטר", price: 11.9, unitQty: "ליטר", quantity: 1 },
    ],
  });

  // Fresh salmon beats cheap cat food
  const salmon = searchProducts(db, "סלמון");
  assert.equal(salmon[0].name, "פילה סלמון טרי");
  assert.equal(salmon[0].isWeighted, true);
  assert.ok(!salmon.some((x) => x.name.includes("חתולים")));

  // Fresh grapes beat cheap grape juice; explicit "מיץ ענבים" still finds grape juice
  assert.equal(searchProducts(db, "ענבים")[0].name, "ענבים ירוקים ללא חרצנים");
  assert.equal(searchProducts(db, "מיץ ענבים")[0].name, "מיץ ענבים 1 ליטר");

  // Cooking oil beats sardines in oil
  assert.equal(searchProducts(db, "שמן")[0].name, "שמן קנולה 1 ליטר");

  // Second-item promo & clubOnly filtering
  const secondHalf = computeBestLineTotal(20, 2, [{ description: "השני ב-50%", minQty: 2, discountRate: 50, discountedPrice: 0, clubOnly: false }]);
  assert.equal(secondHalf.lineTotal, 30); // 20 + 10
  const clubSkipped = computeBestLineTotal(20, 1, [{ description: "מחיר מועדון", minQty: 1, discountedPrice: 12, clubOnly: true }]);
  assert.equal(clubSkipped.lineTotal, 20);
  const clubIncluded = computeBestLineTotal(20, 1, [{ description: "מחיר מועדון", minQty: 1, discountedPrice: 12, clubOnly: true }], { includeClub: true });
  assert.equal(clubIncluded.lineTotal, 12);
});

test("findCheaperAlternatives strips brands and findDeals surfaces coupons & promos", () => {
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "shufersal",
    storeId: "413",
    fileName: "sh.gz",
    items: [
      { barcode: "7290000041445", name: "קוטג' תנובה 5% 250 גרם", price: 6.3, quantity: 250, unitQty: "גרם" },
      { barcode: "7290000099999", name: "קוטג' שופרסל 5% 250 גרם", price: 5.1, quantity: 250, unitQty: "גרם" },
      { barcode: "7290000088888", name: "קוטג' טרה 5% 250 גרם", price: 5.9, quantity: 250, unitQty: "גרם" },
    ],
  });
  upsertChainPromos(db, {
    chain: "shufersal",
    promos: [
      { promoId: "cp1", barcode: "7290000088888", description: "קופון 4.50 ש\"ח", minQty: 1, discountedPrice: 4.5, isCoupon: 1, clubOnly: 0 },
    ],
  });

  // Default includeCoupons=false excludes coupon so Shufersal private label (₪5.10) wins
  const altsNoCoupon = findCheaperAlternatives(db, "קוטג תנובה 5%");
  assert.equal(altsNoCoupon.alternatives[0].barcode, "7290000099999");

  // With includeCoupons=true -> finds cheaper Tara (with coupon ₪4.50) and Shufersal private label (₪5.10)
  const alts = findCheaperAlternatives(db, "קוטג תנובה 5%", { includeCoupons: true });
  assert.equal(alts.reference.name, "קוטג' תנובה 5% 250 גרם");
  assert.equal(alts.genericQuery, "קוטג 5%");
  assert.equal(alts.alternatives[0].barcode, "7290000088888");
  assert.equal(alts.alternatives[0].lineTotal, 4.5);
  assert.equal(alts.alternatives[0].appliedPromo.isCoupon, true);
  assert.equal(alts.alternatives[1].barcode, "7290000099999");

  // Coupons-only deal search
  const deals = findDeals(db, { couponsOnly: true });
  assert.equal(deals.length, 1);
  assert.equal(deals[0].isCoupon, true);
  assert.equal(deals[0].discountPercent, 24);
});

test("supports 8 online Israeli supermarket chains, stock-up tips, deliveryOnly landed cost, and saved staples", async () => {
  const { ALL_CHAINS } = await import("../src/feeds.js");
  const { SELFPOINT_CHAINS } = await import("../src/selfpoint.js");
  const { getUserStaples, upsertUserStaples, removeUserStaples, clearUserStaples } = await import("../src/db.js");

  assert.equal(ALL_CHAINS.length, 8);
  for (const c of ["rami_levy", "shufersal", "carrefour", "tiv_taam", "ampm", "hazi_hinam", "keshet", "wolt_market"]) {
    assert.ok(ALL_CHAINS.includes(c), `missing chain ${c}`);
  }
  assert.equal(SELFPOINT_CHAINS.tiv_taam.retailerId, 1062);
  assert.equal(SELFPOINT_CHAINS.freshmarket.retailerId, 1522);

  // Stock-up tip when qty=1 and promo is "3 ב-18" on a ₪10 item (40% unit discount)
  const tipRes = computeBestLineTotal(10, 1, [{ description: "3 ב-18 ש\"ח", minQty: 3, discountedPrice: 18 }]);
  assert.equal(tipRes.lineTotal, 10);
  assert.ok(tipRes.stockUpTip);
  assert.equal(tipRes.stockUpTip.buyQty, 3);
  assert.equal(tipRes.stockUpTip.effectiveUnitPrice, 6);
  assert.equal(tipRes.stockUpTip.savingsPercent, 40);

  // deliveryOnly filters out in-store-only Osher Ad and computes landedTotal with delivery fee
  const db = initDb(":memory:");
  upsertChainPrices(db, { chain: "osher_ad", storeId: "1", fileName: "o.gz", items: [{ barcode: "7290000000111", name: "חלב תנובה 3% 1 ליטר", price: 5.5 }] });
  upsertChainPrices(db, { chain: "wolt_market", storeId: "1", fileName: "w.gz", items: [{ barcode: "7290000000111", name: "חלב תנובה 3% 1 ליטר", price: 7.5 }] });
  upsertChainPrices(db, { chain: "rami_levy", storeId: "1", fileName: "r.gz", items: [{ barcode: "7290000000111", name: "חלב תנובה 3% 1 ליטר", price: 6.5 }] });

  const deliveryComp = compareBasket(db, [{ query: "חלב 3%", quantity: 1 }], { deliveryOnly: true });
  assert.ok(!deliveryComp.chains.some((c) => c.chain === "osher_ad"));
  // Wolt Market (7.5 + 14 delivery = 21.5) beats Rami Levy (6.5 + 29.9 delivery = 36.4) on landedTotal for a small express order!
  assert.equal(deliveryComp.cheapestChain, "wolt_market");
  assert.equal(deliveryComp.chains[0].landedTotal, 21.5);
  assert.equal(deliveryComp.chains[0].speedTier, "express");

  // Saved weekly staples CRUD
  assert.deepEqual(getUserStaples(db, "u1"), []);
  upsertUserStaples(db, "u1", [
    { query: "חלב 3%", quantity: 2, notes: "קרטון" },
    { query: "קוטג 5%", quantity: 1 },
  ]);
  assert.equal(getUserStaples(db, "u1").length, 2);
  removeUserStaples(db, "u1", ["קוטג 5%"]);
  assert.equal(getUserStaples(db, "u1").length, 1);
  clearUserStaples(db, "u1");
  assert.deepEqual(getUserStaples(db, "u1"), []);
});

test("regression: brand stripping preserves chicken, promo math handles minQty/RewardType/fractional/100%, and 0-item sync never wipes DB", async () => {
  const { stripBrands, normalizeText } = await import("../src/db.js");

  // Hebrew normalization & multi-word brand stripping
  assert.equal(normalizeText('חלב 500 מ"ל'), "חלב 500 ml");
  assert.equal(stripBrands("חזה עוף תנובה"), "חזה עוף");
  assert.equal(stripBrands("שניצל עוף טוב"), "שניצל");

  // discountRate with minQty=2 at qty=3 only discounts 1 set of 2 (not all 3!)
  const rRate = computeBestLineTotal(10, 3, [{ description: "50% על 2", minQty: 2, discountRate: 50 }]);
  assert.equal(rRate.lineTotal, 20); // 2 * 5 + 1 * 10

  // RewardType=3 (₪5 off 2 units)
  const rAmt = computeBestLineTotal(10, 2, [{ description: '5 ש"ח הנחה בקניית 2', minQty: 2, discountedPrice: 5, rewardType: 3 }]);
  assert.equal(rAmt.lineTotal, 15); // 20 - 5

  // 100% off second item ("השני מתנה")
  const rFree = computeBestLineTotal(12, 2, [{ description: "השני מתנה", minQty: 2, discountRate: 100 }]);
  assert.equal(rFree.lineTotal, 12);

  // Fractional weighted item (0.5 kg) still gets per-kg promo
  const rFrac = computeBestLineTotal(80, 0.5, [{ description: "מבצע קילו", minQty: 1, discountedPrice: 60 }]);
  assert.equal(rFrac.lineTotal, 30);

  // 0-item upsert refuses to wipe existing chain data
  const db = initDb(":memory:");
  upsertChainPrices(db, { chain: "shufersal", storeId: "413", fileName: "a.gz", items: [{ barcode: "7290000000001", name: "חלב", price: 6 }] });
  assert.throws(() => upsertChainPrices(db, { chain: "shufersal", storeId: "413", fileName: "b.gz", items: [] }), /Refusing to overwrite/);
  assert.equal(searchProducts(db, "חלב").length, 1);

  // Shrinkflation protection: 125g @ ₪4.50 (₪3.60/100g) must NOT beat 250g @ ₪6.00 (₪2.40/100g)
  upsertChainPrices(db, {
    chain: "rami_levy",
    storeId: "1",
    fileName: "r.gz",
    items: [
      { barcode: "7290000011111", name: "קוטג תנובה 5% 250 גרם", price: 6.0, quantity: 250, unitQty: "גרם" },
      { barcode: "7290000022222", name: "קוטג טרה 5% 125 גרם", price: 4.5, quantity: 125, unitQty: "גרם" },
    ],
  });
  const cmp = compareBasket(db, [{ query: "קוטג 5%", quantity: 1 }], { mode: "cheapest_alternative" });
  assert.equal(cmp.items[0].perChain.rami_levy.barcode, "7290000011111");
});

test("parseVictorySearchHtml extracts live Victory products, stock, and sales", async () => {
  const { parseVictorySearchHtml } = await import("../src/victory.js");
  const sample = `self.__next_f.push([1,"{\\"id\\":\\"9345\\",\\"name\\":\\"חלב הארץ יוגורט\\",\\"image\\":{\\"640\\":\\"x\\"},\\"price\\":7.2,\\"weightText\\":\\"150 גרם\\",\\"sales\\":[{\\"name\\":\\"2 ב-₪10\\",\\"description\\":\\"מבצע\\",\\"expiresAt\\":\\"02/01/2027\\"}],\\"containsAlcohol\\":false,\\"sku\\":\\"7290012645297\\",\\"brand\\":\\"חלב הארץ\\",\\"pricePerUnit\\":\\"₪4.8 ל100 גרם\\",\\"inStock\\":true}"])`;
  const items = parseVictorySearchHtml(sample, 5);
  assert.equal(items.length, 1);
  assert.equal(items[0].barcode, "7290012645297");
  assert.equal(items[0].price, 7.2);
  assert.equal(items[0].inStock, true);
  assert.equal(items[0].sales[0].name, "2 ב-₪10");
});

test("OAuth 2.1 PKCE enforcement, multi-chunk Hebrew UTF-8 body, and malformed Basic auth guard", async () => {
  process.env.PUBLIC_URL = "https://grocery.example.com";
  const oauth = await import("../src/oauth.js");
  const crypto = await import("node:crypto");
  const { EventEmitter } = await import("node:events");

  const runReq = async (method, urlPath, { headers = {}, chunks = [] } = {}) => {
    const req = Object.assign(new EventEmitter(), { method, url: urlPath, headers });
    const res = {
      status: 0,
      headers: {},
      body: "",
      writeHead(s, h = {}) { this.status = s; this.headers = h; },
      end(b = "") { this.body = b ?? ""; },
    };
    const p = oauth.handleOAuthRequest(req, res, new URL(urlPath, "http://x"));
    queueMicrotask(() => {
      for (const ch of chunks) req.emit("data", ch);
      req.emit("end");
    });
    await p;
    return res;
  };

  // 1. Dynamic Client Registration with multi-chunk Hebrew client_name split mid-UTF-8-char
  const regPayload = Buffer.from(JSON.stringify({ client_name: "אפליקציית קניות", redirect_uris: ["https://client.example.com/cb"] }), "utf8");
  const splitIdx = regPayload.indexOf(0xd7) + 1; // right inside first 2-byte Hebrew character!
  const regRes = await runReq("POST", "/register", {
    headers: { "content-type": "application/json" },
    chunks: [regPayload.subarray(0, splitIdx), regPayload.subarray(splitIdx)],
  });
  assert.equal(regRes.status, 201);
  const client = JSON.parse(regRes.body);
  assert.equal(client.client_name, "אפליקציית קניות"); // zero UTF-8 corruption!

  // 2. Public client without PKCE code_challenge is rejected
  const noPkce = await runReq(
    "GET",
    `/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://client.example.com/cb")}`,
  );
  assert.equal(noPkce.status, 400);
  assert.match(noPkce.body, /PKCE/);

  // 3. Valid S256 PKCE flow -> /authorize -> /authorize/complete -> /token
  const verifier = "v_" + crypto.randomBytes(24).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const authRes = await runReq(
    "GET",
    `/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://client.example.com/cb")}&code_challenge=${challenge}&code_challenge_method=S256&state=xyz`,
  );
  assert.equal(authRes.status, 200);
  const flowId = authRes.body.match(/name="flow_id" value="([^"]+)"/)?.[1];
  assert.ok(flowId);

  const compRes = await runReq("POST", "/authorize/complete", {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    chunks: [Buffer.from(`flow_id=${encodeURIComponent(flowId)}&mode=guest`)],
  });
  assert.equal(compRes.status, 302);
  const code = new URL(compRes.headers.Location).searchParams.get("code");
  assert.ok(code);

  // 4. Malformed Basic auth returns 401 (never 500)
  const badBasic = await runReq("POST", "/token", {
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: "Basic " + Buffer.from("%E0%A4%A:secret").toString("base64"),
    },
    chunks: [Buffer.from("grant_type=authorization_code")],
  });
  assert.equal(badBasic.status, 401);

  // 5. Valid verifier exchanges for access_token
  const tokRes = await runReq("POST", "/token", {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    chunks: [Buffer.from(`grant_type=authorization_code&code=${code}&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://client.example.com/cb")}&code_verifier=${verifier}`)],
  });
  assert.equal(tokRes.status, 200);
  const tok = JSON.parse(tokRes.body);
  assert.ok(tok.access_token);
  assert.ok(oauth.lookupAccessToken(tok.access_token, { headers: {} }));
});

test("Pass-2 minPurchaseAmt promos, splitBasketTip delivery-only guard, and Rami Levy JWT validation", async () => {
  const { verifyRamiLevyCredentials } = await import("../src/ramilevy.js");

  // Rami Levy JWT with payload.id (valid vs expired vs malformed)
  const makeJwt = (payload) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
  const okJwt = await verifyRamiLevyCredentials({ apiKey: makeJwt({ id: 12345, exp: Math.floor(Date.now() / 1000) + 3600 }) });
  assert.equal(okJwt.id, 12345);
  await assert.rejects(() => verifyRamiLevyCredentials({ apiKey: makeJwt({ id: 12345, exp: 1000 }) }), /expired/);
  await assert.rejects(() => verifyRamiLevyCredentials({ apiKey: "not-a-jwt" }), /JWT/);

  // Pass-2 minPurchaseAmt unlocks only when basket subtotal >= 100
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "shufersal",
    storeId: "413",
    fileName: "s.gz",
    items: [
      { barcode: "7290000001001", name: "שמן זית 750 מל", price: 45 },
      { barcode: "7290000001002", name: "קפה שחור 500 גרם", price: 60 },
      { barcode: "7290000001003", name: "פסטה 500 גרם", price: 8 },
    ],
  });
  upsertChainPromos(db, {
    chain: "shufersal",
    promos: [
      { promoId: "p100", barcode: "7290000001001", description: "מעל 100 שח ב-25 שח", minQty: 1, discountedPrice: 25, minPurchaseAmt: 100 },
    ],
  });
  const smallBasket = compareBasket(db, [{ query: "שמן זית", quantity: 1 }]);
  assert.equal(smallBasket.chains[0].total, 45); // subtotal 45 < 100 -> promo locked
  const bigBasket = compareBasket(db, [{ query: "שמן זית", quantity: 1 }, { query: "קפה שחור", quantity: 1 }]);
  assert.equal(bigBasket.chains[0].total, 85); // subtotal 105 >= 100 -> oil drops 45 -> 25 (25 + 60 = 85)

  // splitBasketTip never includes in-store-only osher_ad even when deliveryOnly is false
  upsertChainPrices(db, {
    chain: "osher_ad",
    storeId: "1",
    fileName: "o.gz",
    items: [
      { barcode: "7290000001001", name: "שמן זית 750 מל", price: 10 },
      { barcode: "7290000001002", name: "קפה שחור 500 גרם", price: 10 },
      { barcode: "7290000001003", name: "פסטה 500 גרם", price: 2 },
    ],
  });
  const mixed = compareBasket(db, [
    { query: "שמן זית", quantity: 1 },
    { query: "קפה שחור", quantity: 1 },
    { query: "פסטה", quantity: 1 },
  ]);
  assert.ok(!mixed.splitBasketTip || !mixed.splitBasketTip.chains.includes("osher_ad"));
});

test("store sync: StoreId extraction, StoresFull online/Eilat filtering, and channel separation", async () => {
  const { extractStoreIdFromFileName, extractStoreIdFromXml, parseStoresCatalog, parseStoresXml, pickStoreFile } = await import("../src/feeds.js");

  assert.equal(extractStoreIdFromFileName("PriceFull7290661400001-001-098-20261213-042406.gz"), "098");
  assert.equal(extractStoreIdFromFileName("PriceFull7290058140886-001-014-202612130400.gz"), "014");
  assert.equal(extractStoreIdFromFileName("PriceFull7290055700007-002-416-20261213-050000.gz"), "416");
  assert.equal(extractStoreIdFromFileName("PriceFull7290027600007-413-202612130400.gz"), "413");
  assert.equal(extractStoreIdFromXml("<Root><SubChainId>1</SubChainId><StoreId>331</StoreId></Root>"), "331");

  const storesXml = `
    <Root><Stores>
      <Store><StoreId>004</StoreId><StoreName>מרכז</StoreName><City>רמת גן</City><StoreType>1</StoreType></Store>
      <Store><StoreId>039</StoreId><StoreName>מרלוג אינטרנט</StoreName><City>מרכז</City><StoreType>2</StoreType></Store>
      <Store><StoreId>098</StoreId><StoreName>אילת</StoreName><City>אילת</City><StoreType>1</StoreType></Store>
    </Stores></Root>`;
  const cat = parseStoresCatalog(storesXml);
  assert.deepEqual(cat.onlineStores, ["039"]);
  assert.ok(parseStoresXml(storesXml).has("098"));
  assert.ok(!cat.eilatStores.has("004"));

  // Carrefour online store 471 preferred over physical store 416
  const cfPick = pickStoreFile(
    ["PriceFull7290055700007-001-416-20261214-020012.gz", "PriceFull7290055700007-001-471-20261214-020012.gz"],
    ["471", "472", "473"],
    { chain: "carrefour", onlineStoreIds: ["471", "472", "473"], withMeta: true },
  );
  assert.equal(cfPick.item, "PriceFull7290055700007-001-471-20261214-020012.gz");
  assert.equal(cfPick.isOnlineFeed, true);

  // Never picks Eilat store 098 even when SubChainId is 001; prefers online store 039 when available
  assert.equal(
    pickStoreFile(
      ["PriceFull7290661400001-001-004-20261213-042406.gz", "PriceFull7290661400001-001-098-20261213-042406.gz"],
      "001",
      { chain: "machsanei_hashuk", eilatStores: cat.eilatStores },
    ),
    "PriceFull7290661400001-001-004-20261213-042406.gz",
  );
  const onlinePick = pickStoreFile(
    ["PriceFull7290058140886-001-001-20261214-001018.gz", "PriceFull7290058140886-001-039-20261214-001018.gz"],
    ["039", "001"],
    { chain: "rami_levy", eilatStores: cat.eilatStores, onlineStoreIds: cat.onlineStores, withMeta: true },
  );
  assert.equal(onlinePick.item, "PriceFull7290058140886-001-039-20261214-001018.gz");
  assert.equal(onlinePick.isOnlineFeed, true);

  // Channel separation: channel="online" excludes in_store_fallback unless allowInStoreFallback=true
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "shufersal", storeId: "413", storeName: "שופרסל אונליין", channel: "online", priceSource: "online_xml", fileName: "sh.gz",
    items: [{ barcode: "7290004131074", name: "חלב תנובה 3% 1 ליטר", price: 7.35, unitQty: "ליטר", quantity: 1 }],
  });
  upsertChainPrices(db, {
    chain: "freshmarket", storeId: "001", storeName: "סניף 001", channel: "in_store", priceSource: "in_store_fallback", fileName: "fm.gz",
    items: [{ barcode: "7290004131074", name: "חלב תנובה 3% 1 ליטר", price: 7.1, unitQty: "ליטר", quantity: 1 }],
  });
  assert.deepEqual(
    compareBasket(db, [{ query: "7290004131074", quantity: 1 }], { deliveryOnly: true, channel: "online" }).chains.map((c) => c.chain),
    ["shufersal"],
  );
  const withFallback = compareBasket(db, [{ query: "7290004131074", quantity: 1 }], {
    deliveryOnly: true, channel: "online", allowInStoreFallback: true,
  });
  const fmRow = withFallback.chains.find((c) => c.chain === "freshmarket");
  assert.equal(fmRow.isOnlineFeed, false);
  assert.equal(fmRow.priceSource, "in_store_fallback");
});

test("promos: IST expiry, restricted/branch-local filtering, MinimumOrderAmount, discountedPrice, and single-unit guard", async () => {
  const { isPromoExpired, isRestrictedPromo } = await import("../src/db.js");

  // 2026-12-13T23:57:00Z == 2026-12-14 01:57 IST -> 2026-12-13T23:59:00 is expired
  const nowUtc = new Date("2026-12-13T23:57:00Z");
  assert.equal(isPromoExpired("2026-12-13T23:59:00.000", nowUtc), true);
  assert.equal(isPromoExpired("2026-12-14T23:59:00.000", nowUtc), false);

  const xml = `
    <Root><Promotions>
      <Promotion><PromotionID>exp</PromotionID><PromotionDescription>שניצל ב 32.9</PromotionDescription><PromotionEndDateTime>2026-12-13T23:59:00.000</PromotionEndDateTime><PromotionItems><Item><ItemCode>1111111</ItemCode><DiscountedPrice>32.9</DiscountedPrice></Item></PromotionItems></Promotion>
      <Promotion><PromotionID>m1</PromotionID><PromotionDescription>שמן ב-10 מעל 299</PromotionDescription><PromotionEndDateTime>2026-12-20T23:59:00.000</PromotionEndDateTime><MinimumOrderAmount>299</MinimumOrderAmount><PromotionItems><Item><ItemCode>2222222</ItemCode><DiscountedPrice>10</DiscountedPrice></Item></PromotionItems></Promotion>
      <Promotion><PromotionID>m2</PromotionID><PromotionDescription>לילי ב-25 מעל 500ש</PromotionDescription><PromotionEndDateTime>2026-12-20T23:59:00.000</PromotionEndDateTime><PromotionItems><Item><ItemCode>3333333</ItemCode><DiscountedPrice>25</DiscountedPrice></Item></PromotionItems></Promotion>
    </Promotions></Root>`;
  const parsed = parsePromoXml(xml, nowUtc);
  assert.deepEqual(parsed.map((p) => p.minPurchaseAmt), [299, 500]);

  for (const desc of [
    "****שטראוס 15% הנחה עובדים",
    "קופון במבה מארז ב1שח-הטבת ביטוח רמילוי",
    "קורנפלקס אלופים 850גר ב7.90-מצטרפים",
    "פיצוי לקוח במתנה",
    "קופון מנוהל חדש 50 מעל 249",
    "מוג 3 ראשלצ",
    "מעל 99 בת ים",
    "פסטה ברילה 500 גרם ב6.90 תלפיות",
    "קטשופ 700 גרם היינץ ב8.90 מו2 נקודתי",
  ]) {
    assert.equal(isRestrictedPromo({ description: desc, discountedPrice: 5, minQty: 1 }), true, desc);
    assert.equal(
      computeBestLineTotal(20, 1, [{ description: desc, minQty: 1, discountedPrice: 5, clubOnly: true }], { includeClub: true, includeCoupons: true, now: nowUtc }).lineTotal,
      20,
    );
  }

  // Discount-amount stored in DiscountedPrice (5.90 off 13.80 -> 7.90)
  const hotdog = computeBestLineTotal(13.8, 1, [{ description: "נקניקיות טירת צבי ב-7.90", minQty: 1, discountedPrice: 5.9, rewardType: 1 }], { now: nowUtc });
  assert.equal(hotdog.lineTotal, 7.9);
  assert.equal(hotdog.appliedPromo.discountedPrice, 7.9);

  // Wolt single-unit leading-price promo applies at qty=1 (NOT a 2-unit stockUpTip)
  const woltSingle = computeBestLineTotal(12.9, 1, [{ description: "10.00 יטבתה משקה חלב בטעם בננה בקבוק - 1 ליטר", minQty: 2, discountedPrice: 10 }]);
  assert.equal(woltSingle.lineTotal, 10);
  assert.equal(woltSingle.appliedPromo.minQty, 1);
  assert.equal(woltSingle.stockUpTip, undefined);
});

test("search & matching: Hebrew normalization, guardrails, unified size/multipack lock, dummy SKUs, and relaxed fallback", async () => {
  const { cleanQueryForTextSearch, isDummyPromoSku } = await import("../src/db.js");
  assert.equal(cleanQueryForTextSearch("שמן קנולה הולנד 1 ליטר רמילוי"), "שמן קנולה הולנד 1 l");
  assert.equal(isDummyPromoSku({ barcode: "9910874", name: 'מוצרלה נעם ב 21.90 ש"ח', price: 0.1 }), true);

  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "rami_levy", storeId: "331", fileName: "rl.gz",
    items: [
      { barcode: "9910874", name: 'מוצרלה נעם ב 21.90 ש"ח', price: 0.1 }, // dropped dummy SKU
      { barcode: "7290003029372", name: "משקה בננה 1 ליטר", price: 10.9, unitQty: "ליטר", quantity: 1 },
      { barcode: "3213559", name: "בננה מיובשת 1 קג", price: 99, unitQty: 'ק"ג', quantity: 1 },
      { barcode: "101", name: "בננות", price: 6.9, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290000056845", name: "חלב תנובה 3% 1.5 ליטר קרטון", price: 11.02, unitQty: "ליטר", quantity: 1.5 },
      { barcode: "7290000042503", name: "חלב עמיד3% 1 ליטר קרטון", price: 8.9, unitQty: "ליטר", quantity: 1 },
      { barcode: "7290000042435", name: "חלב תנובה 1% 1 ליטר קרטון", price: 6.9, unitQty: "ליטר", quantity: 1 },
      { barcode: "7290000042015", name: "חלב תנובה 3% בשקית", price: 6.2, unitQty: "יח", quantity: 1 },
      { barcode: "7290004131074", name: "חלב תנובה 3% 1 ליטר קרטון", price: 7.35, unitQty: "ליטר", quantity: 1 },
      { barcode: "7290120871229", name: "תות שדה קפוא 500 גרם", price: 19.9, unitQty: "גרם", quantity: 500 },
      { barcode: "7290000044712", name: "פרילי תות שדה 500 גרם", price: 7.9, unitQty: "גרם", quantity: 500 },
      { barcode: "7290013220899", name: "תות שדה 500 גרם", price: 24.9, unitQty: "גרם", quantity: 500 },
      { barcode: "7290016087499", name: "עגב' חתוך דק 400", price: 5.9, unitQty: "גרם", quantity: 400 },
      { barcode: "102", name: "עגבניות", price: 7.9, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "8720964893372", name: "מסיכת פנים אבוקדו", price: 9.9 },
      { barcode: "7290000048307", name: "קוטג תנובה עם זיתים ירוקים 250 גרם", price: 6.9, unitQty: "גרם", quantity: 250 },
      { barcode: "7290110320850", name: "גבינה צהובה עמק 28% מגורדת 200 גרם", price: 16.9, unitQty: "גרם", quantity: 200 },
      { barcode: "7290110323301", name: "גבינה צהובה טל העמק 32% 200 גרם", price: 15.9, unitQty: "גרם", quantity: 200 },
      { barcode: "7290000057118", name: "גבינה צהובה עמק 28% 400 גרם", price: 27.9, unitQty: "גרם", quantity: 400 },
      { barcode: "7290004122270", name: "גבינה צהובה עמק 28% פרוסה 200 גרם", price: 17.5, unitQty: "גרם", quantity: 200 },
      { barcode: "7290002129486", name: "פיצה איטלקית דקה עם זיתים מעדנות 350 גרם", price: 15.9, unitQty: "גרם", quantity: 350 },
      { barcode: "7290000554754", name: "כדורי בייבי מוצרלה במשקל", price: 106, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "753182231761", name: "משקה אנרגיה מוגז דל קלוריות BLU 250 מל", price: 3.9, unitQty: "מל", quantity: 250 },
      { barcode: "7290110115234", name: "קוקה קולה זירו נטול קפאין 1.5 ליטר", price: 8.5, unitQty: "גרם", quantity: 1500 },
      { barcode: "7290110115418", name: "קוקה קולה זירו 6*1.5 ליטר", price: 42.9, unitQty: "ליטר", quantity: 9 },
      { barcode: "7290019398288", name: "בירה סטלה ארטואה 330 מל", price: 5.9, unitQty: "גרם", quantity: 330 },
      { barcode: "7290019398233", name: "סטלה ארטואה 6*330 מל", price: 36, unitQty: "מל", quantity: 1980 },
      { barcode: "7290118428350", name: "במבה מנצ ברביקיו", price: 5.9, unitQty: "יח", quantity: 1 },
      { barcode: "7290105693341", name: "במבה אסם 10*25 גרם", price: 12.9, unitQty: "גרם", quantity: 250 },
      { barcode: "7290111341984", name: "נייר טואלט לח מולט 48", price: 9.9, unitQty: "יח", quantity: 48 },
      { barcode: "72941041", name: "מיני מילקי שוקולד 130 גרם", price: 1.9, unitQty: "גרם", quantity: 130 },
      { barcode: "7290104726712", name: "שמיניה מילקי שוקולד", price: 19.9, unitQty: "יח", quantity: 1.06 },
      { barcode: "8052440756315", name: "שמן קנולה אורגני 1 ליטר", price: 39.9, unitQty: "ליטר", quantity: 1 },
      { barcode: "7290019587538", name: "שמן קנולה 1 ליטר", price: 9.9, unitQty: "ליטר", quantity: 1 },
      { barcode: "7290001258552", name: "לבנה בקר 250 גר", price: 12.9, unitQty: "גרם", quantity: 250 },
      { barcode: "8005110170300", name: "שלישיית עגבניות מרוסקות MUTTI", price: 12.4, unitQty: "גרם", quantity: 1200 },
      { barcode: "7290105439505", name: "לקם בטעם מיונז לייט", manufacturer: "מאסטר שף", price: 13.9, unitQty: "גרם", quantity: 521 },
      { barcode: "7290116537955", name: "כריות בטעם שוקולד פאדג'", manufacturer: "תלמה", price: 19.9, unitQty: "גרם", quantity: 348 },
      { barcode: "80974215", name: "מסטיק ללא סוכר בטעם תות", manufacturer: "מנטוס", price: 11.9, unitQty: "גרם", quantity: 90 },
      { barcode: "7290002345275", name: "סלמון מעושן", price: 24.9, unitQty: "גרם", quantity: 100 },
      { barcode: "742259241932", name: "ביצים 18 יח גדול", price: 21.81 },
    ],
  });

  // Positive matches
  const expectTop = (q, bc) => assert.equal(searchProducts(db, q)[0]?.barcode, bc, `query: ${q}`);
  expectTop("בננה", "101");
  expectTop('חלב תנובה 3% שומן 1 ל\' קרטון בד"צ', "7290004131074");
  expectTop("תות שדה 500 גרם", "7290013220899");
  expectTop("עגבניה", "102");
  expectTop("גבינה צהובה עמק 28% שומן 200 גרם", "7290004122270");
  expectTop("קוקה קולה זירו משקה קולה מוגז דל קלוריות 6 * 1.5 ליטר", "7290110115418");
  expectTop('סטלה ארטואה בקבוק 6*330 מ"ל', "7290019398233");
  expectTop("במבה חטיף בוטנים אסם 10*25 גרם", "7290105693341");
  expectTop("מארז מילקי שוקולד שמינייה", "7290104726712");
  expectTop("שמן קנולה הולנד 1 ליטר רמילוי", "7290019587538");
  expectTop("לבנה בקר 250 גרם", "7290001258552");
  expectTop("פולפה מוטי שלישייה", "8005110170300");
  expectTop("מאסטר שף מיונז לייט 521", "7290105439505");
  expectTop("כריות שוקולד פאדג תלמה 348", "7290116537955");
  expectTop("מסטיק מנטוס ביג תות 90", "80974215");
  expectTop("סלמון מעושן 100 גרם", "7290002345275");
  expectTop("ביצים L 18", "742259241932");

  // Hard rejections (dummy SKU, face mask, cottage-for-olives, pizza-for-bites, weighted mozzarella, wet wipes)
  for (const q of ["9910874", "אבוקדו", "טבעות זיתים ירוקים 275 גר יכין", "חטיפי פיצה בתוספת זיתים בשקית 650 גרם מעדנות", "כדורי בייבי מוצרלה יעקבס 150 גרם", "נייר טואלט מולט 48"]) {
    assert.equal(searchProducts(db, q).length, 0, `expected empty for: ${q}`);
  }
  assert.ok(searchProducts(db, "שמן קנולה 1 ליטר").every((x) => x.barcode !== "8052440756315"));

  // Unified weight/volume & multipack lock in cheapest_alternative
  const altCmp = compareBasket(
    db,
    [
      { query: "7290110115418", name: "קוקה קולה זירו 6*1.5 ליטר", quantity: 1 },
      { query: "7290104726712", name: "מארז מילקי שוקולד שמינייה", quantity: 1 },
      { query: "7290019398233", name: "סטלה ארטואה 6*330 מל", quantity: 2 },
      { query: "7290105693341", name: "במבה אסם 10*25 גרם", quantity: 1 },
      { query: "7290004131074", name: "חלב תנובה 3% 1 ליטר קרטון", quantity: 1 },
    ],
    { mode: "cheapest_alternative" },
  );
  assert.deepEqual(
    altCmp.items.map((r) => r.perChain.rami_levy.barcode),
    ["7290110115418", "7290104726712", "7290019398233", "7290105693341", "7290004131074"],
  );
});

test("unit pricing & cheapest_alternative: normalizeUnit outliers and mixed-unit selection", async () => {
  const { normalizeUnit } = await import("../src/db.js");

  assert.equal(normalizeUnit({ name: "גבינה 250 גרם", price: 10, quantity: 250, unit_qty: "קילוגרם" }).baseSize, 250);
  const eggs = normalizeUnit({ name: "ביצים L 18 יח", price: 21.81, quantity: 18, unit_qty: "קילוגרם" });
  assert.equal(eggs.baseKind, "unit");
  assert.equal(eggs.baseSize, 18);
  const stella = normalizeUnit({ name: 'בירה סטלה 6X330 מ"ל', price: 33.8, quantity: 330, unit_qty: "מל" });
  assert.equal(stella.baseSize, 1980);
  assert.equal(stella.unitPrice, 1.71);
  const tp = normalizeUnit({ name: "נייר טואלט מולט 48", price: 39.9, quantity: 48, unit_qty: "גרם", unit_price: 0.05 });
  assert.equal(tp.baseKind, "count");
  assert.equal(tp.unitMeasure, "גליל");
  assert.equal(tp.unitPrice, 0.83);
  assert.equal(normalizeUnit({ name: "טל העמק 200 גרם", price: 15.9, quantity: 200, unit_qty: "מל" }).unitMeasure, "100 גרם");
  assert.equal(normalizeUnit({ name: "מחית פירות 452 גרם", price: 17.9, quantity: 113, unit_qty: "גרם" }).baseSize, 452);
  assert.equal(normalizeUnit({ name: "יוגורט דנונה", price: 4.5, quantity: 1, unit_qty: "מל" }).unitMeasure, "יחידה");
  const fm = normalizeUnit({ name: "שמן קנולה 1 ליטר", price: 9.9, quantity: 0, unit_qty: "לא ידוע", unit_measure: "לא ידוע", unit_price: 0.01 });
  assert.equal(fm.unitPrice, 0.99);
  assert.equal(fm.unitMeasure, '100 מ"ל');

  // Mixed-unit cheapest_alternative picks truly cheapest even when one item lacks unitQty
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "rami_levy", storeId: "331", fileName: "rl.gz",
    items: [
      { barcode: "7290000001", name: "שמן קנולה עץ הזית 1 ליטר", price: 14.9, quantity: 1, unitQty: "ליטר" },
      { barcode: "7290119672318", name: "שמן קנולה", price: 8.9, quantity: 0, unitQty: "" },
    ],
  });
  const cmp = compareBasket(db, [{ query: "שמן קנולה", quantity: 1 }], { mode: "cheapest_alternative" });
  assert.equal(cmp.items[0].perChain.rami_levy.barcode, "7290119672318");
  assert.equal(cmp.items[0].perChain.rami_levy.lineTotal, 8.9);
  // When a size is asked for, a pack that may or may not be that size is not picked over one that is.
  const sized = compareBasket(db, [{ query: "שמן קנולה 1 ליטר", quantity: 1 }], { mode: "cheapest_alternative" });
  assert.equal(sized.items[0].perChain.rami_levy.barcode, "7290000001");
});

test("cart & basket comparison: Rami Levy cart cleanup/barcodes, live cart propagation, commonItemsLandedTotal, and compact mode", async () => {
  const { formatRamiLevyCart, resolveRamiLevyBarcodes, resolveRamiLevyCustomerStore, resolveRamiLevyIsClub } = await import("../src/ramilevy.js");

  assert.equal(resolveRamiLevyCustomerStore({ deliveryTimesCustomer: { store_id: 279 } }), "279");
  assert.equal(resolveRamiLevyCustomerStore({ user: { store_id: 331, is_club: 1 } }), "331");
  assert.equal(resolveRamiLevyIsClub({ user: { is_club: 1 } }), 1);
  assert.equal(resolveRamiLevyIsClub({}), 0);

  const formatted = formatRamiLevyCart({
    price: 651.1, discount: 12.5, quantity: 36,
    items: [
      { id: 101, barcode: "7290000041445", name: "קוטג 5%", quantity: 2, price: 6.9, finalPrice: 13.799999999999999 },
      { id: 164854, name: "מחיר משלוח", quantity: 1, price: 35.9, finalPrice: 35.9 },
    ],
  });
  assert.equal(formatted.items.length, 1);
  assert.equal(formatted.items[0].finalPrice, 13.8);
  assert.equal(formatted.quantity, 35);
  assert.equal(formatted.subtotal, 651.1);
  assert.equal(formatted.deliveryFee, 35.9);
  assert.equal(formatted.totalWithDelivery, 687);

  const unresolved = [{ id: 386569, name: "קוקה קולה זירו", quantity: 1 }];
  await resolveRamiLevyBarcodes(unresolved, "331", {
    lookup: async () => ({ items: [{ id: 386569, barcode: "7290110115418", name: "קוקה קולה זירו" }] }),
  });
  assert.equal(unresolved[0].barcode, "7290110115418");

  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "rami_levy", storeId: "001", channel: "online", priceSource: "online_xml", fileName: "rl.gz",
    items: [
      { barcode: "7290019398233", name: "סטלה ארטואה 6*330 מל", price: 25, unitQty: "מל", quantity: 1980 },
      { barcode: "7290004131074", name: "חלב תנובה 3% 1 ליטר קרטון", price: 7.2, unitQty: "ליטר", quantity: 1 },
    ],
  });
  upsertChainPrices(db, {
    chain: "shufersal", storeId: "413", channel: "online", priceSource: "online_xml", fileName: "sh.gz",
    items: [
      { barcode: "7290019398233", name: "סטלה ארטואה 6*330 מל", price: 36, unitQty: "מל", quantity: 1980 },
      { barcode: "7290004131074", name: "חלב תנובה 3% 1 ליטר קרטון", price: 7.35, unitQty: "ליטר", quantity: 1 },
      { barcode: "7290009999999", name: "חלב תנובה 3% 1 ליטר קרטון טרה", price: 7.5, unitQty: "ליטר", quantity: 1 },
    ],
  });

  // exact mode propagates live per-item prices into lineTotal, commonItemsTotal, storeId, storeName; compact omits alternatives
  const exactCmp = compareBasket(
    db,
    [
      { query: "7290019398233", name: "סטלה ארטואה 6*330 מל", quantity: 2 },
      { query: "7290004131074", name: "חלב תנובה 3% 1 ליטר קרטון", quantity: 1 },
    ],
    {
      mode: "exact", deliveryOnly: true, channel: "online", compact: true,
      sourceCart: {
        chain: "rami_levy", storeId: "331", storeName: "רמי לוי אונליין", subtotal: 78.75, deliveryFee: 35.9,
        items: [
          { barcode: "7290019398233", name: "סטלה ארטואה 6*330 מל", quantity: 2, price: 35.7, finalPrice: 71.4 },
          { barcode: "7290004131074", name: "חלב תנובה 3% 1 ליטר קרטון", quantity: 1, price: 7.35, finalPrice: 7.35 },
        ],
      },
    },
  );
  assert.equal(exactCmp.items[0].perChain.rami_levy.lineTotal, 71.4);
  assert.equal(exactCmp.items[0].perChain.rami_levy.feedLineTotal, 50);
  assert.equal(exactCmp.items[1].perChain.shufersal.alternatives, undefined);
  const rlExact = exactCmp.chains.find((c) => c.chain === "rami_levy");
  assert.equal(rlExact.storeId, "331");
  assert.equal(rlExact.storeName, "רמי לוי אונליין");
  assert.equal(rlExact.commonItemsTotal, 78.75);
  assert.equal(rlExact.commonItemsLandedTotal, 114.65);
  assert.equal(exactCmp.cheapestCommonChain, "rami_levy"); // 78.75 + 35.9 = 114.65 < Shufersal 79.35 + 35.9 = 115.25

  // cheapest_alternative keeps swapped total consistent with feedTotal while exposing sourceLiveTotal
  const altCmp = compareBasket(
    db,
    [{ query: "7290019398233", name: "סטלה ארטואה 6*330 מל", quantity: 2 }],
    {
      mode: "cheapest_alternative", deliveryOnly: true, channel: "online",
      sourceCart: { chain: "rami_levy", storeId: "331", storeName: "רמי לוי אונליין", subtotal: 71.4, deliveryFee: 35.9 },
    },
  );
  const rlAlt = altCmp.chains.find((c) => c.chain === "rami_levy");
  assert.equal(rlAlt.sourceLiveTotal, 71.4);
  assert.equal(rlAlt.total, rlAlt.feedTotal);
});

test("stock & availability: XML unverified defaults, Rami Levy storeId/stock extraction, cart diffing, and verifyCandidatesStock", async () => {
  const { verifyCandidatesStock } = await import("../src/db.js");
  const { resolveRamiLevyStore, extractRamiLevyStock, diffCartMutation } = await import("../src/ramilevy.js");

  // 1. Rami Levy storeId precedence: param > account > env > default_331
  const prevEnv = process.env.RAMI_LEVY_STORE_ID;
  try {
    delete process.env.RAMI_LEVY_STORE_ID;
    assert.deepEqual(resolveRamiLevyStore({ paramStore: "279", customer: { store_id: 331 } }), { storeId: "279", storeSource: "param" });
    assert.deepEqual(resolveRamiLevyStore({ customer: { deliveryTimesCustomer: { store_id: 279 } } }), { storeId: "279", storeSource: "account" });
    assert.deepEqual(resolveRamiLevyStore({}), { storeId: "331", storeSource: "default_331" });
    process.env.RAMI_LEVY_STORE_ID = "290";
    assert.deepEqual(resolveRamiLevyStore({}), { storeId: "290", storeSource: "env" });
  } finally {
    if (prevEnv === undefined) delete process.env.RAMI_LEVY_STORE_ID;
    else process.env.RAMI_LEVY_STORE_ID = prevEnv;
  }

  // 2. Rami Levy raw availability extraction
  assert.equal(extractRamiLevyStock({ available_in: [279, 331], prop: { status: 2 } }, "331").inStock, true);
  assert.equal(extractRamiLevyStock({ available_in: [279], prop: { status: 2 } }, "331").inStock, false);
  assert.equal(extractRamiLevyStock({ available_in: [331], prop: { status: 0 } }, "331").inStock, false);
  assert.equal(extractRamiLevyStock({}, "331").inStock, "unknown");

  // 3. Cart mutation request-vs-response diff detects dropped OOS items & partial quantities
  const diff = diffCartMutation(
    [
      { id: 101, name: "תות שדה", quantity: 2 },
      { id: 102, name: "חלב", quantity: 3 },
      { id: 103, name: "לחם", quantity: 1 },
    ],
    [{ id: 102, quantity: 1 }],
    [
      { id: 102, name: "חלב", quantity: 2 }, // expected 4, got 2 -> partialQty
      { id: 103, name: "לחם", quantity: 1 }, // exact
    ],
    { unavailable: [{ id: 104, name: "אבוקדו" }] },
  );
  assert.equal(diff.outOfStock.length, 2); // 101 dropped + 104 unavailable
  assert.equal(diff.outOfStock[0].id, 101);
  assert.equal(diff.outOfStock[0].inStock, false);
  assert.equal(diff.outOfStock[0].stockSource, "cart_check");
  assert.equal(diff.partialQty.length, 1);
  assert.equal(diff.partialQty[0].id, 102);
  assert.equal(diff.partialQty[0].requestedQty, 4);
  assert.equal(diff.partialQty[0].actualQty, 2);

  // 4. XML-backed search/compare emits inStock: "unknown", stockSource: "xml_unverified"
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "shufersal", storeId: "413", fileName: "sh.gz",
    items: [
      { barcode: "7290001", name: "קוטג תנובה 5% 250 גרם", price: 6.5, quantity: 250, unitQty: "גרם" },
      { barcode: "7290002", name: "קוטג טרה 5% 250 גרם", price: 5.5, quantity: 250, unitQty: "גרם" },
      { barcode: "7290003", name: "קוטג שופרסל 5% 250 גרם", price: 5.1, quantity: 250, unitQty: "גרם" },
    ],
  });
  const s = searchProducts(db, "קוטג תנובה 5%");
  assert.equal(s[0].prices.shufersal.inStock, "unknown");
  assert.equal(s[0].prices.shufersal.stockSource, "xml_unverified");

  // 5. verifyCandidatesStock filters out OOS swaps and keeps verified in-stock swaps
  const alts = findCheaperAlternatives(db, "קוטג תנובה 5%");
  const { verified, filteredOutOfStock } = await verifyCandidatesStock(alts.alternatives, {
    maxCheck: 3,
    concurrency: 3,
    verifier: async (c) =>
      c.barcode === "7290003"
        ? { inStock: false, stockSource: "live_api", rawStockStatus: "outOfStock" }
        : { inStock: true, stockSource: "live_api", rawStockStatus: "inStock" },
  });
  assert.equal(filteredOutOfStock.length, 1);
  assert.equal(filteredOutOfStock[0].barcode, "7290003");
  assert.equal(verified.length, 1);
  assert.equal(verified[0].barcode, "7290002");
  assert.equal(verified[0].inStock, true);
  assert.equal(verified[0].stockSource, "live_api");
});


test("P0 #1-#5: short PLU guard, swap/betterUnitValue, exactBarcodeMatch in cheapest_alternative, search hydration, and bestCoverageChain vs cheapestChain", () => {
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "shufersal",
    storeId: "413",
    fileName: "sh.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290014455320", name: "כדורי מוצרלה טרי בשק 100 גרם", price: 14.9, quantity: 100, unitQty: "גרם" },
      { barcode: "7290019333203", name: "זיתים שלמים שחורים 340 גרם", price: 18.9, quantity: 340, unitQty: "גרם", unitPrice: 149.17 },
      { barcode: "7290012226120", name: "קבנוס 135 גרם", price: 16.9, quantity: 135, unitQty: "גרם" },
      { barcode: "7290111933554", name: "מאסטר שף עגבניות קוביות 3*400 גרם", price: 19.9, quantity: 1200, unitQty: "גרם" },
      { barcode: "4607029051035", name: "עגבניות אדומות בחומץ קובנוצקה 720 גרם", price: 15.9, quantity: 720, unitQty: "גרם" },
      { barcode: "7290110115418", name: "קוקה קולה זירו שישייה 6*1.5 ליטר", price: 42.9, quantity: 9, unitQty: "ליטר" },
      { barcode: "7290000046327", name: "גבינה צהובה גלבוע 22% 200 גרם", price: 15.9, quantity: 200, unitQty: "גרם" },
      { barcode: "100", name: "עגבניה", price: 7.9, isWeighted: 1, unitQty: 'ק"ג' },
    ],
  });
  upsertChainPrices(db, {
    chain: "tiv_taam",
    storeId: "502",
    fileName: "tt.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290014455320", name: "כדורי מוצרלה טרי בשק 100 גרם", price: 16.9, quantity: 100, unitQty: "גרם" },
      { barcode: "7290019333203", name: "זיתים שלמים שחורים 340 גרם", price: 15.9, quantity: 340, unitQty: "גרם", unitPrice: 1.41 },
      { barcode: "7290111933554", name: "מאסטר שף עגבניות קוביות 3*400 גרם", price: 24.9, quantity: 1200, unitQty: "גרם" },
      { barcode: "4607029051035", name: "עגבניות אדומות בחומץ קובנוצקה 720 גרם", price: 15.9, quantity: 720, unitQty: "גרם" },
      { barcode: "7290110115418", name: "קוקה קולה זירו מארז 6*1.5 ל'", price: 47.9, quantity: 6, unitQty: "יחידה", unitPrice: 7.98 },
      { barcode: "7290000046327", name: "גבינה צהובה גלבוע 22% 200 גרם", price: 19.9, quantity: 200, unitQty: "גרם" },
      { barcode: "7290000046999", name: "גבינה צהובה גלבוע 22% 150 גרם", price: 16.5, quantity: 150, unitQty: "גרם" }, // worse unitPrice (11.00 vs 9.95) despite cheaper lineTotal!
      { barcode: "7290099999999", name: "פריט ייחודי טיב טעם 500 גרם", price: 39.9, quantity: 500, unitQty: "גרם" },
      { barcode: "901", name: "עגבניה טריה", price: 9.9, isWeighted: 1, unitQty: 'ק"ג' },
    ],
  });
  upsertChainPrices(db, {
    chain: "keshet",
    storeId: "105",
    fileName: "ks.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290110115418", name: "קולה זירו 6 1.5 ליטר", price: 39.9, quantity: 9000, unitQty: 'מ"ל' },
      { barcode: "7290000046327", name: "גבינה צהובה גלבוע 22% 200 גרם", price: 13.9, quantity: 200, unitQty: "גרם" },
      { barcode: "7290019333203", name: "זיתים שלמים שחורים 340 גרם", price: 15.9, quantity: 340, unitQty: "גרם", unitPrice: 4.68 },
    ],
  });

  // P0 #1: Short numeric PLUs ("134", "135", "100") without sourceChain NEVER guess from an arbitrary XML chain
  const pluComp = compareBasket(db, [
    { query: "134", quantity: 1 },
    { query: "135", quantity: 1 },
    { query: "100", quantity: 1 },
  ]);
  assert.equal(pluComp.items[0].chainSpecificPlu, true);
  assert.equal(pluComp.items[0].perChain.shufersal, null);
  assert.equal(pluComp.items[1].chainSpecificPlu, true);
  assert.equal(pluComp.items[1].perChain.shufersal, null);
  assert.equal(pluComp.items[2].chainSpecificPlu, true);
  assert.equal(pluComp.items[2].perChain.shufersal, null);
  assert.equal(pluComp.items[2].perChain.tiv_taam, null);

  // With explicit sourceCart.chain (e.g. grocery_compare_cart), PLU "100" resolves from shufersal ("עגבניה")
  const pluCartComp = compareBasket(db, [{ query: "100", quantity: 1 }], {
    sourceCart: { chain: "shufersal", subtotal: 7.9, items: [{ barcode: "100", name: "עגבניה", quantity: 1, finalPrice: 7.9 }] },
  });
  assert.equal(pluCartComp.items[0].resolvedFromPlu, "100");
  assert.equal(pluCartComp.items[0].perChain.shufersal.name, "עגבניה");
  assert.equal(pluCartComp.items[0].perChain.shufersal.exactBarcodeMatch, false);
  assert.notEqual(pluCartComp.items[0].perChain.shufersal.barcode, "7290014455320"); // never mozzarella 100g!

  // P0 #2: Pickled tomatoes in vinegar (בחומץ) rejected as swap for diced tomatoes 3*400g; betterUnitValue is false when unitPrice is higher
  const swapComp = compareBasket(
    db,
    [
      { query: "7290111933554", quantity: 1 },
      { query: "7290000046327", quantity: 1 },
    ],
    { mode: "exact" },
  );
  assert.equal(swapComp.items[0].perChain.tiv_taam.cheaperSwap, undefined);
  assert.ok(!(swapComp.items[0].perChain.tiv_taam.alternatives ?? []).some((a) => a.barcode === "4607029051035"));
  // 150g @ 16.50 (11.00/100g) vs 200g @ 19.90 (9.95/100g) -> cheaper lineTotal, WORSE unitPrice => betterUnitValue MUST be false!
  const cheeseAlt = (swapComp.items[1].perChain.tiv_taam.alternatives ?? []).find((a) => a.barcode === "7290000046999");
  if (cheeseAlt) assert.equal(cheeseAlt.betterUnitValue, false);
  assert.equal(swapComp.items[1].perChain.tiv_taam.cheaperSwap, undefined);

  // P0 #3: exactBarcodeMatch is true in cheapest_alternative when matched barcode === requested barcode
  const altComp = compareBasket(db, [{ query: "7290000046327", quantity: 1 }], { mode: "cheapest_alternative" });
  assert.equal(altComp.items[0].perChain.shufersal.exactBarcodeMatch, true);
  assert.equal(altComp.items[0].perChain.keshet.exactBarcodeMatch, true);

  // P0 #4: Two-phase hydration in searchProducts returns ALL 3 chains carrying 7290110115418 even when only shufersal writes "שישייה"
  const colaHits = searchProducts(db, "קוקה קולה זירו שישייה");
  const cola6 = colaHits.find((x) => x.barcode === "7290110115418");
  assert.ok(cola6, "expected 7290110115418 to be found");
  assert.deepEqual(Object.keys(cola6.prices).sort(), ["keshet", "shufersal", "tiv_taam"]);
  // P0 #7: Majority consensus baseKind/baseSize/unitPrice across all 3 chains for 7290110115418 (9000ml) & olives 340g
  assert.equal(cola6.baseKind, "volume");
  assert.equal(cola6.baseSize, 9000);
  assert.equal(cola6.prices.tiv_taam.unitPrice, Math.round((47.9 / 9000) * 100 * 100) / 100);
  assert.equal(cola6.prices.tiv_taam.rawUnitPrice, 7.98);
  const olives = searchProducts(db, "7290019333203")[0];
  assert.equal(olives.baseKind, "weight");
  assert.equal(olives.baseSize, 340);
  assert.equal(olives.prices.shufersal.unitPrice, Math.round((18.9 / 340) * 100 * 100) / 100);
  assert.equal(olives.prices.tiv_taam.unitPrice, Math.round((15.9 / 340) * 100 * 100) / 100);

  // P0 #5: a chain with half the basket (keshet: 1/2) is never the cheapest, however low its price
  const covComp = compareBasket(
    db,
    [
      { query: "7290000046327", quantity: 1 },
      { query: "7290099999999", quantity: 1 }, // only in tiv_taam
    ],
    { mode: "exact" },
  );
  assert.equal(covComp.bestCoverageChain, "tiv_taam");
  assert.equal(covComp.cheapestCommonChain, "tiv_taam");
  assert.equal(covComp.cheapestChain, "tiv_taam");
  assert.match(covComp.cheapestChainNote, /keshet \(1 of 2 items\).* not compared/);
});

test("P0 #7, P1 #8, P2 #10: deterministic unit normalization, equivalent_alternative, same-store multipack fallback, and shipping promo filter", async () => {
  const { normalizeUnit } = await import("../src/db.js");
  const { findSameStoreAlternatives } = await import("../src/index.js");

  // P0 #7: named multipack + single size ("שישיית ... 1.5 ליטר" -> 9000ml), 12*150ml -> 1800ml, Singha 6*330ml -> 1980ml, Danone 175g & mozzarella 150g -> weight
  const colaHoliday = normalizeUnit({ name: "שישיית קוקה קולה חג שמח שישיות 1.5 ליטר", price: 42.9, quantity: 6, unit_qty: "ליטר" });
  assert.equal(colaHoliday.baseKind, "volume");
  assert.equal(colaHoliday.baseSize, 9000);

  const colaMini = normalizeUnit({ name: "קוקה קולה זירו 12*150 מ\"ל", price: 34.9, quantity: 150, unit_qty: "מל", unit_price: 23.27 });
  assert.equal(colaMini.baseKind, "volume");
  assert.equal(colaMini.baseSize, 1800);
  assert.equal(colaMini.unitPrice, 1.94);

  const singha = normalizeUnit({ name: "בירה סינגה 6*330 מל", price: 39.9, quantity: 1.98, unit_qty: "ליטר" });
  assert.equal(singha.baseKind, "volume");
  assert.equal(singha.baseSize, 1980);
  assert.equal(singha.unitPrice, 2.02);

  const danone = normalizeUnit({ name: "דנונה יוגורט 175", price: 5.5, quantity: 175, unit_qty: 'מ"ל' });
  assert.equal(danone.baseKind, "weight");
  assert.equal(danone.baseSize, 175);

  const mozz = normalizeUnit({ name: "כדורי בייבי מוצרלה 150", price: 14.9, quantity: 150, unit_qty: 'מ"ל' });
  assert.equal(mozz.baseKind, "weight");
  assert.equal(mozz.baseSize, 150);

  // P1 #8: equivalent_alternative in cheapest_alternative when a chain-exclusive barcode is absent on another chain
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "shufersal",
    storeId: "413",
    fileName: "sh.gz",
    items: [{ barcode: "7290000262239", name: "נייר טואלט מולט 48 גלילים", price: 42.9, quantity: 48, unitQty: "יחידה" }],
  });
  upsertChainPrices(db, {
    chain: "tiv_taam",
    storeId: "502",
    fileName: "tt.gz",
    items: [{ barcode: "7290009999991", name: "נייר טואלט לילי 48 גלילים", price: 39.9, quantity: 48, unitQty: "יחידה" }],
  });
  const eqComp = compareBasket(db, [{ query: "7290000262239", quantity: 1 }], { mode: "cheapest_alternative" });
  assert.equal(eqComp.items[0].perChain.shufersal.exactBarcodeMatch, true);
  assert.equal(eqComp.items[0].perChain.tiv_taam.barcode, "7290009999991");
  assert.equal(eqComp.items[0].perChain.tiv_taam.matchType, "equivalent_alternative");

  // P1 #8: findSameStoreAlternatives suggests 6 x single 1.5L bottle when 6*1.5L multipack is missing in store
  const altRes = await findSameStoreAlternatives(
    db,
    "rami_levy",
    { query: "7290110115418", name: "קוקה קולה זירו 6*1.5 ליטר" },
    {
      store: "1225",
      liveSearch: async () => [
        { id: 111, barcode: "7290110115227", name: "קוקה קולה זירו 1.5 ליטר", price: 7.9, inStock: true, stockSource: "live_api" },
      ],
    },
  );
  assert.equal(altRes.alternatives.length, 1);
  assert.equal(altRes.alternatives[0].singleUnitFallback, true);
  assert.equal(altRes.alternatives[0].suggestedQty, 6);
  assert.equal(altRes.alternatives[0].estimatedPackTotal, 47.4);

  // P2 #10: Tiv Taam cart-level shipping promo filtered out by parsePromoXml
  const shipXml = `
    <Root><Promotions>
      <Promotion>
        <PromotionID>175406</PromotionID>
        <PromotionDescription>משלוח חינם בהזמנה מעל 750 שח</PromotionDescription>
        <PromotionEndDateTime>2099-12-31T23:59:00</PromotionEndDateTime>
        <MinimumOrderAmount>750</MinimumOrderAmount>
        <RewardType>0</RewardType>
        <Groups><Group><PromotionItems><PromotionItem><ItemCode>7290000041445</ItemCode><MinQty>1</MinQty></PromotionItem></PromotionItems></Group></Groups>
      </Promotion>
    </Promotions></Root>`;
  assert.equal(parsePromoXml(shipXml).length, 0);
});


test("edge cases: strict exact mode, wet-wipes & 0.0 beer blocks, exact 10500/1800 multipacks, and effectiveUnitPrice", async () => {
  const { normalizeUnit } = await import("../src/db.js");
  const db = initDb(":memory:");

  upsertChainPrices(db, {
    chain: "shufersal",
    storeId: "413",
    fileName: "sh.gz",
    items: [
      { barcode: "7290000262239", name: "נייר טואלט מולט 48 גלילים", price: 44.9, quantity: 48, unitQty: "יחידה" },
      { barcode: "7290000187860", name: "נייר טואלט לח לילי 42 מגבונים", price: 9.9, quantity: 42, unitQty: "יחידה" },
      { barcode: "8850999132013", name: "בירה סינגה 6*330 מל", price: 42.9, quantity: 1980, unitQty: "מל" },
      { barcode: "8712000051099", name: "בירה היינקן 0.0 6*330 מל", price: 29.9, quantity: 1980, unitQty: "מל" },
      { barcode: "7290110113476", name: "בירה היינקן 6*330 מל", price: 32.9, quantity: 1980, unitQty: "מל" }, // promo says 0.0!
      { barcode: "7290110119232", name: "קוקה קולה זירו 6*1.75 ליטר", price: 46.9, quantity: 10.5, unitQty: "ליטר" },
      { barcode: "7290110119218", name: "קוקה קולה זירו 150 מ\"ל * 12", price: 34.9, quantity: 1800, unitQty: "מל" },
      { barcode: "7290004131074", name: "חלב תנובה 3% 1 ליטר", price: 7.35, quantity: 1, unitQty: "ליטר" },
      { barcode: "7290000042015", name: "חלב טרה 3% 1 ליטר", price: 6.1, quantity: 1, unitQty: "ליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "tiv_taam",
    storeId: "502",
    fileName: "tt.gz",
    items: [
      { barcode: "7290000187860", name: "נייר טואלט לח לילי 42 מגבונים", price: 11.9, quantity: 42, unitQty: "יחידה" },
      { barcode: "7290009999991", name: "נייר טואלט לילי 48 גלילים", price: 49.9, quantity: 48, unitQty: "יחידה" },
      { barcode: "7290110119232", name: "קוקה קולה זירו מארז", price: 49.9, quantity: 11, unitQty: "ליטר" }, // rounded 11L -> 11000
      { barcode: "7290110119218", name: "קוקה קולה זירו פחיות מיני", price: 36.9, quantity: 1920, unitQty: "מל" }, // bogus 1920ml
    ],
  });
  upsertChainPromos(db, {
    chain: "shufersal",
    promos: [
      { promoId: "p00", barcode: "7290110113476", description: "בירה היינקן 0.0 ללא אלכוהול ב-24.90", minQty: 1, discountedPrice: 24.9 },
      { promoId: "pTp", barcode: "7290000262239", description: "מולט 48 ב-36.00", minQty: 1, discountedPrice: 36.0 },
    ],
  });

  // 1. Strict mode: "exact" leaves tiv_taam as null for 7290000262239 (never inserts fallback 7290009999991)
  const exactComp = compareBasket(db, [{ query: "7290000262239", quantity: 1 }], { mode: "exact" });
  assert.equal(exactComp.items[0].perChain.shufersal.barcode, "7290000262239");
  assert.equal(exactComp.items[0].perChain.shufersal.exactBarcodeMatch, true);
  assert.equal(exactComp.items[0].perChain.shufersal.effectiveUnitPrice, 0.75); // 36 / 48 rolls
  assert.equal(exactComp.items[0].perChain.tiv_taam, null);

  // 2. Wet wipes never get unitMeasure "גליל" or "Unknown", and never swap for dry toilet paper
  const wipeUnit = normalizeUnit({ name: "נייר טואלט לח לילי 42 מגבונים", price: 9.9, quantity: 42, unit_qty: "Unknown", unit_measure: "Unknown" });
  assert.equal(wipeUnit.unitMeasure, "יחידה");
  const tpAlt = compareBasket(db, [{ query: "7290000262239", quantity: 1 }], { mode: "cheapest_alternative" });
  assert.notEqual(tpAlt.items[0].perChain.shufersal.barcode, "7290000187860");
  assert.notEqual(tpAlt.items[0].perChain.tiv_taam.barcode, "7290000187860");

  // 2b. cheapest_alternative emits matchType: "cheaper_swap" when exact barcode exists on chain but a cheaper SKU wins
  const milkAlt = compareBasket(db, [{ query: "7290004131074", quantity: 1 }], { mode: "cheapest_alternative" });
  assert.equal(milkAlt.items[0].perChain.shufersal.barcode, "7290000042015");
  assert.equal(milkAlt.items[0].perChain.shufersal.matchType, "cheaper_swap");

  // 3. Regular beer never swaps to 0.0 / non-alcoholic beer (checked in both name and promo description)
  const beerAlt = compareBasket(db, [{ query: "8850999132013", quantity: 1 }], { mode: "cheapest_alternative" });
  assert.equal(beerAlt.items[0].perChain.shufersal.barcode, "8850999132013");

  // 4. Explicit multipack sizes: 6*1.75L = 10500ml (beats 11000) and 150 מ"ל * 12 = 1800ml (beats 1920)
  const cola175 = searchProducts(db, "7290110119232")[0];
  assert.equal(cola175.baseKind, "volume");
  assert.equal(cola175.baseSize, 10500);
  const cola150 = searchProducts(db, "7290110119218")[0];
  assert.equal(cola150.baseKind, "volume");
  assert.equal(cola150.baseSize, 1800);
});


test("regression: baseKind lock (strawberries vs Mentos), cross-chain non-alc beer, produce guard, weighted effectiveUnitPrice, pasta shape #, and live cart in cheapest_alternative", async () => {
  const { normalizeUnit } = await import("../src/db.js");
  const db = initDb(":memory:");

  upsertChainPrices(db, {
    chain: "rami_levy",
    storeId: "001",
    fileName: "rl-001.gz",
    channel: "in_store",
    priceSource: "in_store_fallback",
    items: [
      { barcode: "7290013220561", name: "תות שדה 500גר רמילוי", price: 19.9, quantity: 500, unitQty: "גרם" },
      { barcode: "7290008464741", name: "בירה גולדסטאר 6*330 מל", price: 39.9, quantity: 1980, unitQty: "מל" },
      { barcode: "8712000051099", name: "בירה היינקן 6*330 מל", price: 39.9, quantity: 1980, unitQty: "מל" }, // promo has 6*3300%
      { barcode: "8076808150072", name: "פסטה ברילה ספגטי מס' 7 500 גרם", price: 7.9, quantity: 500, unitQty: "גרם", unitPrice: 1.58 },
      { barcode: "100", name: "עגבניה", price: 6.9, isWeighted: 1, unitQty: 'ק"ג' },
    ],
  });
  upsertChainPrices(db, {
    chain: "hazi_hinam",
    storeId: "103",
    fileName: "hh.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "87108538", name: "מנטוס תות 40 גלילים", price: 3.9, quantity: 40, unitQty: "יחידה" },
      { barcode: "7290008464741", name: "בירה גולדסטאר 6*330 מל", price: 42.9, quantity: 1980, unitQty: "מל" },
      { barcode: "7290110113476", name: "בירה קרלסברג ללא אלכ 6*330 מל", price: 29.9, quantity: 1980, unitQty: "מל" },
      { barcode: "8712000051099", name: "בירה היינקן 6*330 מל", price: 31.9, quantity: 1980, unitQty: "מל" }, // flagged non-alc via rami_levy promo!
      { barcode: "8076808150072", name: "פסטה ברילה ספגטי מס 7 500 גרם", price: 8.5, quantity: 500, unitQty: "גרם" },
      { barcode: "7290000207438", name: "עגבניות לקוביות יכין 400 גרם", price: 6.9, quantity: 400, unitQty: "גרם" },
      { barcode: "4823006804597", name: "עגבניות צהובות כבושו 700 גרם", price: 11.9, quantity: 700, unitQty: "גרם" },
      { barcode: "7290110115050", name: "פריגת מיקס תות-בננה1.5ל", price: 8.9, quantity: 1.5, unitQty: "ליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "tiv_taam",
    storeId: "502",
    fileName: "tt.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "101", name: "עגבניה", price: 10.9, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290110113476", name: "בירה קרלסברג 6*330 מל", price: 28.9, quantity: 1980, unitQty: "מל" }, // flagged non-alc via hazi_hinam name!
    ],
  });
  upsertChainPromos(db, {
    chain: "rami_levy",
    promos: [
      { promoId: "pNonAlc", barcode: "8712000051099", description: "בירה היינקן   6*3300% מ ל ב29.90 כולל נק", minQty: 1, discountedPrice: 29.9 },
    ],
  });
  upsertChainPromos(db, {
    chain: "tiv_taam",
    promos: [
      { promoId: "pTom", barcode: "101", description: "עגבניה ב-8.93 לקילו", minQty: 1, discountedPrice: 8.93 },
    ],
  });

  // 1. Strawberries (weight 500g) NEVER match Mentos (count 40 rolls) in equivalent_alternative
  const strawComp = compareBasket(db, [{ query: "7290013220561", name: "תות שדה 500גר רמילוי", quantity: 1 }], {
    mode: "cheapest_alternative",
  });
  assert.equal(strawComp.items[0].perChain.hazi_hinam, null);

  // 2. Non-alcoholic beer detected across ALL chains (truncated "ללא אלכ" + concatenated "3300%" in promo)
  const beerComp = compareBasket(db, [{ query: "7290008464741", quantity: 1 }], { mode: "cheapest_alternative" });
  assert.equal(beerComp.items[0].perChain.hazi_hinam.barcode, "7290008464741");
  assert.equal(beerComp.items[0].perChain.tiv_taam, null); // 7290110113476 blocked on tiv_taam via hazi_hinam label!

  // 3. Plain produce queries reject canned diced ("לקוביות"), pickled ("כבושו"), and juice ("פריגת מיקס ... 1.5ל")
  const prodComp = compareBasket(
    db,
    [
      { query: "עגבניה", quantity: 1 },
      { query: "בננה", quantity: 1 },
    ],
    { mode: "cheapest_alternative" },
  );
  assert.equal(prodComp.items[0].perChain.hazi_hinam, null);
  assert.equal(prodComp.items[1].perChain.hazi_hinam, null);

  // 4. Weighted ק"ג promo effectiveUnitPrice is per kg (8.93), NOT divided by 10 (0.89)
  assert.equal(prodComp.items[0].perChain.tiv_taam.unitMeasure, 'ק"ג');
  assert.equal(prodComp.items[0].perChain.tiv_taam.effectiveUnitPrice, 8.93);

  // 5. Pasta shape number ("מס' 7") is NOT multiplied into baseSize (500g, isMultipack: false, unitPrice: 1.58)
  const pastaUnit = normalizeUnit({ name: "פסטה ברילה ספגטי מס' 7 500 גרם", price: 7.9, quantity: 500, unit_qty: "גרם", unit_price: 1.58 });
  assert.equal(pastaUnit.baseSize, 500);
  assert.equal(pastaUnit.isMultipack, false);
  assert.equal(pastaUnit.unitPrice, 1.58);
  const pastaSearch = searchProducts(db, "8076808150072")[0];
  assert.equal(pastaSearch.baseSize, 500);
  assert.equal(pastaSearch.isMultipack, false);
  assert.equal(pastaSearch.prices.rami_levy.unitPrice, 1.58);

  // 6. grocery_compare_cart with channel="online", allowInStoreFallback=false, mode="cheapest_alternative" uses live store 1225 cart (never Talpiot 001 XML)
  const cartComp = compareBasket(
    db,
    [
      { query: "8076808150072", name: "פסטה ברילה ספגטי מס' 7 500 גרם", quantity: 1 },
      { query: "חסה ערבית", name: "חסה ערבית", quantity: 1 }, // missing in Talpiot 001 XML, present in live cart!
    ],
    {
      mode: "cheapest_alternative",
      deliveryOnly: true,
      channel: "online",
      allowInStoreFallback: false,
      sourceCart: {
        chain: "rami_levy",
        storeId: "1225",
        storeSource: "account",
        storeName: "רמי לוי אונליין",
        subtotal: 14.8,
        deliveryFee: 35.9,
        items: [
          { barcode: "8076808150072", name: "פסטה ברילה ספגטי מס' 7 500 גרם", quantity: 1, price: 8.9, finalPrice: 8.9 },
          { barcode: "999111", name: "חסה ערבית", quantity: 1, price: 5.9, finalPrice: 5.9 },
        ],
      },
    },
  );
  const rlChain = cartComp.chains.find((c) => c.chain === "rami_levy");
  assert.equal(rlChain.storeId, "1225");
  assert.equal(rlChain.priceSource, "live_api");
  assert.equal(rlChain.isOnlineFeed, true);
  assert.equal(rlChain.channel, "online");
  assert.equal(rlChain.total, 14.8);
  assert.equal(rlChain.matched, 2);
});


test("polish: strict baseKind on packaged produce (no Fizz cider/Badi 3%), Badi 500ml as volume, liveCart regularTotal/promoSavings, and beer brand stripping", async () => {
  const { normalizeUnit, stripBrands } = await import("../src/db.js");

  // 1a. Badi 500 מ"ל parsed as volume even when XML says גרם
  const badi = normalizeUnit({ name: 'באדי תות 3% 500 מ"ל', price: 9.9, quantity: 500, unit_qty: "גרם" });
  assert.equal(badi.baseKind, "volume");
  assert.equal(badi.baseSize, 500);

  // 1b. Packaged strawberries (7290013220561) reject Fizz strawberry cider (volume), Badi 3%, and jam
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "rami_levy",
    storeId: "001",
    fileName: "rl.gz",
    channel: "in_store",
    priceSource: "in_store_fallback",
    items: [
      { barcode: "7290013220561", name: "תות שדה 500גר רמילוי", price: 19.9, quantity: 500, unitQty: "גרם" },
      { barcode: "7290001258774", name: "כדורי בייבי מוצרלה יעקבס 150 גרם", price: 14.5, quantity: 150, unitQty: "גרם" },
    ],
  });
  upsertChainPrices(db, {
    chain: "hazi_hinam",
    storeId: "103",
    fileName: "hh.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "4740098079316", name: "סידר פיז תות שדה 500", price: 9.9, quantity: 500, unitQty: 'מ"ל' },
      { barcode: "7290000044880", name: 'באדי תות 3% 500 מ"ל', price: 8.9, quantity: 500, unitQty: "גרם" },
      { barcode: "7290008464741", name: "בירה גולדסטאר 6*330 מל", price: 42.9, quantity: 1980, unitQty: "מל" },
      { barcode: "7290008464999", name: "בירה מכבי 6*330 מל", price: 36.9, quantity: 1980, unitQty: "מל" },
    ],
  });

  const straw = compareBasket(db, [{ query: "7290013220561", name: "תות שדה 500גר רמילוי", quantity: 1 }], {
    mode: "cheapest_alternative",
  });
  assert.equal(straw.items[0].perChain.hazi_hinam, null);

  // 2. Live cart preserves regularTotal (14.5) and promoSavings (4.6) when finalPrice (9.9) < price * qty (14.5)
  const cartComp = compareBasket(
    db,
    [{ query: "7290001258774", name: "כדורי בייבי מוצרלה יעקבס 150 גרם", quantity: 1 }],
    {
      mode: "cheapest_alternative",
      deliveryOnly: true,
      channel: "online",
      allowInStoreFallback: false,
      sourceCart: {
        chain: "rami_levy",
        storeId: "1225",
        storeSource: "account",
        storeName: "רמי לוי אונליין",
        subtotal: 9.9,
        deliveryFee: 35.9,
        items: [{ barcode: "7290001258774", name: "כדורי בייבי מוצרלה יעקבס 150 גרם", quantity: 1, price: 14.5, finalPrice: 9.9 }],
      },
    },
  );
  const rlCell = cartComp.items[0].perChain.rami_levy;
  assert.equal(rlCell.regularTotal, 14.5);
  assert.equal(rlCell.lineTotal, 9.9);
  const rlChain = cartComp.chains.find((c) => c.chain === "rami_levy");
  assert.equal(rlChain.regularTotal, 14.5);
  assert.equal(rlChain.total, 9.9);
  assert.equal(rlChain.promoSavings, 4.6);

  // 3. Beer brands stripped in stripBrands & findCheaperAlternatives
  assert.equal(stripBrands("בירה גולדסטאר שישייה"), "בירה שישיה");
  const beerAlts = findCheaperAlternatives(db, "7290008464741");
  assert.ok(!beerAlts.genericQuery.includes("גולדסטאר"));
  assert.equal(beerAlts.alternatives[0].barcode, "7290008464999");
});


test("findCheaperAlternatives canonical unit normalization (Goldstar/Budweiser/Miller 1980ml) and Badi 500ml volume consensus", () => {
  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "rami_levy",
    storeId: "001",
    fileName: "rl.gz",
    items: [
      { barcode: "7290008464741", name: "בירה גולדסטאר שישייה", price: 31.9, quantity: 1.98, unitQty: "לא ידוע", unitMeasure: "ליטר", unitPrice: 16.11 },
      { barcode: "5410228267515", name: "בירה בדוויזר שישייה", price: 34.9, quantity: 330, unitQty: "מיליליטר", unitMeasure: "100 מיליליטר", unitPrice: 10.58 },
      { barcode: "8593868004713", name: "בירה מילר שישייה 330", price: 39.9, quantity: 1.98, unitQty: "לא ידוע", unitMeasure: "ליטר", unitPrice: 20.15 },
      { barcode: "7290000044880", name: "יוגורט באדי תות 3% 5", price: 9.9, quantity: 500, unitQty: "מיליליטר", unitMeasure: "100 מיליליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "shufersal",
    storeId: "413",
    fileName: "sh.gz",
    items: [
      { barcode: "7290008464741", name: 'בירה גולדסטאר בק6*330מ"ל', price: 36.9, quantity: 1.98, unitQty: "ליטר", unitMeasure: "1ליטר" },
      { barcode: "5410228267515", name: 'בירה באדוויזר 6*330 מ"ל', price: 41.9, quantity: 1.98, unitQty: "ליטר", unitMeasure: "1ליטר" },
      { barcode: "8593868004713", name: 'שישיית בירה מילר 6*330 מ"ל', price: 42.9, quantity: 1980, unitQty: "מיליליטר", unitMeasure: "100 מיליליטר" },
      { barcode: "7290000044880", name: "באדי מעדן תות 3% 500 גרם", price: 10.1, quantity: 500, unitQty: "גרם", unitMeasure: "100 גרם" },
    ],
  });
  upsertChainPrices(db, {
    chain: "carrefour",
    storeId: "471",
    fileName: "cf.gz",
    items: [
      { barcode: "7290000044880", name: 'באדי תות 3% 500 מ"ל', price: 10.3, quantity: 500, unitQty: "מיליליטר", unitMeasure: "100 מיליליטר" },
    ],
  });
  upsertChainPromos(db, {
    chain: "rami_levy",
    promos: [
      { promoId: "pBud", barcode: "5410228267515", description: "בירה באדוויזר שישייה בק 330מל ב29.90", minQty: 1, discountedPrice: 29.9 },
      { promoId: "pMil", barcode: "8593868004713", description: "בירה מילר בק 330מל שישייה ב29.90", minQty: 1, discountedPrice: 29.9 },
    ],
  });

  // 1. findCheaperAlternatives with chain="rami_levy" uses cross-chain consensus (1980ml) & canonical 100 מ"ל
  const res = findCheaperAlternatives(db, "7290008464741", { chain: "rami_levy" });
  assert.equal(res.reference.unitMeasure, '100 מ"ל');
  assert.equal(res.reference.unitPrice, 1.61);
  assert.equal(res.reference.effectiveUnitPrice, 1.61);

  const bud = res.alternatives.find((a) => a.barcode === "5410228267515");
  assert.ok(bud);
  assert.equal(bud.unitMeasure, '100 מ"ל');
  assert.equal(bud.unitPrice, 1.76);
  assert.equal(bud.effectiveUnitPrice, 1.51);
  assert.equal(bud.unitSavingsPercent, 6);

  const miller = res.alternatives.find((a) => a.barcode === "8593868004713");
  assert.ok(miller);
  assert.equal(miller.unitMeasure, '100 מ"ל');
  assert.equal(miller.unitPrice, 2.02);
  assert.equal(miller.effectiveUnitPrice, 1.51);
  assert.equal(miller.unitSavingsPercent, 6);

  // 2. Badi 500ml resolves to volume / 100 מ"ל via consensus
  const badi = searchProducts(db, "7290000044880")[0];
  assert.equal(badi.baseKind, "volume");
  assert.equal(badi.baseSize, 500);
  assert.equal(badi.unitMeasure, '100 מ"ל');
});


test("decodeXmlBuffer extracts XML from ZIP-in-.gz archives (Rami Levy online store 039)", async () => {
  const zlib = await import("node:zlib");
  const { decodeXmlBuffer } = await import("../src/feeds.js");

  // Build a minimal single-entry Deflate ZIP buffer containing Hebrew XML
  const xmlText = "<Root><StoreId>039</StoreId><Items><Item><ItemCode>7290000041445</ItemCode><ItemName>קוטג תנובה</ItemName><ItemPrice>5.90</ItemPrice></Item></Items></Root>";
  const raw = Buffer.from(xmlText, "utf8");
  const comp = zlib.deflateRawSync(raw);
  const name = Buffer.from("PriceFull7290058140886-039.xml", "utf8");
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(8, 8); // deflate
  lfh.writeUInt32LE(comp.length, 18);
  lfh.writeUInt32LE(raw.length, 22);
  lfh.writeUInt16LE(name.length, 26);
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt32LE(comp.length, 20);
  cdh.writeUInt32LE(raw.length, 24);
  cdh.writeUInt16LE(name.length, 28);
  cdh.writeUInt32LE(0, 42);
  const cdOffset = lfh.length + name.length + comp.length;
  const cdSize = cdh.length + name.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  const zipBuf = Buffer.concat([lfh, name, comp, cdh, name, eocd]);

  const decoded = decodeXmlBuffer(zipBuf);
  assert.equal(decoded, xmlText);
  assert.equal(parsePriceXml(decoded).length, 1);
});


test("Selfpoint (Tiv Taam) product parser extracts nested names, prices, weighable, and isOutOfStock", async () => {
  const { parseSelfpointProduct, SELFPOINT_CHAINS } = await import("../src/selfpoint.js");
  assert.equal(SELFPOINT_CHAINS.tiv_taam.defaultBranch, 943);
  const parsed = parseSelfpointProduct({
    id: 14582586,
    externalId: 610084,
    isWeighable: false,
    names: { 1: { short: "קוטג' תנובה 5%\n", long: "קוטג' תנובה 5% 250 גרם" } },
    branch: { regularPrice: 6.5, salePrice: 5.9, isOutOfStock: false, isActive: true, isVisible: true },
  });
  assert.equal(parsed.id, 14582586);
  assert.equal(parsed.name, "קוטג' תנובה 5%");
  assert.equal(parsed.price, 6.5);
  assert.equal(parsed.salePrice, 5.9);
  assert.equal(parsed.inStock, true);
  assert.equal(parsed.stockSource, "live_api");
  const oos = parseSelfpointProduct({ id: 99, localName: "אזל", branch: { isOutOfStock: true } });
  assert.equal(oos.inStock, false);
});


test("Wolt Market item parser normalizes GTIN-14 barcodes, agorot prices, and live purchasable_balance stock", async () => {
  const { parseWoltItem, normalizeWoltBarcode } = await import("../src/wolt.js");
  assert.equal(normalizeWoltBarcode("07290004131074"), "7290004131074");
  const inStock = parseWoltItem({
    id: "55ca6f08",
    barcode_gtin: "07290004131074",
    name: "חלב תנובה 3% 1 ליטר",
    price: 735,
    original_price: 890,
    purchasable_balance: 308,
    disabled_info: null,
    unit_info: "1 l",
  });
  assert.equal(inStock.barcode, "7290004131074");
  assert.equal(inStock.price, 7.35);
  assert.equal(inStock.originalPrice, 8.9);
  assert.equal(inStock.inStock, true);
  assert.equal(inStock.stockSource, "live_api");

  const oos = parseWoltItem({ id: "x", name: "אזל", price: 500, purchasable_balance: 0, disabled_info: null });
  assert.equal(oos.inStock, false);
});


test("12-item basket regressions: protein lock, zaatar/spices, second-item 50%, Wolt fish, soda cans, fresh thyme, roast beef, eggs L/unit, Coke Zero decaf, live search, post-promo cheapestUnitPrice, and no-op promo filter", async () => {
  const { normalizeUnit } = await import("../src/db.js");
  const { filterAndRankRamiLevyLiveItems } = await import("../src/ramilevy.js");
  const db = initDb(":memory:");

  upsertChainPrices(db, {
    chain: "rami_levy",
    storeId: "039",
    fileName: "rl.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "1750247", name: "פילה סלמון שלם טרי", price: 119.9, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "2684220", name: "פילה עוף טרי כשר", price: 34.5, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290010154371", name: "פפריקה מתוקה 1 קג", price: 53.1, quantity: 1, unitQty: 'ק"ג' },
      { barcode: "7290010003693", name: "פפריקה מתוקה 80 גרם", price: 5.9, quantity: 80, unitQty: "גרם" },
      { barcode: "1680377", name: "זעתר במשקל", price: 49.5, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290011254100", name: "תבלין זעתר 80 גרם", price: 6.5, quantity: 80, unitQty: "גרם" },
      { barcode: "7290110118815", name: 'מארז פחיות סודה 4*250מ"ל', price: 14.9, quantity: 1000, unitQty: 'מ"ל' },
      { barcode: "7290015014472", name: "טימין ארוז", price: 6.9, quantity: 50, unitQty: "גרם" },
      { barcode: "7290015014999", name: "טימין יבש מטחנה 30 גרם", price: 12.9, quantity: 30, unitQty: "גרם" },
      { barcode: "2410348", name: "רוסטביף עגל", price: 129.9, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290001201855", name: "ביצים אומגה3 12יחידות L", price: 23.9, quantity: 1, unitQty: "יחידות" },
      { barcode: "7290001201589", name: "12 ביצי משק טריות L לסר", price: 14.54, quantity: 1, unitQty: "יחידות" },
      { barcode: "7290001201596", name: "12 ביצי משק טריות M לסר", price: 13.4, quantity: 1, unitQty: "יחידות" },
      { barcode: "7290110115234", name: "קולה זירו נטול קפאין1.5ל", price: 7.9, quantity: 1.5, unitQty: "ליטר" },
      { barcode: "7290110115869", name: "קולה זירו 1.5 ליטר", price: 7.9, quantity: 1.5, unitQty: "ליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "wolt_market",
    storeId: "001",
    fileName: "wm.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290115202434", name: "חומוס עם זעתר 375ג צבר", price: 14.9, quantity: 375, unitQty: "גרם" },
      { barcode: "7290019759966", name: "פרנה זעתר - 3 יח׳", price: 15.9, quantity: 3, unitQty: "יחידות" },
      { barcode: "7290002626213", name: "תבלין זעתר עם שומשום בשקית 80 גרם", price: 7.5, quantity: 80, unitQty: "גרם" },
      { barcode: "7290002042655", name: "פילה סלמון נתחים טרי, 220 גרם", price: 186, quantity: 220, unitQty: "גרם", unitPrice: 84.55, isWeighted: 0 },
      { barcode: "7290110118815", name: 'מארז פחיות סודה 4*250מ"ל', price: 16.9, quantity: 1000, unitQty: 'מ"ל' },
      { barcode: "7290110115234", name: "קולה זירו נטול קפאין1.5ל", price: 8.9, quantity: 1.5, unitQty: "ליטר" },
      { barcode: "7290110115869", name: "קולה זירו 1.5 ליטר", price: 8.9, quantity: 1.5, unitQty: "ליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "shufersal",
    storeId: "413",
    fileName: "sh.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290000532585", name: "רוסטביף בקר צלוי 4%", price: 135, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290001201855", name: "ביצים אומגה3 12יחידות L", price: 24.9, quantity: 1, unitQty: "יחידות" },
      { barcode: "7290001201589", name: "12 ביצי משק טריות L לסר", price: 14.54, quantity: 1, unitQty: "יחידות" },
      { barcode: "7290001201596", name: "12 ביצי משק טריות M לסר", price: 13.4, quantity: 1, unitQty: "יחידות" },
    ],
  });
  upsertChainPromos(db, {
    chain: "rami_levy",
    promos: [
      { promoId: "pSal", barcode: "1750247", description: "פילה סלמון ב-89.90 לקג", minQty: 1, discountedPrice: 89.9 },
    ],
  });
  upsertChainPromos(db, {
    chain: "shufersal",
    promos: [
      { promoId: "4334943", barcode: "7290001201589", description: "599שח ומעלה-מתנה לבחירה-אונליין", minQty: 1, discountedPrice: 14.54, discountRate: 0, minPurchaseAmt: 599 },
    ],
  });

  // 1. Protein lock: פילה סלמון טרי NEVER returns chicken in cheapest_alternative or live search
  const salComp = compareBasket(db, [{ query: "פילה סלמון טרי", quantity: 1 }], { mode: "cheapest_alternative", channel: "online" });
  assert.equal(salComp.items[0].perChain.rami_levy.barcode, "1750247");
  const liveFiltered = filterAndRankRamiLevyLiveItems("פילה סלמון טרי", [
    { id: 1, name: "פילה עוף טרי" },
    { id: 2, name: "פילה בקר טרי" },
    { id: 3, name: "פילה סלמון טרי" },
  ]);
  assert.equal(liveFiltered.length, 1);
  assert.equal(liveFiltered[0].id, 3);

  // 2. Zaatar returns spice packet (not hummus or flatbread) in both search & compareBasket
  const zSearch = searchProducts(db, "זעתר", { chain: "wolt_market" });
  assert.equal(zSearch[0].barcode, "7290002626213");
  const zComp = compareBasket(db, [{ query: "זעתר", quantity: 1 }], { mode: "cheapest_alternative", channel: "online" });
  assert.equal(zComp.items[0].perChain.wolt_market.barcode, "7290002626213");
  assert.equal(zComp.items[0].perChain.rami_levy.barcode, "7290011254100"); // 80g retail, NOT 1kg bulk!

  // 3. Sweet paprika picks 80g retail packet (not 1kg bag)
  const papComp = compareBasket(db, [{ query: "פפריקה מתוקה", quantity: 1 }], { mode: "cheapest_alternative", channel: "online" });
  assert.equal(papComp.items[0].perChain.rami_levy.barcode, "7290010003693");

  // 4. "השני ב 50%" with XML minQty=1 NEVER discounts qty=1 (becomes stockUpTip); qty=2 gets 25% off
  const p2 = [{ description: "סלטי צבר חומוס/ירקות  השני ב 50%", minQty: 1, discountedPrice: 7.45, discountRate: 50 }];
  const q1 = computeBestLineTotal(14.9, 1, p2);
  assert.equal(q1.lineTotal, 14.9);
  assert.equal(q1.appliedPromo, null);
  assert.equal(q1.stockUpTip?.buyQty, 2);
  const q2 = computeBestLineTotal(14.9, 2, p2);
  assert.equal(q2.lineTotal, 22.35);

  // 5. Wolt Market fresh fish (₪186 for 220g) normalized to weighted ק"ג (baseSize: 1000, unitPrice: 186)
  const wf = normalizeUnit({ name: "פילה סלמון נתחים טרי, 220 גרם", price: 186, quantity: 220, unit_qty: "גרם", unit_price: 84.55, is_weighted: 0 });
  assert.equal(wf.baseSize, 1000);
  assert.equal(wf.unitMeasure, 'ק"ג');
  assert.equal(wf.unitPrice, 186);

  // 6. Soda cans: cheapest_alternative matches every chain that exact matches
  const sodaExact = compareBasket(db, [{ query: "פחיות סודה", quantity: 1 }], { mode: "exact", channel: "online" });
  const sodaAlt = compareBasket(db, [{ query: "פחיות סודה", quantity: 1 }], { mode: "cheapest_alternative", channel: "online" });
  assert.ok(sodaExact.items[0].perChain.rami_levy);
  assert.ok(sodaAlt.items[0].perChain.rami_levy);
  assert.ok(sodaAlt.items[0].perChain.wolt_market);

  // 7. Fresh thyme fallback without "טרי" finds packaged thyme and excludes dried grinder
  const thyme = compareBasket(db, [{ query: "טימין טרי", quantity: 1 }], { mode: "exact", channel: "online" });
  assert.equal(thyme.items[0].perChain.rami_levy.barcode, "7290015014472");

  // 8. Roast beef matches across chains via 2-token head-noun relaxation
  const rb = compareBasket(db, [{ query: "רוסטביף בקר", quantity: 1 }], { mode: "cheapest_alternative", channel: "online" });
  assert.equal(rb.items[0].perChain.shufersal.barcode, "7290000532585");
  assert.equal(rb.items[0].perChain.rami_levy.barcode, "2410348");

  // 9. Eggs L 12: standard regulated L beats Omega-3, keeps size L (not M), parses baseKind="unit", baseSize=12
  const eggsExact = compareBasket(db, [{ query: "ביצים L 12", quantity: 1 }], { mode: "exact", channel: "online" });
  assert.equal(eggsExact.items[0].perChain.rami_levy.barcode, "7290001201589");
  assert.equal(eggsExact.items[0].perChain.rami_levy.baseKind, "unit");
  assert.equal(eggsExact.items[0].perChain.rami_levy.baseSize, 12);
  const eggsAlt = compareBasket(db, [{ query: "ביצים L 12", quantity: 1 }], { mode: "cheapest_alternative", channel: "online" });
  assert.equal(eggsAlt.items[0].perChain.rami_levy.barcode, "7290001201589"); // NOT M (7290001201596)!
  const omegaUnit = normalizeUnit({ name: "ביצים אומגה3 12יחידות L", price: 23.9, quantity: 1, unit_qty: "יחידות" });
  assert.equal(omegaUnit.baseKind, "unit");
  assert.equal(omegaUnit.baseSize, 12);

  // 9b. Coke Zero 1.5L prefers regular over decaf (נטול קפאין)
  const coke = compareBasket(db, [{ query: "קולה זירו 1.5 ליטר", quantity: 1 }], { mode: "exact", channel: "online" });
  assert.equal(coke.items[0].perChain.rami_levy.barcode, "7290110115869");

  // 11. cheapestUnitPrice reflects post-promo effective price (89.9, not 119.9)
  const salSearch = searchProducts(db, "1750247")[0];
  assert.equal(salSearch.cheapestPrice, 89.9);
  assert.equal(salSearch.cheapestUnitPrice, 89.9);

  // 12. Shufersal no-op threshold-gift promo 4334943 is suppressed from promos[]
  const eggSearch = searchProducts(db, "7290001201589")[0];
  assert.equal(eggSearch.prices.shufersal.promos, undefined);
});


test("extractRamiLevyAddresses handles dictionary-keyed customer.user.addresses for delivery slots & storeId", async () => {
  const { extractRamiLevyAddresses, resolveRamiLevyStore } = await import("../src/ramilevy.js");
  const customer = {
    user: {
      addresses: {
        100001: { id: 100001, city_id: 1000, street_id: 100, street: "הרצל", street_number: "1", store_id: 9999, default: 1 },
      },
    },
  };
  const addrs = extractRamiLevyAddresses(customer);
  assert.equal(addrs.length, 1);
  assert.equal(addrs[0].city_id, 1000);
  assert.deepEqual(resolveRamiLevyStore({ customer }), { storeId: "9999", storeSource: "account" });
});


test("P0 regressions: egg noodles (אטריות/איטריות ביצים) parse as weight & never match ביצים L 12; Coke Zero 1.5L never swaps to sugary RC Cola", async () => {
  const { normalizeUnit } = await import("../src/db.js");

  // Egg noodles with both spellings ("אטריות" and "איטריות") must parse as weight, NEVER unit=12!
  const n1 = normalizeUnit({ name: "איטריות ביצים מזרח ומערב 454 גרם", price: 10.9, quantity: 454, unit_qty: "גרם" });
  assert.equal(n1.baseKind, "weight");
  assert.equal(n1.baseSize, 454);
  assert.equal(n1.unitMeasure, "100 גרם");

  const n2 = normalizeUnit({ name: "אטריות ביצים מס 8 200 גר", price: 7.4, quantity: 200, unit_qty: "גרם" });
  assert.equal(n2.baseKind, "weight");
  assert.equal(n2.baseSize, 200);

  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "rami_levy",
    storeId: "039",
    fileName: "rl.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290001201589", name: "12 ביצי משק טריות L לסר", price: 14.54, quantity: 1, unitQty: "יחידות" },
      { barcode: "7290002053088", name: "אטריות ביצים מס 8 200 גר", price: 7.4, quantity: 200, unitQty: "גרם" },
      { barcode: "7290015603188", name: "איטריות ביצים מזרח ומערב 454 גרם", price: 10.9, quantity: 454, unitQty: "גרם" },
      { barcode: "7290110115227", name: "קוקה-קולה זירו בקבוק 1.5 ליטר", price: 8.3, quantity: 1.5, unitQty: "ליטר" },
      { barcode: "7290019056454", name: "קולה אר סי 1.5 ליטר", price: 7.6, quantity: 1.5, unitQty: "ליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "tiv_taam",
    storeId: "502",
    fileName: "tt.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290110115227", name: "קוקה קולה 1.5 ליטר", price: 8.5, quantity: 1.5, unitQty: "ליטר" }, // omits "זירו" in title, still Zero via cross-chain!
      { barcode: "7290019056454", name: "אר.סי קולה 1.5 ליטר", price: 7.3, quantity: 1.5, unitQty: "ליטר" },
    ],
  });

  const comp = compareBasket(
    db,
    [
      { query: "ביצים L 12", quantity: 1 },
      { query: "קולה זירו 1.5 ליטר", quantity: 1 },
    ],
    { mode: "cheapest_alternative", channel: "online", deliveryOnly: true },
  );
  assert.equal(comp.items[0].perChain.rami_levy.barcode, "7290001201589");
  assert.equal(comp.items[1].perChain.rami_levy.barcode, "7290110115227"); // NOT sugary RC Cola 7290019056454!
  assert.equal(comp.items[1].perChain.tiv_taam.barcode, "7290110115227");
});


test("P1/P2 polish: roast beef exact+sizeMismatch, smoked paprika exclusion, fresh thyme bunches, Coke Zero 1.5L exact preference, Wolt 650g salmon, searchProducts promo normalization", async () => {
  const { normalizeUnit } = await import("../src/db.js");

  // 5. Wolt Market 7290002332329 (650g fresh salmon at ₪152.30 = ₪234.30/kg -> inferredWeighted), while 150g roast beef at ₪33.90 stays 150g
  const woltSalmon650 = normalizeUnit({ name: "סלמון פילה נתחים טרי, 650 גרם", price: 152.3, quantity: 650, unit_qty: "גרם", is_weighted: 0 });
  assert.equal(woltSalmon650.baseSize, 1000);
  assert.equal(woltSalmon650.unitMeasure, 'ק"ג');
  assert.equal(woltSalmon650.inferredWeighted, true);
  const packRoast = normalizeUnit({ name: "פסטרמה רוסטביף יחיעם 150 גרם", price: 33.9, quantity: 150, unit_qty: "גרם", is_weighted: 0 });
  assert.equal(packRoast.baseSize, 150);
  assert.equal(packRoast.unitMeasure, "100 גרם");

  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "carrefour",
    storeId: "471",
    fileName: "cf.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290000532585", name: "רוסטביף בקר צלוי 4%", price: 147, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290015014472", name: "טימין", price: 4.9, quantity: 1, unitQty: "יחידה" },
      { barcode: "7290010002405", name: "טימין הררי 40 גרם", price: 7.9, quantity: 40, unitQty: "גרם" },
      { barcode: "7290110115869", name: "קוקה קולה זירו 1.5 ליטר", price: 8.5, quantity: 1.5, unitQty: "ליטר" },
      { barcode: "7290110115227", name: "קוקה קולה זירו בקבוק", price: 8.5, quantity: 1.5, unitQty: "ליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "shufersal",
    storeId: "413",
    fileName: "sh.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290000318530", name: "רוסטביף בקר", price: 145, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290000962559", name: "קורנית )טימין( )ק(", price: 7.9, quantity: 1, unitQty: "יחידות" },
      { barcode: "7290000134994", name: "טימין 20 גרם", price: 6.5, quantity: 20, unitQty: "גרם" },
      { barcode: "7290110115869", name: "קוקה קולה זירו 1.5 ליטר", price: 8.9, quantity: 1.5, unitQty: "ליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "keshet",
    storeId: "120",
    fileName: "ks.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "1374", name: "רוסטביף בקר", price: 109, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290011091606", name: "פפריקה מתוקה 150 גרם", price: 16.9, quantity: 150, unitQty: "גרם" },
      { barcode: "7290008417815", name: "פפריקה מתוקה מעושנת 100 גרם", price: 9.9, quantity: 100, unitQty: "גרם" },
      { barcode: "7290015014472", name: "טימין", price: 5.9, quantity: 1, unitQty: "יחידה" },
      { barcode: "7290008841924", name: "טימין 50 גר", price: 5.5, quantity: 50, unitQty: "גרם" },
      { barcode: "7290110115869", name: "קוקה קולה זירו 1.5 ליטר", price: 8.4, quantity: 1.5, unitQty: "ליטר" },
      { barcode: "7290110115227", name: "קוקה קולה זירו בקבוק", price: 8.4, quantity: 1.5, unitQty: "ליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "tiv_taam",
    storeId: "502",
    fileName: "tt.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290109580104", name: "רוסטביף פרימיום 150 גרם", price: 29.9, quantity: 150, unitQty: "גרם" },
      { barcode: "7290110115869", name: "קוקה קולה זירו 1.5 ליטר", price: 8.9, quantity: 1.5, unitQty: "ליטר" },
      { barcode: "7290110115227", name: "קוקה קולה זירו בקבוק", price: 8.9, quantity: 1.5, unitQty: "ליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "ampm",
    storeId: "668",
    fileName: "ap.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290115202434", name: "חומוס עם זעתר 375ג צבר", price: 14.9, quantity: 375, unitQty: "גרם" },
      { barcode: "40554", name: "טימין 70 גרם", price: 6.9, quantity: 70, unitQty: "גרם" },
      { barcode: "7290110115227", name: "קוקה קולה זירו בקבוק", price: 9.5, quantity: 1.5, unitQty: "ליטר" },
    ],
  });
  upsertChainPrices(db, {
    chain: "rami_levy",
    storeId: "039",
    fileName: "rl.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290122182170", name: "טימין", price: 4.9, quantity: 1, unitQty: "יח'" },
      { barcode: "7290110115227", name: "קוקה קולה זירו בקבוק", price: 7.9, quantity: 1.5, unitQty: "ליטר" },
    ],
  });
  upsertChainPromos(db, {
    chain: "ampm",
    promos: [
      { promoId: "0013409935", barcode: "7290115202434", description: "סלטי צבר חומוס/ירקות  השני ב 50%", minQty: 1, discountedPrice: 7.45 },
    ],
  });

  // 1. Roast beef exact matches carrefour 7290000532585 and flags/excludes 150g outlier from commonItemsTotal
  const roastExact = compareBasket(db, [{ query: "רוסטביף בקר", quantity: 1 }], { mode: "exact", channel: "online", deliveryOnly: true });
  assert.equal(roastExact.items[0].perChain.carrefour?.barcode, "7290000532585");
  assert.equal(roastExact.items[0].sizeMismatch, true);
  assert.equal(roastExact.items[0].perChain.tiv_taam?.sizeMismatch, true);
  assert.equal(roastExact.commonItemsCount, 0); // excluded from unnormalized commonItemsTotal!

  // 2. Sweet paprika excludes smoked (מעושנת) in both cheapest_alternative and exact.cheaperSwap
  const papAlt = compareBasket(db, [{ query: "פפריקה מתוקה", quantity: 1 }], { mode: "cheapest_alternative", channel: "online", deliveryOnly: true });
  assert.equal(papAlt.items[0].perChain.keshet?.barcode, "7290011091606");
  const papExact = compareBasket(db, [{ query: "פפריקה מתוקה", quantity: 1 }], { mode: "exact", channel: "online", deliveryOnly: true });
  assert.equal(papExact.items[0].perChain.keshet?.cheaperSwap ?? null, null);

  // 3. Fresh thyme picks fresh bunches / 70g clamshell over 20-50g dried jars
  const thymeComp = compareBasket(db, [{ query: "טימין טרי", quantity: 1 }], { mode: "cheapest_alternative", channel: "online", deliveryOnly: true });
  assert.equal(thymeComp.items[0].perChain.carrefour?.barcode, "7290015014472");
  assert.equal(thymeComp.items[0].perChain.shufersal?.barcode, "7290000962559");
  assert.equal(thymeComp.items[0].perChain.keshet?.barcode, "7290015014472");
  assert.equal(thymeComp.items[0].perChain.ampm?.barcode, "40554");
  assert.equal(thymeComp.items[0].perChain.rami_levy?.barcode, "7290122182170");

  // 4. Coke Zero 1.5L exact prefers 7290110115869 ("1.5 ליטר" in title) at chains carrying it
  const colaExact = compareBasket(db, [{ query: "קולה זירו 1.5 ליטר", quantity: 1 }], { mode: "exact", channel: "online", deliveryOnly: true });
  assert.equal(colaExact.items[0].perChain.carrefour?.barcode, "7290110115869");
  assert.equal(colaExact.items[0].perChain.shufersal?.barcode, "7290110115869");
  assert.equal(colaExact.items[0].perChain.keshet?.barcode, "7290110115869");
  assert.equal(colaExact.items[0].perChain.tiv_taam?.barcode, "7290110115869");

  // 6. searchProducts normalizes "השני ב 50%" to minQty: 2 with blended bundle total (22.35) and per-100g (2.98)
  const humus = searchProducts(db, "7290115202434")[0];
  assert.equal(humus.prices.ampm.promos[0].promoId, "0013409935");
  assert.equal(humus.prices.ampm.promos[0].minQty, 2);
  assert.equal(humus.prices.ampm.promos[0].discountRate, 50);
  assert.equal(humus.prices.ampm.promos[0].discountedPrice, 22.35);
  assert.equal(humus.prices.ampm.promos[0].discountedPricePerMida, 2.98);
  assert.equal(humus.cheapestPrice, 14.9); // qty=1 must NOT apply minQty=2 promo
});


test("3 edge cases: herb 3-tier fallback (dried jar over 1kg bulk), reversed-order salmon scoring, and blended second-item bundle promo", async () => {
  const { normalizeUnit } = await import("../src/db.js");

  // All 5 Wolt Market fresh fish SKUs normalize to weighted ק"ג (baseSize: 1000)
  for (const row of [
    { name: "פילה סלמון נתחים טרי, 220 גרם", price: 186, quantity: 220, unit_qty: "גרם", is_weighted: 0 },
    { name: "דג פילה סלמון טרי, (140x2 גרם), 280 גרם", price: 219.64, quantity: 280, unit_qty: "גרם", is_weighted: 0 },
    { name: "סלמון פילה נתחים טרי, 650 גרם", price: 152.3, quantity: 650, unit_qty: "גרם", is_weighted: 0 },
    { name: "דג פילה לברק טרי, (110x2 גרם), 220 גרם", price: 265.91, quantity: 220, unit_qty: "גרם", is_weighted: 0 },
    { name: "דג פילה דניס טרי, (110x2 גרם), 220 גרם", price: 220.45, quantity: 220, unit_qty: "גרם", is_weighted: 0 },
  ]) {
    const u = normalizeUnit(row);
    assert.equal(u.baseKind, "weight");
    assert.equal(u.baseSize, 1000);
    assert.equal(u.unitMeasure, 'ק"ג');
    assert.equal(u.inferredWeighted, true);
  }

  const db = initDb(":memory:");
  upsertChainPrices(db, {
    chain: "tiv_taam",
    storeId: "502",
    fileName: "tt.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      // No fresh bunch — only 40g dried jar (Tier 2) and 1kg weighted bulk (Tier 3)
      { barcode: "7290010002405", name: "טימין הררי 40 גרם", price: 12.9, quantity: 40, unitQty: "גרם" },
      { barcode: "3213887", name: "טימין במשקל", price: 130, isWeighted: 1, unitQty: 'ק"ג' },
    ],
  });
  upsertChainPrices(db, {
    chain: "carrefour",
    storeId: "471",
    fileName: "cf.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290015014472", name: "טימין", price: 4.9, quantity: 1, unitQty: "יחידה" },
      { barcode: "7290010002405", name: "טימין הררי 40 גרם", price: 9.9, quantity: 40, unitQty: "גרם" },
      { barcode: "3535", name: "פילה עוף טרי", price: 44.9, isWeighted: 1, unitQty: 'ק"ג' },
      { barcode: "7290000027995", name: "פילה סלמון שלם טרי.", price: 99.9, isWeighted: 1, unitQty: 'ק"ג' },
    ],
  });
  upsertChainPrices(db, {
    chain: "wolt_market",
    storeId: "001",
    fileName: "wm.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290018024300", name: "טימין (קורנית)", price: 5.9, quantity: 70, unitQty: "גרם" },
      { barcode: "7290002042655", name: "פילה סלמון נתחים טרי, 220 גרם", price: 186, quantity: 220, unitQty: "גרם" },
      { barcode: "7290002332329", name: "סלמון פילה נתחים טרי, 650 גרם", price: 152.3, quantity: 650, unitQty: "גרם" },
      { barcode: "7290009990001", name: "סלמון פילה קפוא 500 גרם", price: 69.9, quantity: 500, unitQty: "גרם" },
      { barcode: "7290009990002", name: "סלמון פילה מעושן 200 גרם", price: 39.9, quantity: 200, unitQty: "גרם" },
      { barcode: "7290009990003", name: "פילה עוף טרי 500 גרם", price: 29.9, quantity: 500, unitQty: "גרם" },
    ],
  });
  upsertChainPrices(db, {
    chain: "ampm",
    storeId: "668",
    fileName: "ap.gz",
    channel: "online",
    priceSource: "online_xml",
    items: [
      { barcode: "7290115202434", name: "חומוס עם זעתר 375ג צבר", price: 14.9, quantity: 375, unitQty: "גרם" },
    ],
  });
  upsertChainPromos(db, {
    chain: "ampm",
    promos: [
      { promoId: "0013409935", barcode: "7290115202434", description: "סלטי צבר חומוס/ירקות  השני ב 50%", minQty: 1, discountedPrice: 7.45, discountedPricePerMida: 1.987 },
    ],
  });

  // 1. Herb 3-tier fallback: carrefour & wolt pick Tier 1 fresh, tiv_taam falls back to Tier 2 dried jar (12.90), NOT Tier 3 1kg bulk (130.00)
  for (const mode of ["exact", "cheapest_alternative"]) {
    const thyme = compareBasket(db, [{ query: "טימין טרי", quantity: 1 }], { mode, channel: "online", deliveryOnly: true });
    assert.equal(thyme.items[0].perChain.carrefour?.barcode, "7290015014472");
    assert.equal(thyme.items[0].perChain.wolt_market?.barcode, "7290018024300");
    assert.equal(thyme.items[0].perChain.tiv_taam?.barcode, "7290010002405");
    assert.equal(thyme.items[0].perChain.tiv_taam?.lineTotal, 12.9);
  }

  // 2. Reversed word-order salmon ("סלמון פילה נתחים טרי") beats more expensive "פילה סלמון" at wolt_market in cheapest_alternative, while rejecting frozen/smoked/poultry
  const salmonAlt = compareBasket(db, [{ query: "פילה סלמון טרי", quantity: 1 }], { mode: "cheapest_alternative", channel: "online", deliveryOnly: true });
  assert.equal(salmonAlt.items[0].perChain.wolt_market?.barcode, "7290002332329");
  assert.equal(salmonAlt.items[0].perChain.wolt_market?.lineTotal, 152.3);
  assert.equal(salmonAlt.items[0].perChain.carrefour?.barcode, "7290000027995"); // never chicken 3535!

  // 3. Blended "השני ב 50%" in grocery_search + un-discounted qty=1 lineTotal with stockUpTip in compareBasket
  const humusSearch = searchProducts(db, "7290115202434")[0];
  assert.equal(humusSearch.cheapestPrice, 14.9);
  assert.equal(humusSearch.cheapestUnitPrice, 3.97);
  assert.equal(humusSearch.prices.ampm.promos[0].minQty, 2);
  assert.equal(humusSearch.prices.ampm.promos[0].discountedPrice, 22.35);
  assert.equal(humusSearch.prices.ampm.promos[0].discountedPricePerMida, 2.98);

  const humusCmp = compareBasket(db, [{ query: "7290115202434", quantity: 1 }], { mode: "exact", channel: "online", deliveryOnly: true });
  assert.equal(humusCmp.items[0].perChain.ampm.lineTotal, 14.9);
  assert.equal(humusCmp.items[0].perChain.ampm.stockUpTip.buyQty, 2);
  assert.equal(humusCmp.items[0].perChain.ampm.stockUpTip.bundleTotal, 22.35);
  assert.equal(humusCmp.items[0].perChain.ampm.stockUpTip.savingsPercent, 25);
});


test("Shufersal response classifier & cart parser: 302 login redirect, 403 WAF block, 200 JSON cart, and 200 Hybris HTML cart fragment", async () => {
  const { classifyShufersalResponse, parseShufersalCartPayload } = await import("../src/shufersal.js");

  // 1. 302 redirect to /login -> session-expired reconnect prompt
  assert.throws(
    () =>
      classifyShufersalResponse({
        status: 302,
        url: "https://www.shufersal.co.il/online/he/cart/load?restoreCart=true",
        location: "/online/he/login",
        contentType: "text/html",
        text: "",
        method: "GET",
        path: "/cart/load?restoreCart=true",
        allowHtml: true,
      }),
    /session expired.*redirected to login/i,
  );

  // 2. 403 / WAF HTML page -> distinct blocked/WAF error without claiming session expired
  assert.throws(
    () =>
      classifyShufersalResponse({
        status: 403,
        url: "https://www.shufersal.co.il/online/he/cart/load?restoreCart=true",
        contentType: "text/html;charset=UTF-8",
        text: "<html><head><title>Access Denied</title></head><body>Request blocked</body></html>",
        method: "GET",
        path: "/cart/load?restoreCart=true",
        allowHtml: true,
      }),
    (err) => /blocked by WAF/i.test(err.message) && /Access Denied/i.test(err.message) && !/expired/i.test(err.message),
  );

  // 3a. 200 valid cart JSON -> normalized cart totals and entries
  const jsonClassified = classifyShufersalResponse({
    status: 200,
    url: "https://www.shufersal.co.il/online/he/cart/load",
    contentType: "application/json;charset=UTF-8",
    text: JSON.stringify({
      subTotal: { value: 43.3 },
      deliveryCost: { value: 35.9 },
      entries: [
        { entryNumber: 0, product: { code: "P_7290110115869", name: "קוקה קולה זירו 1.5 ליטר" }, quantity: 2, basePrice: { value: 8.5 }, totalPrice: { value: 17.0 } },
        { entryNumber: 1, product: { code: "P_7296073049654", name: "טבעות זיתים ירוקים" }, quantity: 1, basePrice: { value: 26.3 }, totalPrice: { value: 26.3 } },
      ],
    }),
    method: "GET",
    path: "/cart/load",
    allowHtml: true,
  });
  const parsedJson = parseShufersalCartPayload(jsonClassified);
  assert.equal(parsedJson.itemCount, 2);
  assert.equal(parsedJson.subtotal, 43.3);
  assert.equal(parsedJson.deliveryFee, 35.9);
  assert.equal(parsedJson.totalWithDelivery, 79.2);
  assert.equal(parsedJson.entries[0].barcode, "7290110115869");

  // 3b. 200 Hybris HTML mini-cart fragment (what Shufersal /cart/load?restoreCart=true returns)
  const htmlFixture = `
    <div class="groupKeyDirect hidden">
      <div class="miglog-prod" data-product-code="P_7296073049654" data-entry-number="8" data-entry-qty="1.0">
        <h3 class="miglog-text3 miglog-prod-name"><a title="טבעות זיתים ירוקים" data-product-code="P_7296073049654">טבעות זיתים ירוקים</a></h3>
      </div>
      <div class="miglog-prod" data-product-code="P_9011128" data-entry-number="20" data-entry-qty="1.0">
        <h3 class="miglog-text3 miglog-prod-name"><a title="נתחי דג סלמון טרי שופרסל" data-product-code="P_9011128">נתחי דג סלמון טרי שופרסל</a></h3>
      </div>
      <span>דמי שירות במשלוח</span><span class="infoSubText">35.90<small>₪</small></span>
      <script>
        var dySyncCart = {"name":"Sync cart","properties":{"dyType":"sync-cart-v1","value":"109.84","currency":"ILS","cart":[{"quantity":1,"productId":"P_7296073049654","itemPrice":13.9},{"quantity":600,"productId":"P_9011128","itemPrice":95.94}]}};
      </script>
    </div>
  `;
  const htmlClassified = classifyShufersalResponse({
    status: 200,
    url: "https://www.shufersal.co.il/online/he/cart/load?restoreCart=true",
    contentType: "text/html;charset=UTF-8",
    text: htmlFixture,
    method: "GET",
    path: "/cart/load?restoreCart=true",
    allowHtml: true,
  });
  const parsedHtml = parseShufersalCartPayload(htmlClassified);
  assert.equal(parsedHtml.itemCount, 2);
  assert.equal(parsedHtml.subtotal, 109.84);
  assert.equal(parsedHtml.deliveryFee, 35.9);
  assert.equal(parsedHtml.totalWithDelivery, 145.74);
  assert.equal(parsedHtml.entries[0].entryNumber, 8);
  assert.equal(parsedHtml.entries[0].barcode, "7296073049654");
  assert.equal(parsedHtml.entries[0].name, "טבעות זיתים ירוקים");
  assert.equal(parsedHtml.entries[0].totalPrice, 13.9);
  assert.equal(parsedHtml.entries[1].entryNumber, 20);
  assert.equal(parsedHtml.entries[1].quantity, 0.6); // 600g -> 0.6 kg
  assert.equal(parsedHtml.entries[1].weighted, true);
  assert.equal(parsedHtml.entries[1].totalPrice, 95.94);
});


test("Selfpoint strict barcode/non-organic matcher, Shufersal slot Israel-time formatting, and Shufersal 35.90 delivery fee", async () => {
  const { pickBestSelfpointMatch } = await import("../src/selfpoint.js");
  const { formatShufersalSlot } = await import("../src/shufersal.js");
  const { estimateDeliveryFee } = await import("../src/db.js");

  // 1. Selfpoint barcode mode never returns fuzzy wrong SKU or <=0.50 dummy promo SKU
  const fuzzyOnly = [
    { id: 2859161, barcode: "7290001111111", name: "האופה– טורטייה שמינייה", price: 10.9, inStock: true },
    { id: 19772868, barcode: "7290104726712", name: "מבצע קופון", price: 0.1, inStock: true },
  ];
  assert.equal(pickBestSelfpointMatch("7290104726712", fuzzyOnly, { isBarcode: true }), null);

  const exactList = [
    ...fuzzyOnly,
    { id: 999001, barcode: "7290104726712", name: "מארז מילקי שוקולד שמינייה", price: 21.9, inStock: true },
  ];
  assert.equal(pickBestSelfpointMatch("7290104726712", exactList, { isBarcode: true })?.id, 999001);

  // Text mode prefers non-organic over organic unless requested
  const produceList = [
    { id: 20124737, barcode: "1", name: "עגבניה אורגני של אוד", price: 17.9, inStock: true },
    { id: 1985500, barcode: "2", name: "עגבניה", price: 8.9, inStock: true },
  ];
  assert.equal(pickBestSelfpointMatch("עגבניה", produceList, { isBarcode: false })?.id, 1985500);
  assert.equal(pickBestSelfpointMatch("עגבניה אורגני", produceList, { isBarcode: false })?.id, 20124737);
  // Never pick "בטעם בננה" protein powder over organic bananas when non-organic isn't listed
  const bananaList = [
    { id: 19656960, barcode: "10", name: "אבקת חלבון בטעם בננה", price: 89.9, inStock: true },
    { id: 1963629, barcode: "11", name: "בננה אורגנית", price: 19.9, inStock: true },
  ];
  assert.equal(pickBestSelfpointMatch("בננה", bananaList, { isBarcode: false })?.id, 1963629);

  // 2. Shufersal delivery slot epoch-ms formatting in Asia/Jerusalem
  const formatted = formatShufersalSlot({
    code: "148475991",
    fromHour: 1797318000000,
    toHour: 1797325200000,
    price: { value: 35.9 },
  });
  assert.equal(formatted.date, "2026-12-15");
  assert.equal(formatted.from, "09:00");
  assert.equal(formatted.to, "11:00");
  assert.equal(formatted.fee, 35.9);

  // 3. Shufersal delivery fee estimate matches live 35.90
  assert.equal(estimateDeliveryFee("shufersal", 350), 35.9);
  assert.equal(estimateDeliveryFee("shufersal", 800), 35.9);

  // 4. Selfpoint (Tiv Taam / Freshmarket) delivery slot parser
  const { parseSelfpointDeliverySlot } = await import("../src/selfpoint.js");
  const spSlot = parseSelfpointDeliverySlot({
    id: 897204,
    dayInWeek: 6,
    from: "1970-01-01T12:30:00.000Z",
    to: "1970-01-01T14:30:00.000Z",
    deliveryTimePrice: 29.9,
    deliveryTimeProductId: 1966627,
    branchAreaId: 2429,
  });
  assert.equal(spSlot.code, "897204");
  assert.equal(spSlot.dayOfWeek, "Sat");
  assert.equal(spSlot.from, "12:30");
  assert.equal(spSlot.to, "14:30");
  assert.equal(spSlot.fee, 29.9);
  assert.equal(spSlot.areaId, 2429);

  // 5. Active-order edit & slot-booking helpers validate inputs cleanly
  const { openRamiLevyOrderForEdit, cancelRamiLevyOrderEdit, parseRamiLevySlotCode } = await import("../src/ramilevy.js");
  const { openShufersalOrderForEdit, selectShufersalDeliverySlot } = await import("../src/shufersal.js");
  await assert.rejects(() => openRamiLevyOrderForEdit("abc"), /Invalid Rami Levy orderId/);
  await assert.rejects(() => cancelRamiLevyOrderEdit("0"), /Invalid Rami Levy orderId/);
  await assert.rejects(() => openShufersalOrderForEdit(""), /orderId is required/);
  await assert.rejects(() => selectShufersalDeliverySlot(""), /slotCode is required/);
  assert.deepEqual(parseRamiLevySlotCode("2026-12-15|54"), { supplyDate: "2026-12-15", stripId: 54 });
  assert.throws(() => parseRamiLevySlotCode("bad-code"), /Invalid Rami Levy slotCode/);
});

test("parallel syncs of the same chain share one download", async (t) => {
  const { syncAll } = await import("../src/feeds.js");
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new Error("no network in tests");
  };
  t.after(() => (globalThis.fetch = realFetch));
  const db = initDb(":memory:");
  const [first, second] = await Promise.all([syncAll({ chains: ["wolt_market"], db }), syncAll({ chains: ["wolt_market"], db })]);
  assert.equal(calls, 1);
  assert.match(first[0].error, /no network/);
  assert.deepEqual(second, first);
  await syncAll({ chains: ["wolt_market"], db });
  assert.equal(calls, 2);
});
