import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonText, judge, parseIntent, wordForms, startsWithNoun } from "./match.js";

export const DATA_DIR = process.env.GROCERY_DATA_DIR || path.join(os.homedir(), ".il-grocery-mcp");
const DB_PATH = path.join(DATA_DIR, "prices.sqlite");

let dbInstance = null;

const ilDateTimeFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Jerusalem",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

// Scoring deals asks for the same instant once or more per promotion, and formatting it is slow.
let lastInstant;
let lastIsraelIso;

export function getIsraelDateTimeIso(now = new Date()) {
  if (now.getTime() === lastInstant) return lastIsraelIso;
  const parts = Object.fromEntries(ilDateTimeFmt.formatToParts(now).map((p) => [p.type, p.value]));
  const hour = String(Number(parts.hour) % 24).padStart(2, "0");
  lastInstant = now.getTime();
  lastIsraelIso = `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}:${parts.second}`;
  return lastIsraelIso;
}

export function isPromoExpired(endDate, now = new Date()) {
  const raw = String(endDate || "").trim();
  if (!raw) return false;
  let normalized = null;
  const isoDateTime = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)/);
  if (isoDateTime) {
    const timePart = isoDateTime[2].length === 5 ? `${isoDateTime[2]}:59` : isoDateTime[2];
    normalized = `${isoDateTime[1]}T${timePart}`;
  } else {
    const isoDate = raw.match(/^(\d{4}-\d{2}-\d{2})$/);
    if (isoDate) {
      normalized = `${isoDate[1]}T23:59:59`;
    } else {
      const dmy = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      if (dmy) normalized = `${dmy[3]}-${dmy[2]}-${dmy[1]}T23:59:59`;
    }
  }
  if (!normalized) return false;
  return normalized < getIsraelDateTimeIso(now);
}

/** Started, not ended, and allowed on this weekday and hour (Israel time). */
export function isPromoActive(promo, now = new Date()) {
  if (isPromoExpired(promo.endDate, now)) return false;
  const israelNow = getIsraelDateTimeIso(now);
  if (promo.startAt && promo.startAt > israelNow) return false;
  if (!promo.days) return true;
  const weekday = new Date(`${israelNow.slice(0, 10)}T00:00:00Z`).getUTCDay();
  const allowed = (day) => promo.days.includes(String(day));
  if (!promo.dayHours) return allowed(weekday);
  const [from, to] = promo.dayHours.split("-");
  const end = to.endsWith(":00") ? `${to.slice(0, 5)}:59` : to;
  const time = israelNow.slice(11);
  if (from <= end) return allowed(weekday) && time >= from && time <= end;
  // The window crosses midnight: after it, the weekday that counts is the one the window opened on.
  return (time >= from && allowed(weekday)) || (time <= end && allowed((weekday + 6) % 7));
}

const RESTRICTED_PROMO_RE =
  /עובדים|לעובדי|הנחת\s+עובד|פיצוי|קופון\s+מנוהל|מצטרפים|הטבת\s+ביטוח|ביטוח\s+רמי|מתנה\s*לבחירה/;

