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
  ["נייר כסף", "רדיד אלומיניום", "נייר אלומיניום"],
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

/** A colour, an animal or a container the query states must be in the name. Written with inner final letters. */
const COLOURS = ["אדומ", "ירוק", "צהוב", "לבנ", "שחור", "כתומ", "חומ", "סגול", "ורוד"];
const COLOUR_RE = new RegExp(`^ו?(${COLOURS.join("|")})(?:ה|ימ|ות)?$`);
/** Colours that are one thing for this noun: orange lentils are sold as red, a purple onion as red. */
const SAME_COLOUR = { עדשימ: ["אדומ", "כתומ"], בצל: ["אדומ", "סגול"], כרוב: ["אדומ", "סגול"] };
/** White is the plain one of these, so a name need not say it. */
const WHITE_IS_PLAIN = wordSet(["קמח", "סוכר", "אורז", "מלח"]);
const coloursIn = (nameWords) => nameWords.flatMap((w) => w.match(COLOUR_RE)?.[1] ?? []);
const ANIMALS = ["חתול", "כלב", "תוכי", "ארנב", "אוגר", "ציפור"];
const CONTAINER_KINDS = ["פחית", "בקבוק", "צנצנת", "קרטון", "שקית"];
/** These say nothing alone ("נייר", "דייסה"): every other word of the query says what they are. */
const EMPTY_HEADS = wordSet(["נייר", "דייסה", "דייסת"]);

const BABY = "לתינוק";
/** Words that change what the item is. Most other words only rank it. */
const QUALIFIERS = ["טחון", "מריר", "זירו", "דיאט", BABY, "כלים", "טואלט", "נמס", "חמוץ", "מוצק", "נוזלי"];
const SAME_QUALIFIER = { זירו: ["זירו", "דיאט", "zero", "diet"], דיאט: ["זירו", "דיאט", "zero", "diet"] };

/** A head word before the noun names another food ("בורקס תפוחי אדמה"). */
const FOOD_HEADS = [
  "בורקס", "חטיף", "חטיפי", "ציפס", "מרק", "סלט", "רוטב", "קציצות", "משקה", "עוגה", "עוגת", "עוגיות", "פשטידה",
  "ממרח", "גלידה", "יוגורט", "מעדן", "קרקר", "פריכיות", "שוקולד", "סוכריות", "תבשיל", "קרם", "מילוי", "פיצה",
  "אטריות", "לחמניה", "מאפה", "ריבה", "ריבת", "מחית", "שניצל", "נקניק", "פסטרמה", "סבון", "שמפו", "שמן",
  "גבינה", "גבינת", "לבנה", "טחינה", "זיתים", "טונה", "לחם", "פיתה", "חומוס", "חלב", "מקלות", "מלח", "לזניה", "טבורוג", "ניוקי",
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
  "ישראלי", "תוצרת", "הארץ", "מיני", "לבבות", "במשקל", "מארז", "רשת", "שקית", "בשקית", "קג", "kg", "g", "יח", "ל", "ה",
  "מסולסלת", "סלנובה", "אייסברג", "לאליק", "לובלו", "בשל", "בשלה", "סקרלוטה", "אורגני", "נקי", "מרעלים", "מהדרין",
  "שטופה", "שטופים", "נקייה", "נקיה", "נקיים", "ערבית", "מסולסל", "אורגנית", "אורגניים",
];
/** Canned goods: beside a fruit or vegetable these brands mean a can, though they are known words elsewhere. */
const CANNED_BRANDS = wordSet(["מוטי", "mutti", "יכין"]);
/** Chains cut names at a fixed length: after lettuce, such a short end is a cut brand or word, unless it starts "על האש" or "עם". */
const isCutEnd = (w) => w.length <= 3 && !wordSet(["על", "עם"]).has(w);
/** Dairy desserts named for their brand: "מילקי תות" is not a strawberry. */
const DESSERT_BRANDS = wordSet(["מילקי", "דנונה", "יופלה", "מולר"]);
/** Brands that sell only frozen food: their name says frozen. */
const FROZEN_BRANDS = wordSet(["סנפרוסט"]);

