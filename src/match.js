/**
 * The gate of a basket item: is a product the food that was asked for?
 * Search ranking finds and orders rows; `judge` says which of them may be picked.
 * The kind of product (olive oil is not canola) is db.js `matchesKind`, used here as is.
 */
import { BRAND_WORDS, extractQuerySize, matchesKind, normalizeText, statesOtherKind } from "./db.js";

/** Phrases that mean the same thing. The first of a group stands for all of them, in queries and in names. */
const SYNONYMS = [
  ["נוזל כלים", "סבון כלים", "נוזל לכלים", "סבון לכלים", "נוזל לניקוי כלים", "נוזל לשטיפת כלים"],
  ["תפוחי אדמה", "תפוח אדמה", "תפוא"],
  ["לתינוק", "לתינוקות", "תינוק", "תינוקות", "בייבי"],
  ["תרסיס", "ספריי", "ספרי", "בתרסיס"],
];

const canonCache = new Map();
/** The text with every synonym written the first way. Cached: a basket judges the same names many times. */
export function canonText(text) {
  const hit = canonCache.get(text);
  if (hit !== undefined) return hit;
  let out = ` ${normalizeText(text)} `;
  for (const [first, ...rest] of SYNONYMS) {
    for (const phrase of rest) out = out.replaceAll(` ${phrase} `, ` ${first} `);
  }
  // French-style cucumbers are pickles, though the name never says so.
  out = out.replace(/(מלפפו.* בסגנון צרפתי )/, "$1חמוצים ");
  if (canonCache.size >= 50000) canonCache.clear();
  canonCache.set(text, out.trim());
  return out.trim();
}

const FINALS = { ן: "נ", ם: "מ", ך: "כ", ף: "פ", ץ: "צ" };
const unfinal = (w) => w.replace(/[ןםךףץ]/g, (c) => FINALS[c]);

/** A word with its singular, plural and construct forms, final letters written as inner ones. */
export function wordForms(word) {
  let forms = formsCache.get(word);
  if (!forms) {
    if (formsCache.size >= 50000) formsCache.clear();
    formsCache.set(word, (forms = buildForms(word)));
  }
  return forms;
}

const formsCache = new Map();
function buildForms(word) {
  const w = unfinal(String(word));
  const out = new Set([w]);
  if (w.length < 3) return [...out];
  const stem = (n) => w.slice(0, -n);
  // A one-letter stem is another word: "תות" is not "תה".
  const add = (base, ...ends) => base.length >= 2 && ends.forEach((end) => out.add(base + end));
  if (w.endsWith("ימ")) add(stem(2), "", "י");
  else if (w.endsWith("ות")) add(stem(2), "", "ה", "ת");
  else if (w.endsWith("י")) add(stem(1), "", "ימ");
  else if (w.endsWith("ה")) add(stem(1), "ות", "ת");
  else if (w.endsWith("ת")) add(stem(1), "ה", "ות");
  add(w, "ימ", "ות", "י");
  return [...out];
}

const words = (text) => unfinal(text).split(/[\s+&%]+/).filter(Boolean);
const wordSet = (list) => new Set(list.map(unfinal));
/** Index of the first name word that is a form of `word`, with or without a leading ו or ל. */
function indexOfWord(nameWords, word) {
  const forms = wordForms(word);
  return nameWords.findIndex((n) => forms.includes(n) || (/^[ול]/.test(n) && forms.includes(n.slice(1))));
}
const has = (nameWords, word) => indexOfWord(nameWords, word) >= 0;
const hasAny = (nameWords, list) => list.some((w) => has(nameWords, w));

const CONTAINERS = [
  "פחיות", "פחית", "בקבוק", "בקבוקי", "בקבוקים", "מארז", "שלישיית", "שישיית", "רביעיית", "שמיניית", "קופסת", "קופסה",
  "קופסא", "שקית", "חבילת", "חבילה", "צנצנת", "קרטון", "אריזת", "זוג", "ארוז", "טרי", "טריים", "טרייה",
];
const UNITS = new Set(["g", "ml", "l", "kg", "יח", "גליל", "גלילים", "x"]);

