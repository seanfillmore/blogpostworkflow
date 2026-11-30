// lib/ingredient-grounding.js
//
// "Does this commercial copy name an ingredient our product does not contain?"
// Pure, except loadIngredientConfig, which reads config/ingredients.json once.
//
// ── Why it exists ──────────────────────────────────────────────────────────────
//
// On 2026-11-29 the live collection /collections/non-toxic-body-lotion said its
// lotions contain "shea butter ... and aloe vera". No Real Skin Care product
// contains either. The body was written by an agent with no ingredient check, and
// the same day a growth SERP-copy dry run grounded on that body wrote "Shea
// butter and aloe body lotion" for the same page. So the truth is
// config/ingredients.json and NOTHING ELSE: never the page body (it can be the
// thing that is wrong) and never `free_from` (it lists what a product does NOT
// contain; toothpaste lists glycerin there).
//
// The term list is the common cosmetic / oral-care vocabulary a model reaches
// for. A term missing from it can only ever be a miss, never a false refusal.
// An absence statement ("fluoride-free", "no glycerin", "free of parabens and
// aloe") names no ingredient the product contains and is skipped.
//
// First written inside lib/growth-actions.js for the growth SERP copy; moved
// here when every writer of commercial copy needed it (one copy, no drift).

import { readFileSync } from 'node:fs';
import { productKeyForProduct, soapFormatFromText } from './product-format.js';

export const INGREDIENT_CATEGORY = 'ungrounded-ingredient';

export const INGREDIENT_TERMS = Object.freeze([
  'shea butter', 'shea', 'aloe vera', 'aloe', 'jojoba', 'argan', 'cocoa butter', 'almond oil',
  'avocado oil', 'olive oil', 'sunflower oil', 'vitamin e', 'vitamin c', 'tea tree', 'lavender',
  'eucalyptus', 'peppermint', 'spearmint', 'activated charcoal', 'charcoal', 'baking soda',
  'arrowroot', 'tapioca', 'magnesium', 'zinc', 'kaolin', 'bentonite', 'beeswax', 'candelilla',
  'hyaluronic', 'niacinamide', 'retinol', 'collagen', 'ceramide', 'oatmeal', 'oat', 'honey',
  'glycerin', 'xylitol', 'hydroxyapatite', 'fluoride', 'calcium carbonate', 'coconut oil', 'coconut',
  'cocoa', 'mango butter', 'castor', 'chamomile', 'vanilla', 'lemon', 'witch hazel', 'green tea', 'salicylic',
]);

const NEGATOR = /\b(?:no|without|zero|free of|free from|never)\b/gi;
// Words that END a negated list: a new noun phrase, an affirmation, a verb.
const SCOPE_STOP = new Set(['our', 'this', 'the', 'a', 'an', 'its', 'your', 'with', 'made', 'featuring',
  'contains', 'includes', 'plus', 'infused', 'enriched']);
const JOINERS = new Set([',', 'and', 'or', '&']);
// Modifiers that may sit directly between a negator and a single item ("no added aloe").
const NEG_MODIFIERS = new Set(['added', 'artificial', 'synthetic', 'harsh', 'any', 'extra']);
const MAX_SCOPE_WORDS = 6;

/**
 * Is the term at the end of `before` (and starting `after`) stated as ABSENT?
 * "fluoride-free"; or an item in the list DIRECTLY governed by the negator:
 * "free of parabens and aloe", "without added fragrance or shea". When in
 * doubt it is NOT negated, so the term is flagged: "Zero waste shea butter",
 * "Without synthetic fragrance, our shea butter lotion" and "free of parabens,
 * made with aloe" all name the ingredient.
 */