/** Sold only frozen: the name need not say so. */
const FROZEN_ONLY = ["פיצה", "גלידה", "שלגון", "ארטיק", "קרטיב", "סורבה", "מלאווח", "מלוואח", "גחנון", "קרח", "בורקס"];
/** A fresh fruit or vegetable that was cooked or prepared. */
const PREPARED = wordSet([
  "ממולא", "ממולאים", "ממולאות", "בשמן", "צלוי", "צלויים", "קלוי", "קלויים", "מטוגן", "מבושל", "אפוי", "ציפס", "ברוטב",
  "מתובל", "כתוש", "מעושן", "משומר", "ממרח", "סלט", "מרק", "מחית", "בסוכר", "מסוכר", "שוקולד",
]);

/**
 * Nouns that have an ordinary plain form. Only for these is a special form or a flavour another product;
 * for any other noun it is accepted, after a plain one.
 */
const HAS_PLAIN = wordSet(["חלב", "שמן", "סוכר", "מיץ", "שוקולד", "במבה", "קמח", "מלח", "קולה", "מים"]);
/** Coated, these are sweets; so is anything with a plain form. */
const PLAIN_UNCOATED = wordSet(["שקדים", "אגוזים", "בוטנים", "צימוקים", "פיסטוק"]);
const COATING = wordSet(["בציפוי", "מצופה", "מצופים", "מצופות"]);
/** Drinks whose sugar-free kind is another choice. */
const HAS_DIET = wordSet(["קולה", "ספרייט", "פאנטה"]);
const DIET = ["זירו", "דיאט", "zero", "diet", "מקס"];
/** A brand alone ("נוטלה") means its spread or snack, not another food made with it. */
const DERIVED = ["ביסקוויט", "ביסקויט", "וופל", "ופל", "עוגיות", "קרואסון", "גלידה", "ארטיק"];
/** Another food whenever the query does not say it: grape juice is no wine, a toilet block no soap. */
const NEVER_UNASKED = { יינ: ["תירוש"], סבונ: ["אסלה"] };
/** Fortification and packing: "בתוספת ויטמין D", "עם פקק" add no flavour. */
const NOT_A_FLAVOUR = /^(?:ו?ויטמינ|סידנ|ברזל|אומגה|יוד|מינרל|פקק|פיה|מכסה|ידית|משאבה|מתז|\d)/;

/** Flavours and additions a name may add to the plain product. */
const ADDITIONS = [
  "תפוז", "גזר", "לימון", "תות", "בננה", "תפוח", "אפרסק", "מנגו", "אננס", "דובדבן", "קיווי",
  "אגוז", "אגוזי", "שקד", "לוז", "פיסטוק", "נוגט", "מיקס",
];
/** Not food: a scent in the name is no other product. */
const HOUSEHOLD = ["כלים", "מגבונים", "מגבון", "שמפו", "אקונומיקה", "כביסה", "שיניים", "טואלט", "חיתולים", "סבון"];

/** Special forms: taken only when asked for, and required when asked for. */
const SPECIAL_FORMS = [["מרוכז", "מרוכזת"], ["ממותק", "ממותקת", "וממותק"], ["אבקת", "אבקה"], ["תרסיס"]].map((g) => g.map(unfinal));
const SPECIAL = [...SPECIAL_FORMS.flat(), unfinal("בטעם")];
/** The words of a name or query that say something it is: "לא ממותק" does not say sweetened. */
const affirmed = (list) => list.filter((w, i) => list[i - 1] !== "לא");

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
  const synonym = SYNONYMS.slice(0, 3).map((g) => g[0]).find((p) => ` ${unbranded.join(" ")} `.startsWith(` ${p} `));
  // "תרסיס שמן זית" is an oil: the spray is how it comes.
  const noun = synonym ?? unbranded.find((t) => t !== "תרסיס") ?? unbranded[0] ?? null;
  const all = words(text);
  const nounWords = noun ? words(noun) : [];
  const others = affirmed(all).filter((w) => !nounWords.includes(w));
  const colours = coloursIn(others);
  const animals = ANIMALS.filter((a) => has(all, a));
  const containers = CONTAINER_KINDS.filter((k) => has(others, k));
  const specials = SPECIAL_FORMS.filter((g) => g.some((w) => affirmed(all).includes(w)));
  // The paper's kind is the next word ("נייר אפייה"); a brand may follow it.
  const required = noun && EMPTY_HEADS.has(unfinal(noun)) ? unbranded.slice(1, noun === "נייר" ? 2 : undefined) : [];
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
  const brandOnly = !noun && content.length > 0;
  return { facts: new Map(), text, noun, brandOnly, colours, animals, containers, specials, required, headWords, qualifiers, phrases, fats: fatsIn(text), form, isProduce, size, ordinary, allowWords };
}