const BABY = "לתינוק";
/** Words that change what the item is. Most other words only rank it. */
const QUALIFIERS = ["טחון", "מריר", "זירו", "דיאט", BABY, "כלים", "טואלט", "נמס", "חמוץ", "תרסיס"];
const SAME_QUALIFIER = { זירו: ["זירו", "דיאט", "zero", "diet"], דיאט: ["זירו", "דיאט", "zero", "diet"] };

/** A head word before the noun names another food ("בורקס תפוחי אדמה"). */
const FOOD_HEADS = [
  "בורקס", "חטיף", "חטיפי", "ציפס", "מרק", "סלט", "רוטב", "קציצות", "משקה", "עוגה", "עוגת", "עוגיות", "פשטידה",
  "ממרח", "גלידה", "יוגורט", "מעדן", "קרקר", "פריכיות", "שוקולד", "סוכריות", "תבשיל", "קרם", "מילוי", "פיצה",
  "אטריות", "לחמניה", "מאפה", "ריבה", "ריבת", "מחית", "שניצל", "נקניק", "פסטרמה", "סבון", "שמפו", "שמן",
  "גבינה", "גבינת", "לבנה", "טחינה", "זיתים", "טונה", "לחם", "פיתה", "חומוס", "חלב", "מקלות", "מלח",
];
const CHEESES = ["קוטג", "מוצרלה", "ריקוטה", "פטה", "בולגרית", "צפתית", "עמק", "פרמזנ"];
/** Heads that do belong to a noun. */
const OWN_HEADS = { במבה: ["חטיף"], קולה: ["משקה"], בירה: ["משקה"], מימ: ["משקה"] };

// Names that write what the thing is before the noun ("גבינת קוטג", "סלט חומוס").
for (const cheese of CHEESES) OWN_HEADS[cheese] = ["גבינה", "גבינת"];
OWN_HEADS["חומוס"] = ["סלט", "ממרח"];

const VEGETABLES = ["תפוחי אדמה", "מלפפון", "עגבניה", "גזר", "בצל", "פלפל", "חסה", "חציל", "קישוא", "כרוב", "כרובית", "בטטה"];
const FRUIT = ["בננה", "תפוח", "לימון", "אבוקדו", "תפוז", "אגס", "אפרסק", "שזיף", "מלון", "אבטיח", "ענבים", "תות"];
const PRODUCE = [...VEGETABLES, ...FRUIT];
/** Words a fresh fruit or vegetable may carry besides its own: colour, variety, packing. */
const PRODUCE_EXTRAS = [
  "מתוק", "מתוקה", "בודד", "בודדים", "אשכול", "כ", "בערך", "לערך", "לציפס", "לאפיה", "לאפייה", "לבישול", "לטיגון",
  "לפירה", "לסלט", "לתנור", "אדום", "אדומה", "ירוק", "ירוקה", "צהוב", "צהובה", "לבן", "לבנה", "כתום", "סגול", "שרי", "תמר", "מגי", "בייבי", "לתינוק",
  "עץ", "אדמה", "יבש", "סמיט", "זהוב", "גרני", "פינק", "ליידי", "גאלה", "חממה", "שדה", "אשכולות", "ארוז", "ארוזה",
  "ארוזים", "טרי", "טריה", "טרייה", "טריים", "מובחר", "שטוף", "ללא", "חרצנים", "אורך", "קטן", "גדול", "ערבי",
  "ישראלי", "תוצרת", "הארץ", "במשקל", "מארז", "רשת", "שקית", "בשקית", "קג", "kg", "g", "יח", "ל", "ה",
];

/** Foods also sold fresh: only for these does a name that does not say "frozen" leave a doubt. */
const ALSO_FRESH = ["שניצל", "בשר", "עוף", "חזה", "פילה", "סלמון", "דג", "תירס", "אפונה", "שעועית", ...PRODUCE];

