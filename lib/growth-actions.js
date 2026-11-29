// lib/growth-actions.js
//
// Turns a validated growth recommendation (lib/growth-recs.js) into a pending
// optimization-queue item whose copy is ALREADY generated and gated, plus the
// growth-ledger entry that will measure it. agents/queue-autoapply then applies
// it through the same gates as every other item (health claim, live-article
// edit gate, editor gate, 5-a-day cap).
//
// Every failure downgrades the rec to a "needs a decision" line naming why, and
// creates nothing: no queue file, no refresh file, no ledger entry. A
// recommendation the agent could not act on is shown to Sean, never dropped.
//
// Shopify, Judge.me and the model are all injected (deps / client), so this
// module loads without credentials.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Anthropic from './anthropic.js';
import { LLM_MODELS } from '../config/llm-models.js';
import { newEntry } from './growth-ledger.js';
import { injectLink } from './internal-link-inject.js';
import { competitorIn } from './competitor-match.js';
import { gateGeneratedCopy } from './seo-copy-gate-loop.js';
import { SEO_COPY_COMPLIANCE_RULE } from './seo-copy-health-gate.js';
import { SEO_COPY_LENGTH_RULE } from './seo-copy-length.js';
import { assessDistinctness, contentTokens } from './ctr-copy-distinctness.js';
import { renderedSerp, unsupportedNumbers, stripEmDashes } from './serp-copy.js';
import { titleRewriteProblems, headKeywords } from './tech-seo-steward.js';
import { productKeyForProduct, soapFormatFromText } from './product-format.js';

export const MAX_GROWTH_ITEMS_PER_DAY = 3;

const KIND = { 'serp-copy': 'serp', 'buy-box': 'buy-box', 'internal-link': 'link' };
const TRIGGER = { 'serp-copy': 'growth-serp', 'buy-box': 'growth-buy-box', 'internal-link': 'growth-link' };

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const errText = (e) => String(e?.message || e);