function isNegated(before, after) {
  if (/^[\s-]*free\b/i.test(after)) return true;
  let neg = null;
  for (const m of before.matchAll(NEGATOR)) neg = m;
  if (!neg) return false;
  const gap = before.slice(neg.index + neg[0].length);
  if (/[.!?;:]/.test(gap)) return false;
  // A hyphen-only token is the joint of "No-Glycerin", never a word.
  const tokens = (gap.toLowerCase().match(/[a-z0-9'-]+|[,&]/g) || []).filter((t) => !/^-+$/.test(t));
  const words = tokens.filter((t) => !JOINERS.has(t));
  if (words.length > MAX_SCOPE_WORDS) return false;
  for (let i = 0; i < tokens.length; i++) {
    if (SCOPE_STOP.has(tokens[i])) return false;
    // A verb-looking word right after a comma starts a new clause.
    if (tokens[i] === ',' && tokens[i + 1] && /(?:s|es)$/.test(tokens[i + 1])) return false;
  }
  if (!tokens.length) return true; // "no aloe"
  if (JOINERS.has(tokens[tokens.length - 1])) return true; // a later list item
  return words.every((w) => NEG_MODIFIERS.has(w)); // "no added aloe", not "zero waste shea"
}

// "our vanilla lotion roundup", "the aloe vera guide": the term names a
// DOCUMENT (usually a link to another post), not an ingredient in the product.
const DOC_REFERENCE = /^\s*(?:[\w'-]+\s+){0,2}(?:roundups?|guides?|posts?|articles?|comparisons?)\b/i;

const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const termRe = (t, flags = 'i') => new RegExp(`\\b${reEscape(t).replace(/ /g, '\\s+')}s?\\b`, flags);

/**
 * Ingredient terms `text` names that `groundText` does not contain. Pure.
 * Longest terms win, so "shea butter" is reported once, not also as "shea".
 * @returns {string[]}
 */
export function ungroundedIngredients(text, groundText) {
  let rest = String(text || '');
  const ground = String(groundText || '');
  const out = [];
  for (const term of [...INGREDIENT_TERMS].sort((a, b) => b.length - a.length)) {
    const re = termRe(term, 'gi');
    let claimed = false;
    rest = rest.replace(re, (m, offset, whole) => {
      const after = whole.slice(offset + m.length);
      if (!isNegated(whole.slice(0, offset), after) && !DOC_REFERENCE.test(after)) claimed = true;
      return ' '.repeat(m.length);
    });
    if (claimed && !termRe(term).test(ground)) out.push(term);
  }
  return out;
}

// Constituents a listed ingredient genuinely carries, so a TRUE statement about
// them is not refused. Measured 2026-11-29 against the live store: saponified
// coconut oil soap retains the glycerin saponification makes (three live soap
// pages say so), and red palm oil carries naturally occurring vitamin E (lip
// balm, lotion and bundle pages). Grounding text only; never added to the names
// a prompt offers. Keep this list short and literal.
const IMPLIED = [
  [/\bsaponified\b/i, 'glycerin (retained from saponification)'],
  [/\bred palm oil\b/i, 'naturally occurring vitamin E'],
];

const namesOf = (product) => {
  const names = new Set();
  for (const n of product?.base_ingredients || []) names.add(String(n));
  for (const v of product?.variations || []) for (const n of v?.essential_oils || []) names.add(String(n));
  return [...names];
};
const groundTextOf = (names) => [...names, ...IMPLIED.filter(([re]) => names.some((n) => re.test(n))).map(([, t]) => t)].join('\n');

/**
 * The parsed config/ingredients.json, shaped for grounding: ingredient names
 * (for a prompt) and their text (for grounding), for all families and per
 * family. Base ingredients + every variation's essential oils; never free_from.
 */
export function buildIngredientConfig(json, bundlesJson = null) {
  const byFamily = {};
  for (const [key, product] of Object.entries(json || {})) {
    const names = namesOf(product);
    byFamily[key] = { text: groundTextOf(names), names };
  }
  const all = [...new Set(Object.values(byFamily).flatMap((f) => f.names))];
  // A bundle or multi-pack (config/bundles.json) grounds on the union of its
  // component products' families: "gift-box" names lotion, lip balm, soap and
  // deodorant ingredients truthfully; "coconut-bar-soap-4-pack" is bar soap.
  const bundleFamilies = {};
  for (const b of bundlesJson?.bundles || []) {
    const fams = new Set();
    for (const v of b?.variants || []) for (const c of v?.components || []) {
      const k = productKeyForProduct({ handle: c?.product }, json);
      if (k) fams.add(k);
    }
    if (b?.handle && fams.size) bundleFamilies[String(b.handle).toLowerCase()] = [...fams];
  }
  return { text: groundTextOf(all), names: all, byFamily, bundleFamilies, raw: json || {} };
}

let cached = null;
const readJson = (u) => JSON.parse(readFileSync(u, 'utf8'));
/** config/ingredients.json (+ config/bundles.json when present), read once for the default path. */
export function loadIngredientConfig(path) {
  if (!path && cached) return cached;
  let bundles = null;
  if (!path) { try { bundles = readJson(new URL('../config/bundles.json', import.meta.url)); } catch { bundles = null; } }
  const cfg = buildIngredientConfig(readJson(path || new URL('../config/ingredients.json', import.meta.url)), bundles);
  if (!path) cached = cfg;
  return cfg;
}

/** Accepts a built config, a raw ingredients.json object, or nothing (default file). */
function asConfig(config) {
  if (config?.byFamily) return config;
  // A pre-built flat grounding ({text, names}) with no per-family split.
  if (config && typeof config.text === 'string' && Array.isArray(config.names)) return { byFamily: {}, raw: {}, ...config };
  if (config && typeof config === 'object') return buildIngredientConfig(config);
  return loadIngredientConfig();
}

// Whole-word family signals. Not classifyPostProduct: its substring tests read
// "floral" as oral care ("oral") and "slip" as lip balm.
const FAMILY_SIGNALS = [
  ['deodorant', /\b(?:deodorants?|antiperspirants?)\b/],
  ['toothpaste', /\b(?:toothpastes?|oral care)\b/],
  ['lotion', /\b(?:lotions?|moisturi[sz]ers?)\b/],
  ['cream', /\bcreams?\b/],
  ['soap', /\b(?:soaps?|body wash)\b/],
  ['lip_balm', /\b(?:lip ?balms?|lips?)\b/],
];

/** One family named in the text, or null for none or for 2+ ("Deodorant & Lotion Set"). */
export function familyFromText(text) {
  const t = String(text || '').toLowerCase();
  const hits = FAMILY_SIGNALS.filter(([, re]) => re.test(t)).map(([k]) => k);
  if (hits.length !== 1) return null;
  return hits[0] === 'soap' ? soapFormatFromText(t) : hits[0];
}

/**
 * The product family a resource belongs to, or null when unknown: an exact
 * Shopify handle match against config shopify_handle first, else whole-word
 * signals in its title and handle. None or 2+ families → null (ground on all).
 */
export function familyFor({ handle, title } = {}, config) {
  const cfg = asConfig(config);
  const key = productKeyForProduct({ handle }, cfg.raw)
    || familyFromText(`${title || ''} ${String(handle || '').replace(/-+/g, ' ')}`);
  return key && cfg.byFamily?.[key] ? key : null;
}

/** The names and grounding text for a resource: its family's, else every family's. */
export function groundingFor({ handle, title } = {}, config, { bodyCareUnion = false } = {}) {
  const cfg = asConfig(config);
  const fams = (cfg.bundleFamilies || {})[String(handle || '').toLowerCase()];
  if (fams?.length) {
    const groups = fams.map((k) => cfg.byFamily[k]).filter(Boolean);
    return {
      family: fams.length === 1 ? fams[0] : null,
      names: [...new Set(groups.flatMap((g) => g.names))],
      text: groups.map((g) => g.text).join('\n'),
    };
  }
  const family = familyFor({ handle, title }, cfg);
  // bodyCareUnion (long collection/page BODIES only): a lotion or cream named
  // only by WORDS grounds on both, because the store's lotion collections carry
  // the cream too and their bodies truthfully say "the cream adds beeswax"
  // (measured 2026-11-29 on 4 bodies). SERP copy stays strict: "beeswax body
  // lotion" in a search result is a false claim about the lotion. An exact
  // product handle always stays its own family.
  const exact = productKeyForProduct({ handle }, cfg.raw);
  if (bodyCareUnion && !exact && BODY_CARE.includes(family)) {
    const groups = BODY_CARE.map((k) => cfg.byFamily[k]).filter(Boolean);
    return { family, names: [...new Set(groups.flatMap((g) => g.names))], text: groups.map((g) => g.text).join('\n') };
  }
  const g = family ? cfg.byFamily[family] : cfg;
  return { family, names: g.names, text: g.text };
}
const BODY_CARE = ['lotion', 'cream'];

const plain = (v) => String(v ?? '')
  .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<\/(?:p|li|h[1-6]|div|td|th|dt|dd|blockquote)>|<br\s*\/?>/gi, '. ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&#39;|&rsquo;/gi, "'")
  .replace(/\s+/g, ' ');

// A sentence that speaks about OUR products. Used only for long collection and
// page bodies (`scoped` fields), which also explain the CATEGORY: "Next,
// consider fluoride", "Boka popularized nano-hydroxyapatite", "look for
// arrowroot or magnesium instead". Measured 2026-11-29 over 40 stored queue
// bodies: every false ingredient claim sat in such a sentence ("Every lotion
// here is made with ... shea butter", "Ours blends coconut oil with shea
// butter", "our formula ... arrowroot powder"), and every category sentence
// lacked one. SERP fields, product titles and product bodies are never scoped:
// there the product is always the speaker.
const OWNED = [
  /\b(?:our|ours|we|we're|we've|us|real skin care|rsc)\b/i,
  /\b(?:lotions?|creams?|soaps?|bars?|balms?|toothpastes?|deodorants?|formulas?|products?|moisturi[sz]ers?)\s+(?:here|in this collection)\b/i,
  /\b(?:this|these)\s+(?:collection|lotions?|creams?|soaps?|bars?|balms?|toothpastes?|deodorants?|formulas?|products?|moisturi[sz]ers?)\b/i,
  /\bevery\s+(?:bar|bottle|jar|tube|stick|formula|lotion|cream|soap|balm|toothpaste|deodorant)\b/i,
];
// A sentence whose implicit subject is our product ("Made with shea butter.").
const IMPLICIT_SUBJECT = /^\s*(?:made with|contains|formulated with|infused with|featuring)\b/i;
const PRODUCT_NOUN = /\b(?:lotions?|creams?|soaps?|bars?|balms?|toothpastes?|deodorants?|formulas?|products?|moisturi[sz]ers?|collection)\b/i;
const isOwned = (sent) => IMPLICIT_SUBJECT.test(sent) || OWNED.some((re) => re.test(sent));
// A heading that names our products ("Why our lotion", "What's in these
// soaps") makes everything under it, to the next heading, about our products:
// a list item "Shea butter for softness" under it is a claim.
const isOwnedHeading = (h) => OWNED.some((re) => re.test(h)) && PRODUCT_NOUN.test(h);

/** The owned text of an HTML body: owned sentences, plus every block under an owned heading. */
function ownedText(html) {
  const out = [];
  const src = String(html ?? '');
  const re = /<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi;
  let last = 0;
  let headingOwned = false;
  const take = (chunk) => {
    const t = plain(chunk);
    if (headingOwned) out.push(t);
    else for (const sent of t.split(/(?<=[.!?])\s+/)) if (isOwned(sent)) out.push(sent);
  };
  for (const m of src.matchAll(re)) {
    take(src.slice(last, m.index));
    const heading = plain(m[1]);
    if (isOwned(heading)) out.push(heading);
    headingOwned = isOwnedHeading(heading);
    last = m.index + m[0].length;
  }
  take(src.slice(last));
  return out.join(' ');
}

/**
 * Every named copy field's ungrounded ingredient terms, grounded on config only.
 * HTML is reduced to text first (block ends become sentence breaks).
 * @param {Record<string, string|null|undefined>} fields
 * @param {{handle?:string, title?:string, config?:object, scoped?:string[]}} [ctx]
 *        `scoped`: field names (long collection/page bodies) checked only in
 *        sentences that speak about our products; see OWNED.
 * @returns {Array<{field:string, term:string}>}
 */
export function ingredientProblems(fields, { handle, title, config, scoped = [] } = {}) {
  const cfg = asConfig(config);
  const strict = groundingFor({ handle, title }, cfg).text;
  const body = scoped.length ? groundingFor({ handle, title }, cfg, { bodyCareUnion: true }).text : strict;
  const out = [];
  for (const [field, value] of Object.entries(fields || {})) {
    if (value == null || value === '') continue;
    const t = plain(value);
    const isScoped = scoped.includes(field);
    for (const term of ungroundedIngredients(isScoped ? ownedText(value) : t, isScoped ? body : strict)) out.push({ field, term });
  }
  return out;
}

/**
 * A gate-loop check (lib/seo-copy-gate-loop.js `extraChecks`): blocks and spends
 * the one retry, naming the offending terms and the real list.
 */
export function ingredientGroundingCheck({ handle, title, config, scoped = [] } = {}) {
  const cfg = asConfig(config);
  const { names } = groundingFor({ handle, title }, cfg);
  return {
    name: 'ingredient-grounding',
    check: (fields) => ingredientProblems(fields, { handle, title, config: cfg, scoped }).map(({ field, term }) => ({
      field, category: INGREDIENT_CATEGORY, why: `names "${term}", which the products do not contain`, match: term,
    })),
    constraint: (hits) => (hits?.length ? `INGREDIENT GROUNDING — the previous attempt named ${[...new Set(hits.map((h) => `"${h.match}"`))].join(', ')}, which Real Skin Care products do not contain. `
      + `Name only ingredients from this list: ${names.join(', ')}.` : ''),
  };
}

/** A prompt line: the only ingredients the copy may name. */
export function ingredientGroundingRule({ handle, title, config } = {}) {
  const { names } = groundingFor({ handle, title }, config);
  return `INGREDIENTS: name only ingredients from this list (any other text, including the current page, may be wrong about ingredients): ${names.join(', ')}.`;
}

export class IngredientGroundingError extends Error {
  constructor(problems, label = '') {
    super(`refused: copy names ingredient(s) our products do not contain${label ? ` (${label})` : ''}: ${problems.map((p) => `${p.field}: "${p.term}"`).join('; ')}`);
    this.name = 'IngredientGroundingError';
    this.problems = problems;
  }
}