/**
 * Nouns that have an ordinary plain form. Only for these is a special form or a flavour another product;
 * for any other noun it is accepted, after a plain one.
 */
const HAS_PLAIN = wordSet(["חלב", "שמן", "סוכר", "מיץ", "שוקולד", "במבה", "קמח", "מלח", "קולה", "מים"]);
/** Fortification and packing: "בתוספת ויטמין D", "עם פקק" add no flavour. */
const NOT_A_FLAVOUR = /^(?:ו?ויטמינ|סידנ|ברזל|אומגה|פקק|מכסה|ידית|משאבה|מתז)/;

/** Flavours and additions a name may add to the plain product. */
const ADDITIONS = [
  "תפוז", "גזר", "לימון", "תות", "בננה", "תפוח", "אפרסק", "מנגו", "אננס", "דובדבן", "קיווי",
  "אגוז", "אגוזי", "שקד", "לוז", "פיסטוק", "נוגט", "מיקס",
];
/** Not food: a scent in the name is no other product. */
const HOUSEHOLD = ["כלים", "מגבונים", "מגבון", "שמפו", "אקונומיקה", "כביסה", "שיניים", "טואלט", "חיתולים", "סבון"];

/** A special form, taken only when it was asked for. */
const SPECIAL = ["מרוכז", "מרוכזת", "ממותק", "ממותקת", "וממותק", "אבקת", "אבקה", "בטעם", "תרסיס"];

const FORMS = {
  frozen: ["קפוא", "קפואה", "קפואים", "קפואות"],
  canned: ["שימורים", "שימורי", "קופסה", "קופסא", "קופסת", "בקופסה", "בקופסא"],
  pickled: ["כבוש", "כבושים", "כבושה", "כבושות", "חמוץ", "חמוצים", "חמוצה", "חמוצות", "בחומץ", "במלח", "מוחמץ", "מוחמצים"],
  other: ["רסק", "קוביות", "מקולפות", "קלופות", "מיובש", "מיובשת", "מיובשים", "מרוסק", "מרוסקות", "מטוגן"],
};
const formsIn = (nameWords) => Object.keys(FORMS).filter((f) => FORMS[f].some((w) => nameWords.includes(unfinal(w))));

/** The ordinary product a plain word means. */
const ORDINARY = {
  חלב: { size: { kind: "volume", size: 1000 } },
  מלח: { not: ["גס", "לימון", "אמבט", "למדיח", "מדיח", "הימלאיה", "סלרי", "שום", "אנגלי"] },
  שמנ: { not: ["זית", "שומשום", "שומשמין", "קוקוס", "אבוקדו", "ענבים", "פשתן", "תינוק", "לתינוק", "אמבט", "גוף"] },
  קמח: { not: ["תופח", "מצה"] },
};

const PHRASE_RE = /(?:^|\s)(ללא|נטול|דל) ((?:תוספת )?[^\s\d%]+)/g;
const fatsIn = (text) => [...text.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].map((m) => Number(m[1]));