// ── ingredient grounding ─────────────────────────────────────────────────────
//
// SERP copy may name only ingredients the page or config/ingredients.json
// carries. A dry run on 2026-11-29 wrote "Shea butter and aloe body lotion" for
// a collection whose products contain neither: a false ingredient claim on a
// live search result. The list is the common cosmetic / oral-care vocabulary a
// model reaches for; a term missing from it can only ever be a miss.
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
  const tokens = gap.toLowerCase().match(/[a-z0-9'-]+|[,&]/g) || [];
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

const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const termRe = (t, flags = 'i') => new RegExp(`\\b${reEscape(t).replace(/ /g, '\\s+')}s?\\b`, flags);
const htmlText = (html) => String(html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&');

/**
 * Ingredient terms `text` names that `groundText` does not contain. Pure.
 * Longest terms win, so "shea butter" is reported once, not also as "shea".
 * An absence statement ("fluoride-free", "no glycerin", "free of parabens and
 * aloe") names no ingredient the product contains and is skipped; see isNegated.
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
      if (!isNegated(whole.slice(0, offset), whole.slice(offset + m.length))) claimed = true;
      return ' '.repeat(m.length);
    });
    if (claimed && !termRe(term).test(ground)) out.push(term);
  }
  return out;
}

let ingredientConfig = null;
const namesOf = (product) => {
  const names = new Set();
  for (const n of product?.base_ingredients || []) names.add(String(n));
  for (const v of product?.variations || []) for (const n of v?.essential_oils || []) names.add(String(n));
  return [...names];
};
/**
 * config/ingredients.json, read once: the ingredient names (prompt) and their
 * text (grounding), for all families and per family. free_from lists what a
 * product does NOT contain, so it never grounds a contains-claim (toothpaste
 * lists glycerin there).
 */
export function loadIngredientConfig(path = new URL('../config/ingredients.json', import.meta.url)) {
  if (ingredientConfig) return ingredientConfig;
  const json = JSON.parse(readFileSync(path, 'utf8'));
  const byFamily = {};
  for (const [key, product] of Object.entries(json)) {
    const names = namesOf(product);
    byFamily[key] = { text: names.join('\n'), names };
  }
  const all = [...new Set(Object.values(byFamily).flatMap((f) => f.names))];
  ingredientConfig = { text: all.join('\n'), names: all, byFamily, raw: json };
  return ingredientConfig;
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
 * The product family a page belongs to, or null when unknown: a product page by
 * its exact handle, anything else by whole-word signals in its title and handle;
 * a page naming 2+ families grounds on all of them.
 */
export function ingredientFamilyFor(page, title, cfg) {
  if (!cfg?.byFamily) return null;
  const key = (page?.resourceType === 'product' && productKeyForProduct({ handle: page.handle }, cfg.raw))
    || familyFromText(`${title || ''} ${String(page?.handle || '').replace(/-+/g, ' ')}`);
  return key && cfg.byFamily[key] ? key : null;
}

/** "coconut-lotion" -> "Coconut Lotion", the link title when the target has none. */
function titleFromHandle(handle) {
  return String(handle || '').split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

function readQueueFile(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/** Growth items already filed today (UTC), so a second run cannot exceed the daily cap. */
function growthItemsCreatedOn(queueDir, now) {
  if (!queueDir || !existsSync(queueDir)) return 0;
  const day = now.toISOString().slice(0, 10);
  let n = 0;
  for (const f of readdirSync(queueDir)) {
    if (!f.startsWith('growth-') || !f.endsWith('.json')) continue;
    const item = readQueueFile(join(queueDir, f));
    if (item && String(item.trigger || '').startsWith('growth-') && String(item.created_at || '').slice(0, 10) === day) n += 1;
  }
  return n;
}


class Downgrade extends Error {}
const refuse = (reason) => { throw new Downgrade(reason); };

async function planSerp(rec, page, deps) {
  const res = await deps.resourceFor(page);
  if (!res?.resourceId) refuse('could not resolve the Shopify resource for this page');
  if (page.resourceType === 'collection' && !['custom', 'smart'].includes(res.collectionKind)) {
    refuse('could not tell whether this collection is custom or smart');
  }
  const serp = renderedSerp({ article: { title: res.title || '', body_html: res.bodyHtml || '' }, metafields: res.metafields });
  const originalTitle = serp.titleTag;
  const originalDescription = serp.descriptionTag;
  const copy = await deps.generateSerpCopy(page, rec, {
    currentTitle: serp.title, currentDescription: serp.description, bodyHtml: res.bodyHtml || '',
    // The ranking-word source: the title_tag when set, else the resource title.
    sourceTitle: serp.titleTag || res.title || '',
  });
  if (!copy || copy.error) refuse(copy?.error || 'no copy generated');
  const proposed = {
    seo_title: copy.seo_title,
    seo_description: copy.seo_description,
    original_title_tag: originalTitle,
    original_description_tag: originalDescription,
  };
  return {
    fields: {
      resource_id: res.resourceId,
      ...(page.resourceType === 'collection' ? { collection_kind: res.collectionKind } : {}),
      proposed_meta: proposed,
    },
    whatChanged: `search title "${serp.title}" to "${copy.seo_title}"`,
    // The resource identity travels with the entry so a regression can be
    // reverted (deps.revertSerp) without re-resolving the page.
    entryExtra: {
      original_title_tag: originalTitle,
      original_description_tag: originalDescription,
      // What the apply writes. A revert only restores a key whose live value
      // still equals this, so it never undoes another writer's later change.
      written_title_tag: copy.seo_title || null,
      written_description_tag: copy.seo_description || null,
      resource_id: res.resourceId,
      ...(page.resourceType === 'collection' ? { collection_kind: res.collectionKind } : {}),
    },
    files: [],
  };
}

/**
 * Anchors to try, in order: the model's choice, then the target's own title,
 * its handle as words, and that phrase without a leading "organic"/"natural"/
 * "the". The model's anchor often is not in the article ("our SLS-free coconut
 * oil toothpaste"); the target's name usually is. injectLink matches case-insensitively.
 */
export function linkAnchorCandidates(anchor, targetTitle, handle) {
  const fromHandle = String(handle || '').replace(/-+/g, ' ').trim();
  const stripped = fromHandle.replace(/^(?:organic|natural|the)\s+/i, '');
  const out = [];
  const add = (a, isFallback) => {
    const t = String(a || '').trim();
    // A one-word fallback ("lotion") would link a generic word anywhere.
    if (!t || (isFallback && t.split(/\s+/).length < 2)) return;
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  };
  add(anchor, false);
  for (const a of [targetTitle, fromHandle, stripped]) add(a, true);
  // Then the 2-4 word tails of the title and the handle phrase, longest first:
  // "Organic Foaming Hand Soap" -> "foaming hand soap", "hand soap". A tail
  // keeps the product noun (the last word), so it still names the target.
  for (const phrase of [targetTitle, fromHandle]) for (const t of productNounTails(phrase)) add(t, true);
  return out;
}

// The second half of a compound: "Coconut Oil Toothpaste" must not yield "Oil Toothpaste".
const TAIL_BAD_START = new Set(['oil', 'butter', 'care', 'wash']);
const FILLER_WORDS = new Set(['a', 'an', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'with', 'by',
  'real', 'skin', 'care', 'organic', 'natural', 'the', 'best', 'our']);

/**
 * Contiguous 2-to-4-word sub-phrases ending in the phrase's last word, longest
 * first. Qualifiers after "(", "|", ":" or " - " are dropped first, so
 * "Hand Soap (3 Pack)" ends in "Soap". A tail made only of filler (stop words,
 * brand tokens, organic/natural/the/best/our) or starting with one is skipped,
 * as is a tail starting mid-compound (oil, butter, care, wash).
 */
export function productNounTails(phrase) {
  const head = String(phrase || '').split(/\s*[(|:]|\s[-–—]\s/)[0];
  const words = head.split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}'-]/gu, '')).filter(Boolean);
  const out = [];
  for (let len = Math.min(4, words.length); len >= 2; len--) {
    const tail = words.slice(words.length - len);
    const lower = tail.map((w) => w.toLowerCase());
    if (FILLER_WORDS.has(lower[0]) || TAIL_BAD_START.has(lower[0]) || lower.every((w) => FILLER_WORDS.has(w))) continue;
    out.push(tail.join(' '));
  }
  return out;
}

/**
 * The sub-phrase tier of linkAnchorCandidates: tails that are not the model's
 * anchor, the title, or the handle phrase. Lowercased. These are generic
 * ("hand soap") and get the context check before they ship.
 */
export function subphraseAnchors(anchor, targetTitle, handle) {
  const fromHandle = String(handle || '').replace(/-+/g, ' ').trim();
  const stripped = fromHandle.replace(/^(?:organic|natural|the)\s+/i, '');
  const named = new Set([anchor, targetTitle, fromHandle, stripped].map((x) => String(x || '').trim().toLowerCase()));
  const out = new Set();
  for (const phrase of [targetTitle, fromHandle]) {
    for (const t of productNounTails(phrase)) if (!named.has(t.toLowerCase())) out.add(t.toLowerCase());
  }
  return out;
}

let competitorList = null;
function loadCompetitors() {
  if (!competitorList) {
    try { competitorList = JSON.parse(readFileSync(new URL('../config/competitors.json', import.meta.url), 'utf8')); } catch { competitorList = []; }
  }
  return competitorList;
}

const BLOCK_END = /<\/(?:p|li|h[1-6]|div|td|th|blockquote|section|article)>|<br\s*\/?>/gi;
const plain = (html) => String(html || '').replace(BLOCK_END, '. ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/gi, ' ').replace(/&#39;|&rsquo;/gi, "'").replace(/&amp;/gi, '&').replace(/\s+/g, ' ');

/**
 * Why a generic fallback link may not stand where injectLink put it, or null.
 * `before` is the original body, `after` the linked one. Refused when the
 * anchor's sentence (plus the 3 words before it) names a competitor, or the
 * anchor is directly preceded by a possessive or a capitalised word that does
 * not start the sentence: "Dove body lotion", "Dr. Bronner's hand soap" are
 * someone else's product.
 */
export function genericAnchorContextProblem(before, after, competitors = loadCompetitors()) {
  let i = 0;
  while (i < before.length && before[i] === after[i]) i += 1;
  const start = after.lastIndexOf('<a ', i);
  const close = after.indexOf('</a>', i);
  if (start < 0 || close < 0) return 'could not find the inserted link';
  const anchorText = plain(after.slice(after.indexOf('>', start) + 1, close)).trim();
  const textBefore = plain(after.slice(0, start));
  const textAfter = plain(after.slice(close + 4));
  const sentStart = Math.max(textBefore.lastIndexOf('. '), textBefore.lastIndexOf('! '), textBefore.lastIndexOf('? '));
  const sentenceBefore = textBefore.slice(sentStart + 1);
  const endM = textAfter.match(/[.!?](?:\s|$)/);
  const sentenceAfter = endM ? textAfter.slice(0, endM.index) : textAfter;
  const prior3 = textBefore.trim().split(/\s+/).slice(-3).join(' ');
  const comp = competitorIn(`${prior3} ${sentenceBefore} ${anchorText} ${sentenceAfter}`, competitors);
  if (comp) return `its sentence names the competitor ${comp}`;
  const wordsBefore = sentenceBefore.trim().split(/\s+/).filter(Boolean);
  const prev = wordsBefore[wordsBefore.length - 1] || '';
  if (/['’]s?$/i.test(prev)) return `it follows the possessive "${prev}"`;
  if (wordsBefore.length > 1 && /^[A-Z]/.test(prev)) return `it follows the name-like word "${prev}"`;
  return null;
}

/** Does the body already carry a link to the target page (any host, query or trailing slash)? */
export function alreadyLinks(html, target) {
  let path = target?.path;
  if (!path && target?.url) { try { path = new URL(target.url).pathname; } catch { path = null; } }
  if (!path) return false;
  const esc = path.replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`href=["'](?:https?://[^"'/]+)?${esc}/?(?:[?#][^"']*)?["']`, 'i').test(String(html || ''));
}

async function planBody(rec, page, deps, now) {
  const live = await deps.liveBody(page.handle);
  if (!live?.html) refuse('could not read the live article body');
  if (live.articleId == null) refuse('could not tell which Shopify article the live body belongs to');
  let html;
  let whatChanged;
  let anchorUsed = null;
  if (rec.action === 'buy-box') {
    const r = await deps.injectBuyBox(live.html, deps.postMetaFor(page.handle) || {});
    if (!r || r.skipped) refuse(r?.reason || 'buy box not injected');
    html = r.html;
    whatChanged = `added a buy box${r.productTitle ? ` for ${r.productTitle}` : ''}`;
  } else {
    const target = rec.targetPage;
    if (!target?.url) refuse('no link target page');
    const targetTitle = (deps.targetTitle ? await deps.targetTitle(target) : null) || target.title || null;
    const linkTitle = targetTitle || titleFromHandle(target.handle);
    let used = null;
    // Fallbacks only when the article does not already link to the target: a
    // second link to the same page adds nothing.
    const candidates = linkAnchorCandidates(rec.anchor, targetTitle, target.handle);
    const tries = alreadyLinks(live.html, target) ? candidates.slice(0, 1) : candidates;
    const generic = subphraseAnchors(rec.anchor, targetTitle, target.handle);
    for (const anchor of tries) {
      const r = injectLink(live.html, anchor, target.url, linkTitle);
      if (!r.applied) continue;
      if (generic.has(anchor.toLowerCase()) && genericAnchorContextProblem(live.html, r.html)) continue;
      html = r.html; used = anchor; break;
    }
    if (!used) refuse(`no safe prose occurrence of "${rec.anchor}" or of the target's title or handle`);
    anchorUsed = used;
    whatChanged = `linked "${used}" to ${target.path || target.url}`;
  }
  if (!html || html === live.html) refuse('the new body is identical to the live one');
  const base = join(deps.refreshDir, `${page.handle}-growth-${ymd(now)}`);
  // `.backup.html`: agents/queue-autoapply's ensureBackup keeps an item's own
  // backup only under that suffix, and this one is the LIVE body, not the mirror.
  const refreshed = `${base}.html`;
  const backup = `${base}.backup.html`;
  return {
    // The article the body was read from. queue-apply refuses to write it onto
    // any other article (a same-named directory declaring another one).
    fields: {
      refreshed_html_path: refreshed,
      backup_html_path: backup,
      shopify_article_id: live.articleId,
      shopify_blog_id: live.blogId ?? null,
      ...(anchorUsed ? { anchor_used: anchorUsed } : {}),
    },
    whatChanged,
    entryExtra: {},
    files: [[refreshed, html], [backup, live.html]],
  };
}

/**
 * @param {object[]} recs validated recs from generateGrowthRecs (asks included)
 * @param {object} deps see the task brief; all I/O but queue-dir reads is injected
 * @returns {Promise<{items:object[], entries:object[], downgraded:{rec:object, reason:string}[], recs:object[]}>}
 *   `recs` is the input list with each downgraded rec replaced by its
 *   `needs-decision` form; ask recs are the same objects, untouched.
 */
export async function buildGrowthItems(recs, deps, now = new Date()) {
  const items = [];
  const entries = [];
  const downgraded = [];
  const out = [];
  let room = MAX_GROWTH_ITEMS_PER_DAY - growthItemsCreatedOn(deps.queueDir, now);

  for (const rec of recs || []) {
    const kind = KIND[rec?.action];
    if (!kind) { out.push(rec); continue; }
    const down = (reason) => {
      downgraded.push({ rec, reason });
      out.push({ ...rec, status: 'needs-decision', downgraded_reason: reason });
    };
    const page = rec.page;
    if (!page?.handle) { down('no page resolved for this recommendation'); continue; }

    // Dated, so a later measured change to the same page gets its own file and
    // never overwrites an earlier item's revert plan. Nothing parses the slug;
    // the page is target_handle.
    const slug = `growth-${kind}-${page.handle}-${ymd(now)}`;
    const queuePath = join(deps.queueDir, `${slug}.json`);
    // Same slug = same page, same action, same day: a rerun. The item is already
    // queued, so the rec is still the agent's; never overwrite, never re-count.
    if (existsSync(queuePath)) { out.push({ ...rec, queue_item: slug, queued_already: true }); continue; }
    if (room <= 0) { down(`over the daily cap of ${MAX_GROWTH_ITEMS_PER_DAY} growth items`); continue; }
    try {
      const plan = rec.action === 'serp-copy' ? await planSerp(rec, page, deps) : await planBody(rec, page, deps, now);
      const baseline = await deps.measure(page);
      const entry = {
        ...newEntry({ rec, action: rec.action, handle: page.handle, url: page.url, resourceType: page.resourceType, queueItem: slug, baseline, now }),
        ...plan.entryExtra,
      };
      const item = {
        trigger: TRIGGER[rec.action],
        slug,
        target_handle: page.handle,
        resource_type: page.resourceType,
        status: 'pending',
        created_at: now.toISOString(),
        ...plan.fields,
        growth_rec_id: entry.id,
        summary: { what_changed: plan.whatChanged, why: rec.evidence },
      };
      for (const [path, text] of plan.files) deps.writeFile(path, text);
      deps.writeFile(queuePath, JSON.stringify(item, null, 2));
      items.push(item);
      entries.push(entry);
      out.push({ ...rec, queue_item: slug });
      room -= 1;
    } catch (err) {
      down(err instanceof Downgrade ? err.message : `failed: ${errText(err)}`);
    }
  }
  return { items, entries, downgraded, recs: out };
}

function serpPrompt(page, rec, ctx, constraint, { keep = [], ingredientNames = [] } = {}) {
  return `You are an SEO copywriter for Real Skin Care (realskincare.com), a natural skincare and personal care brand.

Rewrite the search result title and meta description for this page so more searchers click it.

PAGE: ${page.url}
CURRENT TITLE: ${ctx.currentTitle || '(none)'}
CURRENT META DESCRIPTION: ${ctx.currentDescription || '(none)'}
WHY THIS PAGE: ${rec.evidence}

Write a title and meta description that:
- Keep the page's main topic words near the start of the title
- Are specific and benefit-driven, and introduce at least one concrete element the current title lacks (a year, a named audience, a bracketed qualifier, an explicit exclusion)
- Never state a count or number the page does not contain
- Sound clean, expert and trustworthy, not salesy
- Use no em dashes
${keep.length ? `- Keep these ranking words in the title, in any order: ${keep.join(', ')}\n` : ''}- Name only ingredients that appear in the page text or this list: ${ingredientNames.join(', ') || '(none)'}

${SEO_COPY_COMPLIANCE_RULE}

${SEO_COPY_LENGTH_RULE}
${constraint ? `\n${constraint}\n` : ''}
Return ONLY a JSON object: {"seo_title": "...", "seo_description": "..."}
No explanation, no markdown fences.`;
}

/**
 * assessDistinctness, with the paraphrase test judged on the words the rewrite
 * is FREE to change. The ranking words must stay (rankingCheck) and the brand
 * is not content, so a title made only of them ("Non-Toxic Body Lotion – Real
 * Skin Care") would otherwise fail every keep-the-ranking-words rewrite as a
 * paraphrase. After exclusion: Jaccard over what is left, or, when either side
 * has nothing left, at least 2 new content words. Every other distinctness
 * rule (new CTR element, length, identical) is unchanged.
 */
export function distinctnessIgnoringRankingWords(originalTitle, proposedTitle, originalMeta, proposedMeta, rankingWords = [], maxOverlap = 0.7) {
  const d = assessDistinctness({ originalTitle, proposedTitle, originalMeta, proposedMeta }, { maxTokenOverlap: 1.01 });
  const fixed = new Set(contentTokens(rankingWords.join(' ')));
  const free = (t) => new Set(contentTokens(t).filter((w) => !fixed.has(w)));
  const a = free(originalTitle);
  const b = free(proposedTitle);
  const reasons = [...d.reasons];
  if (!a.size || !b.size) {
    const added = [...b].filter((w) => !a.has(w));
    if (added.length < 2) reasons.push(`title adds ${added.length} new content word(s) beyond the ranking words, at least 2 required`);
  } else {
    let shared = 0;
    for (const w of a) if (b.has(w)) shared += 1;
    const overlap = shared / (a.size + b.size - shared);
    if (overlap > maxOverlap) reasons.push(`title is a paraphrase (token overlap ${Math.round(overlap * 100)}% > ${Math.round(maxOverlap * 100)}%, ranking words excluded)`);
  }
  return { ...d, ok: reasons.length === 0, reasons };
}

/**
 * The real `generateSerpCopy`: one `standard` model call per attempt through
 * gateGeneratedCopy, so health claims, distinctness and invented numbers all
 * share the same two-attempt budget. Returns `{seo_title, seo_description}` or
 * `{error}`; never throws for a bad reply.
 */
export function makeSerpCopyGenerator({ client, ingredientConfig: ingredientCfg } = {}) {
  const c = client || new Anthropic();
  return async function generateSerpCopy(page, rec, ctx = {}) {
    // A standalone year in the old title is stale-able, never a ranking word.
    const source = String(ctx.sourceTitle || ctx.currentTitle || '').replace(/\b(?:19|20)\d{2}\b/g, ' ');
    const keep = headKeywords(source);
    const cfg = ingredientCfg || loadIngredientConfig();
    // Ground on the page's own product family when known, else on all of them.
    const family = ingredientFamilyFor(page, ctx.sourceTitle || ctx.currentTitle, cfg);
    const ingredients = family ? cfg.byFamily[family] : cfg;
    const groundText = `${htmlText(ctx.bodyHtml)}\n${ingredients.text}`;
    const generate = async (constraint) => {
      const res = await c.messages.create({
        model: LLM_MODELS.standard,
        max_tokens: 512,
        messages: [{ role: 'user', content: serpPrompt(page, rec, ctx, constraint, { keep, ingredientNames: ingredients.names }) }],
      });
      if (res?.stop_reason === 'max_tokens') return null;
      const raw = (res?.content || []).filter((x) => x.type === 'text').map((x) => x.text).join('').trim()
        .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return null; }
      return {
        seo_title: stripEmDashes(parsed?.seo_title, { kind: 'title' }),
        seo_description: stripEmDashes(parsed?.seo_description, { kind: 'meta' }),
      };
    };

    const distinctCheck = {
      check: (f) => {
        const d = distinctnessIgnoringRankingWords(ctx.currentTitle || '', f.title || '', ctx.currentDescription || '', f.meta || '', keep);
        return d.ok ? [] : d.reasons.map((why) => ({ field: 'title', category: 'distinctness', why, match: f.title || '' }));
      },
      constraint: (hits) => `The previous attempt was rejected as a cosmetic rewrite: ${hits.map((h) => h.why).join('; ')}. `
        + 'Produce a materially DIFFERENT title, not a reordering or a synonym swap, that introduces at least one new concrete element. Never invent a number.',
    };
    const numberCheck = {
      check: (f) => unsupportedNumbers(`${f.title || ''} ${f.meta || ''}`, ctx.bodyHtml || '')
        .map((n) => ({ field: 'title', category: 'unsupported-number', why: 'the page does not contain this number', match: String(n) })),
      constraint: (hits) => `The previous attempt used the number(s) ${hits.map((h) => h.match).join(', ')}, which the page does not contain. `
        + 'Do not state any count, quantity or number the page does not literally contain.',
    };

    // Only the dropped-words half of titleRewriteProblems: length is advisory in
    // the gate loop and numbers are checked against the body above.
    const rankingCheck = {
      check: (f) => (source ? titleRewriteProblems(f.title || '', source) : [])
        .filter((why) => why.startsWith('drops ranking words'))
        .map((why) => ({ field: 'title', category: 'ranking-words', why, match: f.title || '' })),
      constraint: (hits) => `The previous title ${hits.map((h) => h.why).join('; ')}. `
        + `The title must keep every one of these words: ${keep.join(', ')}.`,
    };
    const ingredientCheck = {
      check: (f) => [['title', f.title], ['meta', f.meta]].flatMap(([field, text]) => ungroundedIngredients(text, groundText)
        .map((term) => ({ field, category: 'ungrounded-ingredient', why: `names "${term}", which the products do not contain`, match: term }))),
      constraint: (hits) => `The previous attempt named ${[...new Set(hits.map((h) => `"${h.match}"`))].join(', ')}, which Real Skin Care products do not contain. `
        + `Name only ingredients from this list or the page text: ${ingredients.names.join(', ')}.`,
    };

    try {
      const gated = await gateGeneratedCopy(generate, {
        extract: (r) => ({ title: r?.seo_title, meta: r?.seo_description }),
        required: ['title', 'meta'],
        lengths: { title: 'title', meta: 'description' },
        // Default (commercial) surface for every resource, articles included:
        // the queue re-checks stored copy on that surface (seoCopyViolationsForItem),
        // so copy generated more leniently would only be refused there.
        extraChecks: [distinctCheck, numberCheck, rankingCheck, ingredientCheck],
      });
      if (!gated.ok) {
        const why = [...new Set(gated.violations.map((v) => `${v.category}: ${v.why}`))].join('; ');
        return { error: `search copy refused after ${gated.attempts} attempts (${why})` };
      }
      return { seo_title: gated.proposed.seo_title, seo_description: gated.proposed.seo_description };
    } catch (err) {
      return { error: `search copy generation failed: ${errText(err)}` };
    }
  };
}