const BRANCH_ONLY_PROMO_RE =
  /(?:^|\s)(?:נקודתי|תלפיות|בסניף|לסניף|סניף\s+|קניון\s+|מתחם\s+|צומת\s+|ראשל"?צ|ראשון\s+לציון|בת\s+ים|באר\s+שבע|חיפה|אשדוד|אשקלון|נתניה|פתח\s+תקוו?ה|ירושלים|אילת|חדרה|רחובות|כפר\s+סבא|רעננה|הרצליה|מודיעין|כרמיאל|עפולה|טבריה|נהריה|קריות)(?:\s|$|-)/;

const SHIPPING_PROMO_RE = /משלוח\s*חינם|דמי\s*משלוח|הנח(?:ה|ת)\s*ב?משלוח/;

export function isShippingPromo(p) {
  return SHIPPING_PROMO_RE.test(String(p?.description || ""));
}

export function isRestrictedPromo(p) {
  const desc = String(p?.description || "");
  if (!desc) return false;
  if (SHIPPING_PROMO_RE.test(desc)) return true;
  if (RESTRICTED_PROMO_RE.test(desc)) return true;
  if (BRANCH_ONLY_PROMO_RE.test(desc)) return true;
  if (/במתנה/.test(desc) && !/1\s*\+\s*1|אחד\s*\+\s*אחד|השני|ה-?2|בקניי?ת/.test(desc)) return true;
  // Zero-discount managed/gift promo with no 1+1
  const isOnePlusOne = p.minQty === 2 && /1\s*\+\s*1|אחד\s*\+\s*אחד|השני|ה-?2/.test(desc);
  if (!(p.discountedPrice > 0) && !(p.discountedPricePerMida > 0) && !(p.discountRate > 0) && !isOnePlusOne) return true;
  return false;
}

/** Cached: a basket reads the same names for every item, search and check. */
export function normalizeText(s) {
  const text = String(s || "");
  let out = normalized.get(text);
  if (out === undefined) {
    if (normalized.size >= 100000) normalized.clear();
    normalized.set(text, (out = normalizeName(text)));
  }
  return out;
}
const normalized = new Map();

const normalizeName = (text) =>
  text
    .toLowerCase()
    .replace(/['`׳"״]+/g, "")
    .replace(/(?<!\d)\.(?!\d)/g, " ")
    .replace(/[(),\-/\\*]+/g, " ")
    // Split Hebrew letters directly attached to digits (e.g. "עמיד3%" -> "עמיד 3%", "500גר" -> "500 גר")
    .replace(/([\u0590-\u05ff])(\d)/g, "$1 $2")
    .replace(/(\d)([\u0590-\u05ff])/g, "$1 $2")
    // Collapse Hebrew ktiv male double-yod in feminine/plural endings (שמינייה -> שמיניה, עגבנייה -> עגבניה)
    .replace(/יי([הת])(?=\s|$)/g, "י$1")
    // "%3" and "3 אחוז" are "3%"
    .replace(/(?<!\d\s*)%\s*(\d+(?:\.\d+)?)/g, "$1%")
    .replace(/(\d+(?:\.\d+)?)\s*אחוז(?:ים)?(?=\s|$)/g, "$1%")
    // "ש.שועל" is "שיבולת שועל"
    .replace(/(^|\s)ש\s+שועל(?=\s|$)/g, "$1שיבולת שועל")
    // Normalize Hebrew spelling variants
    .replace(/(^|\s)לאבנה(?=\s|$)/g, "$1לבנה")
    // Normalize attached & standalone Hebrew weight/volume units
    .replace(/(\d+(?:\.\d+)?)\s*(?:גרם|גר|ג)(?=\s|$)/g, "$1 g")
    .replace(/(^|\s)(?:גרם|גר)(?=\s|$)/g, "$1g")
    .replace(/(\d+(?:\.\d+)?)\s*(?:מיליליטר|מל)(?=\s|$)/g, "$1 ml")
    .replace(/(^|\s)(?:מיליליטר|מל)(?=\s|$)/g, "$1ml")
    .replace(/(\d+(?:\.\d+)?)\s*(?:ליטר|לי|ל)(?=\s|$)/g, "$1 l")
    .replace(/(^|\s)ליטר(?=\s|$)/g, "$1l")
    .replace(/(\d+(?:\.\d+)?)\s*(?:קילוגרם|קילו|קג)(?=\s|$)/g, "$1 kg")
    .replace(/(^|\s)(?:קילוגרם|קילו|קג)(?=\s|$)/g, "$1kg")
    .replace(/(\d+)\s*(?:יחידות|יח)(?=\s|$)/g, "$1 יח")
    .replace(/\s+/g, " ")
    // Shortened and glued olive oil names ("ש.זית", "שמ.זית", "בש.זית", "שמןזית", "ז.כתית"), after dots became spaces
    .replace(/(^|\s)(?:ש זית|שזית|שמ זית|שמזית|שמןזית)(?=\s|$)/g, "$1שמן זית")
    .replace(/(^|\s)(?:בש זית|בשזית|בשמ זית|בשמזית)(?=\s|$)/g, "$1בשמן זית")
    .replace(/(^|\s)ז כתית(?=\s|$)/g, "$1זית כתית")
    // A short "בש." before any other oil word
    .replace(/(^|\s)בש (?=(?:קנולה|סויה|חמניות|חמניה|חמנית|צמחי|תירס|קוקוס|כתית)(?=\s|$))/g, "$1בשמן ")
    .trim();

const STORE_NOISE_PHRASES = [
  "רמי לוי", "חצי חינם", "טיב טעם", "קשת טעמים", "מחסני השוק",
];

const STORE_NOISE_WORDS = new Set([
  "רמילוי", "שופרסל", "קרפור", "יוחננוף", "ויקטורי", "פרשמרקט",
  "חדש", "בדץ", "כשלפ", "מהדרין", "מארז", "wb",
]);

/** Strip chain/store names and catalog noise tokens before text fallback search. */
export function cleanQueryForTextSearch(query) {
  let text = ` ${normalizeText(query)} `;
  for (const ph of STORE_NOISE_PHRASES) text = text.replaceAll(` ${ph} `, " ");
  const isMilk = text.includes(" חלב ");
  const tokens = text
    .trim()
    .split(/\s+/)
    .filter((t) => t && !STORE_NOISE_WORDS.has(t) && (isMilk || t !== "בשקית"));
  return tokens.length ? tokens.join(" ") : normalizeText(query);
}

const escapeLike = (s) => s.replace(/[\\%_]/g, "\\$&");

function hebrewStems(t) {
  const stems = [];
  if (t.length >= 5 && t.endsWith("יות")) stems.push(t.slice(0, -2) + "ה"); // עגבניות -> עגבניה
  else if (t.length >= 5 && t.endsWith("ים")) stems.push(t.slice(0, -2)); // תותים -> תות, ענבים -> ענב
  else if (t.length >= 5 && t.endsWith("ות")) stems.push(t.slice(0, -2) + "ה"); // בננות -> בננה
  else if (t.length >= 4 && t.endsWith("יה")) stems.push(t.slice(0, -1) + "ות"); // עגבניה -> עגבניות
  else if (t.length >= 4 && t.endsWith("ה") && /^[\u0590-\u05ff]+$/.test(t)) stems.push(t.slice(0, -1) + "ות"); // בננה -> בננות
  else if (t.length >= 3 && /^[\u0590-\u05ff]+$/.test(t)) stems.push(t + "ים"); // תות -> תותים
  return stems;
}

const TOKEN_SYNONYMS = {
  תרסיס: ["ספריי"],
  l: ["גדול"],
  גדול: ["l"],
  m: ["בינוני"],
  בינוני: ["m"],
  xl: ["ענק"],
  ענק: ["xl"],
  מוטי: ["mutti"],
  mutti: ["מוטי"],
  לאבנה: ["לבנה"],
  לבנה: ["לאבנה"],
  ביצים: ["ביצי"],
  ביצי: ["ביצים"],
  טימין: ["קורנית"],
  קורנית: ["טימין"],
  סרדינים: ["סרדין"],
  סרדין: ["סרדינים"],
};

const PHRASE_SYNONYMS = [
  { from: "פולפה", to: "עגבניות מרוסקות" },
];

const round2 = (n) => Math.round(n * 100) / 100;

const PACKAGED_HINT_RE =
  /\d|\b(?:g|ml|l|kg|יח)\b|קופס|בקבוק|קפוא|שקית|משקה|מיץ|חתוך|חתוכות|מרוסק|מרוסקות|מגורד|מגורדת|ציפס|מוחמץ|רסק|רוטב|מחית/;

const expandPhraseSynonyms = (text) => {
  let out = text;
  for (const { from, to } of PHRASE_SYNONYMS) {
    if (out.includes(from)) out = out.replaceAll(from, to);
  }
  return out;
};

export function isDummyPromoSku({ barcode, name, price }) {
  const p = Number(price) || 0;
  if (p < 0.1) return true; // placeholder prices; a 0.10 bag is real
  if (p <= 0.5 && (/^99\d{4,6}$/.test(String(barcode || "")) || /(?:ב-?\s*)?\d+(?:\.\d+)?\s*ש"?ח/.test(String(name || "")))) {
    return true;
  }
  return false;
}

export const isUniversalBarcode = (s) => /^\d{7,14}$/.test(String(s || "").trim());
export const isShortPlu = (s) => /^\d{1,6}$/.test(String(s || "").trim());

const EGG_PRODUCT_EXCLUDE_RE =
  /אי?טריות|נודלס|פסטה|שקדי|סלט|עוגי|לחמני|חלה|קרקר|לוקשן|פתית|מיונז|רוטב|קציצ|שניצל|חטיף|ביסלי|שוקולד|קינדר|הפתעה|צבע|סלמון|דג|טונה|אבוקדו/i;

export const isActualEggCarton = (text) => {
  const s = String(text || "");
  if (!/ביצים|ביצי(?:\s|$)/.test(s)) return false;
  if (EGG_PRODUCT_EXCLUDE_RE.test(s)) return false;
  // Real egg cartons are sold by count, never by gram weight (e.g. "פתיתי ביצים 400 גר", "אטריות ביצים 454 גרם")
  if (/\d+\s*(?:גרם|גר|ג'?)(?:\s|$)/.test(s)) return false;
  return true;
};

// A weight or volume unit after a number, and the pack size forms built on it.
const SIZE_UNIT = `(מ"?ל|מל|ml|גרם|גר|ג'?|g|ליטר|לי|ל'?|l|ק"?ג|קג|kg)(?=\\s|$|[^א-תa-zA-Z])`;
const SIZE_NUM = `(\\d+(?:\\.\\d+)?)`;
const EACH_SIZE_RE = new RegExp(`${SIZE_NUM}\\s*${SIZE_UNIT}`, "gi");
// "מארז 6 330 מל". A range ("מארז 7-9 560 גרם") does not match.
const MARAZ_RE = new RegExp(`מארזי?\\s*(?:של\\s*)?(\\d+)(?:\\s*[xX×*]\\s*|\\s+)${SIZE_NUM}\\s*${SIZE_UNIT}`, "i");
const PIECES = `(\\d+)\\s*(?:יחידות|יח['׳]?)(?![א-ת])`;
const PIECES_FIRST_RE = new RegExp(`${PIECES}\\s*(של\\s*)?(?:כל\\s+אח[דת]\\s*)?${SIZE_NUM}\\s*${SIZE_UNIT}`, "i");
const SIZE_FIRST_RE = new RegExp(`${SIZE_NUM}\\s*${SIZE_UNIT}\\s*${PIECES}`, "i");
const EACH_ONE_RE = /(?:^|\s)כל\s+אח[דת](?=\s|$)/;
const PRODUCT_RE = /(\d+(?:\.\d+)?)\s*(?:(?:מ"?ל|גרם|גר|ג'|ליטר|ק"?ג)\s*)?[xX×*]\s*(\d+(?:\.\d+)?)/g;
const TOTAL_WORD_RE = /(?:^|\s)סה["״']{0,2}כ(?![א-ת])/;

/** A number and its unit in grams or millilitres. */
function baseSizeOf(value, unitRaw) {
  const u = unitRaw.toLowerCase().replace(/["']/g, "");
  if (/מל|ml/.test(u)) return { kind: "volume", size: value };
  if (/ליטר|לי|ל|l/.test(u)) return { kind: "volume", size: value * 1000 };
  if (/קג|kg/.test(u)) return { kind: "weight", size: value * 1000 };
  return { kind: "weight", size: value };
}

/**
 * A pack named in words ("שישיית", "מארז 6", "6 יחידות של"): `stated` is multiplied by the count,
 * unless the name itself shows that it is already the total.
 */
function wordPack(raw, kind, stated, packCount) {
  const same = (a, b) => Math.abs(a - b) < 0.5;
  const sizes = [...raw.matchAll(EACH_SIZE_RE)]
    .map((m) => baseSizeOf(parseFloat(m[1]), m[2]))
    .filter((x) => x.kind === kind)
    .map((x) => x.size);
  let total = sizes.find((b) => sizes.some((a) => same(b, a * packCount))) ?? null;
  if (total === null && TOTAL_WORD_RE.test(raw)) total = Math.max(stated, ...sizes);
  if (total === null) {
    const isProduct = [...raw.matchAll(PRODUCT_RE)].some((m) => {
      const product = parseFloat(m[1]) * parseFloat(m[2]);
      return same(product, stated) || same(product * 1000, stated);
    });
    if (isProduct) total = stated;
  }
  const size = Math.round(total ?? stated * packCount);
  return {
    kind,
    size,
    packCount,
    perUnit: total === null ? stated : size / packCount,
    isMultipack: true,
    explicitMultipack: true,
    packFrom: "word",
    ...(total === null ? {} : { statedTotal: true }),
  };
}

const isPackCount = (n) => n >= 2 && n <= 48;

/** "N יחידות PER" in either order. Text alone cannot tell a per-piece size from a total. */
function piecesPack(raw) {
  const first = raw.match(PIECES_FIRST_RE);
  const last = first ? null : raw.match(SIZE_FIRST_RE);
  if (!first && !last) return null;
  const packCount = parseInt(first ? first[1] : last[3], 10);
  const { kind, size } = baseSizeOf(parseFloat(first ? first[3] : last[1]), first ? first[4] : last[2]);
  if (!isPackCount(packCount) || !(size > 0)) return null;
  return { kind, perUnit: size, packCount, saysEach: Boolean(first?.[2]) || EACH_ONE_RE.test(raw) };
}

const ZERO_DIET_RE = /(?:^|\s)(?:זירו|zero|דיאט|diet|מקס|max|פרי|free|ללא\s*סוכר|דל\s*קלוריות)(?=\s|$)/i;

export function extractQuerySize(rawQuery) {
  // Strip pasta/model/shape numbers (e.g. "מס' 7", "מספר 5", "מס 3", "#7") so they never multiply into baseSize
  // A fat percentage written "%3" is not a pack count ("חלב %3 1 ליטר").
  const raw = String(rawQuery || "").replace(/(?:מספר|מס'?|#)\s*\d+/g, " ").replace(/(?<!\d\s*)%\s*\d+(?:\.\d+)?/g, " ");
  // 0. Egg cartons ("ביצים L 12", "ביצים אומגה3 12יחידות L") — NEVER match egg noodles ("אטריות ביצים") or parse "L" as liters!
  if (isActualEggCarton(raw)) {
    const cleanedEggs = raw.replace(/אומגה\s*3/g, " ");
    const cntMatch = cleanedEggs.match(/\b(6|10|12|18|20|24|30)\b/);
    if (cntMatch) {
      const cnt = parseInt(cntMatch[1], 10);
      return { kind: "unit", size: cnt, packCount: cnt, perUnit: 1, isMultipack: true, explicitMultipack: true, measure: "יחידה" };
    }
    return null;
  }
  const parseMultipackUnit = (packCount, per, unitRaw) => {
    if (!isPackCount(packCount) || !(per > 0)) return null;
    const { kind, size: perUnit } = baseSizeOf(per, unitRaw);
    return { kind, size: Math.round(packCount * perUnit), packCount, perUnit, isMultipack: true, explicitMultipack: true, packFrom: "x" };
  };
  // 1a. Explicit multipack: packCount * perUnit unit (e.g. "6 * 1.5 ליטר", "6*330 מ\"ל", "12*150 מל").
  // A space is not "times": "7-9 560 גרם" is a pickle size and a weight.
  const multiA = raw.match(/(\d+)\s*[xX×*]\s*(\d+(?:\.\d+)?)\s*(מ"?ל|מל|ml|גרם|גר|ג'?|g|ליטר|לי|ל'?|l|ק"?ג|קג|kg)(?=\s|$|[^א-תa-zA-Z])/i);
  if (multiA) {
    const res = parseMultipackUnit(parseInt(multiA[1], 10), parseFloat(multiA[2]), multiA[3]);
    if (res) return res;
  }
  // 1b. Reversed multipack: perUnit unit * packCount (e.g. "150 מ\"ל * 12", "1.75 ליטר * 6")
  const multiB = raw.match(/(\d+(?:\.\d+)?)\s*(מ"?ל|מל|ml|גרם|גר|ג'?|g|ליטר|לי|ל'?|l|ק"?ג|קג|kg)\s*[xX×*]\s*(\d+)(?=\s|$|[^א-תa-zA-Z])/i);
  if (multiB) {
    const res = parseMultipackUnit(parseInt(multiB[3], 10), parseFloat(multiB[1]), multiB[2]);
    if (res) return res;
  }
  // 2. Roll/unit multipack counts (e.g. "48 גלילים") — never match wet wipes ("מגבונים", "דף", "לח")
  const isWipeText = /מגבונ|דף|דפים|(?:^|\s)לח(?:ים|ות|ה)?(?:\s|$)/.test(raw);
  if (!isWipeText) {
    const rolls = raw.match(/(\d+)\s*(?:גלילים|גליל|גל'?)/);
    if (rolls) {
      const cnt = parseInt(rolls[1], 10);
      if (cnt >= 2 && cnt <= 100) return { kind: "count", size: cnt, packCount: cnt, perUnit: 1, isMultipack: true, explicitMultipack: true, measure: "גליל" };
    }
    if (/נייר\s*טואלט|מולט|לילי|קלינקס/.test(raw)) {
      const tpNum = raw.match(/\b(12|16|18|24|30|32|36|40|48|64)\b/);
      if (tpNum) {
        const cnt = parseInt(tpNum[1], 10);
        return { kind: "count", size: cnt, packCount: cnt, perUnit: 1, isMultipack: true, explicitMultipack: true, measure: "גליל" };
      }
    }
  }
  // 2a. Packs named in words: "מארז 6 330 מל", and "6 יחידות של 90 גרם" when the name says the size is per piece.
  const maraz = raw.match(MARAZ_RE);
  if (maraz && isPackCount(parseInt(maraz[1], 10))) {
    const { kind, size } = baseSizeOf(parseFloat(maraz[2]), maraz[3]);
    if (size > 0) return wordPack(raw, kind, size, parseInt(maraz[1], 10));
  }
  const pieces = piecesPack(raw);
  if (pieces?.saysEach) return wordPack(raw, pieces.kind, pieces.perUnit, pieces.packCount);
  // 3. Single volume/weight + optional Hebrew named multipack multiplier (e.g. "שישיית קוקה קולה 1.75 ליטר" -> 6 * 1750 = 10500ml)
  const n = normalizeText(raw);
  const namedPack = [
    [/(?:^|\s)שמיני[הת](?:\s|$)/, 8],
    [/(?:^|\s)שישי(?:ה|ת|ות)(?:\s|$)/, 6],
    [/(?:^|\s)רביעי[הת](?:\s|$)/, 4],
    [/(?:^|\s)שלישי[הת](?:\s|$)/, 3],
  ].find(([re]) => re.test(n));

  let single = null;
  const volL = n.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*l(?:\s|$)/);
  if (volL) single = { kind: "volume", size: Math.round(parseFloat(volL[1]) * 1000) };
  else {
    const volMl = n.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*ml(?:\s|$)/);
    if (volMl) single = { kind: "volume", size: Math.round(parseFloat(volMl[1])) };
    else {
      const wtKg = n.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*kg(?:\s|$)/);
      if (wtKg) single = { kind: "weight", size: Math.round(parseFloat(wtKg[1]) * 1000) };
      else {
        const wtG = n.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*g(?:\s|$)/);
        if (wtG) single = { kind: "weight", size: Math.round(parseFloat(wtG[1])) };
      }
    }
  }

  if (namedPack && single) return wordPack(raw, single.kind, single.size, namedPack[1]);
  if (namedPack) return { kind: "pack", size: namedPack[1], packCount: namedPack[1], isMultipack: true };
  // `pieces` lets normalizeUnit multiply when the feed's quantity confirms it.
  if (single) return { ...single, isMultipack: false, ...(pieces ? { pieces } : {}) };
  return null;
}

/**
 * Cross-category & negative-modifier hard blocklist:
 * Unless the modifier explicitly appears in the user's query (or expanded query),
 * reject any candidate containing these tokens in BOTH exact and cheapest_alternative modes.
 */
const HARD_BLOCK_WORDS = [
  "חתול", "חתולים", "לחתול", "לחתולים", "כלב", "כלבים", "לכלב", "לכלבים",
  "ניקוי", "לכלים", "כביסה", "שמפו", "סבון", "דאודורנט", "קרם", "מגבונים", "מגבוני", "מגבון", "נרות",
  "מסיכת", "מסיכה", "מסכת", "מסכה", "וואנס", "לח", "לחים", "לחות", "לחה", "לך",
  "אנרגיה", "עמיד", "מיובש", "מיובשת", "מיובשים",
  "קפוא", "קפואה", "קפואים", "קפואות",
  "בסירופ", "סירופ", "קונפיטורה", "קונפטורה", "ריבה", "ריבת", "ממרח", "מחית", "מחיות", "סיידר", "סידר", "פיז",
  "יוגורט", "סימפלי", "קוטג", "פרילי", "באדי", "גבינה", "גלידה", "ארטיק", "דלפור", "דונטס", "דונאט", "מנטה",
  "מנטוס", "סוכריות", "סוכריה", "מסטיק", "מסטיקים", "גומי",
  "ספרינג", "פריגת", "מיקס", "פיצה", "אורגני", "אורגנית", "אורגניים", "אורגניות",
  "בחומץ", "חומץ", "כבוש", "כבושו", "כבושים", "כבושות", "חמוץ", "חמוצים", "חמוצות", "מוחמץ", "מוחמצים",
  "חתוך", "חתוכות", "חתוכים", "מרוסק", "מרוסקות", "קוביות", "לקוביות", "קצוץ", "קצוצות", "שימורים", "שימורי", "רסק", "רוטב", "קלופות", "מקולפות",
  "משקה", "מיץ", "נקטר", "מגורד", "מגורדת",
];

const NON_ALCOHOLIC_RE = /(?:^|\s)0\.0(?:%|\s|$)|ללא\s*אלכ|(?<!\d)(?:0\.0|0)%|(?:330|500|250|355)0%/i;
const WET_WIPE_RE = /מגבונ|דף|דפים|(?:^|\s)לח(?:ים|ות|ה)?(?:\s|$)/;
const PRODUCE_PROCESSED_RE = /קוביות|קצוצ|מרוסק|כבוש|בחומץ|שימורי|רסק|רוטב|פריגת|מיקס|משקה|מיץ|נקטר|מנטוס|סוכרי|מסטיק|גומי/;
const PICKLED_RE = /במלח|בחומץ|חמוץ|חמוצ|כבוש/;
const DAIRY_JAM_CIDER_RE = /סידר|סיידר|פיז|פרילי|באדי|יוגורט|מעדן|גבינ|קונפ(?:\.|טור|יטור)|ריב[הת]|תענוג\s*פרי|ממרח|סירופ|גלידה|ארטיק|סורבה|עוגי|עוג[הת]|ביסקוויט|ופל|חטיף|שוקולד|מרשמלו/;
const FRESH_PRODUCE_RE = /תות\s*שדה|תותים|עגבני|בננ|אבוקדו|מלפפון|תפוח\s*עץ|אגס|ענבים|חסה|פלפל|גזר|בצל|קישוא|חציל|לימון|תפוז|אבטיח|מלון|אפרסק|שזיף|אוכמני|פטל/;
const SPICE_HERB_RE = /כורכום|פפריקה|זעתר|כמון|קינמון|פלפל\s*שחור|אורגנו|בזיליקום|טימין|קורנית|רוזמרין|קארי|ראס\s*אל|גארם|בהרט|חוויאג|סומק|שום\s*גבישי|תבלין|תיבול/;
const FRESH_HERB_RE = /טימין|קורנית|רוזמרין|בזיליקום|כוסברה|פטרוזיליה|שמיר|נענע|מרווה|אורגנו/;
const DRIED_HERB_JAR_RE = /הררי|מיכל|צנצנת|בריאבוע|מטחנ|יבש|מיובש|טחון|גרוס|תבלין/;
const SMOKED_QUAL_RE = /(?:^|\s)מעושנ(?:ת|ים|ות)?(?:\s|$)|(?:^|\s)מעושן(?:\s|$)/;
const SPICY_QUAL_RE = /(?:^|\s)חריפ(?:ה|ים|ות)?(?:\s|$)|(?:^|\s)חריף(?:\s|$)/;
const HAS_FRESHNESS_ADJ_RE = /(?:^|\s)(?:טרי|טריים|טרייה|טריה|טריות)(?=\s|$)/;
const FRESHNESS_ADJ_RE = /(?:^|\s)(?:טרי|טריים|טרייה|טריה|טריות)(?=\s|$)/g;
const CONTRADICTORY_DRY_RE = /(?:^|\s)(?:יבש|יבשים|מיובש|מיובשת|מיובשים|טחון|טחונה|חליטה|חליטת|מטחנה|מטחנת|גרוס|גרוסה)(?=\s|$)/;
const BASE_FOOD_HEAD_NOUNS = [
  "חומוס", "לבנה", "לאבנה", "שמן", "גבינה", "גבינת", "שמנת", "בולגרית", "פרנה", "בייגלה", "קרקר", "פיתה", "פיתות",
  "לחם", "לחמניה", "לחמניות", "באגט", "חטיף", "ציפס", "פריכיות", "קרוטונים", "סלט", "טחינה", "זיתים", "טונה",
];
const SPECIALTY_QUALIFIERS = [
  { re: /נטול\s*קפאין|נטול/, label: "נטול" },
  { re: /(?:^|\s)לימון(?:\s|$)/, label: "לימון" },
  { re: /אומגה\s*3|אומגה/, label: "אומגה" },
  { re: /(?:^|\s)חופש(?:\s|$)/, label: "חופש" },
  { re: /ללא\s*אנטיביוטיקה/, label: "ללא אנטיביוטיקה" },
];

const PROTEIN_FAMILIES = {
  fish: /(?:^|\s)(?:סלמון|לברק|דניס|אמנון|מושט|טונה|בקלה|מקרל|בורי|מוסר|דג|דגים|פילה\s+דג)(?=\s|$)/,
  poultry: /(?:^|\s)(?:עוף|הודו|פרגית|פרגיות|שניצל|כנפיים|כרעיים|שוקיים)(?=\s|$)/,
  beef: /(?:^|\s)(?:בקר|עגל|כבש|טלה|אנטריקוט|סינטה|רוסטביף|שייטל|צלי)(?=\s|$)/,
};

const PLANT_MILKS = ["oat", "soy", "almond", "rice", "coconut"];
/** Plant milks also sold as "משקה". Not coconut: a coconut drink is not coconut milk. */
const DRINK_MILKS = ["oat", "soy", "almond", "rice"];
/** A name with one of these is another product than a plant milk, unless the query says it too. */
const NOT_PLANT_MILK = [["קפה", "קפוצינו", "קפוצ", "לאטה", "אספרסו", "נסקפה"], ["שוקו", "שוקולד"], ["בטעם"], ["יוגורט"]];
/** Flavours that put a plant milk after a plain one. "וני" is a cut-off "וניל". */
const MILK_FLAVOURS = ["וני", "וניל", "ווניל", "בוניל", "תמר", "תמרים", "קרמל", "בננה", "תות", "לוז", "אגוזים", "דבש", "מייפל", "קינמון"];
/** Products that may be packed in or made with oil: with one of these in a name, the oil is not the product. */
const NOT_OIL = [
  "טונה", "סרדין", "סרדינים", "מקרל", "אנשובי", "לבנה", "לאבנה", "גבינה", "גבינת", "ממרח", "פסטו", "סלט", "חומוס",
  "עגבניות", "קרקר", "קרקרים", "פריכיות", "לחם", "ציפס", "חטיף", "סבון", "אלסבון", "פלמוליב", "שמפו", "קרם",
];
const OIL_TYPES = { olive: ["זית"], canola: ["קנולה"], soy: ["סויה"], sunflower: ["חמניות", "חמניה", "חמנית"], corn: ["תירס"], coconut: ["קוקוס"] };
/** How a canned fish is packed. A shortened name may say "שמן זית" without "בשמן". */
const PACKED_IN = {
  water: ["במים", "מים"],
  oil: ["בשמן", "שמן זית", "שמן קנולה", "שמן סויה", "שמן חמניות", "שמן צמחי"],
};

/**
 * Words that name the KIND of a product. A query that names a kind only matches names of the same kind.
 * A facet passes when the query and the name state the same kinds. When the query states none, anything
 * passes, unless the facet is `required`: then the name must state none either (plain milk is cow milk).
 * With `unstatedLast`, a name that states none passes too, after the names that state the kind.
 */
const KIND_FAMILIES = [
  {
    heads: ["שמן"],
    isOil: true,
    facets: [
      {
        kinds: {
          olive: ["זית", "זיתים"],
          canola: ["קנולה", "לפתית"],
          sunflower: ["חמניות", "חמנית"],
          soy: ["סויה"],
          corn: ["תירס"],
          grapeseed: ["ענבים"],
          sesame: ["שומשום", "שומשמין"],
          coconut: ["קוקוס"],
          avocado: ["אבוקדו"],
          flax: ["פשתן"],
          safflower: ["חריע"],
          vegetable: ["צמחי"],
        },
      },
    ],
  },
  {
    heads: ["אורז"],
    facets: [
      { kinds: { basmati: ["בסמטי"], jasmine: ["יסמין"], round: ["עגול", "סושי", "לסושי"], persian: ["פרסי"] } },
      { required: true, kinds: { whole: ["מלא"] } },
    ],
  },
  {
    heads: ["חלב"],
    isMilk: true,
    unless: "שוקולד",
    facets: [
      {
        required: true,
        kinds: {
          oat: ["שיבולת"],
          soy: ["סויה"],
          almond: ["שקדים", "שקד"],
          rice: ["אורז"],
          coconut: ["קוקוס"],
          goat: ["עיזים", "עזים"],
          sheep: ["כבשים"],
        },
      },
    ],
  },
  {
    heads: ["קמח"],
    facets: [
      {
        required: true,
        kinds: {
          whole: ["מלא", "מלאה"],
          spelt: ["כוסמין"],
          rye: ["שיפון"],
          almond: ["שקדים"],
          corn: ["תירס"],
          rice: ["אורז"],
          chickpea: ["חומוס"],
          coconut: ["קוקוס"],
          selfRising: ["תופח"],
        },
      },
    ],
  },
  { heads: ["קפה"], facets: [{ required: true, kinds: { decaf: ["נטול", "ללא קפאין"] } }] },
  {
    heads: ["טונה"],
    product: ["טונה"], // sardines in the same oil are not tuna
    isFish: true,
    facets: [{ kinds: PACKED_IN }, { kinds: OIL_TYPES }],
  },
  {
    heads: ["סרדינים", "סרדין"],
    product: ["סרדינים", "סרדין"],
    isFish: true,
    facets: [{ kinds: PACKED_IN }, { unstatedLast: true, kinds: { ...OIL_TYPES, vegetable: ["צמחי"] } }],
  },
];

/** Whole words only and no brand names, so "עץ הזית" never reads as "זית". */
const kindText = (text) => ` ${stripBrands(text).split(/[\s+&%]+/).filter(Boolean).join(" ")} `;
const hasWord = (text, word) => text.includes(` ${word} `);

/** `joined` also reads a kind written with "ו" ("שקדים ואורז"). */
function statedKinds(family, facet, text, { joined = false } = {}) {
  const says = (alias) => hasWord(text, alias) || (joined && hasWord(text, `ו${alias}`));
  const found = Object.keys(facet.kinds).filter((k) => facet.kinds[k].some(says));
  // "כתית" (virgin) on its own means olive oil.
  if (family.isOil && !found.length && hasWord(text, "כתית")) found.push("olive");
  return found.join();
}

const allIn = (stated, kinds) => Boolean(stated) && stated.split(",").every((k) => kinds.includes(k));

function asksFor(family, q) {
  if (family.unless && hasWord(q, family.unless)) return false;
  // "משקה סויה" asks for soy milk, never for soy beans.
  if (family.isMilk && hasWord(q, "משקה") && allIn(statedKinds(family, family.facets[0], q), DRINK_MILKS)) return true;
  const head = family.heads.some((h) => hasWord(q, h));
  if (!family.isOil) return head;
  // "כתית" (virgin) alone asks for olive oil, but not where something is packed "בשמן" ("טונה בשמן זית כתית").
  return (head || (hasWord(q, "כתית") && !hasWord(q, "בשמן"))) && !NOT_OIL.some((w) => hasWord(q, w));
}

/** The plant milks `q` (a kindText) asks for, or "". */
function plantMilk(q) {
  const milk = KIND_FAMILIES.find((f) => f.isMilk);
  if (!asksFor(milk, q)) return "";
  const stated = statedKinds(milk, milk.facets[0], q);
  return allIn(stated, PLANT_MILKS) ? stated : "";
}

/** True for a plant milk that may be sold as "משקה" ("חלב שיבולת שועל"). */
const asksForPlantDrink = (query) => allIn(plantMilk(kindText(query)), DRINK_MILKS);

/** The words that name the plant milks `query` asks for. */
function plantMilkWords(query) {
  const asked = plantMilk(kindText(query));
  const { kinds } = KIND_FAMILIES.find((f) => f.isMilk).facets[0];
  return asked ? asked.split(",").flatMap((k) => kinds[k]) : [];
}

/** True for plant milk and fish in oil, which are never fresh produce, with or without a size. */
function asksForPackedKind(query) {
  const q = kindText(query);
  const inOil = hasWord(q, "בשמן") || hasWord(q, "שמן");
  return Boolean(plantMilk(q)) || (inOil && KIND_FAMILIES.some((f) => f.isFish && asksFor(f, q)));
}

/** Null when the milk `name` is another kind than `wanted`; otherwise its rank. */
function plantMilkRank(family, wanted, q, name) {
  const asked = wanted.split(",");
  const found = statedKinds(family, family.facets[0], name, { joined: true }).split(",");
  // A mix of plant milks holds the one asked for, but comes after a plain one.
  if (!asked.every((k) => found.includes(k)) || !allIn(found.join(), [...DRINK_MILKS, ...asked])) return null;
  const isProduct =
    hasWord(name, "חלב") ||
    (allIn(wanted, DRINK_MILKS) && (hasWord(name, "משקה") || hasWord(name, "בריסטה"))) ||
    (wanted === "coconut" && hasWord(name, "נוזל אגוזי קוקוס"));
  const says = (text) => (w) => hasWord(text, w);
  if (!isProduct || NOT_PLANT_MILK.some((words) => words.some(says(name)) && !words.some(says(q)))) return null;
  return found.length > asked.length || MILK_FLAVOURS.some((w) => hasWord(name, w) && !hasWord(q, w)) ? 1 : 0;
}

function familyRank(family, wanted, q, name) {
  if (family.isMilk) {
    if (allIn(wanted[0], PLANT_MILKS)) return plantMilkRank(family, wanted[0], q, name);
    if (!hasWord(name, "חלב")) return null; // oats or a drink are not milk
  }
  if (family.product && !family.product.some((w) => hasWord(name, w))) return null;
  let rank = 0;
  for (const [i, facet] of family.facets.entries()) {
    if (!wanted[i] && !facet.required) continue;
    const found = statedKinds(family, facet, name, { joined: family.isMilk });
    if (!found && facet.unstatedLast) {
      rank = 1;
      continue;
    }
    if (found !== wanted[i]) return null;
    if (!family.isOil) continue;
    // An oil of a kind must be the oil itself, not tuna or olives in it ("טונה בשמן זית כתית").
    const isOil = hasWord(name, "שמן") || (hasWord(name, "כתית") && !hasWord(name, "בשמן"));
    const otherProduct =
      NOT_OIL.some((w) => hasWord(name, w)) ||
      (hasWord(name, "זיתים") && !hasWord(name, "שמן זיתים")) ||
      (found === "olive" && hasWord(name, "מוצק")); // a soap bar
    if (!isOil || otherProduct) return null;
  }
  return rank;
}

/**
 * A ranking of product names against the kinds `query` names, or null when it names no kind of product.
 * It gives null for another kind, and otherwise a rank where 0 is best.
 */
function kindRanker(query) {
  const q = kindText(query);
  const families = KIND_FAMILIES.filter((f) => asksFor(f, q));
  if (!families.length) return null;
  const rules = families.map((family) => ({ family, wanted: family.facets.map((facet) => statedKinds(family, facet, q)) }));
  return (name) => {
    const n = kindText(name);
    let worst = 0;
    for (const { family, wanted } of rules) {
      const rank = familyRank(family, wanted, q, n);
      if (rank === null) return null;
      worst = Math.max(worst, rank);
    }
    return worst;
  };
}

/** The items of the best rank there is, so a mix or a flavour is taken only when no plain one is left. */
function preferredKind(rank, items) {
  if (!rank || !items.length) return items;
  const ranks = items.map((it) => rank(it.name) ?? 0);
  const best = Math.min(...ranks);
  return items.filter((_, i) => ranks[i] === best);
}

export function matchesKind(query, name) {
  const rank = kindRanker(query);
  return !rank || rank(name) !== null;
}

/** True when `name` states a kind, and it is not the one `query` asks for. A name that states none does not. */
export function statesOtherKind(query, name) {
  const q = kindText(query);
  const n = kindText(name);
  return KIND_FAMILIES.filter((f) => asksFor(f, q)).some((family) =>
    family.facets.some((facet) => {
      const wanted = statedKinds(family, facet, q);
      const found = statedKinds(family, facet, n, { joined: family.isMilk });
      if (!found || (!wanted && !facet.required)) return false;
      // A mix of plant milks holds the one asked for.
      return family.isMilk && wanted ? !wanted.split(",").every((k) => found.split(",").includes(k)) : found !== wanted;
    }),
  );
}

/** The items of the kind `query` names, the preferred ones first. */
export function filterByKind(query, items = []) {
  const rank = kindRanker(query);
  if (!rank) return items;
  return items
    .map((it) => ({ it, r: rank(it.name) }))
    .filter((x) => x.r !== null)
    .sort((a, b) => a.r - b.r)
    .map((x) => x.it);
}

export function detectProteinFamily(text) {
  const n = normalizeText(text);
  for (const [fam, re] of Object.entries(PROTEIN_FAMILIES)) {
    if (re.test(n)) return fam;
  }
  return null;
}

export function extractEggSize(text) {
  const raw = String(text || "");
  if (!isActualEggCarton(raw)) return null;
  const cleaned = raw.replace(/אומגה\s*3/g, " ");
  if (/(?:^|[\s\-,])xl(?:$|[\s\-,])|ענק/i.test(cleaned)) return "XL";
  if (/(?:^|[\s\-,])l(?:$|[\s\-,])|גדול/i.test(cleaned)) return "L";
  if (/(?:^|[\s\-,])m(?:$|[\s\-,])|בינוני/i.test(cleaned)) return "M";
  if (/(?:^|[\s\-,])s(?:$|[\s\-,])|קטן/i.test(cleaned)) return "S";
  return null;
}

/** True when the candidate only mentions the query token as a flavor/topping after an unrelated head noun (e.g. "חומוס עם זעתר", "פרנה זעתר"). */
function isFlavorOrToppingMatch(normQuery, candNorm) {
  if (!normQuery || !candNorm) return false;
  const qWords = normQuery.split(" ").filter((w) => w.length >= 2);
  if (!qWords.length || qWords.length > 2) return false;
  const queryHasBaseHead = BASE_FOOD_HEAD_NOUNS.some((h) => ` ${normQuery} `.includes(` ${h} `));
  if (queryHasBaseHead) return false;
  const candWords = candNorm.split(" ").filter(Boolean);
  if (!candWords.length) return false;
  // Candidate starts with an unrelated base food noun (e.g. "חומוס עם זעתר", "פרנה זעתר", "בייגלה זעתר")
  if (BASE_FOOD_HEAD_NOUNS.includes(candWords[0])) return true;
  // For spice queries, reject dairy/cheese/fat-%/base-food products anywhere in name (e.g. "פילגד סגנ.לאבנה", "נפוליאון זעתר 25%")
  if (SPICE_HERB_RE.test(normQuery)) {
    if (/\d+(?:\.\d+)?\s*%/.test(candNorm)) return true;
    if (/(?:^|\s)(?:לבנה|לאבנה|פילגד|נפוליאון|חומוס|גבינה|גבינת|שמנת|בולגרית|קוטג|פרנה|בייגלה|קרקר|פיתה|חטיף)(?:\s|$)/.test(candNorm)) return true;
  }
  // Query token only appears right after "עם" / "בטעם" / "בתוספת"
  const q0 = qWords[0];
  if (
    (` ${candNorm} `.includes(` עם ${q0}`) || ` ${candNorm} `.includes(` בטעם ${q0}`) || ` ${candNorm} `.includes(` בתוספת ${q0}`)) &&
    candWords[0] !== q0 &&
    candWords[0] !== "תבלין" &&
    candWords[0] !== "תערובת" &&
    candWords[0] !== "תיבול"
  ) {
    return true;
  }
  return false;
}

const isMeasurableKind = (k) => k === "weight" || k === "volume";

/** Unified size compatibility check: treats weight (g) & volume (ml) 1:1 and blocks cross-kind (e.g. weight vs count) and unit/single-item bypass on multipacks. */
function areSizesCompatible(cand, targetKind, targetSize, { targetIsMultipack = false, lo = 0.7, hi = 1.3 } = {}) {
  if (!targetKind || !targetSize) return true;
  if (isMeasurableKind(targetKind) && cand.baseKind === "count") return false;
  if (targetKind === "count" && isMeasurableKind(cand.baseKind)) return false;
  if (targetIsMultipack) {
    if (isMeasurableKind(targetKind) && isMeasurableKind(cand.baseKind) && cand.baseSize > 0) {
      const ratio = cand.baseSize / targetSize;
      return ratio >= lo && ratio <= hi;
    }
    if (targetKind === "count" && cand.baseKind === "count" && cand.baseSize > 0) {
      const ratio = cand.baseSize / targetSize;
      return ratio >= lo && ratio <= hi;
    }
    // Reject single-unit / non-multipack items when target is an explicit multipack
    if (!cand.isMultipack) return false;
    if (cand.baseKind === "unit" && cand.baseSize >= 50 && cand.baseSize / targetSize < lo) return false;
    return true;
  }
  if (isMeasurableKind(targetKind) && isMeasurableKind(cand.baseKind) && cand.baseSize > 0) {
    const ratio = cand.baseSize / targetSize;
    return ratio >= lo && ratio <= hi;
  }
  if (targetKind === "count" && cand.baseKind === "count" && cand.baseSize > 0) {
    const ratio = cand.baseSize / targetSize;
    return ratio >= lo && ratio <= hi;
  }
  return true;
}

const PET_CLEANING_WORDS = [
  "חתול", "חתולים", "לחתול", "לחתולים", "כלב", "כלבים", "לכלב", "לכלבים",
  "ניקוי", "לכלים", "קרצוף", "סקוץ", "כביסה", "שמפו", "סבון", "מגבונים", "נרות",
];

const DERIVATIVE_WORDS = [
  "מיץ", "משקה", "נקטר", "סירופ", "יוגורט", "מעדן", "גלידה", "סורבה", "קרטיב",
  "סוכריות", "גומי", "מסטיק", "חטיף", "ריבה", "קונפיטורה", "שימורים", "סרדינים",
  "טונה", "סלט", "סושי", "קרקר", "קרוטונים", "תה", "חליטה",
  "קפוא", "קפואים", "קפואות", "חתוך", "חתוכות", "חתוכים",
  "מרוסק", "מרוסקות", "מגורד", "מגורדת", "ציפס", "מוחמץ", "מוחמצים",
  "רסק", "רוטב", "מחית",
];

// Multi-word Israeli supermarket brands stripped as whole phrases (so "עוף" or "מי" aren't stripped standalone!)
const BRAND_PHRASES = [
  "עוף טוב", "טירת צבי", "מי עדן", "עץ הזית", "יד מרדכי",
  "משק צוריאל", "רמי לוי", "קוקה קולה", "טסטרס צויס", "מאסטר שף",
];

// Single-word Israeli supermarket brand tokens stripped when searching for cheaper same-function substitutes
export const BRAND_WORDS = new Set([
  "תנובה", "שטראוס", "אסם", "אוסם", "תלמה", "זוגלובק", "עילית", "עלית", "טרה", "יטבתה",
  "סוגת", "היינץ", "נסטלה", "דנונה", "מילקי", "פריגת", "אנגל", "ברמן", "מאפיית", "ויליפוד",
  "פפסי", "שוופס", "נביעות", "שופרסל", "קרפור", "מותג", "אחלה", "צבר",
  "סנפרוסט", "מעדנות", "יכין", "פריניר", "ברילה", "דלי", "יופלה", "מולר", "גד",
  "השחר", "נוטלה", "ליפטון", "ויסוצקי", "גייקובס", "מנטוס", "מוטי", "mutti",
  "פיירי", "סנו", "פיניש", "אריאל", "פרסיל", "קולגייט", "פמפרס", "האגיס", "ניקול",
  "גולדסטאר", "מכבי", "היינקן", "קרלסברג", "טובורג", "בדוויזר", "באדוויזר", "סטלה", "ארטואה", "סינגה",
]);

export function stripBrands(query) {
  let text = ` ${normalizeText(query)} `;
  for (const phrase of BRAND_PHRASES) {
    text = text.replaceAll(` ${phrase} `, " ");
  }
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const generic = tokens.filter((t) => !BRAND_WORDS.has(t));
  return generic.length ? generic.join(" ") : normalizeText(query);
}

export function getDb(customPath) {
  if (customPath) return initDb(customPath);
  if (!dbInstance) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    dbInstance = initDb(DB_PATH);
  }
  return dbInstance;
}

function addColumnIfMissing(db, table, col, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}

/**
 * True for a history price that came from a stored N.01: the price itself, or N.01 divided over `qty`
 * units and rounded. A value that a round N gives too is not counted.
 */
function fromVoucherPrice(price, qty) {
  if (Math.round(price * 100) % 100 === 1) return true;
  if (!(qty > 1)) return false;
  const shekels = Math.round(price * qty);
  return price === round2((shekels * 100 + 1) / 100 / qty) && price !== round2(shekels / qty);
}

/**
 * Once: Keshet history points ending in .01 came from "ציפר N שח" read as a price. History keeps no
 * promotion text, so they are told by the price. They are listed here, not deleted.
 */
function flagVoucherHistory(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'price_history_voided'").get()) return;
  db.exec("BEGIN");
  try {
    db.exec("CREATE TABLE price_history_voided (chain TEXT NOT NULL, barcode TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (chain, barcode, day))");
    const points = db
      .prepare("SELECT chain, barcode, day, promo_price AS price, promo_min_qty AS qty FROM price_history WHERE chain = 'keshet' AND promo_price < regular_price")
      .all();
    const flag = db.prepare("INSERT INTO price_history_voided VALUES (?, ?, ?)");
    for (const p of points) {
      if (fromVoucherPrice(p.price, p.qty)) flag.run(p.chain, p.barcode, p.day);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

const ICE_2026_07 = "https://www.ice.co.il/consumerism/news/article/1119529";
const SHUFERSAL_TERMS = "https://www.shufersal.co.il/online/he/regu-online";
const RAMI_LEVY_DELIVERIES = "https://www.rami-levy.co.il/he/orders-and-deliveries";
const VICTORY_TERMS = "https://www.victoryonline.co.il/terms";

// feeTiers is ascending: the last tier whose `above` the basket strictly exceeds applies.
// A fee or minimum is verified only with both a source and a checked date; otherwise leave them null.
function deliveryProfile(name, speedTier, typicalSpeed, feeTiers, extra = {}) {
  return {
    name,
    onlineDelivery: speedTier !== "in_store_only",
    speedTier,
    typicalSpeed,
    feeTiers,
    feeCheckedAt: null,
    feeSource: null,
    minOrder: null,
    minOrderCheckedAt: null,
    minOrderSource: null,
    ...extra,
  };
}
const feeFrom = (feeSource, feeCheckedAt) => ({ feeSource, feeCheckedAt });
const SAME_DAY = "same_or_next_day";

export const CHAIN_PROFILES = {
  wolt_market: deliveryProfile("Wolt Market", "express", "20–40 min", [{ fee: 14 }]),
  ampm: deliveryProfile("AM:PM", "express", "30–60 min", [{ fee: 19.9 }]),
  shufersal: deliveryProfile("Shufersal Online", SAME_DAY, "Same/next day (2h window)", [{ fee: 35.9 }], feeFrom(SHUFERSAL_TERMS, "2026-12-24")),
  rami_levy: deliveryProfile("Rami Levy", SAME_DAY, "Same/next day (2h window)", [{ fee: 35.9 }], feeFrom(RAMI_LEVY_DELIVERIES, "2026-12-24")),
  carrefour: deliveryProfile("Carrefour Israel", SAME_DAY, "Same/next day", [{ fee: 29.9 }], feeFrom(ICE_2026_07, "2026-07")),
  // The article says the free-over-750 offer is valid until 2027-12-31.
  tiv_taam: deliveryProfile("Tiv Taam", SAME_DAY, "Same/next day (incl. Shabbat)", [{ fee: 29.9 }, { above: 750, fee: 0 }], feeFrom(ICE_2026_07, "2026-07")),
  victory: deliveryProfile("Victory Online", SAME_DAY, "Same/next day", [{ fee: 35.9 }], {
    ...feeFrom(VICTORY_TERMS, "2026-12-24"),
    minOrder: 250,
    minOrderCheckedAt: "2026-12-24",
    minOrderSource: VICTORY_TERMS,
  }),
  hazi_hinam: deliveryProfile("Hazi Hinam", SAME_DAY, "Same/next day", [{ fee: 29.9 }]),
  keshet: deliveryProfile("Keshet Teamim", SAME_DAY, "Same/next day", [{ fee: 29.9 }, { above: 750, fee: 14.9 }], feeFrom(ICE_2026_07, "2026-07")),
  freshmarket: deliveryProfile("Freshmarket", SAME_DAY, "Same/next day", [{ fee: 29.9 }]),
  machsanei_hashuk: deliveryProfile("Machsanei HaShuk", SAME_DAY, "Same/next day", [{ fee: 29.9 }]),
  yohananof: deliveryProfile("Yohananof", "in_store_only", "In-store only", []),
  osher_ad: deliveryProfile("Osher Ad", "in_store_only", "In-store only", []),
};

function chainProfile(chain) {
  return CHAIN_PROFILES[chain] ?? deliveryProfile(chain, SAME_DAY, "Same/next day", [{ fee: 29.9 }]);
}

/** Delivery fee and minimum order for a basket. A numeric `liveFee` (from a real cart) comes before the published tiers. */
export function quoteDelivery(chain, basketTotal, { liveFee } = {}) {
  const p = chainProfile(chain);
  const isLive = typeof liveFee === "number";
  let basis = "cart";
  let fee = liveFee;
  if (!isLive) {
    if (!p.onlineDelivery) {
      basis = "none";
      fee = 0;
    } else {
      basis = p.feeSource && p.feeCheckedAt ? "published" : "unverified";
      fee = p.feeTiers.findLast((t) => t.above === undefined || basketTotal > t.above).fee;
    }
  }
  const published = basis === "published";
  return {
    estimatedDeliveryFee: fee,
    deliveryFeeBasis: basis,
    deliveryFeeVerified: isLive || published,
    deliveryFeeCheckedAt: isLive ? new Date().toISOString().slice(0, 10) : published ? p.feeCheckedAt : null,
    deliveryFeeSource: published ? p.feeSource : null,
    minOrder: p.minOrder,
    minOrderCheckedAt: p.minOrderCheckedAt,
    minOrderSource: p.minOrderSource,
    belowMinOrder: !p.onlineDelivery || p.minOrder === null ? null : basketTotal < p.minOrder,
  };
}

export function estimateDeliveryFee(chain, basketTotal) {
  return quoteDelivery(chain, basketTotal).estimatedDeliveryFee;
}

export function initDb(filePath) {
  const db = new DatabaseSync(filePath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS prices (
      chain TEXT NOT NULL,
      store_id TEXT NOT NULL,
      barcode TEXT NOT NULL,
      name TEXT NOT NULL,
      norm_name TEXT NOT NULL DEFAULT '',
      manufacturer TEXT NOT NULL DEFAULT '',
      unit_qty TEXT NOT NULL DEFAULT '',
      quantity REAL NOT NULL DEFAULT 0,
      unit_measure TEXT NOT NULL DEFAULT '',
      price REAL NOT NULL,
      unit_price REAL NOT NULL DEFAULT 0,
      is_weighted INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (chain, barcode)
    );
    CREATE INDEX IF NOT EXISTS idx_prices_barcode ON prices(barcode);
    CREATE INDEX IF NOT EXISTS idx_prices_name ON prices(name);
    CREATE TABLE IF NOT EXISTS promos (
      chain TEXT NOT NULL,
      barcode TEXT NOT NULL,
      promo_id TEXT NOT NULL,
      description TEXT NOT NULL,
      min_qty REAL NOT NULL DEFAULT 1,
      discounted_price REAL NOT NULL DEFAULT 0,
      discounted_price_per_mida REAL NOT NULL DEFAULT 0,
      discount_rate REAL NOT NULL DEFAULT 0,
      reward_type INTEGER NOT NULL DEFAULT 0,
      club_only INTEGER NOT NULL DEFAULT 0,
      is_coupon INTEGER NOT NULL DEFAULT 0,
      min_purchase_amt REAL NOT NULL DEFAULT 0,
      end_date TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (chain, barcode, promo_id)
    );
    CREATE INDEX IF NOT EXISTS idx_promos_chain_barcode ON promos(chain, barcode);
    CREATE TABLE IF NOT EXISTS sync_meta (
      chain TEXT PRIMARY KEY,
      store_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      item_count INTEGER NOT NULL,
      promo_count INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_staples (
      user_key TEXT NOT NULL,
      query TEXT NOT NULL,
      quantity REAL NOT NULL DEFAULT 1,
      notes TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_key, query)
    );
    CREATE TABLE IF NOT EXISTS price_history (
      chain TEXT NOT NULL,
      barcode TEXT NOT NULL,
      day TEXT NOT NULL,
      store_id TEXT NOT NULL,
      regular_price REAL NOT NULL,
      promo_price REAL,
      promo_min_qty REAL,
      PRIMARY KEY (chain, barcode, day)
    );
    CREATE TABLE IF NOT EXISTS staple_tracked (
      query TEXT NOT NULL,
      chain TEXT NOT NULL,
      barcode TEXT NOT NULL,
      last_picked TEXT NOT NULL,
      PRIMARY KEY (query, chain, barcode)
    );
  `);

  // Safe migrations for existing DBs
  addColumnIfMissing(db, "prices", "norm_name", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, "prices", "is_weighted", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "promos", "discounted_price_per_mida", "REAL NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "promos", "reward_type", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "promos", "club_only", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "promos", "is_coupon", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "promos", "min_purchase_amt", "REAL NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "promos", "start_at", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, "promos", "days", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, "promos", "day_hours", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, "promos", "max_qty", "REAL NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "promos", "redemption_limit", "REAL NOT NULL DEFAULT 0");
  flagVoucherHistory(db);
  addColumnIfMissing(db, "sync_meta", "promo_count", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "sync_meta", "sub_chain_id", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, "sync_meta", "store_name", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, "sync_meta", "channel", "TEXT NOT NULL DEFAULT 'in_store'");
  addColumnIfMissing(db, "sync_meta", "price_source", "TEXT NOT NULL DEFAULT 'in_store_fallback'");
  // 1 only while prices and promos come from the same successful sync (see history.js).
  addColumnIfMissing(db, "sync_meta", "history_ready", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "sync_meta", "promo_status", "TEXT NOT NULL DEFAULT ''"); // '' unknown, 'ok', 'failed'
  addColumnIfMissing(db, "sync_meta", "promo_synced_at", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, "sync_meta", "promo_store_id", "TEXT NOT NULL DEFAULT ''");
  db.exec("CREATE INDEX IF NOT EXISTS idx_prices_norm_name ON prices(norm_name)");

  // Backfill norm_name on existing rows once or after normalization schema upgrade
  const NORM_VERSION = 6;
  const curVersion = db.prepare("PRAGMA user_version").get()?.user_version ?? 0;
  const missing = curVersion < NORM_VERSION
    ? db.prepare("SELECT chain, barcode, name FROM prices LIMIT 1").all()
    : db.prepare("SELECT chain, barcode, name FROM prices WHERE norm_name = '' LIMIT 1").all();
  if (missing.length) {
    const all = curVersion < NORM_VERSION
      ? db.prepare("SELECT chain, barcode, name FROM prices").all()
      : db.prepare("SELECT chain, barcode, name FROM prices WHERE norm_name = ''").all();
    db.exec("BEGIN");
    try {
      const upd = db.prepare("UPDATE prices SET norm_name = ? WHERE chain = ? AND barcode = ?");
      for (const r of all) upd.run(normalizeText(r.name), r.chain, r.barcode);
      db.exec(`PRAGMA user_version = ${NORM_VERSION}`);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  } else if (curVersion < NORM_VERSION) {
    db.exec(`PRAGMA user_version = ${NORM_VERSION}`);
  }
  return db;
}

export function upsertChainPrices(
  db,
  { chain, storeId, subChainId = "", storeName = "", channel, priceSource, fileName, items },
  promoResult,
) {
  const validItems = (items ?? []).filter((it) => it && it.barcode && it.name && it.price > 0 && !isDummyPromoSku(it));
  if (!validItems.length) {
    throw new Error(`Refusing to overwrite ${chain} prices with 0 valid items`);
  }
  const isDeliveryChain = CHAIN_PROFILES[chain]?.onlineDelivery !== false;
  const effChannel = channel || (isDeliveryChain ? "online" : "in_store");
  const effPriceSource = priceSource || (effChannel === "online" ? "online_xml" : isDeliveryChain ? "in_store_fallback" : "in_store");
  const now = new Date().toISOString();
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM prices WHERE chain = ?").run(chain);
    const stmt = db.prepare(`
      INSERT OR REPLACE INTO prices
        (chain, store_id, barcode, name, norm_name, manufacturer, unit_qty, quantity, unit_measure, price, unit_price, is_weighted, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let count = 0;
    for (const it of validItems) {
      stmt.run(
        chain,
        storeId,
        it.barcode,
        it.name,
        normalizeText(it.name),
        it.manufacturer || "",
        it.unitQty || "",
        Number(it.quantity) || 0,
        it.unitMeasure || "",
        Number(it.price),
        Number(it.unitPrice) || 0,
        it.isWeighted ? 1 : 0,
        it.updatedAt || now,
      );
      count++;
    }
    // Promotions from an earlier sync are never left on new prices.
    db.prepare("DELETE FROM promos WHERE chain = ?").run(chain);
    const promoStatus = promoResult?.status ?? "";
    const promoCount = promoStatus === "ok" ? insertPromos(db, chain, promoResult.promos) : 0;
    db.prepare(`
      INSERT INTO sync_meta (chain, store_id, sub_chain_id, store_name, channel, price_source, file_name, item_count, promo_count, synced_at,
        promo_status, promo_synced_at, promo_store_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chain) DO UPDATE SET
        store_id = excluded.store_id,
        sub_chain_id = excluded.sub_chain_id,
        store_name = excluded.store_name,
        channel = excluded.channel,
        price_source = excluded.price_source,
        file_name = excluded.file_name,
        item_count = excluded.item_count,
        promo_count = excluded.promo_count,
        synced_at = excluded.synced_at,
        promo_status = excluded.promo_status,
        promo_synced_at = CASE WHEN excluded.promo_synced_at = '' THEN sync_meta.promo_synced_at ELSE excluded.promo_synced_at END,
        promo_store_id = excluded.promo_store_id,
        history_ready = 0
    `).run(chain, storeId, subChainId, storeName, effChannel, effPriceSource, fileName, count, promoCount, now,
      promoStatus, promoStatus === "ok" ? now : "", promoStatus === "ok" ? promoResult.storeId || "" : "");
    db.exec("COMMIT");
    return { chain, storeId, subChainId, storeName, channel: effChannel, priceSource: effPriceSource, fileName, itemCount: count, promoCount, syncedAt: now };
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** Insert rows inside the caller's transaction. */
function insertPromos(db, chain, promos) {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO promos
      (chain, barcode, promo_id, description, min_qty, discounted_price, discounted_price_per_mida, discount_rate, reward_type, club_only, is_coupon, min_purchase_amt, end_date, start_at, days, day_hours, max_qty, redemption_limit)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let count = 0;
  for (const p of promos) {
    if (!p.barcode || !p.promoId || !p.description) continue;
    stmt.run(
      chain,
      p.barcode,
      p.promoId,
      p.description,
      Number(p.minQty) > 0 ? Number(p.minQty) : 1,
      Number(p.discountedPrice) || 0,
      Number(p.discountedPricePerMida) || 0,
      Number(p.discountRate) || 0,
      Number(p.rewardType) || 0,
      p.clubOnly ? 1 : 0,
      p.isCoupon ? 1 : 0,
      Number(p.minPurchaseAmt) || 0,
      p.endDate || "",
      p.startAt || "",
      p.days || "",
      p.dayHours || "",
      Number(p.maxQty) > 0 ? Number(p.maxQty) : 0,
      Number(p.redemptionLimit) > 0 ? Number(p.redemptionLimit) : 0,
    );
    count++;
  }
  return count;
}

export function upsertChainPromos(db, { chain, promos }) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM promos WHERE chain = ?").run(chain);
    const count = insertPromos(db, chain, promos);
    db.prepare("UPDATE sync_meta SET promo_count = ? WHERE chain = ?").run(count, chain);
    db.exec("COMMIT");
    return count;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function getSyncStatus(db) {
  return db
    .prepare(
      "SELECT chain, store_id AS storeId, sub_chain_id AS subChainId, store_name AS storeName, channel, price_source AS priceSource, file_name AS fileName, item_count AS itemCount, promo_count AS promoCount, synced_at AS syncedAt, promo_status AS promoStatus, promo_synced_at AS promoSyncedAt, promo_store_id AS promoStoreId FROM sync_meta ORDER BY chain",
    )
    .all();
}

/** Label a promotion that came from another branch's file than the prices. */
const otherBranch = (r) =>
  r.promo_store_id && r.promo_store_id !== r.store_id ? { otherBranchStoreId: r.promo_store_id } : {};

export function getPromosForBarcodes(db, barcodes) {
  if (!barcodes.length) return new Map();
  const ph = barcodes.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT pr.*, m.store_id, m.promo_store_id FROM promos pr LEFT JOIN sync_meta m ON m.chain = pr.chain WHERE pr.barcode IN (${ph})`)
    .all(...barcodes);
  const map = new Map();
  for (const r of rows) {
    const key = `${r.chain}:${r.barcode}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({
      promoId: r.promo_id,
      description: r.description,
      minQty: r.min_qty,
      discountedPrice: r.discounted_price,
      discountedPricePerMida: r.discounted_price_per_mida,
      discountRate: r.discount_rate,
      rewardType: r.reward_type,
      clubOnly: Boolean(r.club_only),
      isCoupon: Boolean(r.is_coupon),
      minPurchaseAmt: r.min_purchase_amt,
      endDate: r.end_date,
      startAt: r.start_at,
      days: r.days,
      dayHours: r.day_hours,
      maxQty: r.max_qty,
      redemptionLimit: r.redemption_limit,
      ...otherBranch(r),
    });
  }
  return map;
}

/** Infer multipack multiplier, roll count, or size from item name when XML metadata is missing or single-unit. */
function inferSizeFromName(name) {
  const parsed = extractQuerySize(name);
  return parsed ? { ...parsed, packCount: parsed.packCount ?? 1, perUnit: parsed.perUnit ?? parsed.size } : null;
}

const PIECE_UNIT_RE = /(?:^|[\s\d])ל?יח(?:ידה|ידות|['׳`])?(?=$|\s)|\b(?:units?|pcs)\b/i;

/** The feed's quantity in grams or millilitres, or null. */
function feedSize(qty, unit) {
  if (!(qty > 0)) return null;
  const big = qty >= 50 ? qty : qty * 1000;
  if (/ק"?ג|קילוגרם/i.test(unit)) return { kind: "weight", size: big };
  if (/גרם|גר/i.test(unit)) return { kind: "weight", size: qty };
  if (/מ"?ל|מילי/i.test(unit)) return { kind: "volume", size: qty };
  if (/ליטר/i.test(unit)) return { kind: "volume", size: big };
  return null;
}

/** Let the feed's quantity decide whether a size named next to a word such as "יחידות" or "מארז" is the total. */
function checkPackAgainstFeed(info, qty, unit) {
  const feed = info && feedSize(qty, unit);
  if (!feed) return info;
  const { pieces } = info;
  if (pieces && feed.kind === pieces.kind && Math.abs(feed.size - pieces.packCount * pieces.perUnit) < 0.5) {
    const { packCount, perUnit, kind } = pieces;
    return { kind, size: feed.size, packCount, perUnit, isMultipack: true, explicitMultipack: true };
  }
  // Weight only: drink feeds sometimes give the per-bottle volume.
  if (info.packFrom === "word" && !info.statedTotal && info.kind === "weight" && feed.kind === "weight" && Math.abs(feed.size - info.perUnit) < 0.5) {
    return { ...info, size: feed.size, perUnit: feed.size / info.packCount };
  }
  return info;
}

/** Normalize unit size & per-unit price for fair comparisons across sizes. */
export function normalizeUnit(row) {
  const price = Number(row.price) || 0;
  const name = String(row.name || "");
  const uqRaw = String(row.unit_qty || "").trim();
  const umRaw = String(row.unit_measure || "").trim();
  const isUnknownMeasure = (s) => /^(?:לא\s*ידוע|unknown|n\/a|-)$/i.test(s);
  const uq = isUnknownMeasure(uqRaw) ? "" : uqRaw;
  const um = isUnknownMeasure(umRaw) ? "" : umRaw;
  const qty = Number(row.quantity) || 0;
  const rawUp = Number(row.unit_price) || 0;
  const nameInfo = checkPackAgainstFeed(inferSizeFromName(name), qty, uq || um);
  const nameHasMultipackCue = Boolean(nameInfo?.isMultipack) || /מארז|שמיניי?[הת]|שישיי?[הת]|רביעיי?[הת]|שלישיי?[הת]|\d+\s*[xX×*]\s*\d+/.test(name);

  if (row.is_weighted) {
    const perKg = rawUp > 0 && /100/.test(um) ? Math.round(rawUp * 10 * 100) / 100 : rawUp >= 0.5 ? rawUp : price;
    return { baseKind: "weight", baseSize: 1000, unitPrice: perKg, unitMeasure: 'ק"ג', isMultipack: false };
  }

  // Toilet paper / rolls (fixes Molett 48/30 rolls mislabeled as "100 גרם"; never assign "גליל" to wet wipes)
  const isWipeItem = WET_WIPE_RE.test(name);
  if (!isWipeItem && nameInfo?.kind === "count" && nameInfo.measure === "גליל") {
    return {
      baseKind: "count",
      baseSize: nameInfo.size,
      unitPrice: Math.round((price / nameInfo.size) * 100) / 100,
      unitMeasure: "גליל",
      isMultipack: true,
      explicitMultipack: Boolean(nameInfo.explicitMultipack),
    };
  }
  if (!isWipeItem && /גליל|גלילים/.test(name) && qty >= 4 && qty <= 96) {
    return {
      baseKind: "count",
      baseSize: Math.round(qty),
      unitPrice: Math.round((price / qty) * 100) / 100,
      unitMeasure: "גליל",
      isMultipack: true,
    };
  }

  // Egg cartons: always baseKind="unit", baseSize=<egg count> (never match egg noodles like "איטריות ביצים 454 גרם"!)
  if (isActualEggCarton(name)) {
    const knownCnt = nameInfo?.kind === "unit" && nameInfo.size >= 4 ? nameInfo.size : qty >= 4 && qty <= 60 ? Math.round(qty) : null;
    const eggCnt = knownCnt ?? 12;
    return {
      baseKind: "unit",
      baseSize: eggCnt,
      ...(knownCnt === null ? { sizeAssumed: true } : {}),
      unitPrice: round2(price / eggCnt),
      unitMeasure: "יחידה",
      isMultipack: true,
      explicitMultipack: true,
    };
  }

  // Eggs / count-based packs mislabeled as "קילוגרם" (e.g. 18 eggs -> qty=18, unitQty="קילוגרם")
  if (qty > 0 && /ק"?ג|קילוגרם/i.test(uq)) {
    const isEggOrCount = /ביצים/.test(name) || new RegExp(`\\b${qty}\\s*יח`).test(name);
    if (isEggOrCount && qty >= 4 && qty <= 60) {
      return { baseKind: "unit", baseSize: qty, unitPrice: Math.round((price / qty) * 100) / 100, unitMeasure: "יחידה", isMultipack: true };
    }
  }

  const finalizeWeight = (g, isMultipack = nameHasMultipackCue, explicitMultipack = false) => {
    const up = round2((price / g) * 100);
    // Sanity guard for feeds (e.g. Wolt Market fresh fish) that set bIsWeighted=0 with per-kg ItemPrice
    // (e.g. ₪186 for 220g = ₪84.55/100g, or ₪152.30 for 650g = ₪23.43/100g = ₪234.30/kg)
    const isFreshFishItem =
      /דג|פילה|סלמון|לברק|דניס|אמנון|בורי/.test(name) && !/מעושנ|מעושן|קפוא|כבוש|שימורי|טונה/.test(name);
    if (
      (isFreshFishItem && g >= 100 && g <= 750 && up >= 22) ||
      (g >= 100 && g <= 450 && up >= 60 && /בקר|עוף|אנטריקוט|סינטה/.test(name))
    ) {
      return { baseKind: "weight", baseSize: 1000, unitPrice: price, unitMeasure: 'ק"ג', isMultipack: false, inferredWeighted: true };
    }
    return { baseKind: "weight", baseSize: Math.round(g), unitPrice: up, unitMeasure: "100 גרם", isMultipack: isMultipack || nameHasMultipackCue, explicitMultipack };
  };

  const finalizeVolume = (ml, isMultipack = nameHasMultipackCue, explicitMultipack = false) => {
    const up = round2((price / ml) * 100);
    return { baseKind: "volume", baseSize: Math.round(ml), unitPrice: up, unitMeasure: '100 מ"ל', isMultipack: isMultipack || nameHasMultipackCue, explicitMultipack };
  };

  // Trust explicit multipack in name (e.g. 6*330ml = 1980ml, 6*1.75L = 10500ml, 150ml*12 = 1800ml, 10*25g = 250g)
  if (nameInfo?.isMultipack && (nameInfo.kind === "weight" || nameInfo.kind === "volume")) {
    const isExp = Boolean(nameInfo.explicitMultipack);
    return nameInfo.kind === "weight" ? finalizeWeight(nameInfo.size, true, isExp) : finalizeVolume(nameInfo.size, true, isExp);
  }

  // Dairy/cheese solids mislabeled as volume (מל) in XML (e.g. Danone 175g, baby mozzarella 150g)
  const isSolidFood = /גבינ|מוצרלה|קוטג|לבנה|חמאה|יוגורט|דנונה|זיתים|קבנוס|שמנת|פסטה|במבה/.test(name) && !/משקה|חלב|באדי|ליטר|מ"?ל/.test(name);

  // Guard against wrong unit_qty kind or dummy qty=1 for ml/g
  if (qty > 0) {
    const unitHint = uq || um;
    const isKg = /ק"?ג|קילוגרם/i.test(unitHint);
    const isG = !isKg && /גרם|גר/i.test(unitHint);
    const isL = /ליטר/i.test(unitHint) && !/מ"?ל|מילי/i.test(unitHint);
    const isMl = /מ"?ל|מילי/i.test(unitHint);

    if (nameInfo?.kind === "weight" && (isMl || isL)) {
      return finalizeWeight(nameInfo.size, Boolean(nameInfo.isMultipack));
    }
    if (nameInfo?.kind === "volume" && (isG || isKg)) {
      return finalizeVolume(nameInfo.size, Boolean(nameInfo.isMultipack));
    }
    if (isSolidFood && isMl && qty >= 20) {
      return finalizeWeight(qty, nameHasMultipackCue);
    }
    if ((isG || isMl) && qty <= 2) {
      if (nameInfo?.kind === "weight") return finalizeWeight(nameInfo.size, Boolean(nameInfo.isMultipack));
      if (nameInfo?.kind === "volume") return finalizeVolume(nameInfo.size, Boolean(nameInfo.isMultipack));
      return { baseKind: "unit", baseSize: 1, unitPrice: price, unitMeasure: "יחידה", isMultipack: nameHasMultipackCue };
    }
    if (isKg) {
      const g = qty >= 50 ? qty : qty * 1000;
      const bestG = nameInfo?.kind === "weight" && nameInfo.size > g * 1.5 ? nameInfo.size : g;
      return finalizeWeight(bestG, Boolean(nameInfo?.isMultipack));
    }
    if (isG) {
      const bestG = nameInfo?.kind === "weight" && nameInfo.size > qty * 1.5 ? nameInfo.size : qty;
      return finalizeWeight(bestG, Boolean(nameInfo?.isMultipack));
    }
    if (isL) {
      const ml = qty >= 50 ? qty : qty * 1000;
      const bestMl = nameInfo?.kind === "volume" && nameInfo.size > ml * 1.5 ? nameInfo.size : ml;
      return finalizeVolume(bestMl, Boolean(nameInfo?.isMultipack));
    }
    if (isMl) {
      const bestMl = nameInfo?.kind === "volume" && nameInfo.size > qty * 1.5 ? nameInfo.size : qty;
      return finalizeVolume(bestMl, Boolean(nameInfo?.isMultipack));
    }
  }

  // Fallback: infer size from product name (fixes freshmarket "לא ידוע" & feeds omitting UnitQty)
  if (nameInfo && nameInfo.size > 0) {
    if (nameInfo.kind === "weight") return finalizeWeight(nameInfo.size, Boolean(nameInfo.isMultipack));
    if (nameInfo.kind === "volume") return finalizeVolume(nameInfo.size, Boolean(nameInfo.isMultipack));
  }

  const safeUnitPrice = rawUp >= 0.05 && rawUp <= price * 20 ? rawUp : price;
  const safeMeasure = um || (isUnknownMeasure(uq) ? "" : uq) || "יחידה";
  // A quantity above 1 is a pack size only if it counts pieces: the feed's unit says so, or the name states the same count.
  const countsPieces = PIECE_UNIT_RE.test(uqRaw || um) || (nameInfo?.kind === "unit" && nameInfo.size === qty);
  return {
    baseKind: "unit",
    baseSize: qty || 1,
    ...(qty > 1 && !countsPieces ? { sizeAssumed: true } : {}),
    unitPrice: safeUnitPrice,
    unitMeasure: safeMeasure,
    isMultipack: nameHasMultipackCue,
  };
}

const PLACEHOLDER_MAX = 0.1;
const isPlaceholderPrice = (price) => price > 0 && price <= PLACEHOLDER_MAX;
const ONE_PLUS_ONE_RE = /1\s*\+\s*1|אחד\s*\+\s*אחד/;
const SECOND_ITEM_RE = /(?:ה?שני|ה-?2)\s*(?:ב-?\s*\d|מתנה|חינם)/;

/** The discount rate the text itself states (0 for 1+1), or null when it states no computable rule. */
function textRuleRate(desc) {
  const pct = desc.match(/(?:ה?שני|ה-?2)\s*ב-?\s*(\d{1,3})\s*%/);
  if (pct && pct[1] > 0 && pct[1] <= 100) return parseFloat(pct[1]);
  if (/(?:ה?שני|ה-?2)\s*(?:מתנה|חינם)/.test(desc)) return 100;
  return ONE_PLUS_ONE_RE.test(desc) ? 0 : null;
}

const CURRENCY = `(?:ש["״'׳]{0,2}ח|שקל(?:ים)?|₪|ש(?![א-ת]))`;
const VOUCHER_RE = new RegExp(`ציפר\\s*[-:]?\\s*(\\d+(?:\\.\\d+)?)\\s*${CURRENCY}`);

/** "ציפר N שח" is N ILS off with a voucher, whatever price the feed stores. Returns N, or 0. */
const voucherAmountOf = (description) => Number(VOUCHER_RE.exec(String(description || ""))?.[1] ?? 0);

// "3 ב 1" (three in one) is not a price.
const N_IN_ONE_RE = new RegExp(`(?<![\\d.])\\d+\\s*ב-?\\s*1(?![\\d.])(?!\\s*${CURRENCY})`, "g");
const TARGET_PRICE_RE = new RegExp(`(?:^|\\s)ב-?\\s*(\\d+(?:\\.\\d+)?)(\\s*${CURRENCY})?(?=\\s|$|-)`, "g");

// Without a currency, "ב N" is a price after a count ("2 ב 10"), at the end of the text or of its first part
// ("שמפו ב 10"), or written with agorot ("ב 12.90"). "מגוון ב 3 ניחוחות" is none of these.
const COUNT_BEFORE_RE = /(?:\d\s*(?:יח['׳]?|יחידות|ק["״]?ג|קילו|גרם|מארזים)?|זוג|שלישיי?ה|רביעיי?ה|שני|שתי)\s*$/;
const OFFER_END_RE = /^\s*(?:$|[-,.;:()|!*+]|בלבד|ליח)/;
const AGOROT_RE = /^\d+\.\d{2}$/;
const MEASURE_AFTER_RE = /^\s*(?:ליטר|ל['׳]|ק["״]?ג|גרם|גר|מ["״]?ל|%)/;

function hasOfferForm(desc, m) {
  const after = desc.slice(m.index + m[0].length);
  return (
    COUNT_BEFORE_RE.test(desc.slice(0, m.index)) ||
    OFFER_END_RE.test(after) ||
    (AGOROT_RE.test(m[1]) && !MEASURE_AFTER_RE.test(after))
  );
}

/** The price the text states ("ב 10", "ב1שח"), or null. A bare 1 is never one without a currency. */
function statedTargetPrice(desc) {
  const found = [...desc.matchAll(TARGET_PRICE_RE)];
  const m = found.find((x) => x[2]) ?? found.find((x) => Number(x[1]) !== 1 && hasOfferForm(desc, x));
  return m ? Number(m[1]) : null;
}

const PAY_UNIT = `(ק["״]?ג|קילו(?:גרם)?|גרם|גר['׳]?|ג['׳]|יחידות|יח['׳]?)(?![א-ת])`;
const NOT_A_PRICE = `(?!\\.?\\d)(?!\\s*${CURRENCY})`;
const BUY_PAY_RE = new RegExp(
  `קנה\\s+${SIZE_NUM}\\s*(?:${PAY_UNIT})?[\\s,]*ו?שלם\\s+(?:רק\\s+)?(?:(?:על|עבור)\\s+|ל-?\\s*)?${SIZE_NUM}${NOT_A_PRICE}(?:\\s*${PAY_UNIT})?`,
);
const FOR_PRICE_OF_RE = new RegExp(
  `(?<![\\d.])${SIZE_NUM}\\s*${PAY_UNIT}\\s*ב?מחיר\\s+(?:של\\s+)?${SIZE_NUM}${NOT_A_PRICE}(?:\\s*${PAY_UNIT})?`,
);
const COUNT_FOR_PRICE_OF_RE = new RegExp(`(?<![\\d.])(\\d+)()\\s+במחיר\\s+(?:של\\s+)?(\\d+)${NOT_A_PRICE}()`);

/** "Buy X, pay for Y" from the promotion text, as `{ buy, pay, kind }` (weights in kg), or null. */
export function parsePayFor(description) {
  const desc = String(description || "");
  const m = desc.match(BUY_PAY_RE) ?? desc.match(FOR_PRICE_OF_RE) ?? desc.match(COUNT_FOR_PRICE_OF_RE);
  if (!m) return null;
  const [, x, xUnit, y, yUnit] = m;
  const isWeight = (u) => Boolean(u) && !u.startsWith("יח");
  const kind = isWeight(xUnit) || isWeight(yUnit) ? "weight" : "units";
  let buy = Number(x);
  let pay = Number(y);
  if (kind === "weight") {
    if ((xUnit && !isWeight(xUnit)) || (yUnit && !isWeight(yUnit))) return null;
    const kg = (n, unit) => (/^ק/.test(unit) ? n : n / 1000);
    // A bare Y is grams; a small one is more likely a price.
    if (!yUnit && pay < 50) return null;
    buy = kg(buy, xUnit || yUnit);
    pay = kg(pay, yUnit || "גרם");
  } else if (!Number.isInteger(buy) || !Number.isInteger(pay) || (!xUnit && !yUnit && buy > 10)) {
    return null;
  }
  return pay > 0 && pay < buy ? { buy, pay, kind } : null;
}

/** Why a promotion's price cannot be used ("unreadable_price" or "doubtful_price"), or null. */
export function promoProblem(promo, { unitPrice, weighted = false }) {
  const desc = String(promo.description || "");
  const payFor = parsePayFor(desc);
  // A weight offer cannot be worked out for a packaged item; otherwise the text alone decides.
  if (payFor) return payFor.kind === "weight" && !weighted ? "unreadable_price" : null;
  const price = promo.discountedPrice;
  if (isPlaceholderPrice(price) && textRuleRate(desc) === null) return "unreadable_price";
  // An x.01 price under half the regular one, with no condition that explains it.
  const doubtful =
    price > 0 &&
    Math.round(price * 100) % 100 === 1 &&
    price < 0.5 * unitPrice &&
    !(promo.minQty > 1) &&
    !(promo.minPurchaseAmt > 0) &&
    !SECOND_ITEM_RE.test(desc);
  return doubtful ? "doubtful_price" : null;
}

const NOTE_MESSAGES = {
  unreadable_price: () => "Not included in the total: the price of this promotion cannot be worked out from the store's data.",
  doubtful_price: () => "Not included in the total: this price looks too low and a condition may be missing from the store's data.",
  min_purchase: (amount) => `Not included in the total: this promotion applies only to baskets of at least ₪${amount}.`,
};

const voucherNote = ({ description, voucherAmount, priceWithVoucher, minPurchaseAmt }) => ({
  reason: "voucher",
  description,
  voucherAmount,
  priceWithVoucher,
  ...(minPurchaseAmt > 0 ? { minPurchaseAmt } : {}),
  message: `Not included in the total: needs a voucher ("ציפר") for ₪${voucherAmount} off, giving ₪${priceWithVoucher}.`,
});

const promoNoteFor = (reason, description, minPurchaseAmt) => ({
  reason,
  description,
  ...(reason === "min_purchase" ? { minPurchaseAmt } : {}),
  message: NOTE_MESSAGES[reason](minPurchaseAmt),
});

const BUNDLE_CUE_RE = /(?:\d+\s*(?:יח'?|יחידות|ק"?ג)?\s*ב-?\s*\d+|בקניי?ת\s*\d+|זוג\s+ב|שלישיי?ה\s+ב|רביעיי?ה\s+ב|1\s*\+\s*1|השני)/;

const AMOUNT_OFF_RE = /ש"ח\s*הנחה/;
// "250ב20": grams, then their price.
const GRAMS_FOR_PRICE_RE = /(?<![\d.])(\d+)\s*(?:גרם|גר['׳]?|ג['׳])?\s*ב-?\s*(\d+(?:\.\d+)?)(?![\d.%])/g;

/**
 * A weighed item's minimum below 1 kg can come with the price of that minimum instead of a price per kilo.
 * Returns the promotion priced per kilo, with the stored total in `minQtyTotal`; other rows are returned as they are.
 */
function perKiloPromo(p, { price, weighted }) {
  const { minQty, discountedPrice: stored } = p;
  if (!weighted || p.minQtyTotal || !(price > 0 && minQty > 0 && minQty < 1) || !(stored > 0) || isPlaceholderPrice(stored)) return p;
  const desc = String(p.description || "");
  if (AMOUNT_OFF_RE.test(desc) || voucherAmountOf(desc) || parsePayFor(desc)) return p;
  const perKilo = stored / minQty;
  // The two other fields that say what a kilo costs on sale.
  const references = [p.discountedPricePerMida, p.discountRate > 0 && p.discountRate < 100 ? price * (1 - p.discountRate / 100) : 0];
  const agrees = (value) => references.some((ref) => ref > 0 && Math.abs(value - ref) <= ref * 0.04);
  if (agrees(stored)) return p;
  const stated = () =>
    [...desc.matchAll(GRAMS_FOR_PRICE_RE)].some((m) => Math.abs(m[1] - minQty * 1000) < 0.5 && Math.abs(m[2] - stored) < 0.005);
  if (!agrees(perKilo) && !stated()) return p;
  return { ...p, discountedPrice: round2(perKilo), minQtyTotal: stored };
}

/** Normalize promo minQty / discountRate / blended bundle price for "השני ב-X%" and single-unit leading-price promos. */
export function normalizePromo(promo, { price = 0, consensus = null, rowIsWeighted = false } = {}) {
  const p = perKiloPromo(promo ?? {}, { price, weighted: rowIsWeighted });
  const desc = String(p?.description || "");
  const minQty = p.minQty > 0 ? p.minQty : 1;
  const voucherAmount = voucherAmountOf(desc);
  if (voucherAmount) {
    // The stored price (N.01) is not a price: show the regular one minus N.
    const priced = price > 0 && {
      discountedPrice: price > voucherAmount ? round2(price - voucherAmount) : 0,
      discountedPricePerMida: 0,
      discountRate: price > voucherAmount ? Math.round((voucherAmount / price) * 100) : 0,
    };
    return { ...p, minQty, ...priced, requiresVoucher: true, voucherAmount };
  }
  const secondItemPctMatch = desc.match(/(?:ה?שני|ה-?2)\s*ב-?\s*(\d{1,3})\s*%/);
  const isSecondItemDesc = Boolean(secondItemPctMatch) || /(?:ה?שני|ה-?2)\s*(?:ב-?\s*\d|מתנה|חינם)/.test(desc);
  let rate = 0;
  if (isSecondItemDesc) {
    // A placeholder row's rate is as made up as its price: only the text counts then.
    const feedRate = isPlaceholderPrice(p.discountedPrice) ? 0 : p.discountRate;
    const parsedPct = secondItemPctMatch ? parseFloat(secondItemPctMatch[1]) : feedRate;
    rate = parsedPct > 0 && parsedPct <= 100 ? parsedPct : /מתנה|חינם/.test(desc) ? 100 : 0;
    if (price > 0 && rate > 0) {
      const bundleTotal = round2(price * (2 - rate / 100));
      let blendedPerMida = round2(bundleTotal / 2);
      if (!rowIsWeighted && consensus && (consensus.baseKind === "weight" || consensus.baseKind === "volume") && consensus.baseSize > 0) {
        blendedPerMida = round2((bundleTotal / (2 * consensus.baseSize)) * 100);
      } else if (consensus && (consensus.baseKind === "count" || consensus.baseKind === "unit") && consensus.baseSize > 1) {
        blendedPerMida = round2(bundleTotal / (2 * consensus.baseSize));
      }
      return {
        ...p,
        minQty: Math.max(minQty, 2),
        discountRate: rate,
        discountedPrice: bundleTotal,
        discountedPricePerMida: blendedPerMida,
      };
    }
  }
  const textRate = isPlaceholderPrice(p.discountedPrice) ? textRuleRate(desc) : null;
  if (textRate !== null) {
    return { ...p, minQty: 2, discountedPrice: 0, discountedPricePerMida: 0, discountRate: textRate };
  }
  if (isSecondItemDesc) {
    if (minQty < 2) {
      return {
        ...p,
        minQty: 2,
        ...(rate > 0 ? { discountRate: rate, discountedPrice: 0 } : {}),
      };
    }
  }
  const hasBundleCue = BUNDLE_CUE_RE.test(desc.replace(N_IN_ONE_RE, " "));
  const leadingPriceMatch = desc.match(/^\s*₪?\s*(\d+(?:\.\d+)?)\s+/);
  if (
    !isSecondItemDesc &&
    minQty > 1 &&
    !hasBundleCue &&
    p.discountedPrice > 0 &&
    leadingPriceMatch &&
    Math.abs(parseFloat(leadingPriceMatch[1]) - p.discountedPrice) < 0.05
  ) {
    return { ...p, minQty: 1 };
  }
  return { ...p, minQty };
}

/** Calculate the best effective line total for `qty` units given regular `unitPrice` and active promos/coupons. */
export function computeBestLineTotal(
  unitPrice,
  qty,
  promos = [],
  { includeClub = false, includeCoupons = false, basketSubtotal = null, regularUnitMeasurePrice = 0, weighted = false, now = new Date() } = {},
) {
  const regularTotal = Math.round(unitPrice * qty * 100) / 100;
  let bestTotal = regularTotal;
  let appliedPromo = null;
  let stockUpTip = null;
  const problems = []; // promotions left out for their price
  const waiting = []; // promotions whose minimum purchase is not reached
  const vouchers = []; // voucher promotions: shown, never counted

  const evalPromoAtQty = (p, evalQty, evalRegularTotal) => {
    const minQty = p.minQty > 0 ? p.minQty : 1;
    let candidate = null;
    const desc = p.description || "";
    const isOnePlusOne = minQty === 2 && /1\s*\+\s*1|אחד\s*\+\s*אחד/.test(desc);
    const isSecondItem = minQty === 2 && /(?:ה?שני|ה-?2)\s*(?:ב|מתנה|חינם)/.test(desc);
    const payFor = parsePayFor(desc);
    const isAmountOff = AMOUNT_OFF_RE.test(desc) && statedTargetPrice(desc) === null;

    if (payFor) {
      // The feed's price fields are ignored: they can be placeholders.
      const sets = Math.floor(evalQty / payFor.buy + 1e-9);
      candidate = (evalQty - sets * (payFor.buy - payFor.pay)) * unitPrice;
    } else if (isOnePlusOne && !(p.discountedPrice > 0) && !(p.discountRate > 0)) {
      const sets = Math.floor(evalQty / 2);
      const rem = evalQty - sets * 2;
      candidate = sets * unitPrice + rem * unitPrice;
    } else if (isSecondItem) {
      const sets = Math.floor(evalQty / 2);
      const rem = evalQty - sets * 2;
      if (p.discountedPrice > 0 && p.discountedPrice < unitPrice) {
        candidate = sets * (unitPrice + p.discountedPrice) + rem * unitPrice;
      } else if (p.discountRate > 0 && p.discountRate <= 100) {
        candidate = sets * (unitPrice * (2 - p.discountRate / 100)) + rem * unitPrice;
      } else if (/מתנה|חינם/.test(desc)) {
        candidate = sets * unitPrice + rem * unitPrice;
      }
    } else if (isAmountOff && p.discountedPrice > 0 && p.discountedPrice < unitPrice * minQty) {
      const sets = minQty > 1 ? Math.floor(evalQty / minQty) : evalQty;
      const rem = minQty > 1 ? evalQty - sets * minQty : 0;
      candidate = sets * Math.max(0, minQty * unitPrice - p.discountedPrice) + rem * unitPrice;
    } else if (p.discountedPrice > 0) {
      if (minQty > 1) {
        const sets = Math.floor(evalQty / minQty);
        const rem = evalQty - sets * minQty;
        const hasBundleCue = BUNDLE_CUE_RE.test(desc.replace(N_IN_ONE_RE, " "));
        const looksPerUnitPrice =
          (p.discountedPricePerMida > 0 && p.discountedPrice <= p.discountedPricePerMida * 1.15 && p.discountedPrice < unitPrice) ||
          (!hasBundleCue && p.discountedPrice <= unitPrice && p.discountedPrice >= unitPrice * 0.55);
        if (looksPerUnitPrice) {
          candidate = sets * minQty * p.discountedPrice + rem * unitPrice;
        } else {
          candidate = sets * p.discountedPrice + rem * unitPrice;
        }
      } else {
        // Guard against XML feeds that store the *discount amount* instead of the final target price
        let effPrice = p.discountedPrice;
        const targetPrice = statedTargetPrice(desc);
        if (!p.minQtyTotal && targetPrice > 0 && targetPrice < unitPrice && Math.abs(unitPrice - effPrice - targetPrice) < 0.05) {
          effPrice = targetPrice;
        }
        candidate = evalQty * effPrice;
      }
    } else if (p.discountedPricePerMida > 0) {
      if (regularUnitMeasurePrice > 0 && p.discountedPricePerMida < regularUnitMeasurePrice) {
        candidate = evalRegularTotal * (p.discountedPricePerMida / regularUnitMeasurePrice);
      } else if (p.discountedPricePerMida < unitPrice) {
        candidate = evalQty * p.discountedPricePerMida;
      }
    } else if (p.discountRate > 0 && p.discountRate < 95) {
      if (minQty > 1) {
        const sets = Math.floor(evalQty / minQty);
        const rem = evalQty - sets * minQty;
        candidate = sets * minQty * unitPrice * (1 - p.discountRate / 100) + rem * unitPrice;
      } else {
        candidate = evalRegularTotal * (1 - p.discountRate / 100);
      }
    }
    if (candidate === null) return null;
    // No real promotion takes more than 95% off.
    if (candidate < evalRegularTotal * 0.05) {
      problems.push({ reason: "unreadable_price", description: desc });
      return null;
    }
    return Math.round(candidate * 100) / 100;
  };

  for (const p of promos) {
    if (!isPromoActive(p, now)) continue;
    if (isRestrictedPromo(p)) continue;
    if (p.clubOnly && !includeClub) continue;
    if (p.isCoupon && !includeCoupons) continue;
    let effPromo = perKiloPromo(normalizePromo(p), { price: unitPrice, weighted });
    const desc = effPromo.description || "";
    if (effPromo.requiresVoucher) {
      const priceWithVoucher = round2(unitPrice - effPromo.voucherAmount);
      if (priceWithVoucher > 0) {
        vouchers.push({ description: desc, voucherAmount: effPromo.voucherAmount, priceWithVoucher, minPurchaseAmt: p.minPurchaseAmt });
      }
      continue;
    }
    const problem = promoProblem(effPromo, { unitPrice, weighted });
    if (problem) {
      problems.push({ reason: problem, description: desc });
      continue;
    }
    const payFor = parsePayFor(desc);
    if (payFor) effPromo = { ...effPromo, minQty: payFor.buy };
    const minQty = effPromo.minQty;
    const locked = p.minPurchaseAmt > 0 && (basketSubtotal === null || basketSubtotal < p.minPurchaseAmt);
    const allowFractional = minQty <= 1 && qty > 0 && qty < 1;

    if (qty < minQty && !allowFractional) {
      if (!locked && minQty >= 2 && minQty <= 4 && unitPrice > 0) {
        const bundleReg = Math.round(unitPrice * minQty * 100) / 100;
        const bundleTotal = evalPromoAtQty(effPromo, minQty, bundleReg);
        if (bundleTotal > 0 && bundleTotal < bundleReg) {
          const effUnit = Math.round((bundleTotal / minQty) * 100) / 100;
          const pct = Math.round(((unitPrice - effUnit) / unitPrice) * 100);
          if (pct >= 15 && (!stockUpTip || pct > stockUpTip.savingsPercent)) {
            stockUpTip = {
              buyQty: minQty,
              bundleTotal,
              effectiveUnitPrice: effUnit,
              savingsPercent: pct,
              description: desc,
              isCoupon: Boolean(p.isCoupon),
              clubOnly: Boolean(p.clubOnly),
              ...(p.otherBranchStoreId ? { otherBranchStoreId: p.otherBranchStoreId } : {}),
            };
          }
        }
      }
      continue;
    }

    // MaxQty counts units; RedemptionLimit counts redemptions (a weighted item's nominal MinQty counts as 1 unit,
    // but a redemption of "buy X pay for Y", or of a price for the minimum weight, is that quantity).
    const caps = [];
    if (effPromo.maxQty > 0) caps.push(Math.max(effPromo.maxQty, minQty));
    if (effPromo.redemptionLimit > 0) caps.push(effPromo.redemptionLimit * (payFor || effPromo.minQtyTotal || minQty >= 1 ? minQty : 1));
    const promoQty = caps.length ? Math.min(qty, ...caps) : qty;
    const saleCost = evalPromoAtQty(effPromo, promoQty, Math.round(unitPrice * promoQty * 100) / 100);
    let candidate = saleCost;
    if (candidate !== null && promoQty < qty) candidate = Math.round((candidate + unitPrice * (qty - promoQty)) * 100) / 100;
    if (locked) {
      if (candidate !== null && candidate > 0) waiting.push({ total: candidate, description: desc, minPurchaseAmt: p.minPurchaseAmt });
      continue;
    }
    if (candidate !== null && candidate > 0 && candidate < bestTotal) {
      bestTotal = candidate;
      let effDiscPrice = p.discountedPrice;
      if (minQty <= 1) effDiscPrice = Math.round((saleCost / promoQty) * 100) / 100;
      // Never show a placeholder: give the worked-out price of one bundle.
      else if (payFor) effDiscPrice = round2(payFor.pay * unitPrice);
      else if (isPlaceholderPrice(p.discountedPrice)) effDiscPrice = evalPromoAtQty(effPromo, minQty, round2(unitPrice * minQty));
      appliedPromo = {
        description: desc,
        minQty,
        discountedPrice: effDiscPrice,
        clubOnly: Boolean(p.clubOnly),
        isCoupon: Boolean(p.isCoupon),
        ...(p.minPurchaseAmt > 0 ? { minPurchaseAmt: p.minPurchaseAmt } : {}),
        savings: Math.round((regularTotal - candidate) * 100) / 100,
        ...(promoQty < qty ? { limitQty: promoQty } : {}),
        ...(p.otherBranchStoreId ? { otherBranchStoreId: p.otherBranchStoreId } : {}),
      };
    }
  }
  // One note per line: unreadable, doubtful, then a voucher or a minimum purchase that would make it cheaper.
  const problem = problems.find((x) => x.reason === "unreadable_price") ?? problems[0];
  const locked = waiting.filter((x) => x.total < bestTotal).sort((a, b) => a.total - b.total)[0];
  const voucher = vouchers.filter((x) => x.priceWithVoucher < bestTotal / qty).sort((a, b) => a.priceWithVoucher - b.priceWithVoucher)[0];
  const promoNote = problem
    ? promoNoteFor(problem.reason, problem.description)
    : voucher
      ? voucherNote(voucher)
      : locked
      ? promoNoteFor("min_purchase", locked.description, locked.minPurchaseAmt)
      : null;
  return { regularTotal, lineTotal: bestTotal, appliedPromo, ...(stockUpTip ? { stockUpTip } : {}), ...(promoNote ? { promoNote } : {}) };
}

/** The feed row says no size of its own: nothing, or "1 unit". "1 ליטר" is a size. */
const noQuantity = (r) => !(r.quantity > 1 || (r.quantity > 0 && /ליטר|ק["״]?ג/.test(r.unit_qty ?? "")));

/**
 * Whether more names of the barcode state a single item of pack `p`'s size than state the pack.
 * Then a name with no feed quantity is taken at its word ("1 ל" beside one "2*1 ליטר").
 */
function packOutnumbered(entries) {
  const stated = entries.map((e) => extractQuerySize(e.r.name)).filter(Boolean);
  return (p) => {
    const count = (match) => stated.filter((s) => s.kind === p.kind && match(s)).length;
    const singles = count((s) => !s.isMultipack && s.size === p.perUnit);
    return singles > count((s) => s.explicitMultipack && s.perUnit === p.perUnit);
  };
}

/**
 * Relevance-ranked product search by barcode or Hebrew/English query across all synced chains.
 */
export function searchProducts(db, query, { chain, limit = 15, includeClubPromos = false, includeCoupons = false, relaxed = false, allowWords = [], sizeText } = {}) {
  const q = String(query || "").trim();
  if (!q) return [];

  let rows = [];
  const normQuery = normalizeText(q);
  // A query derived from another text has lost its "*", so the pack size is read from that text.
  const querySize = extractQuerySize(sizeText ?? q);
  const rawTokens = normQuery.split(" ").filter(Boolean).slice(0, 8);
  const tokens = rawTokens.slice(0, 6);
  const scoreMap = new Map();
  const hasPackagedHint = PACKAGED_HINT_RE.test(normQuery);

  const plantDrink = asksForPlantDrink(q);
  const packedKind = asksForPackedKind(q);

  const buildVariants = (tok) => {
    const out = new Set([tok]);
    // Second place, so that a "משקה" name scores like a "חלב" name.
    if (plantDrink && tok === "חלב") out.add("משקה");
    if (packedKind && tok === "בשמן") out.add("שמן"); // "טונה ש.זית"
    for (const st of hebrewStems(tok)) out.add(st);
    const prevIdx = tokens.indexOf(tok) - 1;
    const prevIsNum = prevIdx >= 0 && /^\d+(?:\.\d+)?$/.test(tokens[prevIdx]);
    // Avoid expanding unit "l" (1 l) into "גדול" (Large eggs)
    if (!(tok === "l" && prevIsNum)) {
      for (const syn of TOKEN_SYNONYMS[tok] ?? []) out.add(syn);
    }
    return [...out];
  };

  // Inside SQL, before its LIMIT: a row of the wrong kind never counts as found, so the fallbacks still run,
  // and many such rows cannot push the right kind out of the results.
  const kind = kindRanker(q);
  if (kind) db.function("is_query_kind", (name) => (kind(name) === null ? 0 : 1));

  const runTokenQuery = (tokList, { useOr = false, minHits = 1 } = {}) => {
    if (!tokList.length) return [];
    const whereClauses = [];
    const whereParams = [];
    const scoreParts = [];
    const scoreParams = [];
    const hitParts = [];
    const hitParams = [];

    // First token prefix bonus (also reward adjacent reversed 2-token order, e.g. "סלמון פילה" for "פילה סלמון")
    const v0 = buildVariants(tokList[0]);
    const t0 = escapeLike(v0[0]);
    const revPrefix = tokList.length >= 2 ? `${escapeLike(tokList[1])} ${t0} %` : null;
    if (v0.length > 1) {
      const v0Alt = escapeLike(v0[1]);
      if (revPrefix) {
        scoreParts.push("(CASE WHEN norm_name = ? OR norm_name LIKE ? ESCAPE '\\' OR norm_name LIKE ? ESCAPE '\\' THEN 80 WHEN norm_name = ? OR norm_name LIKE ? ESCAPE '\\' THEN 65 ELSE 0 END)");
        scoreParams.push(v0[0], `${t0} %`, revPrefix, v0[1], `${v0Alt} %`);
      } else {
        scoreParts.push("(CASE WHEN norm_name = ? OR norm_name LIKE ? ESCAPE '\\' THEN 80 WHEN norm_name = ? OR norm_name LIKE ? ESCAPE '\\' THEN 65 ELSE 0 END)");
        scoreParams.push(v0[0], `${t0} %`, v0[1], `${v0Alt} %`);
      }
    } else if (revPrefix) {
      scoreParts.push("(CASE WHEN norm_name = ? OR norm_name LIKE ? ESCAPE '\\' OR norm_name LIKE ? ESCAPE '\\' THEN 80 ELSE 0 END)");
      scoreParams.push(v0[0], `${t0} %`, revPrefix);
    } else {
      scoreParts.push("(CASE WHEN norm_name = ? OR norm_name LIKE ? ESCAPE '\\' THEN 80 ELSE 0 END)");
      scoreParams.push(v0[0], `${t0} %`);
    }

    for (const tok of tokList) {
      const variants = buildVariants(tok);
      const escTok = escapeLike(tok);
      const orParts = [];
      const tokParams = [];
      for (const v of variants) {
        const escV = escapeLike(v);
        if (v.length === 1) {
          orParts.push("(' ' || norm_name || ' ') LIKE ? ESCAPE '\\'");
          tokParams.push(`% ${escV} %`);
        } else {
          orParts.push("norm_name LIKE ? ESCAPE '\\'", "LOWER(manufacturer) LIKE ? ESCAPE '\\'");
          tokParams.push(`%${escV}%`, `%${escV}%`);
        }
      }
      if (/^\d{4,6}$/.test(tok)) {
        orParts.push("barcode = ?");
        tokParams.push(tok);
      }
      const clause = `(${orParts.join(" OR ")})`;
      if (useOr) {
        hitParts.push(`(CASE WHEN ${clause} THEN 1 ELSE 0 END)`);
        hitParams.push(...tokParams);
      } else {
        whereClauses.push(clause);
        whereParams.push(...tokParams);
      }

      // Per-token word-boundary scoring & preposition penalty (e.g. "סרדינים בשמן")
      if (variants.length > 1) {
        const altEsc = escapeLike(variants[1]);
        scoreParts.push(
          `(CASE WHEN (' ' || norm_name || ' ') LIKE ? ESCAPE '\\' THEN 45 ` +
            `WHEN (' ' || norm_name || ' ') LIKE ? ESCAPE '\\' THEN 40 ` +
            `WHEN (' ' || norm_name || ' ') LIKE ? ESCAPE '\\' THEN 15 ` +
            `WHEN (' ' || norm_name || ' ') LIKE ? ESCAPE '\\' OR (' ' || norm_name || ' ') LIKE ? ESCAPE '\\' THEN -80 ELSE 0 END)`,
        );
        scoreParams.push(`% ${escTok} %`, `% ${altEsc} %`, `% ${escTok}%`, `% ב${escTok}%`, `% ל${escTok}%`);
      } else {
        scoreParts.push(
          `(CASE WHEN (' ' || norm_name || ' ') LIKE ? ESCAPE '\\' THEN 45 ` +
            `WHEN (' ' || norm_name || ' ') LIKE ? ESCAPE '\\' THEN 15 ` +
            `WHEN (' ' || norm_name || ' ') LIKE ? ESCAPE '\\' OR (' ' || norm_name || ' ') LIKE ? ESCAPE '\\' THEN -80 ELSE 0 END)`,
        );
        scoreParams.push(`% ${escTok} %`, `% ${escTok}%`, `% ב${escTok}%`, `% ל${escTok}%`);
      }
    }

    if (useOr) {
      whereClauses.push(`(${hitParts.join(" + ")}) >= ?`);
      whereParams.push(...hitParams, minHits);
      scoreParts.push(`((${hitParts.join(" + ")}) * 30)`);
      scoreParams.push(...hitParams);
    }

    // Contextual penalties (only when NOT requested by the user's query)
    if (!normQuery.includes("בטעם")) {
      scoreParts.push("(CASE WHEN (' ' || norm_name || ' ') LIKE '% בטעם %' THEN -35 ELSE 0 END)");
    }
    const activePetWords = PET_CLEANING_WORDS.filter((w) => !normQuery.includes(w));
    if (activePetWords.length) {
      const conds = activePetWords.map(() => "(' ' || norm_name || ' ') LIKE ? ESCAPE '\\'").join(" OR ");
      scoreParts.push(`(CASE WHEN ${conds} THEN -200 ELSE 0 END)`);
      for (const w of activePetWords) scoreParams.push(`% ${escapeLike(w)} %`);
    }
    const activeDerivWords = DERIVATIVE_WORDS.filter((w) => !normQuery.includes(w) && !(plantDrink && w === "משקה"));
    if (activeDerivWords.length) {
      const conds = activeDerivWords.map(() => "(' ' || norm_name || ' ') LIKE ? ESCAPE '\\'").join(" OR ");
      scoreParts.push(`(CASE WHEN ${conds} THEN -70 ELSE 0 END)`);
      for (const w of activeDerivWords) scoreParams.push(`% ${escapeLike(w)} %`);
    }
    if (!normQuery.includes("מיני")) {
      scoreParts.push("(CASE WHEN (' ' || norm_name || ' ') LIKE '% מיני %' THEN -20 ELSE 0 END)");
    }
    if (!hasPackagedHint) {
      scoreParts.push("(CASE WHEN is_weighted = 1 THEN 55 ELSE 0 END)");
    }

    if (chain) {
      whereClauses.push("chain = ?");
      whereParams.push(chain);
    }
    if (kind) whereClauses.push("is_query_kind(name)");

    const relExpr = scoreParts.join(" + ");
    const sql = `
      WITH scored AS (
        SELECT chain, barcode, price,
          CASE WHEN is_weighted = 1 OR length(barcode) < 7 THEN chain || ':' || barcode ELSE barcode END AS item_key,
          (${relExpr}) AS rel
        FROM prices
        WHERE ${whereClauses.join(" AND ")}
      ),
      ranked AS (
        SELECT item_key, MAX(rel) AS best_rel, COUNT(DISTINCT chain) AS chain_cnt, MIN(price) AS min_price
        FROM scored
        GROUP BY item_key
        ORDER BY best_rel DESC, chain_cnt DESC, min_price ASC
        LIMIT 200
      )
      SELECT p.*, r.item_key, r.best_rel
      FROM ranked r
      JOIN prices p ON (
        CASE WHEN p.is_weighted = 1 OR length(p.barcode) < 7 THEN p.chain || ':' || p.barcode ELSE p.barcode END = r.item_key
      )
      ${chain ? "WHERE p.chain = ?" : ""}
    `;
    const allParams = [...scoreParams, ...whereParams, ...(chain ? [chain] : [])];
    return db.prepare(sql).all(...allParams);
  };

  const isUniversalBcQuery = isUniversalBarcode(q);
  const isShortPluQuery = isShortPlu(q);
  const isBarcodeQuery = isUniversalBcQuery || isShortPluQuery;

  if (isBarcodeQuery) {
    const sql = chain
      ? "SELECT * FROM prices WHERE barcode = ? AND chain = ? ORDER BY price ASC LIMIT ?"
      : "SELECT * FROM prices WHERE barcode = ? ORDER BY price ASC LIMIT ?";
    rows = chain ? db.prepare(sql).all(q, chain, limit * 8) : db.prepare(sql).all(q, limit * 8);
  } else {
    if (!tokens.length) return [];

    // Strip chain/store names & catalog noise (e.g. "רמילוי", "חדש", "בד\"ץ", "מארז")
    const cleanedQuery = cleanQueryForTextSearch(q);
    const cleanedTokens = cleanedQuery.split(" ").filter(Boolean).slice(0, 6);

    if (!relaxed) {
      rows = runTokenQuery(tokens);
      if (!rows.length && cleanedQuery !== normQuery && cleanedTokens.length) {
        rows = runTokenQuery(cleanedTokens);
      }
    }

    // Phrase synonym expansion (e.g. "פולפה מוטי שלישייה" -> "עגבניות מרוסקות mutti שלישיה")
    const expandedQuery = expandPhraseSynonyms(cleanedQuery);
    if (!rows.length && expandedQuery !== cleanedQuery) {
      const expTokens = expandedQuery.split(" ").filter(Boolean).slice(0, 6);
      rows = runTokenQuery(expTokens);
      if (!rows.length) {
        rows = runTokenQuery(expTokens, { useOr: true, minHits: Math.min(2, expTokens.length) });
      }
    }

    // Relaxed fallback:
    // Step 1: keep brand + core product words (strip only noise/units/pure numbers) so branded queries like "קוקה קולה זירו ..." don't match BLU!
    // Step 2: if still empty (or relaxed=true), strip brands and require core product token hits.
    if (!rows.length || relaxed) {
      const UNIT_FILLER = new Set(["g", "ml", "l", "kg", "יח", "ביג", "קרטון", "שקית", "בשקית", "בקבוק", "מארז", "שומן", "בתוספת", "דל", "קלוריות", "מוגז", "משקה", "גלילים"]);
      const brandKeptTokens = expandedQuery
        .split(" ")
        .filter((t) => t && !UNIT_FILLER.has(t) && !/^\d+(?:\.\d+)?%?$/.test(t))
        .slice(0, 6);
      if (!rows.length && brandKeptTokens.length >= 2) {
        const minHits = brandKeptTokens.length >= 3 ? Math.max(2, Math.ceil(brandKeptTokens.length * 0.6)) : brandKeptTokens.length;
        rows = runTokenQuery(brandKeptTokens, { useOr: true, minHits });
        if (!rows.length && minHits > 2) {
          rows = runTokenQuery(brandKeptTokens, { useOr: true, minHits: 2 });
        }
      }
      // Soft freshness-adjective fallback (e.g. "טימין טרי" -> "טימין") when strict query returned 0 hits
      if (!rows.length && HAS_FRESHNESS_ADJ_RE.test(expandedQuery)) {
        const withoutFresh = expandedQuery.replace(FRESHNESS_ADJ_RE, " ").replace(/\s+/g, " ").trim();
        const freshFallbackToks = withoutFresh.split(" ").filter((t) => t && !UNIT_FILLER.has(t)).slice(0, 6);
        if (freshFallbackToks.length) {
          rows = runTokenQuery(freshFallbackToks);
          if (!rows.length && freshFallbackToks.length >= 2) {
            rows = runTokenQuery(freshFallbackToks, { useOr: true, minHits: Math.max(1, freshFallbackToks.length - 1) });
          }
        }
      }
      if (!rows.length || relaxed) {
        const brandStripped = stripBrands(expandedQuery);
        const coreTokens = brandStripped
          .split(" ")
          .filter((t) => t && !UNIT_FILLER.has(t) && !/^\d+(?:\.\d+)?%?$/.test(t))
          .slice(0, 6);
        const fallbackTokens = coreTokens.length ? coreTokens : tokens.filter((t) => !UNIT_FILLER.has(t) && !/^\d+(?:\.\d+)?$/.test(t));
        if (fallbackTokens.length) {
          const minHits = fallbackTokens.length >= 3 ? Math.max(2, Math.ceil(fallbackTokens.length * 0.6)) : fallbackTokens.length;
          let fbRows = runTokenQuery(fallbackTokens, { useOr: true, minHits });
          if (!fbRows.length && fallbackTokens.length >= 2) {
            fbRows = runTokenQuery(fallbackTokens, { useOr: true, minHits: Math.min(2, fallbackTokens.length) });
          }
          // 2-token head-noun relaxation (e.g. "רוסטביף בקר" -> "רוסטביף") when both tokens don't appear together on a chain
          if ((!fbRows.length || relaxed) && fallbackTokens.length === 2 && fallbackTokens[0].length >= 3) {
            const headRows = runTokenQuery([fallbackTokens[0]]);
            const seenHead = new Set(fbRows.map((r) => `${r.chain}:${r.barcode}`));
            for (const hr of headRows) {
              if (!seenHead.has(`${hr.chain}:${hr.barcode}`)) fbRows.push(hr);
            }
          }
          if (relaxed && rows.length) {
            const seen = new Set(rows.map((r) => `${r.chain}:${r.barcode}`));
            for (const r of fbRows) {
              if (!seen.has(`${r.chain}:${r.barcode}`)) rows.push(r);
            }
          } else if (fbRows.length) {
            rows = fbRows;
          }
        }
      }
    }

    // Real names leave words out ("אלפרו בריסטה שיבולת", "נוזל אגוזי קוקוס"), so also look for every name with
    // the plant in it. The kind check drops all that are not this plant milk.
    const seenRows = new Set(rows.map((r) => `${r.chain}:${r.barcode}`));
    for (const word of plantMilkWords(q)) {
      for (const r of runTokenQuery([word])) {
        const key = `${r.chain}:${r.barcode}`;
        if (!seenRows.has(key)) rows.push(r);
        seenRows.add(key);
      }
    }

    for (const r of rows) {
      if (!scoreMap.has(r.item_key) || r.best_rel > scoreMap.get(r.item_key)) scoreMap.set(r.item_key, r.best_rel);
    }
  }

  if (!rows.length) return [];

  // Hard guardrails for text queries (apply to BOTH exact and cheapest_alternative)
  const expandedForBlock = expandPhraseSynonyms(normQuery);
  const activeHardBlock = !isBarcodeQuery
    ? HARD_BLOCK_WORDS.filter((w) => !expandedForBlock.includes(w) && !allowWords.includes(w) && !(plantDrink && w === "משקה"))
    : [];
  const blockMaadan = !isBarcodeQuery && !/מילקי|דנונה|יופלה|מולר|קרלו|גמדים|מעדן/.test(expandedForBlock);
  const queryFatMatches = !isBarcodeQuery ? [...normQuery.matchAll(/\b(\d+(?:\.\d+)?)\s*%/g)].map((m) => m[1]) : [];
  const wantsKgOrWeighted = /\b(?:kg|קג|במשקל)\b/.test(normQuery);
  const wantsCartonMilk = normQuery.includes("חלב") && normQuery.includes("קרטון");
  const wantsPizzaBites = normQuery.includes("חטיפי") && normQuery.includes("פיצה");
  const wantsEmekNotTal = normQuery.includes("עמק") && !normQuery.includes("טל");
  const wantsNonAlcoholic = !isBarcodeQuery && NON_ALCOHOLIC_RE.test(q);
  const wantsWipes = !isBarcodeQuery && WET_WIPE_RE.test(q);
  const isPlainProduceSearch = !isBarcodeQuery && !hasPackagedHint && !packedKind && !PRODUCE_PROCESSED_RE.test(expandedForBlock);
  const queryProtein = !isBarcodeQuery ? detectProteinFamily(q) : null;
  const queryEggSize = !isBarcodeQuery ? extractEggSize(q) : null;
  const queryIsActualEgg = !isBarcodeQuery && isActualEggCarton(q);
  const queryWantsZeroDiet = !isBarcodeQuery && ZERO_DIET_RE.test(normQuery);
  const queryWantsFresh = !isBarcodeQuery && HAS_FRESHNESS_ADJ_RE.test(normQuery) && !CONTRADICTORY_DRY_RE.test(normQuery);
  const queryWantsFreshHerb = queryWantsFresh && FRESH_HERB_RE.test(normQuery);
  const queryWantsSmoked = !isBarcodeQuery && SMOKED_QUAL_RE.test(expandedForBlock);
  const queryWantsSpicy = !isBarcodeQuery && SPICY_QUAL_RE.test(expandedForBlock);
  const isSpiceSearch = !isBarcodeQuery && SPICE_HERB_RE.test(normQuery) && !wantsKgOrWeighted && !queryWantsFreshHerb;

  const passesTextGuardrails = (r, normName, normUnit) => {
    if (isBarcodeQuery) return true;
    const paddedName = ` ${normName} `;
    // 1. Cross-category / negative-modifier hard blocklist
    if (activeHardBlock.some((w) => paddedName.includes(` ${w} `))) return false;
    if (!queryWantsSmoked && SMOKED_QUAL_RE.test(normName)) return false;
    if (!queryWantsSpicy && SPICY_QUAL_RE.test(normName)) return false;
    if (blockMaadan && paddedName.includes(" מעדן ")) return false;
    if (!wantsNonAlcoholic && NON_ALCOHOLIC_RE.test(r.name || "")) return false;
    if (!wantsWipes && WET_WIPE_RE.test(r.name || "")) return false;
    if (isPlainProduceSearch && PRODUCE_PROCESSED_RE.test(r.name || "")) return false;
    // 1a. Egg carton queries must NEVER match egg noodles / pasta / baked goods
    if (queryIsActualEgg && EGG_PRODUCT_EXCLUDE_RE.test(r.name || "")) return false;
    // 1b. Incompatible protein family lock (never match salmon to chicken/beef, etc.)
    if (queryProtein) {
      const candProtein = detectProteinFamily(r.name || "");
      if (candProtein && candProtein !== queryProtein) return false;
    }
    // 1c. Hard egg size lock (L != M / XL / S)
    if (queryEggSize) {
      const candEggSize = extractEggSize(r.name || "");
      if (candEggSize && candEggSize !== queryEggSize) return false;
    }
    // 1d. Contradictory dry/dried/ground/tea form when user explicitly asked for fresh ("טימין טרי")
    if (queryWantsFresh && CONTRADICTORY_DRY_RE.test(normName)) return false;
    // 2. Weighted vs. packaged lock: never match fixed-weight packaged query to weighted per-kg item
    if (querySize && !wantsKgOrWeighted && r.is_weighted) return false;
    // 3. Unified multipack & explicit size ±30% lock (weight/volume 1:1, no unit bypass on multipacks)
    if (querySize && querySize.size > 0) {
      if (!areSizesCompatible(normUnit, querySize.kind, querySize.size, { targetIsMultipack: querySize.isMultipack, lo: 0.7, hi: 1.3 })) {
        return false;
      }
    }
    // 4. Explicit fat % lock (e.g. 3% milk != 1% milk; 28% cheese != 32% cheese)
    if (queryFatMatches.length) {
      const candFats = [...normName.matchAll(/\b(\d+(?:\.\d+)?)\s*%/g)].map((m) => m[1]);
      if (candFats.length && !candFats.some((f) => queryFatMatches.includes(f))) return false;
    }
    // 5. Milk container lock (קרטון != שקית/בשקית) & pizza bites lock (חטיפי פיצה != single thin pizza)
    if (wantsCartonMilk && /(?:^|\s)ב?שקית(?:\s|$)/.test(normName)) return false;
    if (wantsPizzaBites && !paddedName.includes(" חטיפי ") && !paddedName.includes(" מיני ")) return false;
    return true;
  };

  // Phase 1: identify passing item keys & universal barcodes
  const passingRowsByKey = new Map();
  const winningUniversalBarcodes = new Set();
  for (const r of rows) {
    if (isDummyPromoSku(r)) continue;
    const normName = r.norm_name || normalizeText(r.name);
    const normUnit = normalizeUnit(r);
    if (!passesTextGuardrails(r, normName, normUnit)) continue;
    const itemKey = r.item_key ?? (r.is_weighted || !isUniversalBarcode(r.barcode) ? `${r.chain}:${r.barcode}` : r.barcode);
    let bucket = passingRowsByKey.get(itemKey);
    if (!bucket) {
      bucket = new Map();
      passingRowsByKey.set(itemKey, bucket);
    }
    if (!bucket.has(r.chain)) bucket.set(r.chain, { r, normName, normUnit });
    if (!r.is_weighted && isUniversalBarcode(r.barcode)) winningUniversalBarcodes.add(r.barcode);
  }

  // Phase 2: hydrate ALL synced chains for winning universal barcodes (for multi-chain prices AND canonical unit consensus)
  const consensusRowsByBarcode = new Map();
  if (winningUniversalBarcodes.size > 0) {
    const bcList = [...winningUniversalBarcodes];
    const placeholders = bcList.map(() => "?").join(",");
    const hydrated = db.prepare(`SELECT * FROM prices WHERE barcode IN (${placeholders})`).all(...bcList);
    for (const r of hydrated) {
      if (isDummyPromoSku(r) || r.is_weighted) continue;
      const item = { r, normName: r.norm_name || normalizeText(r.name), normUnit: normalizeUnit(r) };
      let cList = consensusRowsByBarcode.get(r.barcode);
      if (!cList) {
        cList = [];
        consensusRowsByBarcode.set(r.barcode, cList);
      }
      cList.push(item);
      if (!chain && !isBarcodeQuery) {
        const bucket = passingRowsByKey.get(r.barcode);
        if (bucket && !bucket.has(r.chain)) bucket.set(r.chain, item);
      }
    }
  }

  // A plain vegetable query does not take a pickled product while a fresh one is among the matches.
  if (isPlainProduceSearch && FRESH_PRODUCE_RE.test(normQuery) && !PICKLED_RE.test(expandedForBlock)) {
    const isPickled = (bucket) => [...bucket.values()].some((e) => PICKLED_RE.test(e.r.name || ""));
    const buckets = [...passingRowsByKey];
    if (buckets.some(([, b]) => !isPickled(b) && [...b.values()].some((e) => e.normUnit.baseKind === "weight"))) {
      for (const [key, bucket] of buckets) if (isPickled(bucket)) passingRowsByKey.delete(key);
    }
  }

  if (!passingRowsByKey.size) return [];

  // Per-barcode majority consensus for baseKind / baseSize / unitMeasure (deterministic unitPrice across chains)
  const reconcileConsensusUnit = (bucketEntries) => {
    if (bucketEntries.length === 1) return bucketEntries[0].normUnit;
    const weighted = bucketEntries.find((e) => e.r.is_weighted);
    if (weighted) return weighted.normUnit;
    const anyExplicitVolume = bucketEntries.some((e) => /מ"?ל|ליטר/i.test(e.r.name || "") || /מ"?ל|מיליליטר/i.test(e.r.unit_qty || ""));
    const anySolid = !anyExplicitVolume && bucketEntries.some((e) => /גבינ|מוצרלה|קוטג|לבנה|חמאה|יוגורט|דנונה|זיתים|קבנוס|שמנת|פסטה|במבה/.test(e.r.name) && !/משקה|חלב|ליטר|מ"?ל/.test(e.r.name));
    const anyMultipack = bucketEntries.some((e) => e.normUnit.isMultipack);
    const measurable = bucketEntries.filter((e) => e.normUnit.baseKind !== "unit" && e.normUnit.baseSize > 0);
    if (!measurable.length) {
      // Piece counts: a stated count beats an assumed or missing one, then the majority, then the larger.
      const units = bucketEntries.map((e) => e.normUnit);
      const votes = (u) => units.filter((o) => o.baseSize === u.baseSize && !o.sizeAssumed === !u.sizeAssumed).length;
      return units.sort(
        (a, b) =>
          Number(Boolean(a.sizeAssumed)) - Number(Boolean(b.sizeAssumed)) ||
          Number(b.baseSize > 1) - Number(a.baseSize > 1) ||
          votes(b) - votes(a) ||
          b.baseSize - a.baseSize,
      )[0];
    }

    const groups = new Map();
    const namedPacks = measurable.map((e) => extractQuerySize(e.r.name)).filter((s) => s?.explicitMultipack && s.perUnit > 0);
    const outnumbered = packOutnumbered(bucketEntries);
    for (const { r, normUnit: u } of measurable) {
      const key = `${u.baseKind}:${Math.round(u.baseSize)}`;
      const g = groups.get(key) ?? { count: 0, sample: u, hasMultipack: false, hasExplicitMultipack: false, named: 0 };
      g.count += 1;
      const stated = extractQuerySize(r.name);
      // With no quantity, "330 מל" beside another chain's "6*330" is one can, not a vote against the pack.
      const oneCan =
        noQuantity(r) && !stated?.isMultipack && namedPacks.some((p) => p.kind === stated?.kind && p.perUnit === stated.size && !outnumbered(p));
      if (!oneCan && stated?.kind === u.baseKind && Math.round(stated.size) === Math.round(u.baseSize)) g.named += 1;
      if (u.isMultipack) g.hasMultipack = true;
      if (u.explicitMultipack) g.hasExplicitMultipack = true;
      groups.set(key, g);
    }
    const anyExplicitMultipack = [...groups.values()].some((g) => g.hasExplicitMultipack);
    const ranked = [...groups.values()].sort((a, b) => {
      if (a.named !== b.named) return b.named - a.named;
      // Explicit name multipacks (e.g. "6*1.75 ליטר" = 10500, "150 מ\"ל * 12" = 1800) beat XML rounded quantities (11000, 1920)
      if (anyExplicitMultipack && a.hasExplicitMultipack !== b.hasExplicitMultipack) return a.hasExplicitMultipack ? -1 : 1;
      if (anyMultipack && a.hasMultipack !== b.hasMultipack) return a.hasMultipack ? -1 : 1;
      if (b.count !== a.count) return b.count - a.count;
      if (anyExplicitVolume && a.sample.baseKind !== b.sample.baseKind) {
        if (a.sample.baseKind === "volume") return -1;
        if (b.sample.baseKind === "volume") return 1;
      }
      if (anySolid && a.sample.baseKind !== b.sample.baseKind) {
        if (a.sample.baseKind === "weight") return -1;
        if (b.sample.baseKind === "weight") return 1;
      }
      return b.sample.baseSize - a.sample.baseSize;
    });
    // A multipack cue on a size that lost the vote says nothing about the winner.
    const lostMultipack = ranked.slice(1).some((g) => g.hasMultipack);
    return { ...ranked[0].sample, isMultipack: ranked[0].hasMultipack || (anyMultipack && !lostMultipack) };
  };

  const computeCanonicalUnitPrice = (price, consensus, rowIsWeighted, fallbackUp) => {
    if (rowIsWeighted) return fallbackUp;
    if ((consensus.baseKind === "weight" || consensus.baseKind === "volume") && consensus.baseSize > 0) {
      return round2((price / consensus.baseSize) * 100);
    }
    if ((consensus.baseKind === "count" || consensus.baseKind === "unit") && consensus.baseSize > 1) {
      return round2(price / consensus.baseSize);
    }
    return price;
  };

  const now = new Date();
  const allBarcodes = [...new Set([...passingRowsByKey.values()].flatMap((b) => [...b.values()].map((e) => e.r.barcode)))];
  const promoMap = getPromosForBarcodes(db, allBarcodes);
  // Aggregate non-alcoholic beer & zero/diet detection across ALL synced chains per barcode
  const nonAlcoholicBarcodes = new Set();
  const zeroDietBarcodes = new Set();
  if (allBarcodes.length) {
    const ph = allBarcodes.map(() => "?").join(",");
    for (const pr of db.prepare(`SELECT DISTINCT barcode, name FROM prices WHERE barcode IN (${ph})`).all(...allBarcodes)) {
      if (NON_ALCOHOLIC_RE.test(pr.name || "")) nonAlcoholicBarcodes.add(pr.barcode);
      if (ZERO_DIET_RE.test(normalizeText(pr.name || ""))) zeroDietBarcodes.add(pr.barcode);
    }
    for (const [k, plist] of promoMap.entries()) {
      const bc = k.split(":").slice(1).join(":");
      if (plist.some((p) => NON_ALCOHOLIC_RE.test(p.description || ""))) nonAlcoholicBarcodes.add(bc);
    }
  }
  const byKey = new Map();

  for (const [itemKey, bucket] of passingRowsByKey.entries()) {
    const bucketEntries = [...bucket.values()];
    const first = bucketEntries[0];
    const consensusPool = !first.r.is_weighted && consensusRowsByBarcode.has(first.r.barcode)
      ? consensusRowsByBarcode.get(first.r.barcode)
      : bucketEntries;
    const consensus = reconcileConsensusUnit(consensusPool);
    const isNonAlc = nonAlcoholicBarcodes.has(first.r.barcode);
    const isZeroOrDiet = zeroDietBarcodes.has(first.r.barcode) || ZERO_DIET_RE.test(first.normName);
    if (!isBarcodeQuery && !wantsNonAlcoholic && isNonAlc) continue;
    if (!isBarcodeQuery && queryWantsZeroDiet && !isZeroOrDiet) continue;
    const entryIsWeighted = Boolean(first.r.is_weighted || consensus.inferredWeighted);
    const displayEntry = isZeroOrDiet && !ZERO_DIET_RE.test(first.normName)
      ? (bucketEntries.find((e) => ZERO_DIET_RE.test(e.normName)) ?? first)
      : first;
    const entry = {
      barcode: first.r.barcode,
      name: displayEntry.r.name,
      normName: displayEntry.normName,
      manufacturer: first.r.manufacturer,
      unitQty: first.r.unit_qty,
      isWeighted: entryIsWeighted,
      baseKind: consensus.baseKind,
      baseSize: consensus.baseSize,
      ...(consensus.sizeAssumed ? { sizeAssumed: true } : {}),
      isMultipack: Boolean(consensus.isMultipack),
      unitMeasure: consensus.unitMeasure,
      ...(isNonAlc ? { isNonAlcoholic: true } : {}),
      ...(isZeroOrDiet ? { isZeroOrDiet: true } : {}),
      ...(isShortPluQuery ? { chainSpecificPlu: true } : {}),
      score: scoreMap.get(itemKey) ?? 100,
      prices: {},
      cheapestChain: first.r.chain,
      cheapestPrice: Infinity,
      cheapestUnitPrice: Infinity,
    };
    const outnumbered = packOutnumbered(consensusPool);
    const packs = consensusPool.map((e) => extractQuerySize(e.r.name)).filter((s) => s?.explicitMultipack && s.perUnit > 0);
    const near = (a, b) => Math.abs(a - b) <= b * 0.05;
    for (const { r, normUnit } of bucketEntries) {
      const rowIsWeighted = Boolean(r.is_weighted || consensus.inferredWeighted);
      // A chain's own clear size is never overridden by another chain's.
      const stated = rowIsWeighted ? null : extractQuerySize(r.name);
      // "330 מל" at a chain whose quantity is that of the 6*330 another chain names is the size of one can.
      // With no quantity in the feed, the one can is all the row itself says.
      const onePiece =
        stated &&
        !stated.isMultipack &&
        packs.some(
          (p) =>
            p.kind === stated.kind &&
            near(p.perUnit, stated.size) &&
            near(p.size, consensus.baseSize) &&
            (noQuantity(r) ? !outnumbered(p) : near(normUnit.baseSize, consensus.baseSize)),
        );
      const ownSize =
        !onePiece && stated && isMeasurableKind(stated.kind) && stated.size > 0 && !near(stated.size, consensus.baseSize)
          ? { baseKind: stated.kind, baseSize: stated.size, isMultipack: Boolean(stated.isMultipack), sizeAssumed: false }
          : null;
      const canonicalUp = computeCanonicalUnitPrice(r.price, ownSize ?? consensus, rowIsWeighted, normUnit.unitPrice);
      const allPromos = (promoMap.get(`${r.chain}:${r.barcode}`) ?? [])
        .map((p) => normalizePromo(p, { price: r.price, consensus, rowIsWeighted }))
        .filter((p) => isPromoActive(p, now) && !isRestrictedPromo(p));
      // Suppress no-op threshold-gift promos (e.g. Shufersal 4334943 where discountRate=0 and discountedPrice >= price)
      const visiblePromos = allPromos.filter((p) => {
        if (!includeClubPromos && p.clubOnly) return false;
        if (!includeCoupons && p.isCoupon) return false;
        if (!(p.discountRate > 0) && (p.minQty <= 1) && p.discountedPrice >= r.price && !(p.discountedPricePerMida > 0)) return false;
        return true;
      });
      visiblePromos.sort((a, b) => Number(Boolean(a.requiresVoucher)) - Number(Boolean(b.requiresVoucher)));
      const shownPromos = visiblePromos.slice(0, 3).map((p) => {
        const { promoNote } = computeBestLineTotal(r.price, Math.max(1, p.minQty), [p], {
          includeClub: includeClubPromos,
          includeCoupons,
          basketSubtotal: Infinity,
          regularUnitMeasurePrice: r.unit_price,
          weighted: rowIsWeighted,
          now,
        });
        return promoNote ? { ...p, priceNote: promoNote.reason } : p;
      });
      const { lineTotal: effectiveUnit } = computeBestLineTotal(r.price, 1, allPromos, {
        includeClub: includeClubPromos,
        includeCoupons,
        weighted: rowIsWeighted,
        regularUnitMeasurePrice: r.unit_price,
        now,
      });
      const effectiveUp = computeCanonicalUnitPrice(effectiveUnit, ownSize ?? consensus, rowIsWeighted, effectiveUnit);
      entry.prices[r.chain] = {
        price: r.price,
        unitPrice: canonicalUp,
        rawUnitPrice: r.unit_price,
        unitMeasure: consensus.unitMeasure,
        ...(ownSize ? { ownSize } : {}),
        storeId: r.store_id,
        inStock: "unknown",
        stockSource: "xml_unverified",
        ...(shownPromos.length ? { promos: shownPromos } : {}),
      };
      if (effectiveUnit < entry.cheapestPrice) {
        entry.cheapestPrice = effectiveUnit;
        entry.cheapestChain = r.chain;
        entry.cheapestUnitPrice = effectiveUp;
      }
    }
    byKey.set(itemKey, entry);
  }

  // Final JS re-ranking
  const bareSizeNums = rawTokens.filter((t) => /^\d{2,4}$/.test(t)).map(Number);
  const list = [...byKey.values()].map((e) => {
    const chainCount = Object.keys(e.prices).length;
    let s = e.score;
    if (tokens.length > 1) {
      if (e.normName.startsWith(normQuery)) s += 40;
      else if (` ${e.normName} `.includes(` ${normQuery} `)) s += 25;
    }
    if (!normQuery.includes("קפוא") && !normQuery.includes("מעושן") && ` ${e.normName} `.includes(" טרי ")) s += queryWantsFresh ? 30 : 15;
    if (wantsEmekNotTal && ` ${e.normName} `.includes(" טל ")) s -= 80;
    // Penalize flavor/topping matches (e.g. "חומוס עם זעתר", "פרנה זעתר") and boost spice head nouns
    if (!isBarcodeQuery) {
      if (isFlavorOrToppingMatch(normQuery, e.normName)) s -= 120;
      if (queryWantsFreshHerb) {
        const isFreshBunch =
          (e.baseKind === "unit" && /יחיד|יח/.test(e.unitMeasure || "")) ||
          (!e.isWeighted && e.baseKind === "weight" && e.baseSize >= 60 && e.baseSize <= 150 && !DRIED_HERB_JAR_RE.test(e.normName));
        const isBulkWeighted = e.isWeighted || (e.baseKind === "weight" && e.baseSize >= 500);
        const isDriedJar = !isBulkWeighted && (DRIED_HERB_JAR_RE.test(e.normName) || (e.baseKind === "weight" && e.baseSize > 0 && e.baseSize <= 50));
        if (isFreshBunch) s += 65;
        else if (isBulkWeighted) s -= 120;
        else if (isDriedJar) s -= 20;
      }
      if (isSpiceSearch) {
        if (/^(?:תבלין|תערובת\s+תיבול|תיבול)\s/.test(e.normName) || e.normName.startsWith(tokens[0])) s += 35;
        if (!e.isWeighted && e.baseKind === "weight" && e.baseSize >= 20 && e.baseSize <= 250) s += 70;
        else if (e.isWeighted || (e.baseKind === "weight" && e.baseSize >= 500)) s -= 90;
      }
      // Penalize unsolicited specialty qualifiers (נטול קפאין, אומגה 3, לימון, חופש, ללא אנטיביוטיקה)
      for (const sq of SPECIALTY_QUALIFIERS) {
        if (!sq.re.test(normQuery) && sq.re.test(e.normName)) s -= 100;
      }
    }
    // Explicit size/volume/multipack matching boost
    if (querySize && e.baseKind === querySize.kind && e.baseSize > 0) {
      const diffRatio = Math.abs(e.baseSize - querySize.size) / querySize.size;
      if (diffRatio <= 0.12) s += 65;
      else if (diffRatio > 0.25) s -= 55;
      if (querySize.isMultipack && e.isMultipack) s += 50;
      else if (querySize.isMultipack && !e.isMultipack) s -= 40;
    } else if (!querySize && bareSizeNums.length && e.baseSize > 0) {
      if (bareSizeNums.some((n) => Math.abs(e.baseSize - n) / Math.max(n, 1) <= 0.1)) s += 40;
    }
    const extraWords = Math.max(0, e.normName.split(" ").length - tokens.length);
    s -= extraWords * 2;
    s += Math.min(chainCount, 8) * (hasPackagedHint ? 5 : 2);
    const { normName: _drop, ...pub } = e;
    return { ...pub, score: s };
  });

  const hasPositive = list.some((e) => e.score > 0);
  const filtered = hasPositive ? list.filter((e) => e.score > 0) : list;
  const rankOf = new Map(kind ? filtered.map((e) => [e, kind(e.name) ?? 0]) : []);
  filtered.sort((a, b) => (rankOf.get(a) ?? 0) - (rankOf.get(b) ?? 0) || b.score - a.score || Object.keys(b.prices).length - Object.keys(a.prices).length || a.cheapestPrice - b.cheapestPrice);
  return filtered.slice(0, limit);
}

const belowMinLast = (a, b) => Number(a.belowMinOrder === true) - Number(b.belowMinOrder === true);

/** A chain is compared on price only when it matched at least this share of the best chain's count. */
export const NEAR_TOP_COVERAGE = 0.8;
/** A winner needs at least this share of the basket to be comparable across the compared chains. */
export const MIN_SHARED = 0.5;
const NOTE_LIST_MAX = 5;

const sizeKind = (cell) => (cell.weighted ? "weight" : cell.baseKind);
const sizeOf = (cell) => (cell.weighted ? 1000 : cell.baseSize);

/** Whether the pack size is really known: never an assumed count, never the single-"unit" fallback. */
export function hasKnownSize(cell) {
  if (cell.weighted) return true;
  if (cell.sizeAssumed || !(cell.baseSize > 0)) return false;
  if (cell.baseKind === "unit") return cell.baseSize > 1;
  return isMeasurableKind(cell.baseKind) || cell.baseKind === "count";
}

const compatibleKinds = (a, b) => a === b || (isMeasurableKind(a) && isMeasurableKind(b));

function formatSize(kind, size) {
  if (kind === "weight") return size >= 1000 ? `${round2(size / 1000)} kg` : `${round2(size)} g`;
  if (kind === "volume") return size >= 1000 ? `${round2(size / 1000)} l` : `${round2(size)} ml`;
  return `${size} ${kind === "count" ? "rolls" : "units"}`;
}

/** The pack size of a cell, as shown to the user. */
export function packSize(cell) {
  if (cell.weighted) return "per kg (weighed)";
  return hasKnownSize(cell) ? formatSize(cell.baseKind, cell.baseSize) : "unknown";
}

/** The same universal barcode everywhere. Short PLUs are chain-specific, so they never count. */
const sameProduct = (cells) => cells.every((c) => isUniversalBarcode(c.barcode) && c.barcode === cells[0].barcode);

/** Why cells cannot be compared on price: "unknown" or "mismatch" sizes, or null when they can. */
function sizeProblem(cells) {
  if (cells.length < 2 || sameProduct(cells)) return null;
  if (cells.some((c) => !hasKnownSize(c))) return "unknown";
  if (cells.some((c) => c.sizeMismatch || !compatibleKinds(sizeKind(c), sizeKind(cells[0])))) return "mismatch";
  return null;
}

/**
 * Annotate every cell with its pack size, and with what the ranking of the `eligible` chains needs:
 * size mismatches, unknown sizes and size-adjusted line totals. Safe to run again after cells change.
 * Returns one `{ problem, reference }` per row.
 */
function annotateSizes(itemRows, eligible) {
  return itemRows.map((row) => {
    const cells = Object.values(row.perChain).filter(Boolean);
    delete row.sizeMismatch;
    delete row.sizeUnknown;
    for (const cell of cells) {
      delete cell.sizeMismatch;
      delete cell.sizeRatioVsMedian;
      delete cell.sizeUnknown;
      delete cell.sizeAdjustedLineTotal;
      cell.packSize = packSize(cell);
    }

    // Flag cross-chain size outliers (e.g. 150g packaged roast beef vs 1kg weighted deli = 6.67x).
    // The median is that of the compared chains, so a chain that is not compared cannot decide it.
    const isSized = (c) => c && isMeasurableKind(c.baseKind) && c.baseSize > 0;
    const measurable = cells.filter(isSized);
    const sizes = eligible.map((c) => row.perChain[c]).filter(isSized).map((c) => c.baseSize).sort((a, b) => a - b);
    if (sizes.length && measurable.length >= 2) {
      const median = sizes[Math.floor(sizes.length / 2)];
      for (const cell of measurable) {
        const ratio = cell.baseSize / median;
        if (ratio > 3 || ratio < 1 / 3) {
          cell.sizeMismatch = true;
          cell.sizeRatioVsMedian = round2(ratio);
          row.sizeMismatch = true;
        }
      }
    }

    const compared = eligible.map((c) => row.perChain[c]).filter(Boolean);
    const problem = sizeProblem(compared);
    if (problem === "unknown") {
      row.sizeUnknown = true;
      for (const cell of compared) if (!hasKnownSize(cell)) cell.sizeUnknown = true;
    }
    if (problem) return { problem, reference: null };

    const known = compared.filter(hasKnownSize).sort((a, b) => sizeOf(a) - sizeOf(b));
    const median = known[Math.floor(known.length / 2)];
    if (!median) return { problem, reference: null };
    const reference = { kind: sizeKind(median), size: sizeOf(median) };
    const oneProduct = compared.length > 1 && sameProduct(compared);
    for (const cell of cells) {
      // One barcode is one pack, whatever each feed says about its size.
      if (oneProduct && cell.barcode === compared[0].barcode) continue;
      if (!hasKnownSize(cell) || cell.sizeMismatch || !compatibleKinds(sizeKind(cell), reference.kind)) continue;
      const adjusted = round2((cell.lineTotal * reference.size) / sizeOf(cell));
      if (adjusted !== cell.lineTotal) cell.sizeAdjustedLineTotal = adjusted;
    }
    return { problem, reference };
  });
}

const adjustedLine = (cell) => cell.sizeAdjustedLineTotal ?? cell.lineTotal;

/** What `cell` would cost in the pack size of `target`, or null when the two cannot be compared. Reads only these two. */
function lineAtSizeOf(cell, target) {
  if (sameProduct([cell, target])) return cell.lineTotal;
  if (!hasKnownSize(cell) || !hasKnownSize(target) || !compatibleKinds(sizeKind(cell), sizeKind(target))) return null;
  const ratio = sizeOf(target) / sizeOf(cell);
  if (isMeasurableKind(sizeKind(cell)) && (ratio > 3 || ratio < 1 / 3)) return null;
  return round2(cell.lineTotal * ratio);
}

const listSome = (entries) =>
  entries.length > NOTE_LIST_MAX
    ? `${entries.slice(0, NOTE_LIST_MAX).join(", ")} and ${entries.length - NOTE_LIST_MAX} more`
    : entries.join(", ");

/** One line per item whose compared packs were size-adjusted, with both sizes and both prices. */
function describeAdjustment(row, reference, eligible) {
  const qty = row.quantity ?? 1;
  const times = qty === 1 ? "" : `${qty} × `;
  const offers = eligible.map((chain) => {
    const cell = row.perChain[chain];
    const size = cell.weighted ? `${qty} kg weighed` : `${times}${cell.packSize}`;
    const per =
      cell.sizeAdjustedLineTotal === undefined ? "" : ` (₪${cell.sizeAdjustedLineTotal} per ${times}${formatSize(reference.kind, reference.size)})`;
    return `${chain} ${size} for ₪${cell.lineTotal}${per}`;
  });
  return `${row.query}: ${offers.join(", ")}`;
}

/**
 * Of the compared chains that match at least as many items as `chain` and can be ordered from, the one
 * with the lowest amount paid, when that is less than `chain` costs; otherwise null.
 */
export function cheaperToPay(chains, chain) {
  return (
    chains
      .filter(
        (c) =>
          c.comparedLandedTotal != null && c.matched >= chain.matched && c.belowMinOrder !== true && c.landedTotal < chain.landedTotal,
      )
      .sort((a, b) => a.landedTotal - b.landedTotal)[0] ?? null
  );
}

/**
 * Rank chain entries and pick the cheapest. Only chains with near-top coverage are compared, on the
 * items they all carry and on size-adjusted prices; a basket below a known minimum order ranks after
 * the others. When they have too little in common there is no winner and the note says why.
 * Sorts `chains` (coverage first, so `chains[0]` is not necessarily the winner), sets their
 * commonItems*, sizeAdjusted* and comparedLandedTotal fields and annotates the cells of `itemRows`.
 */
export function rankChains(chains, itemRows, itemCount) {
  const maxMatched = Math.max(0, ...chains.map((c) => c.matched));
  const fullCoverage = chains.filter((c) => itemCount > 0 && c.matched === itemCount);
  const allFull = fullCoverage.length >= 2;
  const eligible = allFull
    ? fullCoverage
    : chains.filter((c) => c.matched > 0 && c.matched >= Math.ceil(maxMatched * NEAR_TOP_COVERAGE));
  const eligibleNames = eligible.map((c) => c.chain);
  const sizes = annotateSizes(itemRows, eligibleNames);

  const shared = [];
  const sharedIdx = new Set();
  const left = { missing: [], unknown: [], mismatch: [] };
  itemRows.forEach((row, i) => {
    const absent = eligibleNames.filter((c) => !row.perChain[c]);
    const { problem } = sizes[i];
    if (absent.length) {
      left.missing.push(`${row.query} (missing at ${absent.join(", ")})`);
    } else if (problem === "unknown") {
      left.unknown.push(`${row.query} (${eligibleNames.filter((c) => row.perChain[c].sizeUnknown).join(", ")})`);
    } else if (problem) {
      left.mismatch.push(row.query);
    } else if (eligible.length) {
      shared.push(row);
      sharedIdx.add(i);
    }
  });
  const needed = Math.ceil(itemCount * MIN_SHARED);
  const hasWinner = maxMatched > 0 && shared.length >= needed;

  for (const c of chains) {
    const isEligible = eligible.includes(c);
    const adjustment = itemRows.reduce((sum, row) => {
      const cell = row.perChain[c.chain];
      return sum + (cell ? adjustedLine(cell) - cell.lineTotal : 0);
    }, 0);
    c.sizeAdjustedTotal = round2(c.total + adjustment);
    c.sizeAdjustedLandedTotal = round2(c.landedTotal + adjustment);
    c.commonItemsCount = isEligible ? shared.length : 0;
    c.commonItemsTotal =
      isEligible && shared.length ? round2(shared.reduce((sum, row) => sum + row.perChain[c.chain].lineTotal, 0)) : null;
    c.commonItemsLandedTotal =
      c.commonItemsTotal !== null ? round2(c.commonItemsTotal + estimateDeliveryFee(c.chain, c.commonItemsTotal)) : null;
    c.comparedLandedTotal = null;
    if (!isEligible || !hasWinner) continue;
    if (itemRows.every((row, i) => !row.perChain[c.chain] || sharedIdx.has(i))) {
      c.comparedLandedTotal = c.sizeAdjustedLandedTotal;
    } else {
      // Fee tiers depend on the money paid, never on the size-adjusted amount.
      const fee =
        c.deliveryFeeBasis === "cart" ? c.estimatedDeliveryFee : quoteDelivery(c.chain, c.commonItemsTotal ?? 0).estimatedDeliveryFee;
      c.comparedLandedTotal = round2(shared.reduce((sum, row) => sum + adjustedLine(row.perChain[c.chain]), 0) + fee);
    }
  }
  chains.sort(
    (a, b) => b.matched - a.matched || belowMinLast(a, b) || a.sizeAdjustedLandedTotal - b.sizeAdjustedLandedTotal || a.total - b.total,
  );

  const winner = hasWinner
    ? [...eligible].sort((a, b) => belowMinLast(a, b) || a.comparedLandedTotal - b.comparedLandedTotal || a.total - b.total)[0]
    : null;

  const notes = [];
  const excluded = allFull ? [] : chains.filter((c) => c.matched > 0 && !eligible.includes(c));
  const addExcluded = () => {
    if (!excluded.length) return;
    const names = listSome(excluded.map((c) => `${c.chain} (${c.matched} of ${itemCount} items)`));
    notes.push(`${names} ${excluded.length === 1 ? "was" : "were"} not compared.`);
  };
  const addSizeLeftOut = () => {
    if (left.unknown.length) notes.push(`Left out, pack size unknown: ${listSome(left.unknown)}.`);
    if (left.mismatch.length) notes.push(`Left out, sizes too different: ${listSome(left.mismatch)}.`);
  };

  if (!winner) {
    if (itemCount > 0 && maxMatched === 0) {
      notes.push("No cheapest chain: none of the items were found.");
    } else if (itemCount > 0) {
      const names = listSome(eligible.map((c) => `${c.chain} (${c.matched}/${itemCount})`));
      notes.push(
        `No cheapest chain: ${names} ${eligible.length === 1 ? "has" : "share"} only ${shared.length} of ${itemCount} items that can be compared; at least ${needed} are needed.`,
      );
      if (left.missing.length) notes.push(`Missing: ${listSome(left.missing)}.`);
      addSizeLeftOut();
      addExcluded();
    }
  } else {
    addExcluded();
    if (!allFull && eligible.length === 1 && chains.length > 1) {
      notes.push(`No other chain came close in coverage, so ${winner.chain} was not compared with the others on price.`);
    }
    if (!allFull && left.missing.length) {
      notes.push(`Compared on ${shared.length} shared items. Left out: ${listSome(left.missing)}.`);
    }
    addSizeLeftOut();
    const adjusted = itemRows.flatMap((row, i) =>
      sharedIdx.has(i) && eligibleNames.some((c) => row.perChain[c].sizeAdjustedLineTotal !== undefined)
        ? [describeAdjustment(row, sizes[i].reference, eligibleNames)]
        : [],
    );
    if (adjusted.length) {
      const more = adjusted.length > NOTE_LIST_MAX ? ` and ${adjusted.length - NOTE_LIST_MAX} more` : "";
      notes.push(`Ranked on size-adjusted totals; \`total\` is what you pay. ${adjusted.slice(0, NOTE_LIST_MAX).join("; ")}${more}.`);
    }
    for (const c of eligible) {
      if (c !== winner && c.belowMinOrder === true && c.comparedLandedTotal < winner.comparedLandedTotal) {
        notes.push(`${c.chain} was cheaper, but its basket of ₪${c.total} is below its ₪${c.minOrder} minimum order.`);
      }
    }
    const cheaper = cheaperToPay(chains, winner);
    if (cheaper) {
      notes.push(
        `${winner.chain} is cheapest on the items that could be compared, but ${cheaper.chain} costs ₪${round2(winner.landedTotal - cheaper.landedTotal)} less in total.`,
      );
    }
    if (winner.belowMinOrder === true) {
      notes.push(`${winner.chain} cannot be ordered as is: its basket of ₪${winner.total} is below its ₪${winner.minOrder} minimum order.`);
    }
    if (winner.deliveryFeeBasis === "unverified") {
      notes.push(`The delivery fee for ${winner.chain} is unverified.`);
    }
  }

  return {
    chains,
    commonItemsCount: shared.length,
    bestCoverageChain: chains[0]?.chain ?? null,
    cheapestCommonChain: winner?.chain ?? null,
    cheapestChain: winner?.chain ?? null,
    cheapestChainNote: notes.length ? notes.join(" ") : null,
  };
}

/** The product as one chain sells it: with that chain's own pack size where its name states another. */
const atChain = (cand, chain) => (cand?.prices?.[chain]?.ownSize ? { ...cand, ...cand.prices[chain].ownSize } : cand);

/** Judges search results for one basket item, chain by chain, on every name of the barcode. */
function makeGate(db, intent) {
  const plantMilkAsked = Boolean(plantMilk(kindText(intent.text)));
  const rowsByBarcode = new Map();
  const load = (cands) => {
    const wanted = [...new Set(cands.map((x) => x.barcode))].filter((bc) => !rowsByBarcode.has(bc));
    if (!wanted.length) return;
    for (const bc of wanted) rowsByBarcode.set(bc, []);
    const sql = `SELECT chain, barcode, name, is_weighted FROM prices WHERE barcode IN (${wanted.map(() => "?").join(",")})`;
    for (const r of db.prepare(sql).all(...wanted)) rowsByBarcode.get(r.barcode).push(r);
  };
  const verdicts = new Map();
  const verdict = (cand, chain) => {
    const key = `${chain}|${cand.barcode}`;
    if (!verdicts.has(key)) verdicts.set(key, judgeAt(cand, chain));
    return verdicts.get(key);
  };
  const judgeAt = (cand, chain) => {
    load([cand]);
    const rows = rowsByBarcode.get(cand.barcode);
    const own = rows.find((r) => r.chain === chain);
    const ownName = own?.name ?? cand.name;
    // A weighed or short-PLU number means another product at another chain.
    const shared = !own?.is_weighted && isUniversalBarcode(cand.barcode);
    const view = atChain(cand, chain);
    return judge(intent, {
      ownName,
      names: shared ? [ownName, ...rows.filter((r) => !r.is_weighted).map((r) => r.name)] : [ownName],
      weighted: Boolean(cand.isWeighted),
      baseKind: view.baseKind,
      baseSize: view.baseSize,
      sizeAssumed: view.sizeAssumed,
      plantMilk: plantMilkAsked,
    });
  };
  return { load, verdict };
}

const lastFinal = (w) => w.replace(/[נמכפצ]$/, (c) => ({ נ: "ן", מ: "ם", כ: "ך", פ: "ף", צ: "ץ" })[c]);
/** Why a chain has no item, with the best product it can only offer. An offer enters no total. */
export function whyNotPicked(rows, chain, anySeen = rows.length > 0) {
  const price = (x) => x.cand.prices[chain].price;
  const best = ["unconfirmed", "other_size"]
    .map((code) => rows.filter((x) => x.verdict === code).sort((a, b) => price(a) - price(b))[0])
    .find(Boolean);
  if (best) {
    const { cand } = best;
    const size = packSize({ baseKind: cand.baseKind, baseSize: cand.baseSize, sizeAssumed: cand.sizeAssumed, weighted: cand.isWeighted });
    return { code: best.verdict, reason: best.reason, offered: { barcode: cand.barcode, name: cand.name, price: price(best), packSize: size } };
  }
  return anySeen
    ? { code: "not_the_item", reason: "Only other products were found." }
    : { code: "not_found", reason: "No matching product was found." };
}

/**
 * Judges a product from a chain's live catalog, on its name there and every synced name of its barcode.
 * The verdict carries the product in the shape `whyNotPicked` reads.
 */
export function judgeLiveItem(db, query, item, chain) {
  const barcode = String(item.barcode || "");
  const rows = isUniversalBarcode(barcode)
    ? db.prepare("SELECT name FROM prices WHERE barcode = ? AND is_weighted = 0").all(barcode)
    : [];
  const size = normalizeUnit({ name: item.name, price: item.price });
  const intent = parseIntent(query);
  const verdict = judge(intent, {
    ownName: item.name,
    names: [item.name, ...rows.map((r) => r.name)],
    baseKind: size.baseKind,
    baseSize: size.baseSize,
    sizeAssumed: size.sizeAssumed,
    plantMilk: Boolean(plantMilk(kindText(intent.text))),
  });
  const cand = { barcode: barcode || String(item.id || ""), name: item.name, ...size, prices: { [chain]: { price: item.price } } };
  return { ...verdict, cand };
}

/** The live items a cart picks from: those not out of stock, of the best kind among them. */
export function cartPool(query, items = []) {
  const orderable = items.filter((x) => x.inStock !== false);
  return preferredKind(kindRanker(query), orderable.length ? orderable : items);
}

/** The live item a cart takes: of those not out of stock, a plain one before a flavoured one or a mix. */
export function pickForCart(query, items = []) {
  const pool = cartPool(query, items);
  return pool.find((x) => x.inStock === true) ?? pool[0];
}

/** The items that are not `isExtra`, or all of them when there is no other. */
export function preferPlain(items, isExtra) {
  const plain = items.filter((x) => !isExtra(x));
  return plain.length ? plain : items;
}

/** Searches that find the noun however a chain writes it. */
function nounTerms(noun) {
  if (noun === "תפוחי אדמה") return [noun, "תפוח אדמה"];
  if (noun === "נייר כסף") return [noun, "רדיד אלומיניום", "נייר אלומיניום"];
  if (noun === "נוזל כלים") return [noun, "סבון כלים", "נוזל לכלים"];
  return [...new Set([noun, ...wordForms(noun).map(lastFinal)])];
}

/**
 * Compare a basket across all synced chains.
 * mode: "exact" (match identical barcode when possible) | "cheapest_alternative" (pick cheapest size-comparable item per chain)
 */
export function compareBasket(
  db,
  items,
  {
    mode = "exact",
    includeClubPromos = false,
    includeCoupons = false,
    deliveryOnly = false,
    channel = null,
    allowInStoreFallback = false,
    compact = false,
    sourceCart = null,
  } = {},
) {
  const syncRows = getSyncStatus(db);
  const metaByChain = Object.fromEntries(syncRows.map((s) => [s.chain, s]));
  const effectiveChannel = channel ?? (deliveryOnly ? "online" : "all");

  let chains = syncRows.map((s) => s.chain);
  if (deliveryOnly || effectiveChannel === "online") {
    chains = chains.filter((c) => {
      if (CHAIN_PROFILES[c]?.onlineDelivery === false) return false;
      const m = metaByChain[c];
      const isOnlineFeed = m?.channel === "online" || m?.priceSource === "online_xml" || m?.priceSource === "live_api";
      if (sourceCart?.chain === c) return true;
      return allowInStoreFallback ? true : isOnlineFeed;
    });
  } else if (effectiveChannel === "in_store") {
    const inStoreChains = chains.filter((c) => metaByChain[c]?.channel === "in_store");
    if (inStoreChains.length) chains = inStoreChains;
  }

  const totals = Object.fromEntries(chains.map((c) => [c, { total: 0, regularTotal: 0, promoSavings: 0, matched: 0, missing: [] }]));
  const breakdown = [];
  const rawSelection = []; // kept for pass-2 minPurchaseAmt promos

  const compareItemsForChain = (a, b, c, qty) => {
    const pa = a.prices[c];
    const pb = b.prices[c];
    const la = computeBestLineTotal(pa.price, qty, pa.promos ?? [], {
      includeClub: includeClubPromos,
      includeCoupons,
      regularUnitMeasurePrice: pa.rawUnitPrice ?? 0,
      weighted: a.isWeighted,
    }).lineTotal;
    const lb = computeBestLineTotal(pb.price, qty, pb.promos ?? [], {
      includeClub: includeClubPromos,
      includeCoupons,
      regularUnitMeasurePrice: pb.rawUnitPrice ?? 0,
      weighted: b.isWeighted,
    }).lineTotal;
    // Compare by effective unit price ONLY when both items share the same non-unit baseKind & valid baseSize
    if (a.baseKind && a.baseKind !== "unit" && a.baseKind === b.baseKind && a.baseSize > 0 && b.baseSize > 0) {
      const ua = la / (qty * a.baseSize);
      const ub = lb / (qty * b.baseSize);
      if (Math.abs(ua - ub) > 1e-6) return ua - ub;
    }
    return la - lb || pa.price - pb.price;
  };

  const recallCache = new Map();
  const hasName = db.prepare("SELECT 1 FROM prices WHERE chain = ? AND norm_name LIKE ? LIMIT 1");

  for (let rowIdx = 0; rowIdx < items.length; rowIdx++) {
    const req = items[rowIdx];
    const qty = Number(req.quantity) > 0 ? Number(req.quantity) : 1;
    const rawQuery = String(req.query || "").trim();
    const isBarcodeReq = isUniversalBarcode(rawQuery);
    const isShortPluReq = isShortPlu(rawQuery);
    let resolvedFromPlu = null;
    let chainSpecificPlu = false;
    let effectiveQuery = rawQuery;
    let pluName = "";

    if (isShortPluReq) {
      // Only resolve a short numeric PLU (1-6 digits) when an explicit name or explicit sourceChain is known.
      // Never guess from an arbitrary XML chain (e.g. Keshet 134 = cherimoya vs Rami Levy 134 = banana).
      let canonicalName = req.name ? String(req.name).trim() : "";
      if (!canonicalName && sourceCart?.chain) {
        const pluRow = db.prepare("SELECT name FROM prices WHERE barcode = ? AND chain = ? LIMIT 1").get(rawQuery, sourceCart.chain);
        canonicalName = pluRow?.name ? String(pluRow.name).trim() : "";
      }
      if (canonicalName) {
        effectiveQuery = cleanQueryForTextSearch(canonicalName) || canonicalName;
        resolvedFromPlu = rawQuery;
        pluName = canonicalName;
      } else {
        chainSpecificPlu = true;
      }
    }

    if (!isBarcodeReq && !chainSpecificPlu && canonText(effectiveQuery) !== normalizeText(effectiveQuery)) {
      effectiveQuery = canonText(effectiveQuery);
    }
    const allowWords = isBarcodeReq ? [] : parseIntent(effectiveQuery).allowWords;
    const search = { limit: 80, includeClubPromos, includeCoupons, allowWords };

    const fallbackText = req.name ? cleanQueryForTextSearch(req.name) : "";
    const normReq = normalizeText(effectiveQuery);
    const isPlainProduceQuery =
      !isBarcodeReq && !chainSpecificPlu && !PACKAGED_HINT_RE.test(normReq) && !asksForPackedKind(effectiveQuery);
    // The uncleaned text of a text or PLU query, for its pack size.
    const queryText = pluName || (isBarcodeReq ? undefined : rawQuery);
    let candidates = chainSpecificPlu ? [] : searchProducts(db, effectiveQuery, { ...search, sizeText: queryText });
    // The uncleaned text behind each derived query, for its pack size.
    const nameText = isBarcodeReq ? req.name || candidates[0]?.name || "" : queryText;
    const resolvedFallbackText =
      fallbackText || (isBarcodeReq && candidates[0]?.name ? cleanQueryForTextSearch(candidates[0].name) : "");
    let textCandidates =
      isBarcodeReq && resolvedFallbackText
        ? searchProducts(db, resolvedFallbackText, { ...search, sizeText: nameText })
        : [];
    if (!candidates.length && textCandidates.length) candidates = textCandidates;

    const genericSource = isBarcodeReq ? resolvedFallbackText || candidates[0]?.name || "" : cleanQueryForTextSearch(effectiveQuery);
    const genericQuery = genericSource ? stripBrands(genericSource) : "";
    const hasBrand = Boolean(genericQuery && genericQuery !== normalizeText(genericSource));
    let genericAll = hasBrand && !chainSpecificPlu ? searchProducts(db, genericQuery, { ...search, sizeText: nameText }) : [];
    // The gate: only the food that was asked for goes on. The rest is kept to say why an item is missing.
    const gateSource = isBarcodeReq ? req.name || resolvedFallbackText || candidates[0]?.name || "" : effectiveQuery;
    const parsed = parseIntent(gateSource);
    // Cleaning a PLU name or a synonym loses the "*" of a multipack: its size is read from the text as written.
    const intent = isBarcodeReq ? { ...parsed, qualifiers: [] } : { ...parsed, size: extractQuerySize(queryText) ?? parsed.size };
    const gate = makeGate(db, intent);
    const seen = new Map();
    const passes = (cand, c) => {
      if (chainSpecificPlu || (isBarcodeReq && cand.barcode === rawQuery)) return true;
      // A bare percentage or size names no food.
      if (!isBarcodeReq && !/[a-zא-ת]/i.test(effectiveQuery)) return false;
      const v = gate.verdict(cand, c);
      if (v.verdict === "ok") return true;
      if (!seen.has(c)) seen.set(c, new Map());
      seen.get(c).set(cand.barcode, { cand: atChain(cand, c), ...v });
      return false;
    };
    const gated = (list) => {
      gate.load(list);
      return list.filter((cand) => Object.keys(cand.prices).filter((c) => chains.includes(c)).map((c) => passes(cand, c)).includes(true));
    };
    candidates = gated(candidates);
    textCandidates = gated(textCandidates);
    genericAll = gated(genericAll);
    const okChains = (cand) => Object.keys(cand.prices).filter((c) => passes(cand, c)).length;
    // A flavour or a special form that was let through goes after a plain product.
    const isExtra = (cand, c) => !chainSpecificPlu && Boolean(gate.verdict(cand, c).extra);
    const plainAt = (list, c) => preferPlain(list, (cand) => isExtra(cand, c));

    const kindRank = kindRanker(genericSource || effectiveQuery);
    const bestKind = preferPlain(preferredKind(kindRank, candidates), (cand) =>
      Object.keys(cand.prices).filter((c) => chains.includes(c) && passes(cand, c)).every((c) => isExtra(cand, c)),
    );
    const topScore = bestKind[0]?.score ?? 0;
    const topTier = bestKind.filter((c) => c.score >= Math.max(10, topScore - 25));
    const hasWeightedTop = isPlainProduceQuery && candidates.some((c) => c.isWeighted && c.score >= topScore - 40);
    const wantsFreshHerb = !isBarcodeReq && HAS_FRESHNESS_ADJ_RE.test(normReq) && FRESH_HERB_RE.test(normReq) && !CONTRADICTORY_DRY_RE.test(normReq);
    const isSpiceQuery = !isBarcodeReq && SPICE_HERB_RE.test(normReq) && !/\b(?:kg|קג|במשקל|1000)\b/.test(normReq) && !wantsFreshHerb;
    const hasRetailSpice = isSpiceQuery && candidates.some((c) => !c.isWeighted && c.baseKind === "weight" && c.baseSize >= 20 && c.baseSize <= 250);
    const reqProtein = detectProteinFamily(genericSource || effectiveQuery);
    const reqEggSize = extractEggSize(genericSource || effectiveQuery);
    const reqIsActualEgg = isActualEggCarton(genericSource || effectiveQuery);
    const reqWantsZeroDiet = ZERO_DIET_RE.test(normalizeText(genericSource || effectiveQuery));
    const hasUnsolicitedSpecialty = (cand) =>
      !isBarcodeReq && SPECIALTY_QUALIFIERS.some((sq) => !sq.re.test(normReq) && sq.re.test(normalizeText(cand.name || "")));

    const anchorPool = (() => {
      let p = topTier;
      if (hasRetailSpice) {
        const retail = candidates.filter((c) => !c.isWeighted && c.baseKind === "weight" && c.baseSize >= 20 && c.baseSize <= 250 && !isFlavorOrToppingMatch(normReq, normalizeText(c.name || "")));
        if (retail.length) p = retail;
      }
      const nonSpec = p.filter((c) => !hasUnsolicitedSpecialty(c));
      if (nonSpec.length) return nonSpec;
      const broaderNonSpec = bestKind.filter((c) => c.score >= Math.max(10, topScore - 70) && !hasUnsolicitedSpecialty(c));
      return broaderNonSpec.length ? broaderNonSpec : p;
    })();

    const reqQuerySizePre = !isBarcodeReq ? extractQuerySize(effectiveQuery) : null;
    const anchor =
      mode === "exact" && anchorPool.length && !anchorPool[0].isWeighted && !hasWeightedTop
        ? [...anchorPool].sort((a, b) => {
            const qSizeTok = reqQuerySizePre?.kind === "volume" && reqQuerySizePre.size >= 1000 ? `${reqQuerySizePre.size / 1000} l` : null;
            if (qSizeTok) {
              const aHas = ` ${normalizeText(a.name || "")} `.includes(` ${qSizeTok} `);
              const bHas = ` ${normalizeText(b.name || "")} `.includes(` ${qSizeTok} `);
              if (aHas !== bHas) return aHas ? -1 : 1;
            }
            return okChains(b) - okChains(a) || b.score - a.score || a.cheapestPrice - b.cheapestPrice;
          })[0]
        : anchorPool[0] ?? null;

    const reqQuerySize = extractQuerySize(isBarcodeReq ? req.name || anchor?.name || "" : queryText);
    const retailSpiceMedian = (() => {
      if (!hasRetailSpice) return 0;
      const sizes = candidates
        .filter((c) => !c.isWeighted && c.baseKind === "weight" && c.baseSize >= 20 && c.baseSize <= 250 && !isFlavorOrToppingMatch(normReq, normalizeText(c.name || "")))
        .map((c) => c.baseSize)
        .sort((a, b) => a - b);
      return sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
    })();
    const anchorKind = hasRetailSpice ? "weight" : anchor?.baseKind && anchor.baseKind !== "unit" ? anchor.baseKind : reqQuerySize?.kind ?? null;
    const anchorSize = hasRetailSpice && retailSpiceMedian > 0 ? retailSpiceMedian : anchor?.baseKind && anchor.baseKind !== "unit" && anchor.baseSize > 0 ? anchor.baseSize : reqQuerySize?.size ?? 0;
    const targetIsMultipack = Boolean(anchor?.isMultipack || reqQuerySize?.isMultipack);
    const expandedSourceForBlock = expandPhraseSynonyms(normalizeText(genericSource || effectiveQuery));
    const sourceIsPlantDrink = asksForPlantDrink(genericSource || effectiveQuery);
    const headWords = parseIntent(genericSource || effectiveQuery).headWords;
    const swapHardBlock = HARD_BLOCK_WORDS.filter(
      (w) => !expandedSourceForBlock.includes(w) && !allowWords.includes(w) && !headWords.includes(w) && !(sourceIsPlantDrink && w === "משקה"),
    );
    const CORE_FILLER = new Set(["g", "ml", "l", "kg", "יח", "ביג", "קרטון", "שקית", "בשקית", "בקבוק", "מארז", "שומן", "בתוספת", "דל", "קלוריות", "מוגז", "משקה", "גלילים"]);
    const sourceCoreTokens = normalizeText(genericQuery || genericSource)
      .split(" ")
      .filter((t) => t.length >= 2 && !CORE_FILLER.has(t) && !/^\d+(?:\.\d+)?%?$/.test(t));
    const sourceWantsNonAlc = NON_ALCOHOLIC_RE.test(genericSource || effectiveQuery);
    const sourceWantsWipes = WET_WIPE_RE.test(genericSource || effectiveQuery);
    const sourceWantsSmoked = SMOKED_QUAL_RE.test(expandedSourceForBlock);
    const sourceWantsSpicy = SPICY_QUAL_RE.test(expandedSourceForBlock);
    const sourceIsProcessed = PRODUCE_PROCESSED_RE.test(genericSource || effectiveQuery) || DAIRY_JAM_CIDER_RE.test(genericSource || effectiveQuery);
    const isFreshProduceItem = ((isPlainProduceQuery && intent.isProduce) || FRESH_PRODUCE_RE.test(genericSource || "")) && !sourceIsProcessed && !isSpiceQuery && !reqProtein && !wantsFreshHerb;
    const blockPercentOnSwap = (isFreshProduceItem || (isBarcodeReq && Boolean(genericSource))) && !/\d+(?:\.\d+)?\s*%/.test(genericSource || effectiveQuery);

    const isCategoryCompatible = (cand, chainKey = null, { offerOnly = false } = {}) => {
      if (isBarcodeReq && cand.barcode === rawQuery) return true;
      if (chainSpecificPlu) return false;
      // A synonym ("רדיד אלומיניום" for "נייר כסף") shares no word with the query until written the same way.
      const candNorm = canonText(cand.name || "");
      const padded = ` ${candNorm} `;
      if (swapHardBlock.some((w) => padded.includes(` ${w} `))) return false;
      if (!sourceWantsSmoked && SMOKED_QUAL_RE.test(candNorm)) return false;
      if (!sourceWantsSpicy && SPICY_QUAL_RE.test(candNorm)) return false;
      if (!sourceWantsWipes && WET_WIPE_RE.test(cand.name || "")) return false;
      if (!isBarcodeReq && !headWords.length && isFlavorOrToppingMatch(normReq, candNorm)) return false;
      // Incompatible protein family lock (never swap fish <-> poultry <-> beef)
      if (reqProtein) {
        const candProtein = detectProteinFamily(cand.name || "");
        if (candProtein && candProtein !== reqProtein) return false;
        // Preserve specific fish noun (e.g. סלמון must stay סלמון)
        if (normReq.includes("סלמון") && !candNorm.includes("סלמון")) return false;
      }
      // Hard egg carton & egg size constraints in both exact & cheapest_alternative (never egg noodles; L != M)
      if (reqIsActualEgg) {
        if (EGG_PRODUCT_EXCLUDE_RE.test(cand.name || "")) return false;
        if (cand.baseKind && cand.baseKind !== "unit") return false;
      }
      if (reqEggSize) {
        const candEggSize = extractEggSize(cand.name || "");
        if (candEggSize && candEggSize !== reqEggSize) return false;
      }
      // Sugar-free / Zero / Diet lock: never substitute regular sugary cola (e.g. RC Cola) for Coke Zero / Diet
      if (reqWantsZeroDiet && !cand.isZeroOrDiet && !ZERO_DIET_RE.test(candNorm)) return false;
      if (isFreshProduceItem) {
        // Lettuce sold per unit is offered when unsure of it, never silently dropped.
        if (cand.baseKind !== "weight" && !offerOnly) return false;
        if (PRODUCE_PROCESSED_RE.test(cand.name || "") || DAIRY_JAM_CIDER_RE.test(cand.name || "")) return false;
      }
      if (blockPercentOnSwap && /\d+(?:\.\d+)?\s*%/.test(cand.name || "")) return false;
      if (!sourceWantsNonAlc) {
        if (cand.isNonAlcoholic || NON_ALCOHOLIC_RE.test(cand.name || "")) return false;
        const promosForChain = chainKey ? cand.prices?.[chainKey]?.promos ?? [] : [];
        if (promosForChain.some((p) => NON_ALCOHOLIC_RE.test(p.description || ""))) return false;
      }
      if (sourceCoreTokens.length) {
        const hasCoreOverlap = sourceCoreTokens.some((tok) => {
          if (candNorm.includes(tok)) return true;
          return hebrewStems(tok).some((st) => st.length >= 2 && candNorm.includes(st));
        });
        if (!hasCoreOverlap) return false;
      }
      return true;
    };

    const sizeCompatible = (cand) => {
      if (hasRetailSpice) {
        if (cand.isWeighted) return false;
        if (cand.baseKind === "weight" && cand.baseSize >= 500) return false;
      }
      if (isPlainProduceQuery && !isSpiceQuery && (anchor?.isWeighted || hasWeightedTop)) {
        if (cand.baseKind !== "weight") return false;
        if (!cand.isWeighted && (cand.isMultipack || cand.baseKind === "unit")) return false;
      }
      // Enforce strict baseKind equality on substitutes (never swap weight <-> volume or weight/volume <-> count)
      if (anchorKind && anchorKind !== "unit" && anchorKind !== "pack" && cand.baseKind && cand.baseKind !== anchorKind) {
        const allowMissingXmlUnit = cand.baseKind === "unit" && !targetIsMultipack && !isFreshProduceItem && !hasRetailSpice;
        if (!allowMissingXmlUnit && !(isBarcodeReq && cand.barcode === rawQuery)) return false;
      }
      if (!anchorKind || !anchorSize) {
        if (targetIsMultipack && !cand.isMultipack) return false;
        return true;
      }
      const [lo, hi] = hasRetailSpice ? [0.35, 2.5] : reqQuerySize || isBarcodeReq || targetIsMultipack ? [2 / 3, 4 / 3] : [0.5, 2.0];
      return areSizesCompatible(cand, anchorKind, anchorSize, { targetIsMultipack, lo, hi });
    };

    let relaxedAll = null;
    const getRelaxedForChain = (c) => {
      if (chainSpecificPlu) return [];
      if (relaxedAll === null) {
        const relaxedSource = isBarcodeReq ? resolvedFallbackText : effectiveQuery;
        relaxedAll = relaxedSource
          ? searchProducts(db, relaxedSource, { ...search, relaxed: true, sizeText: nameText })
          : [];
        relaxedAll = gated(relaxedAll);
      }
      return relaxedAll.filter((x) => x.prices?.[c]);
    };

    const perChain = {};
    const chainMeta = {};
    for (const c of chains) {
      const here = (list) => list.filter((x) => x.prices?.[c] && passes(x, c)).map((x) => atChain(x, c));
      let chainCands = here(candidates);
      const hadDirectBarcodeInChain = isBarcodeReq && chainCands.some((x) => x.barcode === rawQuery);
      if (!chainCands.length && textCandidates.length) {
        chainCands = here(textCandidates);
      }
      const genericCands = hasBrand ? here(genericAll) : [];
      const relaxedCands = (!chainCands.length && !genericCands.length) || mode === "cheapest_alternative" ? here(getRelaxedForChain(c)) : [];
      if (!chainCands.length && !genericCands.length) {
        chainCands = relaxedCands;
      }
      const mergedMap = new Map();
      const window = mode === "cheapest_alternative" ? 75 : 35;
      const addGood = (arr) => {
        if (!arr.length) return;
        const topS = arr[0].score ?? 0;
        for (const x of arr) {
          if (x.score >= Math.max(10, topS - window) && !mergedMap.has(x.barcode)) {
            mergedMap.set(x.barcode, x);
          }
        }
      };
      addGood(chainCands);
      addGood(genericCands);
      addGood(relaxedCands);
      const goodChainCands = [...mergedMap.values()].filter((cand) => isCategoryCompatible(cand, c));
      const compatCands = goodChainCands.filter(sizeCompatible);
      let pool = preferredKind(kindRank, compatCands.length ? compatCands : targetIsMultipack || isBarcodeReq || reqQuerySize ? [] : goodChainCands);
      if (wantsFreshHerb && pool.length) {
        // Strict 3-tier herb fallback: (1) fresh bunch/60-150g clamshell -> (2) retail dried jar/packet -> (3) weighted 1kg bulk
        const freshTier1 = pool.filter((cand) => {
          const cn = normalizeText(cand.name || "");
          return (
            (cand.baseKind === "unit" && /יחיד|יח/.test(cand.unitMeasure || "")) ||
            (!cand.isWeighted && cand.baseKind === "weight" && cand.baseSize >= 60 && cand.baseSize <= 150 && !DRIED_HERB_JAR_RE.test(cn))
          );
        });
        if (freshTier1.length) {
          pool = freshTier1;
        } else {
          const retailTier2 = pool.filter((cand) => !cand.isWeighted && !(cand.baseKind === "weight" && cand.baseSize >= 500));
          if (retailTier2.length) pool = retailTier2;
        }
      }

      pool = plainAt(pool, c);

      let chosen = null;
      let anchorHere = anchor?.prices?.[c] && passes(anchor, c) ? atChain(anchor, c) : null;
      if (anchorHere && !(isBarcodeReq && anchor.barcode === rawQuery) && isExtra(anchor, c) && pool.some((x) => !isExtra(x, c))) {
        anchorHere = null;
      }

      if (mode === "exact" && isBarcodeReq) {
        // Strict exact mode for barcode queries: never insert cross-barcode fallback substitutes
        chosen =
          (anchorHere && anchorHere.barcode === rawQuery ? anchorHere : null) ??
          chainCands.find((x) => x.barcode === rawQuery && x.prices?.[c]) ??
          null;
      } else if (mode === "exact" && anchor && !anchor.isWeighted && !hasWeightedTop && anchorHere) {
        chosen = anchorHere;
      } else if (pool.length) {
        if (mode === "cheapest_alternative") {
          const inStockPool = pool.filter((x) => x.prices?.[c]?.inStock !== false);
          const nonSpecPool = (inStockPool.length ? inStockPool : pool).filter((x) => !hasUnsolicitedSpecialty(x));
          const rankPool = nonSpecPool.length ? nonSpecPool : inStockPool.length ? inStockPool : pool;
          chosen = [...rankPool].sort((a, b) => compareItemsForChain(a, b, c, qty))[0];
        } else {
          chosen = pool.find((x) => chainCands.some((cc) => cc.barcode === x.barcode)) ?? pool[0];
        }
      }
      // Ensure cheapest_alternative coverage is always a superset of exact (e.g. "פחיות סודה")
      if (!chosen && mode === "cheapest_alternative" && anchorHere && !isBarcodeReq) {
        chosen = anchorHere;
      }
      // Nothing yet: look through this chain alone, by every form of the noun and at any size.
      if (!chosen && intent.noun && !chainSpecificPlu && !(mode === "exact" && isBarcodeReq)) {
        const found = new Map();
        for (const term of nounTerms(intent.noun)) {
          const key = `${c}|${allowWords.join(",")}|${term}`;
          if (!recallCache.has(key)) {
            // Most generated forms are in no name of this chain; a search for one is not worth its cost.
            const written = hasName.get(c, `%${normalizeText(term)}%`);
            recallCache.set(key, written ? searchProducts(db, term, { ...search, chain: c }) : []);
          }
          for (const x of recallCache.get(key)) found.set(x.barcode, x);
        }
        gate.load([...found.values()]);
        const recalled = plainAt(preferredKind(kindRank, here([...found.values()]).filter((x) => isCategoryCompatible(x, c) && sizeCompatible(x))), c);
        const plain = recalled.filter((x) => !hasUnsolicitedSpecialty(x));
        const best = plain.length ? plain : recalled;
        if (best.length) {
          pool = best;
          chosen = mode === "cheapest_alternative" ? [...best].sort((a, b) => compareItemsForChain(a, b, c, qty))[0] : best[0];
        }
      }

      const exactBarcodeMatch = Boolean(isBarcodeReq && chosen && chosen.barcode === rawQuery);
      const isEquivalentFallback = Boolean(
        mode === "cheapest_alternative" && isBarcodeReq && !hadDirectBarcodeInChain && chosen && chosen.barcode !== rawQuery,
      );
      const isCheaperSwapMatch = Boolean(
        mode === "cheapest_alternative" && isBarcodeReq && hadDirectBarcodeInChain && chosen && chosen.barcode !== rawQuery,
      );
      const matchType = isEquivalentFallback ? "equivalent_alternative" : isCheaperSwapMatch ? "cheaper_swap" : null;

      const isSourceInStoreOnlyOnline = Boolean(
        sourceCart?.chain === c &&
          (deliveryOnly || effectiveChannel === "online") &&
          metaByChain[c]?.channel !== "online" &&
          metaByChain[c]?.priceSource !== "online_xml",
      );
      const useLiveForRow = sourceCart?.chain === c && (mode === "exact" || isSourceInStoreOnlyOnline);
      const liveCartItem = useLiveForRow ? sourceCart.items?.[rowIdx] ?? null : null;
      if (chosen?.prices?.[c] && !isSourceInStoreOnlyOnline) {
        const pInfo = chosen.prices[c];
        const calc = computeBestLineTotal(pInfo.price, qty, pInfo.promos ?? [], {
          includeClub: includeClubPromos,
          includeCoupons,
          regularUnitMeasurePrice: pInfo.rawUnitPrice ?? 0,
          weighted: chosen.isWeighted,
        });
        const resolveLiveLineTotal = (item) => {
          if (!item) return null;
          if (typeof item.finalPrice === "number" && item.finalPrice > 0) return round2(item.finalPrice);
          if (typeof item.price === "number" && item.price > 0) return round2(item.price * qty);
          return null;
        };
        const liveLineTotal = resolveLiveLineTotal(liveCartItem);
        const liveRegularTotal =
          liveCartItem && typeof liveCartItem.price === "number" && liveCartItem.price > 0
            ? round2(Math.max(liveCartItem.price * qty, liveLineTotal ?? 0))
            : liveLineTotal;
        const effectiveLineTotal = liveLineTotal ?? calc.lineTotal;
        const effectiveRegularTotal = liveRegularTotal ?? calc.regularTotal;
        const effectivePrice =
          liveCartItem && typeof liveCartItem.price === "number" && liveCartItem.price > 0 ? liveCartItem.price : pInfo.price;

        const calcEffectiveUnitPrice = (lineTotal, item) => {
          if (item.isWeighted || item.unitMeasure === 'ק"ג') return round2(lineTotal / qty);
          if (!(item.baseSize > 0)) return null;
          if (item.baseKind === "weight" || item.baseKind === "volume") return round2((lineTotal / (qty * item.baseSize)) * 100);
          return round2(lineTotal / (qty * item.baseSize));
        };

        const alternatives = pool
          .filter((x) => x.barcode !== chosen.barcode && x.prices?.[c] && x.prices[c].inStock !== false && sizeCompatible(x) && isCategoryCompatible(x, c))
          .sort((a, b) => compareItemsForChain(a, b, c, qty))
          .slice(0, 3)
          .map((x) => {
            const xp = x.prices[c];
            const xc = computeBestLineTotal(xp.price, qty, xp.promos ?? [], {
              includeClub: includeClubPromos,
              includeCoupons,
              regularUnitMeasurePrice: xp.rawUnitPrice ?? 0,
              weighted: x.isWeighted,
            });
            const sameCanonicalKind =
              Boolean(chosen.baseKind) &&
              chosen.baseKind === x.baseKind &&
              chosen.baseSize > 0 &&
              x.baseSize > 0;
            const chosenEffUnit = sameCanonicalKind ? effectiveLineTotal / (qty * chosen.baseSize) : null;
            const candEffUnit = sameCanonicalKind ? xc.lineTotal / (qty * x.baseSize) : null;
            const betterUnitValue = Boolean(
              sameCanonicalKind && chosenEffUnit > 0 && candEffUnit > 0 && candEffUnit < chosenEffUnit * 0.99,
            );
            const effUnitPrice = xc.appliedPromo ? calcEffectiveUnitPrice(xc.lineTotal, x) : null;
            return {
              barcode: x.barcode,
              name: x.name,
              price: xp.price,
              unitPrice: xp.unitPrice,
              ...(effUnitPrice !== null ? { effectiveUnitPrice: effUnitPrice } : {}),
              unitMeasure: xp.unitMeasure,
              packSize: packSize({ baseKind: x.baseKind, baseSize: x.baseSize, sizeAssumed: x.sizeAssumed, weighted: x.isWeighted }),
              lineTotal: xc.lineTotal,
              savingsVsChosen: Math.round((effectiveLineTotal - xc.lineTotal) * 100) / 100,
              betterUnitValue,
              inStock: xp.inStock ?? "unknown",
              stockSource: xp.stockSource ?? "xml_unverified",
              ...(xc.appliedPromo ? { appliedPromo: xc.appliedPromo } : {}),
            };
          });

        const cheaperSwap = alternatives.find((a) => a.inStock !== false && a.savingsVsChosen > 0 && a.betterUnitValue) ?? null;
        const chosenEffUnitPrice = liveLineTotal === null && calc.appliedPromo ? calcEffectiveUnitPrice(effectiveLineTotal, chosen) : null;

        perChain[c] = {
          barcode: chosen.barcode,
          name: chosen.name,
          price: effectivePrice,
          unitPrice: pInfo.unitPrice,
          ...(chosenEffUnitPrice !== null ? { effectiveUnitPrice: chosenEffUnitPrice } : {}),
          unitMeasure: pInfo.unitMeasure,
          baseKind: chosen.baseKind,
          baseSize: chosen.baseSize,
          ...(chosen.sizeAssumed ? { sizeAssumed: true } : {}),
          weighted: Boolean(chosen.isWeighted),
          exactBarcodeMatch,
          ...(matchType ? { matchType } : {}),
          regularTotal: effectiveRegularTotal,
          lineTotal: effectiveLineTotal,
          inStock: liveLineTotal !== null ? (liveCartItem?.inStock ?? true) : (pInfo.inStock ?? "unknown"),
          stockSource: liveLineTotal !== null ? "cart_check" : (pInfo.stockSource ?? "xml_unverified"),
          ...(liveLineTotal !== null ? { liveCartPrice: true, feedLineTotal: calc.lineTotal } : {}),
          ...(liveLineTotal === null && calc.appliedPromo ? { appliedPromo: calc.appliedPromo } : {}),
          ...(calc.stockUpTip ? { stockUpTip: calc.stockUpTip } : {}),
          ...(liveLineTotal === null && calc.promoNote ? { promoNote: calc.promoNote } : {}),
          ...(cheaperSwap ? { cheaperSwap } : {}),
          ...(!compact && alternatives.length ? { alternatives } : {}),
        };
        chainMeta[c] = { chosen, pInfo, qty, isLiveOverridden: liveLineTotal !== null };
        totals[c].total = Math.round((totals[c].total + effectiveLineTotal) * 100) / 100;
        totals[c].regularTotal = Math.round((totals[c].regularTotal + effectiveRegularTotal) * 100) / 100;
        totals[c].promoSavings = Math.round((totals[c].regularTotal - totals[c].total) * 100) / 100;
        totals[c].matched += 1;
      } else if (liveCartItem && (typeof liveCartItem.finalPrice === "number" || typeof liveCartItem.price === "number")) {
        const liveLineTotal = Math.round((liveCartItem.finalPrice ?? liveCartItem.price * qty) * 100) / 100;
        const liveUnitPriceRaw = liveCartItem.price ?? Math.round((liveLineTotal / qty) * 100) / 100;
        const liveRegularTotal =
          typeof liveCartItem.price === "number" && liveCartItem.price > 0
            ? round2(Math.max(liveCartItem.price * qty, liveLineTotal))
            : liveLineTotal;
        const liveBc = String(liveCartItem.barcode || "").trim();
        const liveName = String(liveCartItem.name || req.name || req.query);
        const refNorm = anchor && anchor.baseKind && anchor.baseKind !== "unit"
          ? {
              baseKind: anchor.baseKind,
              baseSize: anchor.baseSize,
              unitMeasure: anchor.unitMeasure,
              isWeighted: Boolean(anchor.isWeighted),
              unitPrice:
                anchor.isWeighted || anchor.unitMeasure === 'ק"ג'
                  ? liveUnitPriceRaw
                  : (anchor.baseKind === "weight" || anchor.baseKind === "volume") && anchor.baseSize > 0
                    ? round2((liveUnitPriceRaw / anchor.baseSize) * 100)
                    : anchor.baseSize > 1
                      ? round2(liveUnitPriceRaw / anchor.baseSize)
                      : liveUnitPriceRaw,
            }
          : normalizeUnit({ name: liveName, price: liveUnitPriceRaw, is_weighted: isPlainProduceQuery ? 1 : 0 });
        // The cart line can be another pack than the anchor: then only its own name says its size.
        let liveSize = refNorm;
        if (anchor && liveBc !== anchor.barcode && !refNorm.isWeighted) {
          const own = normalizeUnit({ name: liveName, price: liveUnitPriceRaw });
          liveSize = hasKnownSize(own) ? own : { ...refNorm, sizeAssumed: true };
        } else if (anchor?.sizeAssumed) {
          liveSize = { ...refNorm, sizeAssumed: true };
        }
        perChain[c] = {
          barcode: liveBc,
          name: liveName,
          price: liveUnitPriceRaw,
          unitPrice: refNorm.unitPrice,
          unitMeasure: refNorm.unitMeasure,
          baseKind: liveSize.baseKind,
          baseSize: liveSize.baseSize,
          ...(liveSize.sizeAssumed ? { sizeAssumed: true } : {}),
          weighted: Boolean(refNorm.isWeighted ?? isPlainProduceQuery),
          exactBarcodeMatch: Boolean(isBarcodeReq && liveBc === rawQuery),
          regularTotal: liveRegularTotal,
          lineTotal: liveLineTotal,
          inStock: liveCartItem.inStock ?? true,
          stockSource: "cart_check",
          liveCartPrice: true,
        };
        totals[c].total = Math.round((totals[c].total + liveLineTotal) * 100) / 100;
        totals[c].regularTotal = Math.round((totals[c].regularTotal + liveRegularTotal) * 100) / 100;
        totals[c].promoSavings = Math.round((totals[c].regularTotal - totals[c].total) * 100) / 100;
        totals[c].matched += 1;
      } else {
        perChain[c] = null;
        totals[c].missing.push(req.name || req.query);
      }
    }
    const notPicked = {};
    for (const c of chains) {
      if (!perChain[c]) notPicked[c] = whyNotPicked([...(seen.get(c)?.values() ?? [])].filter((x) => isCategoryCompatible(x.cand, c, { offerOnly: x.verdict === "unconfirmed" && startsWithNoun(intent, x.cand.name) })), c, seen.has(c));
    }
    const rowObj = {
      query: req.name || req.query,
      ...(isBarcodeReq ? { barcode: rawQuery } : {}),
      ...(resolvedFromPlu ? { resolvedFromPlu, resolvedQuery: effectiveQuery } : {}),
      ...(chainSpecificPlu ? { chainSpecificPlu: true } : {}),
      quantity: qty,
      perChain,
      ...(Object.keys(notPicked).length ? { notPicked } : {}),
    };
    breakdown.push(rowObj);
    rawSelection.push({ rowObj, chainMeta });
  }

  // Pass 2: unlock conditional minPurchaseAmt promos for chains whose basket subtotal qualifies
  for (const c of chains) {
    const subtotal = totals[c].regularTotal;
    if (!(subtotal > 0)) continue;
    let newTotal = 0;
    let changed = false;
    for (const { rowObj, chainMeta } of rawSelection) {
      const m = chainMeta[c];
      if (!m || m.isLiveOverridden) {
        if (rowObj.perChain[c]) newTotal = Math.round((newTotal + rowObj.perChain[c].lineTotal) * 100) / 100;
        continue;
      }
      const promos = m.pInfo.promos ?? [];
      if (promos.some((p) => p.minPurchaseAmt > 0 && subtotal >= p.minPurchaseAmt)) {
        const calc = computeBestLineTotal(m.pInfo.price, m.qty, promos, {
          includeClub: includeClubPromos,
          includeCoupons,
          basketSubtotal: subtotal,
          regularUnitMeasurePrice: m.pInfo.rawUnitPrice ?? 0,
          weighted: m.chosen.isWeighted,
        });
        if (calc.promoNote) rowObj.perChain[c].promoNote = calc.promoNote;
        else delete rowObj.perChain[c].promoNote;
        if (calc.lineTotal < rowObj.perChain[c].lineTotal) {
          rowObj.perChain[c].lineTotal = calc.lineTotal;
          rowObj.perChain[c].appliedPromo = calc.appliedPromo;
          changed = true;
        }
      }
      newTotal = Math.round((newTotal + rowObj.perChain[c].lineTotal) * 100) / 100;
    }
    if (changed) {
      totals[c].total = newTotal;
      totals[c].promoSavings = Math.round((totals[c].regularTotal - newTotal) * 100) / 100;
    }
  }

  const chainEntries = chains
    .map((c) => {
      const profile = chainProfile(c);
      const meta = metaByChain[c] ?? {};
      const isSource = sourceCart && sourceCart.chain === c && typeof sourceCart.subtotal === "number";
      const isSourceInStoreOnlyOnline = Boolean(
        isSource &&
          (deliveryOnly || effectiveChannel === "online") &&
          meta.channel !== "online" &&
          meta.priceSource !== "online_xml",
      );
      const useLiveTotals = isSource && (mode === "exact" || isSourceInStoreOnlyOnline);
      const feedTotal = Math.round(
        breakdown.reduce((sum, row) => {
          const cell = row.perChain[c];
          return sum + (cell ? (cell.feedLineTotal ?? cell.lineTotal) : 0);
        }, 0) * 100,
      ) / 100;
      const effectiveTotal = useLiveTotals ? sourceCart.subtotal : totals[c].total;
      const quote = quoteDelivery(c, effectiveTotal, { liveFee: isSource ? sourceCart.deliveryFee : undefined });
      const landedTotal = round2(effectiveTotal + quote.estimatedDeliveryFee);
      const priceSource = useLiveTotals ? "live_api" : meta.priceSource || "in_store_fallback";
      return {
        chain: c,
        storeId: useLiveTotals && sourceCart.storeId ? sourceCart.storeId : meta.storeId || "",
        ...(useLiveTotals && sourceCart.storeSource ? { storeSource: sourceCart.storeSource } : {}),
        subChainId: meta.subChainId || "",
        storeName: useLiveTotals && sourceCart.storeName ? sourceCart.storeName : meta.storeName || "",
        channel: useLiveTotals ? "online" : meta.channel || "in_store",
        priceSource,
        isOnlineFeed: priceSource === "online_xml" || priceSource === "live_api",
        ...totals[c],
        total: effectiveTotal,
        ...(useLiveTotals ? { promoSavings: round2(Math.max(0, totals[c].regularTotal - effectiveTotal)) } : {}),
        ...(isSource ? { sourceLiveTotal: sourceCart.subtotal, feedTotal } : {}),
        commonItemsCount: 0,
        commonItemsTotal: null,
        commonItemsLandedTotal: null,
        onlineDelivery: profile.onlineDelivery,
        speedTier: profile.speedTier,
        typicalSpeed: profile.typicalSpeed,
        ...quote,
        landedTotal,
      };
    });

  const {
    chains: rankedChains,
    commonItemsCount,
    bestCoverageChain,
    cheapestCommonChain,
    cheapestChain,
    cheapestChainNote,
  } = rankChains(chainEntries, breakdown, items.length);

  // Split-basket analysis: only consider online delivery chains & size/category-compatible pairs
  let splitBasketTip = null;
  const deliveryRanked = rankedChains.filter((c) => c.onlineDelivery);
  const bestSingle = deliveryRanked.find((c) => c.chain === cheapestChain) ?? deliveryRanked[0];
  if (cheapestChain && bestSingle && deliveryRanked.length >= 2 && items.length >= 3) {
    const topCandidates = deliveryRanked.slice(0, 5).filter((c) => c.matched >= Math.ceil(items.length * 0.7));
    for (let i = 0; i < topCandidates.length; i++) {
      for (let j = i + 1; j < topCandidates.length; j++) {
        const c1 = topCandidates[i].chain;
        const c2 = topCandidates[j].chain;
        let sum1 = 0;
        let sum2 = 0;
        // What the single store's matching lines would cost in the pack sizes the split buys, minus what they cost.
        let packAdjustment = 0;
        let matched = 0;
        const pick1 = [];
        const pick2 = [];
        let incompatible = false;
        for (const row of breakdown) {
          const p1 = row.perChain[c1];
          const p2 = row.perChain[c2];
          const p1AtP2 = p1 && p2 ? lineAtSizeOf(p1, p2) : null;
          if (p1 && p2) {
            if (p1AtP2 === null) {
              incompatible = true;
              break;
            }
            if (p1.weighted !== p2.weighted) {
              incompatible = true;
              break;
            }
            if (p1.baseKind && p1.baseKind !== "unit" && p1.baseKind === p2.baseKind && p1.baseSize > 0 && p2.baseSize > 0) {
              const ratio = p1.baseSize / p2.baseSize;
              if (ratio < 0.7 || ratio > 1.3) {
                incompatible = true;
                break;
              }
            }
          }
          let picked = null;
          if (p1 && (!p2 || p1AtP2 <= p2.lineTotal)) {
            picked = p1;
            sum1 += p1.lineTotal;
            pick1.push(row.query);
            matched++;
          } else if (p2) {
            picked = p2;
            sum2 += p2.lineTotal;
            pick2.push(row.query);
            matched++;
          }
          const single = row.perChain[bestSingle.chain];
          // Packs that cannot be compared may add to the split's cost, never to its saving.
          if (single && picked) {
            packAdjustment += (lineAtSizeOf(single, picked) ?? Math.min(single.lineTotal, picked.lineTotal)) - single.lineTotal;
          }
        }
        if (incompatible) continue;
        if (matched >= bestSingle.matched && pick1.length > 0 && pick2.length > 0) {
          const quote1 = quoteDelivery(c1, round2(sum1));
          const quote2 = quoteDelivery(c2, round2(sum2));
          if (quote1.belowMinOrder || quote2.belowMinOrder) continue;
          const splitLanded = round2(sum1 + sum2 + quote1.estimatedDeliveryFee + quote2.estimatedDeliveryFee);
          const netSavings = Math.round((bestSingle.landedTotal - splitLanded) * 100) / 100;
          // A saving that only comes from smaller packs is no saving.
          const adjustedSavings = round2(netSavings + packAdjustment);
          if (netSavings >= 25 && adjustedSavings >= 25 && (!splitBasketTip || netSavings > splitBasketTip.netSavings)) {
            splitBasketTip = {
              chains: [c1, c2],
              splitLandedTotal: splitLanded,
              bestSingleChain: bestSingle.chain,
              bestSingleLandedTotal: bestSingle.landedTotal,
              netSavings,
              allocation: { [c1]: pick1, [c2]: pick2 },
              deliveryFees: { [c1]: quote1, [c2]: quote2 },
            };
          }
        }
      }
    }
  }

  return {
    mode,
    channel: effectiveChannel,
    deliveryOnly,
    allowInStoreFallback,
    includeClubPromos,
    includeCoupons,
    commonItemsCount,
    chains: rankedChains,
    bestCoverageChain,
    cheapestChain,
    ...(cheapestChainNote ? { cheapestChainNote } : {}),
    ...(cheapestCommonChain ? { cheapestCommonChain } : {}),
    ...(splitBasketTip ? { splitBasketTip } : {}),
    items: breakdown,
  };
}

/**
 * Find cheaper products doing the same job (strips brand names, compares effective price + unitPrice after promos/coupons).
 */
export function findCheaperAlternatives(db, query, { chain, quantity = 1, includeClubPromos = false, includeCoupons = false, limit = 8 } = {}) {
  const isBarcode = isUniversalBarcode(query);
  const allowWords = isBarcode ? [] : parseIntent(query).allowWords;
  const refs = searchProducts(db, isBarcode ? query : canonText(query), { chain, limit: 15, includeClubPromos, includeCoupons, allowWords, sizeText: isBarcode ? undefined : query });
  const gateFor = (name) => makeGate(db, isBarcode ? { ...parseIntent(name), qualifiers: [] } : parseIntent(query));
  const refGate = !isBarcode && gateFor(query);
  const reference = isBarcode
    ? refs[0]
    : refs.find((x) => Object.keys(x.prices).some((c) => (!chain || c === chain) && refGate.verdict(x, c).verdict === "ok"));
  if (!reference) return { reference: null, genericQuery: stripBrands(query), alternatives: [] };

  const sizeText = /^\d{7,14}$/.test(query.trim()) ? reference.name : query;
  const genericQuery = stripBrands(sizeText);
  const candidates = searchProducts(db, genericQuery, { chain, limit: 30, includeClubPromos, includeCoupons, allowWords, sizeText });
  const gate = gateFor(reference.name);

  const calcNormEffUnitPrice = (lineTotal, item) => {
    if (item.isWeighted || item.unitMeasure === 'ק"ג') return round2(lineTotal / quantity);
    if ((item.baseKind === "weight" || item.baseKind === "volume") && item.baseSize > 0) {
      return round2((lineTotal / (quantity * item.baseSize)) * 100);
    }
    if (item.baseSize > 0) return round2(lineTotal / (quantity * item.baseSize));
    return round2(lineTotal / quantity);
  };

  const refChain = chain && reference.prices[chain] ? chain : reference.cheapestChain;
  const refInfo = reference.prices[refChain];
  const refCalc = computeBestLineTotal(refInfo.price, quantity, refInfo.promos ?? [], {
    includeClub: includeClubPromos,
    includeCoupons,
    weighted: reference.isWeighted,
  });
  const refEffectiveUnitPrice = calcNormEffUnitPrice(refCalc.lineTotal, reference);
  const refEffUnit = reference.baseSize > 0 ? refCalc.lineTotal / (quantity * reference.baseSize) : refEffectiveUnitPrice;

  const kind = kindRanker(genericQuery);
  const refRank = kind?.(reference.name) ?? 0;
  const alternatives = [];
  for (const cand of candidates) {
    if (cand.barcode === reference.barcode) continue;
    // Never offer a mix or a flavour in place of a plain product.
    if ((kind?.(cand.name) ?? 0) > refRank) continue;
    if (reference.baseKind !== "unit" && cand.baseKind !== reference.baseKind) continue;
    for (const [c, pInfo] of Object.entries(cand.prices)) {
      if (chain && c !== chain) continue;
      const judged = gate.verdict(cand, c);
      if (judged.verdict !== "ok" || (judged.extra && !gate.verdict(reference, refChain).extra)) continue;
      const calc = computeBestLineTotal(pInfo.price, quantity, pInfo.promos ?? [], {
        includeClub: includeClubPromos,
        includeCoupons,
        weighted: cand.isWeighted,
      });
      const candEffectiveUnitPrice = calcNormEffUnitPrice(calc.lineTotal, cand);
      const candEffUnit = cand.baseSize > 0 ? calc.lineTotal / (quantity * cand.baseSize) : candEffectiveUnitPrice;
      const cheaperTotal = calc.lineTotal < refCalc.lineTotal;
      const cheaperPerUnit = reference.baseKind === cand.baseKind && candEffUnit < refEffUnit * 0.98;
      if (!cheaperTotal && !cheaperPerUnit) continue;
      const savings = Math.round((refCalc.lineTotal - calc.lineTotal) * 100) / 100;
      const unitSavingsPct =
        reference.baseKind === cand.baseKind && refEffectiveUnitPrice > 0
          ? Math.round(((refEffectiveUnitPrice - candEffectiveUnitPrice) / refEffectiveUnitPrice) * 100)
          : 0;
      alternatives.push({
        chain: c,
        barcode: cand.barcode,
        name: cand.name,
        manufacturer: cand.manufacturer,
        price: pInfo.price,
        lineTotal: calc.lineTotal,
        unitPrice: pInfo.unitPrice,
        effectiveUnitPrice: candEffectiveUnitPrice,
        unitMeasure: pInfo.unitMeasure,
        savings,
        unitSavingsPercent: unitSavingsPct,
        inStock: pInfo.inStock ?? "unknown",
        stockSource: pInfo.stockSource ?? "xml_unverified",
        ...(calc.appliedPromo ? { appliedPromo: calc.appliedPromo } : {}),
        ...(calc.promoNote ? { promoNote: calc.promoNote } : {}),
      });
    }
  }

  alternatives.sort((a, b) => a.lineTotal - b.lineTotal || b.unitSavingsPercent - a.unitSavingsPercent);
  return {
    reference: {
      chain: refChain,
      barcode: reference.barcode,
      name: reference.name,
      price: refInfo.price,
      lineTotal: refCalc.lineTotal,
      unitPrice: refInfo.unitPrice,
      effectiveUnitPrice: refEffectiveUnitPrice,
      unitMeasure: refInfo.unitMeasure,
      inStock: refInfo.inStock ?? "unknown",
      stockSource: refInfo.stockSource ?? "xml_unverified",
      ...(refCalc.appliedPromo ? { appliedPromo: refCalc.appliedPromo } : {}),
      ...(refCalc.promoNote ? { promoNote: refCalc.promoNote } : {}),
    },
    genericQuery,
    alternatives: alternatives.filter((a) => a.inStock !== false).slice(0, limit),
  };
}

/**
 * Run bounded-concurrency live stock verification on a small list of candidate items (top 1-3).
 * Filters out any item confirmed out-of-stock (inStock === false) and annotates verified stock fields.
 */
export async function verifyCandidatesStock(candidates, { maxCheck = 3, concurrency = 3, verifier } = {}) {
  const list = [...(candidates ?? [])];
  if (!list.length || typeof verifier !== "function") return { verified: list, filteredOutOfStock: [] };
  const toCheck = list.slice(0, maxCheck);
  const results = new Map();

  for (let i = 0; i < toCheck.length; i += concurrency) {
    await Promise.all(
      toCheck.slice(i, i + concurrency).map(async (cand, idx) => {
        const key = i + idx;
        try {
          const res = await verifier(cand);
          if (res) results.set(key, res);
        } catch {
          // Graceful fallback: leave as xml_unverified / unknown
        }
      }),
    );
  }

  const verified = [];
  const filteredOutOfStock = [];
  for (let i = 0; i < list.length; i++) {
    const res = results.get(i);
    const updated = res
      ? {
          ...list[i],
          inStock: res.inStock ?? "unknown",
          stockSource: res.stockSource ?? "live_api",
          ...(res.rawStockStatus !== undefined ? { rawStockStatus: res.rawStockStatus } : {}),
        }
      : list[i];
    if (updated.inStock === false) filteredOutOfStock.push(updated);
    else verified.push(updated);
  }
  return { verified, filteredOutOfStock };
}

/**
 * Browse the best active promotions & coupons across all synced chains (optionally filtered by keyword, chain, or couponsOnly).
 */
export function findDeals(db, { query = "", chain, couponsOnly = false, includeClubPromos = true, limit = 20 } = {}) {
  const where = [];
  const params = [];
  if (chain) {
    where.push("pr.chain = ?");
    params.push(chain);
  }
  const now = new Date();
  // Keep future sales from filling the query's LIMIT below.
  where.push("(pr.start_at = '' OR pr.start_at <= ?)");
  params.push(getIsraelDateTimeIso(now));
  if (couponsOnly) where.push("pr.is_coupon = 1");
  if (!includeClubPromos) where.push("pr.club_only = 0");
  const norm = normalizeText(query);
  if (norm) {
    for (const tok of norm.split(" ").filter(Boolean).slice(0, 4)) {
      let words = [tok];
      if (tok === "חלב" && asksForPlantDrink(query)) words = [tok, "משקה", "בריסטה"];
      else if (tok === "חלב" && asksForPackedKind(query)) words = [tok, "נוזל"];
      else if (tok === "בשמן" && asksForPackedKind(query)) words = [tok, "שמן"];
      else if (tok === "סרדינים") words = [tok, "סרדין"];
      where.push(`(${words.map(() => "p.norm_name LIKE ? ESCAPE '\\' OR LOWER(pr.description) LIKE ? ESCAPE '\\'").join(" OR ")})`);
      for (const w of words) params.push(`%${escapeLike(w)}%`, `%${escapeLike(w)}%`);
    }
  }

  // Only the scoring below knows which rows are real deals, so without a query every row is scored:
  // a limit in SQL can be filled entirely by rows that are then thrown away.
  const order = norm
    ? `ORDER BY pr.is_coupon, pr.discount_rate DESC, (CASE WHEN pr.min_qty <= 1 AND pr.discounted_price > 0 THEN (p.price - pr.discounted_price) / p.price ELSE 0 END) DESC
    LIMIT 2000`
    : "ORDER BY pr.chain, pr.barcode, pr.promo_id";

  const sql = `
    SELECT pr.chain, pr.barcode, pr.description, pr.min_qty, pr.discounted_price, pr.discounted_price_per_mida,
           pr.discount_rate, pr.reward_type, pr.club_only, pr.is_coupon, pr.min_purchase_amt, pr.end_date,
           pr.start_at, pr.days, pr.day_hours, pr.max_qty, pr.redemption_limit,
           p.name, p.price, p.unit_price, p.unit_measure, p.is_weighted, m.store_id, m.promo_store_id
    FROM promos pr
    JOIN prices p ON p.chain = pr.chain AND p.barcode = pr.barcode
    LEFT JOIN sync_meta m ON m.chain = pr.chain
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ${order}
  `;
  const scored = [];
  const kind = kindRanker(query);
  // Iterate so that the rows of every stored promotion are not all held at once.
  for (const r of db.prepare(sql).iterate(...params)) {
    // The product itself must be of the kind asked for: a promotion text naming it is not enough.
    if (kind && kind(r.name) === null) continue;
    const qty = parsePayFor(r.description)?.buy ?? (r.min_qty > 0 ? r.min_qty : 1);
    const promoObj = {
      description: r.description,
      minQty: qty,
      discountedPrice: r.discounted_price,
      discountedPricePerMida: r.discounted_price_per_mida,
      discountRate: r.discount_rate,
      rewardType: r.reward_type,
      clubOnly: Boolean(r.club_only),
      isCoupon: Boolean(r.is_coupon),
      minPurchaseAmt: r.min_purchase_amt,
      endDate: r.end_date,
      startAt: r.start_at,
      days: r.days,
      dayHours: r.day_hours,
      maxQty: r.max_qty,
      redemptionLimit: r.redemption_limit,
    };
    if (r.price < PLACEHOLDER_MAX || !isPromoActive(promoObj, now) || isRestrictedPromo(promoObj)) continue;
    const calc = computeBestLineTotal(
      r.price,
      qty,
      [promoObj],
      // Deals list conditional promotions too, with their minPurchaseAmt.
      {
        includeClub: includeClubPromos,
        includeCoupons: true,
        basketSubtotal: Infinity,
        regularUnitMeasurePrice: r.unit_price,
        weighted: Boolean(r.is_weighted),
        now,
      },
    );
    // A voucher deal is listed with its price, though no total ever counts it.
    const voucher = voucherAmountOf(r.description) && calc.promoNote?.reason === "voucher" ? calc.promoNote : null;
    const savings = voucher ? voucher.voucherAmount : calc.appliedPromo?.savings;
    if (!(savings > 0)) continue;
    const discountPct = Math.round((savings / (voucher ? r.price : calc.regularTotal)) * 100);
    if (discountPct <= 0 || discountPct >= 95) continue;
    scored.push({
      chain: r.chain,
      barcode: r.barcode,
      name: r.name,
      regularPrice: r.price,
      minQty: qty,
      promoTotal: voucher ? voucher.priceWithVoucher : calc.lineTotal,
      savings,
      ...(voucher ? { requiresVoucher: true } : {}),
      discountPercent: discountPct,
      description: r.description,
      isCoupon: Boolean(r.is_coupon),
      clubOnly: Boolean(r.club_only),
      minPurchaseAmt: r.min_purchase_amt || 0,
      endDate: r.end_date,
      ...otherBranch(r),
    });
  }
  // Ordinary promotions come before those that need a coupon or a voucher.
  const conditional = (d) => Number(d.isCoupon || Boolean(d.requiresVoucher));
  scored.sort((a, b) => conditional(a) - conditional(b) || b.discountPercent - a.discountPercent || b.savings - a.savings);
  return scored.slice(0, limit);
}

/** Persistent per-user weekly staples ("My Regular List") in SQLite. */
export function getUserStaples(db, userKey = "local") {
  return db
    .prepare("SELECT query, quantity, notes, updated_at AS updatedAt FROM user_staples WHERE user_key = ? ORDER BY query ASC")
    .all(String(userKey));
}

export function upsertUserStaples(db, userKey = "local", items = []) {
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO user_staples (user_key, query, quantity, notes, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_key, query) DO UPDATE SET
      quantity = excluded.quantity,
      notes = excluded.notes,
      updated_at = excluded.updated_at
  `);
  db.exec("BEGIN");
  try {
    for (const it of items) {
      const q = String(it.query || "").trim();
      if (!q) continue;
      stmt.run(String(userKey), q, Number(it.quantity) > 0 ? Number(it.quantity) : 1, String(it.notes || ""), now);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return getUserStaples(db, userKey);
}

export function removeUserStaples(db, userKey = "local", queries = []) {
  const stmt = db.prepare("DELETE FROM user_staples WHERE user_key = ? AND query = ?");
  for (const q of queries) stmt.run(String(userKey), String(q || "").trim());
  return getUserStaples(db, userKey);
}

export function clearUserStaples(db, userKey = "local") {
  db.prepare("DELETE FROM user_staples WHERE user_key = ?").run(String(userKey));
  return [];
}