/** What `query` asks for. */
export function parseIntent(query) {
  const text = canonText(query);
  const phrases = [...text.matchAll(PHRASE_RE)].map((m) => ({ type: m[1], what: m[2] }));
  const rest = text.replace(PHRASE_RE, " ").replace(/\d+(?:\.\d+)?\s*%/g, " ").replaceAll("קוקה קולה", "קולה");
  const content = rest
    .split(/[\s*+&]+/)
    .filter((t) => t.length >= 2 && !/\d/.test(t) && !UNITS.has(t) && !CONTAINERS.includes(t));
  const unbranded = content.filter((t) => !BRAND_WORDS.has(t));
  const synonym = SYNONYMS.slice(0, 2).map((g) => g[0]).find((p) => ` ${unbranded.join(" ")} `.startsWith(` ${p} `));
  // "תרסיס שמן זית" is an oil: the spray is how it comes.
  const noun = synonym ?? unbranded.find((t) => t !== "תרסיס") ?? unbranded[0] ?? null;
  const all = words(text);
  const qualifiers = QUALIFIERS.filter((q) => q !== noun && has(all, q));
  if (noun === "מיץ" && unbranded[1]) qualifiers.push(unbranded[1]);

  const asked = formsIn(all)[0] ?? null;
  // "פלפל שחור" is a spice, not a vegetable.
  const isSpice = noun === "פלפל" && ["שחור", "לבן", "טחון"].some((w) => has(all, w));
  if (isSpice && has(all, "שחור")) qualifiers.push("שחור");
  const isProduce = Boolean(noun) && !isSpice && PRODUCE.some((p) => wordForms(p).includes(unfinal(noun)));
  const isGroundMeat = noun === "בשר" && has(all, "טחון");
  const form = asked ?? (isProduce || isGroundMeat ? "fresh" : null);

  const allowWords = [];
  if (has(all, "מגבון")) allowWords.push("לח", "לחים", "לחות", "לחה", "לך", "מגבון", "מגבוני", "מגבונים");
  if (has(all, "כלים")) allowWords.push("ניקוי", "לכלים", "סבון");


  // A plain word, nothing but the noun, sizes and percentages.
  const plain = unbranded.length === 1 && !phrases.length;
  const ordinary = plain ? ORDINARY[unfinal(noun)] : null;
  const size = extractQuerySize(query) ?? ordinary?.size ?? null;
  // "גבינת קוטג" is cottage: the basket must not block the word before a cheese's name.
  const headWords = noun && CHEESES.includes(unfinal(noun)) ? ["גבינה", "גבינת"] : [];
  return { facts: new Map(), text, noun, headWords, qualifiers, phrases, fats: fatsIn(text), form, isProduce, size, ordinary, allowWords };
}

/** Why `name` cannot be the noun asked for, or null. */
function nounProblem(intent, name) {
  const nameWords = words(name);
  const nounWords = words(intent.noun);
  const at = indexOfWord(nameWords, nounWords[0]);
  if (at < 0 || !nounWords.every((w) => has(nameWords, w))) return "absent";
  if (["עם", "בטעמ", "בתוספת", "במילוי"].includes(nameWords[at - 1])) return "addition";
  const asked = words(intent.text);
  const own = OWN_HEADS[unfinal(intent.noun)] ?? [];
  const other = nameWords.slice(0, at).find((w) => FOOD_HEADS.some((h) => unfinal(h) === w) && !asked.includes(w) && !own.map(unfinal).includes(w));
  return other ? "other food" : null;
}

const reject = (reason) => ({ verdict: "reject", reason });

/** What one name says, worked out once for each name a basket item sees. */
function factsOf(intent, name) {
  let facts = intent.facts.get(name);
  if (facts) return facts;
  const text = canonText(name);
  const nameWords = words(text);
  facts = {
    text,
    words: nameWords,
    fats: fatsIn(text),
    forms: formsIn(nameWords),
    sameKind: matchesKind(intent.text, text),
    otherKind: statesOtherKind(intent.text, text),
    nounProblem: intent.noun ? nounProblem(intent, text) : null,
  };
  intent.facts.set(name, facts);
  return facts;
}

/**
 * @param intent from parseIntent
 * @param product `ownName` is the name at the chain being judged, `names` every name of the barcode
 *   (a weighted or short PLU row has only its own). `baseKind`, `baseSize`, `sizeAssumed` as in search results.
 * @returns {{verdict: "ok"|"unconfirmed"|"other_size"|"reject", reason?: string}}
 */
