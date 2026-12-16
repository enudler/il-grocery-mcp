import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./db.js";
import { verifyRamiLevyCredentials } from "./ramilevy.js";
import { loginShufersal } from "./shufersal.js";
import { loginSelfpoint, verifySelfpointToken } from "./selfpoint.js";
import { verifyHaziHinamCookie } from "./hazihinam.js";

const OAUTH_FILE = path.join(DATA_DIR, "oauth.json");
const ACCESS_TTL_SEC = 30 * 24 * 3600;
const REFRESH_TTL_SEC = 90 * 24 * 3600;
const FLOW_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const CONNECT_TTL_MS = 15 * 60 * 1000;
const MAX_EPHEMERAL = 500;
const MAX_STORED = 2000;
const MAX_CLIENTS = 200;
const MAX_CONNECT_ATTEMPTS = 5;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 40;

const rand = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const sha256b64url = (s) => crypto.createHash("sha256").update(s).digest("base64url");
// Tokens are stored under this, never as themselves. Hex, so a key that is not 64 hex chars is an entry saved before hashing.
const tokenKey = (token) => crypto.createHash("sha256").update(String(token ?? "")).digest("hex");
const isTokenKey = (k) => /^[0-9a-f]{64}$/.test(k);
const safeEq = (a, b) => {
  const ba = Buffer.from(String(a ?? ""));
  const bb = Buffer.from(String(b ?? ""));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};
const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

// Keys come from callers (bearer tokens, client ids): without a prototype, "constructor" is not a key.
const lookup = (saved) => Object.assign(Object.create(null), saved);

function loadStore() {
  let p = {};
  try {
    p = JSON.parse(fs.readFileSync(OAUTH_FILE, "utf8"));
  } catch {}
  const hashed = (saved = {}) => lookup(Object.fromEntries(Object.entries(saved).map(([k, v]) => [isTokenKey(k) ? k : tokenKey(k), v])));
  const plain = [p.tokens, p.refreshes].some((m) => Object.keys(m ?? {}).some((k) => !isTokenKey(k)));
  return { plain, clients: lookup(p.clients), sessions: lookup(p.sessions), tokens: hashed(p.tokens), refreshes: hashed(p.refreshes) };
}

const { plain: hadPlainTokens, ...store } = loadStore();

const STATIC_SESSION_ID = "local";

export function dropSoonestToExpire(map, max) {
  const soonestFirst = Object.keys(map).sort((x, y) => map[x].expiresAt - map[y].expiresAt);
  for (const k of soonestFirst.slice(0, Math.max(0, soonestFirst.length - max))) delete map[k];
}

function saveStore() {
  const now = Date.now();
  for (const map of [store.tokens, store.refreshes]) {
    for (const [k, v] of Object.entries(map)) if (now > v.expiresAt) delete map[k];
    dropSoonestToExpire(map, MAX_STORED);
  }
  const kept = new Set([STATIC_SESSION_ID]);
  for (const v of [...Object.values(store.tokens), ...Object.values(store.refreshes)]) kept.add(v.sessionId);
  for (const sid of Object.keys(store.sessions)) {
    if (!kept.has(sid)) delete store.sessions[sid];
  }
  atomicWriteJson(OAUTH_FILE, store);
}

if (hadPlainTokens) saveStore();

// Evicting a refresh token would let the sweep above delete that user's linked store accounts, so a full table refuses newcomers.
const signInsFull = (now = Date.now()) => Object.values(store.refreshes).filter((r) => now <= r.expiresAt).length >= MAX_STORED;

const flows = new Map();
const codes = new Map();
const connectTokens = new Map();

function pruneEphemeral() {
  const now = Date.now();
  for (const [k, v] of flows) if (now - v.createdAt > FLOW_TTL_MS) flows.delete(k);
  for (const [k, v] of codes) if (now > v.expiresAt) codes.delete(k);
  for (const [k, v] of connectTokens) if (now > v.expiresAt) connectTokens.delete(k);
}

function capMap(map) {
  while (map.size >= MAX_EPHEMERAL) map.delete(map.keys().next().value);
}

const hits = new Map();