/** The name starts with the noun: "אבטיח אישי", not "הריבו אבטיח". */
export const startsWithNoun = (intent, name) => Boolean(intent.noun) && indexOfWord(words(canonText(name)).slice(0, 1), words(intent.noun)[0]) === 0;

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
    forms: nameWords.some((w) => FROZEN_BRANDS.has(w)) ? [...new Set([...formsIn(nameWords), "frozen"])] : formsIn(nameWords),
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

  // Apples are never potatoes: "תפוחי אדמה" is one word of its own.
  if (/^תפוח/.test(intent.noun ?? "") && !intent.text.includes("תפוחי אדמה") && own.includes("תפוחי אדמה")) {
    return reject("Potatoes, not apples.");
  }
  if (plantMilk && hasAny(ownWords, ["מעד", "מעדן"].filter((w) => !askedFor(w)))) return reject("A dessert, not a drink.");
  const animal = intent.animals.find((a) => !allWords.some((w) => has(w, a)));
  if (animal) return reject(`Not for a ${animal}.`);
  const missing = intent.required.find((w) => !allWords.some((name) => has(name, w)));
  if (missing) return reject(`Does not say ${missing}.`);
  // "שמנת" is not cream cheese because another chain's name of the barcode says so.
  if (/^גבינ/.test(intent.noun ?? "") && indexOfWord(ownWords, intent.noun) < 0 && asked.slice(1).includes(ownWords[0])) {
    return reject(`Not ${intent.noun}.`);
  }

  if (intent.noun && !plantMilk) {
    const problems = facts.map((f) => f.nounProblem);
    const ownProblem = problems[0];
    if (ownProblem && (ownProblem !== "absent" || problems.every(Boolean))) return reject(`Not ${intent.noun}.`);
  }

  if (/פדיאשור|פדיאסור/.test(own) && /סימילאק|מטרנה|נוטרילונ?|תמל/.test(intent.text)) return reject("A drink for older children, not baby formula.");
  const noun = unfinal(intent.noun ?? "");
  const hasPlain = HAS_PLAIN.has(noun);
  const said = affirmed(ownWords);
  // Sweetened condensed milk is condensed milk: a companion of the form asked for is no other product.
  const special = !intent.specials.length && SPECIAL.find((w) => said.includes(w) && !askedFor(w));
  if (special && hasPlain) return reject(`A special form (${special}) that was not asked for.`);
  if (special) extra = true;
  for (const group of intent.specials) {
    if (allWords.some((name) => affirmed(name).some((w) => group.includes(w)))) continue;
    if (hasPlain) return reject(`Not the form asked for (${group[0]}).`);
    unconfirmed.push(`No name of this product says ${group[0]}.`);
  }
  const notOrdinary = [...(intent.ordinary?.not ?? []), ...(NEVER_UNASKED[noun] ?? []).filter((w) => !askedFor(w))].find((w) =>
    ownWords.includes(unfinal(w)),
  );
  if (notOrdinary) return reject(`Not the ordinary ${intent.noun} (${notOrdinary}).`);

  if (intent.colours.length) {
    const same = SAME_COLOUR[noun] ?? [];
    const wanted = (c) => intent.colours.some((x) => x === c || (same.includes(x) && same.includes(c)));
    const ownColours = coloursIn(ownWords);
    const stated = allWords.flatMap(coloursIn);
    // Black coffee is Turkish coffee.
    if (noun === "קפה" && allWords.some((name) => has(name, "טורקי"))) stated.push("שחור");
    if ((ownColours.length || stated.length) && !(ownColours.length ? ownColours : stated).some(wanted)) return reject("Another colour.");
    const plainWhite = WHITE_IS_PLAIN.has(noun) && intent.colours.every((c) => c === "לבנ");
    if (!stated.length && !plainWhite) unconfirmed.push("No name of this product says the colour asked for.");
  }
  // "בבקבוק" says a bottle too.
  const saysContainer = (kind) => allWords.some((name) => has(name, kind) || has(name.map((w) => w.replace(/^ב(?=..)/, "")), kind));
  for (const kind of intent.containers) {
    if (saysContainer(kind)) continue;
    if (CONTAINER_KINDS.some((k) => !intent.containers.includes(k) && saysContainer(k))) return reject("Another container.");
    // A name that states no container is taken, after one that states the container asked for.
    extra = true;
  }
  const hasDiet = HAS_DIET.has(noun);
  const isDiet = (text) => DIET.some((w) => words(text).includes(unfinal(w))) || / (?:ללא|נטול) סוכר /.test(` ${text} `);
  const asksDiet = hasDiet && isDiet(intent.text);
  if (hasDiet && !asksDiet && isDiet(own)) {
    unconfirmed.push("A diet drink, which was not asked for.");
  }
  if (intent.brandOnly) {
    const derived = DERIVED.find((w) => has(ownWords, w) && !askedFor(w));
    if (derived) unconfirmed.push(`Another food made with what was asked for (${derived}).`);
  }
  const coating = ownWords.find((w) => COATING.has(w) && !askedFor(w));
  if (coating && (hasPlain || PLAIN_UNCOATED.has(noun))) return reject("Coated, which was not asked for.");
  if (coating) extra = true;

  for (const q of intent.qualifiers) {
    if (q === "טחון" && /לא (?:ניתן )?לטחינה/.test(own)) return reject("The name says it cannot be ground.");
    if (q === "כלים" && /(?:^| )(?:אל ?סבון|מוצק|לתינוק)(?: |$)/.test(own)) return reject("Soap, not dish liquid.");
    if (q === BABY && intent.noun.startsWith("מגבונ") && /ניקוי|רצפה|משטח|כלליים|מטבח|אסלה/.test(own)) return reject("Cleaning wipes.");
    const same = SAME_QUALIFIER[q] ?? [q];
    if (asksDiet && SAME_QUALIFIER[q] && all.some(isDiet)) continue;
    if (q === "נוזלי" && noun === "סבונ" && all.some((n) => /(?:^| )אל ?סבון(?: |$)/.test(n))) continue;
    if (!allWords.some((w) => hasAny(w, same))) unconfirmed.push(`No name of this product says ${q}.`);
  }

  for (const { type, what } of intent.phrases) {
    if (asksDiet && what === "סוכר" && all.some(isDiet)) continue;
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
      if (intent.form === "frozen" && !weighted && FROZEN_ONLY.some((w) => askedFor(w))) extra = true;
      else unconfirmed.push("No name says it comes in the form asked for.");
    }
  }

  // Flavours and mixes of a plant milk are the kind check's to order, plain ones first.
  if (intent.noun && !plantMilk && !HOUSEHOLD.some((w) => askedFor(w))) {
    // "תפוחי אדמה" are potatoes, not apple.
    const rest = words(own.replace(/(?:^| )תפוחי? אדמה/g, " "));
    const added = ADDITIONS.find((w) => has(rest, w) && !askedFor(w));
    const withAt = ownWords.findIndex((w) => w === "עמ" || w === "בתוספת");
    // "עם 3% שומן" states the fat, and iodine or a spout adds no flavour.
    const next = ownWords[withAt + 1];
    // A seasoning is a blend by nature ("תבלין זעתר עם שומשום").
    const withMore = withAt >= 0 && next && !NOT_A_FLAVOUR.test(next) && !has(asked, next) && !/^(?:תבלין|תערובת)/.test(own);
    if (added && hasPlain) return reject(`Adds ${added}, which was not asked for.`);
    if (withMore && hasPlain) return reject("Has an addition that was not asked for.");
    if (added || withMore) extra = true;
  }

  // Fresh produce: any word that is not a known variety, colour, origin or packing leaves it only offered.
  if (intent.isProduce && intent.form === "fresh" && !weighted) {
    // Only lettuce is sold cut and still fresh.
    const allowed = [...[...PRODUCE_EXTRAS, ...(noun === "חסה" ? ["חתוכה"] : []), ...CONTAINERS].map(unfinal), ...asked];
    const nounAt = indexOfWord(ownWords, words(intent.noun)[0]);
    if (ownWords.slice(0, Math.max(nounAt, 0)).some((w) => DESSERT_BRANDS.has(w))) return reject(`Not ${intent.noun}.`);
    const unknown = (w) => !/\d/.test(w) && !has(allowed, w) && !BRAND_WORDS.has(w) && !COLOUR_RE.test(w) && indexOfWord([w], intent.noun) < 0;
    const more = ownWords.find((w, i) => {
      if ((PREPARED.has(w) || CANNED_BRANDS.has(w)) && !askedFor(w)) return true;
      return unknown(w) && !(noun === "חסה" && i === ownWords.length - 1 && isCutEnd(w));
    });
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