export function judge(intent, { ownName, names = [ownName], weighted = false, baseKind, baseSize, sizeAssumed, plantMilk = false }) {
  const ownFacts = factsOf(intent, ownName);
  const { text: own, words: ownWords } = ownFacts;
  const facts = [ownFacts, ...names.map((n) => factsOf(intent, n))];
  const all = facts.map((f) => f.text);
  const allWords = facts.map((f) => f.words);
  const asked = words(intent.text);
  const askedFor = (w) => has(asked, w);
  const unconfirmed = [];
  // Accepted, but a plain product goes first.
  let extra = false;

  // The kind of product (MF-97). The chain's own name must not state another kind, whatever others say.
  if (ownFacts.otherKind || !facts.some((f) => f.sameKind)) return reject("Another kind of product.");
  const packing = packingProblem(intent.text, own, all);
  if (packing === "other") return reject("The name says another kind of oil.");
  if (packing === "unnamed") unconfirmed.push("No name of this product says which oil it is.");

  if (intent.noun && !plantMilk) {
    const problems = facts.map((f) => f.nounProblem);
    const ownProblem = problems[0];
    if (ownProblem && (ownProblem !== "absent" || problems.every(Boolean))) return reject(`Not ${intent.noun}.`);
  }

  if (/פדיאשור|פדיאסור/.test(own) && /סימילאק|מטרנה|נוטרילונ?|תמל/.test(intent.text)) return reject("A drink for older children, not baby formula.");
  const hasPlain = Boolean(intent.noun) && HAS_PLAIN.has(unfinal(intent.noun));
  const special = SPECIAL.find((w) => ownWords.includes(unfinal(w)) && !askedFor(w));
  if (special && hasPlain) return reject(`A special form (${special}) that was not asked for.`);
  if (special) extra = true;
  const notOrdinary = intent.ordinary?.not?.find((w) => ownWords.includes(unfinal(w)));
  if (notOrdinary) return reject(`Not the ordinary ${intent.noun} (${notOrdinary}).`);

  for (const q of intent.qualifiers) {
    if (q === "טחון" && /לא (?:ניתן )?לטחינה/.test(own)) return reject("The name says it cannot be ground.");
    if (q === "כלים" && /(?:^| )(?:אל ?סבון|מוצק|לתינוק)(?: |$)/.test(own)) return reject("Soap, not dish liquid.");
    if (q === BABY && intent.noun.startsWith("מגבונ") && /ניקוי|רצפה|משטח|כלליים|מטבח|אסלה/.test(own)) return reject("Cleaning wipes.");
    const same = SAME_QUALIFIER[q] ?? [q];
    if (!allWords.some((w) => hasAny(w, same))) unconfirmed.push(`No name of this product says ${q}.`);
  }

  for (const { type, what } of intent.phrases) {
    const marks = type === "דל" ? ["דל", "ללא", "נטול"] : ["ללא", "נטול"];
    if (!all.some((n) => marks.some((m) => ` ${n} `.includes(` ${m} ${what} `)))) unconfirmed.push(`No name of this product says ${type} ${what}.`);
  }

  if (intent.fats.length) {
    const stated = facts.flatMap((f) => f.fats);
    const ownFats = ownFacts.fats;
    const wanted = (f) => intent.fats.includes(f);
    if ((ownFats.length && !ownFats.some(wanted)) || (stated.length && !stated.some(wanted))) return reject("Another fat percentage.");
    if (!stated.length) unconfirmed.push(`No name of this product says ${intent.fats[0]}% fat.`);
    else if (!stated.every(wanted) && !ownFats.some(wanted)) unconfirmed.push("The names of this product disagree on the fat percentage.");
  }

  // A form any chain states counts: one name may leave out "קפוא".
  const stated = [...new Set(facts.flatMap((f) => f.forms))];
  if (intent.form === "fresh" && stated.length) return reject("Not fresh.");
  if (intent.form && intent.form !== "fresh") {
    // Pickles come in cans too.
    const fits = (f) => f === intent.form || (f === "canned" && intent.form === "pickled") || asked.some((w) => FORMS[f].map(unfinal).includes(w));
    if (!stated.every(fits) || (intent.form === "frozen" && ownWords.includes(unfinal("טרי")))) return reject("Another form of this food.");
    if (!stated.includes(intent.form)) {
      if (intent.form === "frozen" && !weighted && !ALSO_FRESH.some((w) => askedFor(w))) extra = true;
      else unconfirmed.push("No name says it comes in the form asked for.");
    }
  }

  // Flavours and mixes of a plant milk are the kind check's to order, plain ones first.
  if (intent.noun && !plantMilk && !HOUSEHOLD.some((w) => askedFor(w))) {
    // "תפוחי אדמה" are potatoes, not apple.
    const rest = words(own.replace(/(?:^| )תפוחי? אדמה/g, " "));
    const added = ADDITIONS.find((w) => has(rest, w) && !askedFor(w));
    const withAt = ownWords.findIndex((w) => w === "עמ" || w === "בתוספת");
    const next = ownWords[withAt + 1];
    // A seasoning is a blend by nature ("תבלין זעתר עם שומשום").
    const withMore = withAt >= 0 && next && !NOT_A_FLAVOUR.test(next) && !has(asked, next) && !/^(?:תבלין|תערובת)/.test(own);
    if (added && hasPlain) return reject(`Adds ${added}, which was not asked for.`);
    if (withMore && hasPlain) return reject("Has an addition that was not asked for.");
    if (added || withMore) extra = true;
  }

  if (intent.isProduce && intent.form === "fresh" && !weighted) {
    const allowed = [...PRODUCE_EXTRAS.map(unfinal), ...asked];
    const more = ownWords.find((w) => !/\d/.test(w) && !has(allowed, w) && indexOfWord([w], intent.noun) < 0);
    if (more) unconfirmed.push(`The name says more than fresh ${intent.noun} (${more}).`);
  }

  const size = intent.size;
  let offSize = false;
  if (size?.size > 0 && !weighted && size.kind !== "pack") {
    const measurable = (k) => k === "weight" || k === "volume";
    const pieces = (k) => k === "count" || k === "unit";
    const comparable = measurable(size.kind) ? measurable(baseKind) : pieces(baseKind) && !(baseKind === "unit" && baseSize <= 1);
    // Feeds write "שמן זית 750" with no unit: the asked number in the name says the size.
    const bare = measurable(size.kind) && ownWords.some((w) => Number(w) === size.size);
    if (!comparable && bare) offSize = false;
    else if (!comparable || sizeAssumed || !(baseSize > 0)) {
      // A plain word only prefers its ordinary size; an unknown one is not held against it.
      if (extractQuerySize(intent.text)) unconfirmed.push("The pack size is unknown.");
    } else {
      const ratio = baseSize / size.size;
      offSize = ratio < 2 / 3 || ratio > 4 / 3;
    }
  }

  if (unconfirmed.length) return { verdict: "unconfirmed", reason: unconfirmed[0] };
  if (offSize) return { verdict: "other_size", reason: "Only a pack of a far-off size was found." };
  return extra ? { verdict: "ok", extra } : { verdict: "ok" };
}

const OILS = ["זית", "זיתימ", "כתית", "קנולה", "לפתית", "סויה", "חמניות", "חמניה", "חמנית", "צמחי", "תירס", "קוקוס", "אבוקדו", "שקדימ", "דקלימ"];
const OLIVE = ["זית", "זיתימ", "כתית"];

/**
 * "סרדינים בשמן זית" is never fish in another oil, even when the barcode's other names call it olive.
 * "other": the name states another oil. "unnamed": no name says which oil.
 */
function packingProblem(query, name, names) {
  const oilIn = (text) => text.match(/(?:^| )בשמן(?: (\S+))?/);
  const wanted = unfinal(oilIn(query)?.[1] ?? "");
  const found = oilIn(name);
  if (!OILS.includes(wanted) || !found) return null;
  const same = (oil) => oil === wanted || (OLIVE.includes(oil) && OLIVE.includes(wanted));
  const oil = unfinal(found[1] ?? "");
  if (OILS.includes(oil)) return same(oil) ? null : "other";
  return names.some((n) => same(unfinal(oilIn(n)?.[1] ?? ""))) ? null : "unnamed";
}