/** True when this caller has used up its share of sign-up / sign-in requests for the window. */
export function rateLimited(req, now = Date.now()) {
  const trusted = (process.env.CLIENT_IP_HEADER || "").toLowerCase();
  const ip = String((trusted && req.headers?.[trusted]) || req.socket?.remoteAddress || "").split(",")[0].trim();
  let rec = hits.get(ip);
  if (!rec || now > rec.resetAt) {
    capMap(hits);
    hits.set(ip, (rec = { count: 0, resetAt: now + RATE_WINDOW_MS }));
  }
  return ++rec.count > RATE_MAX;
}

export function getIssuer(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, "");
  const proto = (req?.headers?.["x-forwarded-proto"] || "http").split(",")[0].trim();
  const host = req?.headers?.["x-forwarded-host"] || req?.headers?.host || "localhost:3000";
  return `${proto}://${host}`;
}

export function isAllowedRedirectUri(uri) {
  try {
    const u = new URL(uri);
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) return true;
    return false;
  } catch {
    return false;
  }
}

export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version",
    "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
  };
}

function sendJson(req, res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders() });
  res.end(req.method === "HEAD" ? undefined : JSON.stringify(obj));
}

function sendHtml(res, status, html) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY" });
  res.end(html);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readRawBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += buf.length;
      if (size > limit) {
        req.destroy();
        reject(new HttpError(413, "Request body too large"));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function readJson(req, limit) {
  const raw = await readRawBody(req, limit);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

async function readParams(req) {
  const ct = (req.headers["content-type"] || "").toLowerCase();
  if (ct.includes("application/json")) return (await readJson(req)) ?? {};
  const out = {};
  for (const [k, v] of new URLSearchParams(await readRawBody(req))) out[k] = v;
  return out;
}

function renderStoreForms({ action, hiddenName, hiddenVal, error = "", heading = "Israeli Grocery MCP", sub = "", showGuestButton = false }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" type="image/png" href="/favicon.png" />
  <title>${esc(heading)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
           background: #f8fafc; color: #0f172a; min-height: 100vh; display: grid; place-items: center; padding: 20px; }
    .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 28px;
            width: 100%; max-width: 420px; box-shadow: 0 10px 30px rgba(15,23,42,.06); }
    .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
    .logo { width: 32px; height: 32px; border-radius: 8px; }
    h1 { margin: 0; font-size: 19px; font-weight: 700; color: #0f172a; }
    p.sub { margin: 0 0 20px; font-size: 13.5px; color: #475569; line-height: 1.5; }
    .btn { width: 100%; padding: 11px 14px; font-size: 14px; font-weight: 600; border: 0; border-radius: 10px;
           background: #059669; color: #fff; cursor: pointer; transition: background .15s; }
    .btn:hover { background: #047857; }
    .btn-dark { background: #0f172a; }
    .btn-dark:hover { background: #1e293b; }
    .divider { display: flex; align-items: center; gap: 10px; margin: 20px 0 14px; color: #94a3b8; font-size: 12px; font-weight: 500; }
    .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: #e2e8f0; }
    .tabs { display: grid; grid-template-columns: repeat(5, 1fr); gap: 4px; background: #f1f5f9; padding: 4px; border-radius: 10px; margin-bottom: 16px; }
    .tab { border: 0; background: transparent; padding: 8px 2px; border-radius: 7px; font-size: 11px; font-weight: 600;
           color: #475569; cursor: pointer; }
    .tab.active { background: #fff; color: #0f172a; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
    .panel { display: none; }
    .panel.active { display: block; }
    label { display: block; font-size: 12px; font-weight: 600; color: #334155; margin-bottom: 5px; }
    input[type=text], input[type=email], input[type=password] {
      width: 100%; padding: 10px 12px; font-size: 14px; border-radius: 9px;
      border: 1px solid #cbd5e1; background: #fff; color: #0f172a; margin-bottom: 12px; }
    input:focus { outline: none; border-color: #059669; box-shadow: 0 0 0 3px rgba(5,150,105,.12); }
    .steps { margin: 0 0 12px; padding-left: 18px; font-size: 12.5px; color: #475569; line-height: 1.6; }
    .steps a { color: #059669; font-weight: 600; text-decoration: none; }
    .codebox { display: flex; align-items: center; gap: 6px; background: #f8fafc; border: 1px solid #cbd5e1;
               border-radius: 8px; padding: 6px 8px; margin-bottom: 12px; }
    .codebox code { flex: 1; font-size: 11px; color: #0f172a; word-break: break-all; font-family: ui-monospace, SFMono-Regular, monospace; }
    .copy-btn { width: auto; padding: 6px 10px; font-size: 12px; font-weight: 600; border: 1px solid #cbd5e1;
                border-radius: 6px; background: #fff; color: #0f172a; cursor: pointer; white-space: nowrap; }
    .copy-btn:hover { background: #f1f5f9; }
    .err { background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; padding: 10px 12px;
           border-radius: 9px; font-size: 13px; margin-bottom: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <img class="logo" src="/favicon.png" alt="" />
      <h1>${esc(heading)}</h1>
    </div>
    <p class="sub">${sub}</p>
    ${error ? `<div class="err">${esc(error)}</div>` : ""}

    ${
      showGuestButton
        ? `<form method="POST" action="${esc(action)}">
            <input type="hidden" name="${esc(hiddenName)}" value="${esc(hiddenVal)}" />
            <input type="hidden" name="mode" value="guest" />
            <button type="submit" class="btn">Continue — Price Comparison Only</button>
          </form>
          <div class="divider">Or link a store account (optional)</div>`
        : ""
    }

    <div class="tabs" role="tablist">
      <button type="button" class="tab active" onclick="showTab('shufersal', this)">Shufersal</button>
      <button type="button" class="tab" onclick="showTab('ramilevy', this)">Rami Levy</button>
      <button type="button" class="tab" onclick="showTab('hazihinam', this)">Hazi Hinam</button>
      <button type="button" class="tab" onclick="showTab('tivtaam', this)">Tiv Taam</button>
      <button type="button" class="tab" onclick="showTab('freshmarket', this)">Freshmarket</button>
    </div>

    <form method="POST" action="${esc(action)}">
      <input type="hidden" name="${esc(hiddenName)}" value="${esc(hiddenVal)}" />
      <input type="hidden" name="mode" value="stores" />

      <div id="tab-shufersal" class="panel active">
        <label for="sh_email">Shufersal Email</label>
        <input id="sh_email" name="sh_email" type="email" autocomplete="email" placeholder="you@example.com" />
        <label for="sh_pass">Shufersal Password</label>
        <input id="sh_pass" name="sh_pass" type="password" autocomplete="current-password" placeholder="••••••••" />
      </div>

      <div id="tab-ramilevy" class="panel">
        <ol class="steps">
          <li>Log in on <a href="https://www.rami-levy.co.il/he/online/market" target="_blank" rel="noopener">rami-levy.co.il ↗</a></li>
          <li>Open DevTools Console (<code>Cmd+Option+J</code>) and run:</li>
        </ol>
        <div class="codebox">
          <code id="rlCmd">copy(JSON.parse(localStorage.ramilevy).authuser.user.token)</code>
          <button type="button" class="copy-btn" onclick="navigator.clipboard.writeText(document.getElementById('rlCmd').textContent);this.textContent='Copied!';setTimeout(()=>this.textContent='Copy',1500)">Copy</button>
        </div>
        <label for="rl_token">Paste copied token</label>
        <input id="rl_token" name="rl_token" type="text" placeholder="eyJhbGciOi..." />
      </div>

      <div id="tab-hazihinam" class="panel">
        <ol class="steps">
          <li>Log in on <a href="https://shop.hazi-hinam.co.il" target="_blank" rel="noopener">shop.hazi-hinam.co.il ↗</a> (completes reCAPTCHA in your browser)</li>
          <li>Open DevTools → Application → Cookies → <code>https://shop.hazi-hinam.co.il</code> and copy the value of <code>H_Authentication</code></li>
        </ol>
        <label for="hh_token">Paste H_Authentication cookie value</label>
        <input id="hh_token" name="hh_token" type="text" placeholder="%7B%22access_token%22..." />
      </div>

      <div id="tab-tivtaam" class="panel">
        <ol class="steps">
          <li>Log in on <a href="https://www.tivtaam.co.il" target="_blank" rel="noopener">tivtaam.co.il ↗</a> (completes reCAPTCHA in your browser)</li>
          <li>Open DevTools → Network, pick any <code>/v2/retailers/1062/</code> request, and copy the <code>Authorization: Bearer ...</code> token</li>
          <li><em>(Optional, for Orders &amp; Coupons)</em> Copy your numeric <code>userId</code> from any <code>/users/&lt;userId&gt;/</code> URL</li>
        </ol>
        <label for="tt_token">Paste Tiv Taam token</label>
        <input id="tt_token" name="tt_token" type="text" placeholder="eyJhbGciOi... or opaque token" />
        <label for="tt_user_id">User ID (optional — enables orders &amp; coupons)</label>
        <input id="tt_user_id" name="tt_user_id" type="text" placeholder="e.g. 123456" />
      </div>

      <div id="tab-freshmarket" class="panel">
        <ol class="steps">
          <li>Log in on <a href="https://www.freshmarket.co.il" target="_blank" rel="noopener">freshmarket.co.il ↗</a> (completes reCAPTCHA in your browser)</li>
          <li>Open DevTools → Network, pick any <code>/v2/retailers/1522/</code> request, and copy the <code>Authorization: Bearer ...</code> token</li>
          <li><em>(Optional, for Orders &amp; Coupons)</em> Copy your numeric <code>userId</code> from any <code>/users/&lt;userId&gt;/</code> URL</li>
        </ol>
        <label for="fm_token">Paste Freshmarket token</label>
        <input id="fm_token" name="fm_token" type="text" placeholder="eyJhbGciOi... or opaque token" />
        <label for="fm_user_id">User ID (optional — enables orders &amp; coupons)</label>
        <input id="fm_user_id" name="fm_user_id" type="text" placeholder="e.g. 123456" />
      </div>

      <button type="submit" class="btn btn-dark">Connect Store</button>
    </form>
  </div>
  <script>
    function showTab(name, btn) {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('tab-' + name).classList.add('active');
    }
  </script>
</body>
</html>`;
}

export function createConnectLink(sessionId, req) {
  pruneEphemeral();
  capMap(connectTokens);
  const tok = rand(24);
  connectTokens.set(tok, { sessionId, attempts: 0, expiresAt: Date.now() + CONNECT_TTL_MS });
  return `${getIssuer(req)}/connect?t=${tok}`;
}

export function lookupAccessToken(token, req) {
  const rec = store.tokens[tokenKey(token)];
  if (!rec) return null;
  if (Date.now() > rec.expiresAt) {
    delete store.tokens[tokenKey(token)];
    saveStore();
    return null;
  }
  const sessionId = rec.sessionId;
  if (!store.sessions[sessionId]) store.sessions[sessionId] = {};
  return {
    sessionId,
    data: store.sessions[sessionId],
    createConnectUrl: () => createConnectLink(sessionId, req),
  };
}

// Static-token callers share one persistent session, so store accounts linked via /connect survive restarts.
export function staticSession(req) {
  const sessionId = STATIC_SESSION_ID;
  if (!store.sessions[sessionId]) store.sessions[sessionId] = {};
  return { sessionId, data: store.sessions[sessionId], createConnectUrl: () => createConnectLink(sessionId, req) };
}

async function linkStoreCredentials(params, targetSession, { requireAtLeastOne = false } = {}) {
  const rlToken = String(params.rl_token || "").trim();
  const shEmail = String(params.sh_email || "").trim();
  const shPass = String(params.sh_pass || "");
  const hhToken = String(params.hh_token || "").trim();
  const ttToken = String(params.tt_token || "").trim();
  const ttUserId = String(params.tt_user_id || "").trim();
  const ttEmail = String(params.tt_email || "").trim();
  const ttPass = String(params.tt_pass || "");
  const fmToken = String(params.fm_token || "").trim();
  const fmUserId = String(params.fm_user_id || "").trim();
  const fmEmail = String(params.fm_email || "").trim();
  const fmPass = String(params.fm_pass || "");

  let linkedAny = false;
  if (rlToken) {
    await verifyRamiLevyCredentials({ apiKey: rlToken, ecomToken: rlToken });
    targetSession.ramiLevy = { apiKey: rlToken, ecomToken: rlToken };
    linkedAny = true;
  }
  if (shEmail && shPass) {
    targetSession.shufersal = await loginShufersal(shEmail, shPass);
    linkedAny = true;
  }
  if (hhToken) {
    targetSession.hazi_hinam = await verifyHaziHinamCookie(hhToken);
    linkedAny = true;
  }
  if (ttToken) {
    targetSession.tiv_taam = await verifySelfpointToken("tiv_taam", ttToken, { userId: ttUserId || null });
    linkedAny = true;
  } else if (ttEmail && ttPass) {
    targetSession.tiv_taam = await loginSelfpoint("tiv_taam", ttEmail, ttPass);
    linkedAny = true;
  }
  if (fmToken) {
    targetSession.freshmarket = await verifySelfpointToken("freshmarket", fmToken, { userId: fmUserId || null });
    linkedAny = true;
  } else if (fmEmail && fmPass) {
    targetSession.freshmarket = await loginSelfpoint("freshmarket", fmEmail, fmPass);
    linkedAny = true;
  }
  if (requireAtLeastOne && !linkedAny) {
    throw new Error("Please enter credentials for at least one supermarket.");
  }
}

export function wwwAuthenticateHeader(req) {
  const issuer = getIssuer(req);
  return `Bearer realm="il-grocery", resource_metadata="${issuer}/.well-known/oauth-protected-resource"`;
}

export async function handleOAuthRequest(req, res, url) {
  pruneEphemeral();
  const issuer = getIssuer(req);

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      res.end();
      return true;
    }

    // RFC 9728 Protected Resource Metadata (GET + HEAD)
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      sendJson(req, res, 200, {
        resource: `${issuer}/mcp`,
        authorization_servers: [issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: ["grocery"],
      });
      return true;
    }

    // RFC 8414 Authorization Server Metadata (GET + HEAD)
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (url.pathname === "/.well-known/oauth-authorization-server" ||
        url.pathname === "/.well-known/oauth-authorization-server/mcp")
    ) {
      sendJson(req, res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["grocery"],
      });
      return true;
    }

    const limitedPath =
      url.pathname === "/register" || url.pathname === "/token" || url.pathname.startsWith("/authorize") || (url.pathname === "/connect" && req.method === "POST");
    if (limitedPath && rateLimited(req)) {
      res.writeHead(429, { "Retry-After": String(RATE_WINDOW_MS / 1000), ...corsHeaders() });
      res.end("Too many requests, try again later.");
      return true;
    }

    // Decoupled 1-time /connect?t=... store linking page
    if (req.method === "GET" && url.pathname === "/connect") {
      const tok = url.searchParams.get("t") || "";
      const entry = connectTokens.get(tok);
      if (!entry || Date.now() > entry.expiresAt) {
        sendHtml(res, 400, "<h1>Link expired</h1><p>Ask your assistant to try the cart tool again for a fresh link.</p>");
        return true;
      }
      sendHtml(
        res,
        200,
        renderStoreForms({
          action: "/connect",
          hiddenName: "t",
          hiddenVal: tok,
          heading: "Link Your Supermarket Account",
          sub: "Connect Shufersal, Rami Levy, Tiv Taam, or Freshmarket to your active chat session — no need to re-add the MCP.",
          showGuestButton: false,
        }),
      );
      return true;
    }

    if (req.method === "POST" && url.pathname === "/connect") {
      const params = await readParams(req);
      const tok = String(params.t || "");
      const entry = connectTokens.get(tok);
      if (!entry || Date.now() > entry.expiresAt) {
        sendHtml(res, 400, "<h1>Link expired</h1><p>Ask your assistant to try the cart tool again for a fresh link.</p>");
        return true;
      }
      // Counted before the store login, so parallel submits cannot outrun the cap.
      if (++entry.attempts >= MAX_CONNECT_ATTEMPTS) connectTokens.delete(tok);
      const sess = store.sessions[entry.sessionId] ?? (store.sessions[entry.sessionId] = {});
      try {
        await linkStoreCredentials(params, sess, { requireAtLeastOne: true });
      } catch (e) {
        sendHtml(
          res,
          400,
          renderStoreForms({
            action: "/connect",
            hiddenName: "t",
            hiddenVal: tok,
            heading: "Link Your Supermarket Account",
            sub: "Connect Shufersal, Rami Levy, Hazi Hinam, Tiv Taam, or Freshmarket to your active chat session.",
            error: String(e?.message ?? e),
          }),
        );
        return true;
      }

      connectTokens.delete(tok);
      saveStore();
      sendHtml(
        res,
        200,
        `<!doctype html><html><body style="margin:0;font-family:system-ui,sans-serif;background:#06281e;color:#a7f3d0;min-height:100vh;display:grid;place-items:center;text-align:center;padding:24px"><div><h1>✓ Store Connected!</h1><p>You can close this tab and return to your chat.</p></div></body></html>`,
      );
      return true;
    }

    // RFC 7591 Dynamic Client Registration
    if (req.method === "POST" && url.pathname === "/register") {
      const body = await readParams(req);
      const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (!redirectUris.length || !redirectUris.every(isAllowedRedirectUri)) {
        sendJson(req, res, 400, { error: "invalid_redirect_uri", error_description: "Valid https or localhost redirect_uris required" });
        return true;
      }
      const authMethod = body.token_endpoint_auth_method || "none";
      const client_id = "gr_" + rand(18);
      const client_secret = authMethod === "none" ? undefined : rand(32);
      const record = {
        client_id,
        ...(client_secret ? { client_secret } : {}),
        client_name: String(body.client_name || "MCP Client").slice(0, 120),
        redirect_uris: redirectUris,
        grant_types: Array.isArray(body.grant_types) ? body.grant_types : ["authorization_code", "refresh_token"],
        response_types: Array.isArray(body.response_types) ? body.response_types : ["code"],
        token_endpoint_auth_method: authMethod,
        client_id_issued_at: Math.floor(Date.now() / 1000),
      };
      if (Object.keys(store.clients).length >= MAX_CLIENTS) {
        const now = Date.now();
        const inUse = new Set(Object.values(store.refreshes).filter((r) => now <= r.expiresAt).map((r) => r.clientId));
        const idle = Object.values(store.clients)
          .filter((c) => !inUse.has(c.client_id))
          .sort((a, b) => (a.client_id_issued_at ?? 0) - (b.client_id_issued_at ?? 0))[0];
        if (!idle) {
          sendJson(req, res, 503, { error: "temporarily_unavailable", error_description: "Client registration is full" });
          return true;
        }
        delete store.clients[idle.client_id];
      }
      store.clients[client_id] = record;
      saveStore();
      sendJson(req, res, 201, record);
      return true;
    }

    if (req.method === "GET" && url.pathname === "/authorize") {
      const responseType = url.searchParams.get("response_type");
      const clientId = url.searchParams.get("client_id") || "";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const state = url.searchParams.get("state") || "";
      const codeChallenge = url.searchParams.get("code_challenge") || "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";
      const scope = url.searchParams.get("scope") || "grocery";

      const client = store.clients[clientId];
      if (responseType !== "code" || !client || !isAllowedRedirectUri(redirectUri) || !client.redirect_uris.includes(redirectUri)) {
        sendHtml(res, 400, "<h1>Invalid authorization request</h1>");
        return true;
      }
      if (!client.client_secret && !codeChallenge) {
        sendHtml(res, 400, "<h1>PKCE code_challenge is required</h1>");
        return true;
      }
      if (codeChallenge && codeChallengeMethod !== "S256") {
        sendHtml(res, 400, "<h1>Only S256 PKCE is supported</h1>");
        return true;
      }
      capMap(flows);
      const flowId = rand(24);
      flows.set(flowId, { clientId, clientName: client.client_name, redirectUri, state, codeChallenge, scope, createdAt: Date.now() });
      sendHtml(
        res,
        200,
        renderStoreForms({
          action: "/authorize/complete",
          hiddenName: "flow_id",
          hiddenVal: flowId,
          heading: "Israeli Grocery MCP",
          sub: `Connect <strong>${esc(client.client_name)}</strong> (it returns to <strong>${esc(new URL(redirectUri).host)}</strong>) to compare prices &amp; promos across Israeli supermarkets. You can link store accounts now or anytime later from chat.`,
          showGuestButton: true,
        }),
      );
      return true;
    }

    if (req.method === "POST" && url.pathname === "/authorize/complete") {
      const params = await readParams(req);
      const flow = flows.get(params.flow_id);
      if (!flow) {
        sendHtml(res, 400, "<h1>Session expired — please reconnect from your app.</h1>");
        return true;
      }

      const session = {};
      if (params.mode === "stores") {
        try {
          await linkStoreCredentials(params, session);
        } catch (e) {
          sendHtml(
            res,
            400,
            renderStoreForms({
              action: "/authorize/complete",
              hiddenName: "flow_id",
              hiddenVal: params.flow_id,
              heading: "Israeli Grocery MCP",
              sub: `Connect <strong>${esc(flow.clientName)}</strong> (it returns to <strong>${esc(new URL(flow.redirectUri).host)}</strong>) to Israeli Grocery MCP.`,
              error: String(e?.message ?? e),
              showGuestButton: true,
            }),
          );
          return true;
        }
      }

      flows.delete(params.flow_id);
      capMap(codes);
      const authCode = rand(32);
      codes.set(authCode, {
        clientId: flow.clientId,
        redirectUri: flow.redirectUri,
        codeChallenge: flow.codeChallenge,
        scope: flow.scope,
        session,
        expiresAt: Date.now() + CODE_TTL_MS,
      });

      const redir = new URL(flow.redirectUri);
      redir.searchParams.set("code", authCode);
      if (flow.state) redir.searchParams.set("state", flow.state);
      res.writeHead(302, { Location: redir.toString(), "Cache-Control": "no-store" });
      res.end();
      return true;
    }

    if (req.method === "POST" && url.pathname === "/token") {
      const params = await readParams(req);
      let clientId = params.client_id || "";
      let clientSecret = params.client_secret || "";
      const auth = req.headers.authorization || "";
      if (auth.startsWith("Basic ")) {
        const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
        const i = decoded.indexOf(":");
        if (i >= 0) {
          try {
            clientId = decodeURIComponent(decoded.slice(0, i));
            clientSecret = decodeURIComponent(decoded.slice(i + 1));
          } catch {
            sendJson(req, res, 401, { error: "invalid_client" });
            return true;
          }
        }
      }
      const client = store.clients[clientId];
      if (!client || (client.client_secret && !safeEq(clientSecret, client.client_secret))) {
        sendJson(req, res, 401, { error: "invalid_client" });
        return true;
      }

      if (params.grant_type === "authorization_code") {
        const rec = codes.get(params.code);
        codes.delete(params.code);
        if (!rec || Date.now() > rec.expiresAt || rec.clientId !== clientId) {
          sendJson(req, res, 400, { error: "invalid_grant" });
          return true;
        }
        if (params.redirect_uri && params.redirect_uri !== rec.redirectUri) {
          sendJson(req, res, 400, { error: "invalid_grant" });
          return true;
        }
        if ((rec.codeChallenge || !client.client_secret) && (!params.code_verifier || !rec.codeChallenge || !safeEq(sha256b64url(String(params.code_verifier)), rec.codeChallenge))) {
          sendJson(req, res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          return true;
        }

        if (signInsFull()) {
          sendJson(req, res, 503, { error: "temporarily_unavailable", error_description: "Sign-ins are full" });
          return true;
        }
        const sessionId = "s_" + rand(18);
        const access_token = rand(32);
        const refresh_token = rand(32);
        const now = Date.now();
        store.sessions[sessionId] = rec.session;
        store.tokens[tokenKey(access_token)] = { sessionId, clientId, scope: rec.scope, expiresAt: now + ACCESS_TTL_SEC * 1000 };
        store.refreshes[tokenKey(refresh_token)] = { sessionId, clientId, scope: rec.scope, expiresAt: now + REFRESH_TTL_SEC * 1000 };
        saveStore();
        sendJson(req, res, 200, { access_token, token_type: "Bearer", expires_in: ACCESS_TTL_SEC, refresh_token, scope: rec.scope });
        return true;
      }

      if (params.grant_type === "refresh_token") {
        const rec = store.refreshes[tokenKey(params.refresh_token)];
        if (!rec || Date.now() > rec.expiresAt || rec.clientId !== clientId) {
          sendJson(req, res, 400, { error: "invalid_grant" });
          return true;
        }
        for (const [k, v] of Object.entries(store.tokens)) if (v.sessionId === rec.sessionId) delete store.tokens[k];
        const access_token = rand(32);
        store.tokens[tokenKey(access_token)] = { sessionId: rec.sessionId, clientId, scope: rec.scope, expiresAt: Date.now() + ACCESS_TTL_SEC * 1000 };
        saveStore();
        sendJson(req, res, 200, { access_token, token_type: "Bearer", expires_in: ACCESS_TTL_SEC, refresh_token: params.refresh_token, scope: rec.scope });
        return true;
      }

      sendJson(req, res, 400, { error: "unsupported_grant_type" });
      return true;
    }

    return false;
  } catch (e) {
    if (e instanceof HttpError) {
      sendJson(req, res, e.status, { error: "invalid_request", error_description: e.message });
      return true;
    }
    throw e;
  }
}
