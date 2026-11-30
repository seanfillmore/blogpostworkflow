// lib/growth-link-opportunities.js
//
// Real places to add an internal link, found in code before the growth model
// sees anything. The model then picks one BY NUMBER (lib/growth-recs.js).
//
// Why: until 2026-11-29 the model proposed a source article, a target page and
// anchor words without ever seeing the article text. A production dry run that
// day downgraded 6 of 6 internal-link recs ("no safe prose occurrence of ..."),
// and 3 of them pointed at generic collections such as all-products, so the
// link action never shipped. Here every opportunity is an anchor that already
// occurs in the source's prose, passes the same context guard the link builder
// applies, and names a specific product or collection.
//
// Pure: no fs, no network. The caller supplies bodies, targets, competitors and
// signals (agents/recap-reviewer/real-deps.js growthFacts). It does not import
// lib/growth-candidates.js (which imports it): each source's `linked` paths are
// supplied by the caller.

import { injectLink } from './internal-link-inject.js';
import { competitorIn } from './competitor-match.js';
import { clusterForText } from './cluster-revenue.js';

/** Collections that name no category: a link to one tells a reader nothing. */
export const GENERIC_COLLECTION_HANDLES = Object.freeze([
  'all', 'all-products', 'frontpage', 'on-sale', 'sale', 'best-sellers', 'bestsellers', 'new', 'new-arrivals', 'featured',
]);

/**
 * Handles that are never link targets, from config/bundles.json: every bundle
 * handle plus every ladder tier that is not the ladder's base (packs of the
 * single product). Also returns the ladders, so a source linking any tier
 * counts as linking the base. Unreadable or malformed config gives empties.
 */
export function bundleLinkExclusions(cfg) {
  const excluded = new Set();
  const ladders = [];
  for (const b of Array.isArray(cfg?.bundles) ? cfg.bundles : []) if (b?.handle) excluded.add(String(b.handle));
  for (const l of Array.isArray(cfg?.ladders) ? cfg.ladders : []) {
    if (!l?.base || !Array.isArray(l.tiers)) continue;
    const tiers = l.tiers.map(String);
    for (const t of tiers) if (t !== l.base) excluded.add(t);
    ladders.push({ base: String(l.base), tiers });
  }
  return { excludedTargetHandles: [...excluded].sort(), ladders };
}

/** `linked` paths plus the base of any ladder one of whose tiers is linked. */
function expandLinked(linked, ladders) {
  const out = new Set(linked);
  for (const l of ladders || []) {
    if (l.tiers.some((t) => out.has(`/products/${t}`))) out.add(`/products/${l.base}`);
  }
  return out;
}

/**
 * Score weights, higher first. A page with sessions and $0 revenue needs a buy
 * path most; a target in an efficient cluster earns most per click; a link
 * within one cluster reads as relevant; an early link is seen by more readers;
 * a longer anchor is more specific.
 */
export const SCORE = Object.freeze({
  NOT_CONVERTING: 3,
  CLUSTER_RANK: Object.freeze({ 1: 3, 2: 2, 3: 1 }),
  SAME_CLUSTER: 2,
  EARLY_POSITION: 1,
  EARLY_MAX: 0.33,
  PER_EXTRA_WORD: 0.5,
});

const MAX_SENTENCE = 200;
const MIN_ANCHOR_WORDS = 2;

// ── anchors ──────────────────────────────────────────────────────────────────

// The second half of a compound: "Coconut Oil Toothpaste" must not yield "Oil Toothpaste".
const TAIL_BAD_START = new Set(['oil', 'butter', 'care', 'wash']);
const FILLER_WORDS = new Set(['a', 'an', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'with', 'by',
  'real', 'skin', 'care', 'organic', 'natural', 'the', 'best', 'our']);

/** Words that name what we sell. An anchor must contain one, or it does not name the product. */
export const PRODUCT_NOUNS = Object.freeze(['lotion', 'lotions', 'cream', 'moisturizer', 'soap', 'soaps', 'toothpaste',
  'deodorant', 'deodorants', 'balm', 'balms', 'wash', 'scrub', 'bar']);
const NOUNS = new Set(PRODUCT_NOUNS);
const isNoun = (w) => NOUNS.has(String(w).toLowerCase());
const hasNoun = (phrase) => String(phrase || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).some(isNoun);

/**
 * Text before " made with", " with ", " for ", "(", "|", ":" or " - ":
 * "Hand Soap (3 Pack)" -> "Hand Soap"; "Body Lotion Made With Only 6 Clean Ingredients" -> "Body Lotion".
 */
const titleHead = (phrase) => String(phrase || '').split(/\s+made with\b|\s+with\b|\s+for\b|\s*[(|:]|\s[-–—]\s/i)[0].trim();

/**
 * Contiguous 2-to-4-word sub-phrases ending in the phrase's last word, longest
 * first. Qualifiers after "(", "|", ":" or " - " are dropped first, so
 * "Hand Soap (3 Pack)" ends in "Soap". A tail made only of filler (stop words,
 * brand tokens, organic/natural/the/best/our) or starting with one is skipped,
 * as is a tail starting mid-compound (oil, butter, care, wash).
 */
export function productNounTails(phrase) {
  let words = titleHead(phrase).split(/\s+/).map((w) => w.replace(/[^\p{L}\p{N}'-]/gu, '')).filter(Boolean);
  // Tails must END with a product noun, not merely the phrase's last word.
  let end = words.length;
  while (end > 0 && !isNoun(words[end - 1])) end--;
  words = words.slice(0, end);
  const out = [];
  for (let len = Math.min(4, words.length); len >= 2; len--) {
    const tail = words.slice(words.length - len);
    const lower = tail.map((w) => w.toLowerCase());
    if (FILLER_WORDS.has(lower[0]) || TAIL_BAD_START.has(lower[0]) || lower.every((w) => FILLER_WORDS.has(w))) continue;
    out.push(tail.join(' '));
  }
  return out;
}

const wordCount = (s) => String(s).trim().split(/\s+/).filter(Boolean).length;

/** Anchors to try for a target, longest first: title head, handle words, noun tails; 2+ words each. */
export function targetAnchors(target) {
  const cut = titleHead(target?.title);
  const head = hasNoun(cut) ? cut : '';
  const handleWords = String(target?.handle || '').replace(/-+/g, ' ').trim();
  const fromHandle = hasNoun(handleWords) ? titleHead(handleWords) : '';
  const out = [];
  for (const a of [head, fromHandle, ...productNounTails(cut), ...productNounTails(handleWords)]) {
    const t = String(a || '').trim();
    if (wordCount(t) < MIN_ANCHOR_WORDS) continue;
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out.sort((x, y) => wordCount(y) - wordCount(x) || y.length - x.length);
}

// ── context ──────────────────────────────────────────────────────────────────

const BLOCK_END = /<\/(?:p|li|h[1-6]|div|td|th|blockquote|section|article)>|<br\s*\/?>/gi;
/** Visible text of an HTML fragment; script and style contents are not text. */
export const plainText = (html) => String(html || '')
  .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
  .replace(BLOCK_END, '. ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/gi, ' ').replace(/&#39;|&rsquo;/gi, "'").replace(/&amp;/gi, '&').replace(/\s+/g, ' ')
  // A block that already ends a sentence: "today.</p>" is "today.", not "today..".
  .replace(/([.!?])(?:\s*\.)+/g, '$1');

/**
 * Where injectLink put its link: the anchor text, the sentence around it and
 * the plain-text offset. `before` is the original body, `after` the linked one.
 * Null when the inserted link cannot be found.
 */
export function linkContext(before, after) {
  let i = 0;
  while (i < before.length && before[i] === after[i]) i += 1;
  const start = after.lastIndexOf('<a ', i);
  const close = after.indexOf('</a>', i);
  if (start < 0 || close < 0) return null;
  const anchorText = plainText(after.slice(after.indexOf('>', start) + 1, close)).trim();
  const textBefore = plainText(after.slice(0, start));
  const textAfter = plainText(after.slice(close + 4));
  const sentStart = Math.max(textBefore.lastIndexOf('. '), textBefore.lastIndexOf('! '), textBefore.lastIndexOf('? '));
  const sentenceBefore = textBefore.slice(sentStart + 1);
  const endM = textAfter.match(/[.!?](?:\s|$)/);
  const sentenceAfter = endM ? textAfter.slice(0, endM.index + 1) : textAfter;
  const total = textBefore.length + anchorText.length + textAfter.length;
  return {
    anchorText, textBefore, sentenceBefore, sentenceAfter,
    sentence: `${sentenceBefore} ${anchorText} ${sentenceAfter}`.replace(/\s+/g, ' ').replace(/\s+([.,!?;:])/g, '$1').trim(),
    position: total ? textBefore.length / total : 0,
  };
}

/**
 * Why a link may not stand where injectLink put it, or null. Refused when the
 * anchor's sentence (plus the 3 words before it) names a competitor, or the
 * anchor is directly preceded by a possessive or a capitalised word that does
 * not start the sentence: "Dove body lotion", "Dr. Bronner's hand soap" are
 * someone else's product.
 */
export function anchorContextProblem(before, after, competitors = []) {
  const ctx = linkContext(before, after);
  if (!ctx) return 'could not find the inserted link';
  const prior3 = ctx.textBefore.trim().split(/\s+/).slice(-3).join(' ');
  const comp = competitorIn(`${prior3} ${ctx.sentenceBefore} ${ctx.anchorText} ${ctx.sentenceAfter}`, competitors);
  if (comp) return `its sentence names the competitor ${comp}`;
  const wordsBefore = ctx.sentenceBefore.trim().split(/\s+/).filter(Boolean);
  const prev = wordsBefore[wordsBefore.length - 1] || '';
  if (/['’]s?$/i.test(prev)) return `it follows the possessive "${prev}"`;
  if (wordsBefore.length > 1 && /^[A-Z]/.test(prev)) return `it follows the name-like word "${prev}"`;
  return null;
}

// ── opportunities ────────────────────────────────────────────────────────────

const clip = (s) => (s.length <= MAX_SENTENCE ? s : `${s.slice(0, MAX_SENTENCE - 3).trimEnd()}...`);
const has = (set, key) => (set instanceof Set ? set.has(key) : Array.isArray(set) ? set.includes(key) : false);
const rankOf = (ranks, cluster) => {
  if (!cluster || !ranks) return null;
  return ranks instanceof Map ? ranks.get(cluster) ?? null : ranks[cluster] ?? null;
};
/** Every lowercased word of every anchor for a target. */
const anchorWordsOf = (t) => [...new Set(targetAnchors(t).flatMap((a) => a.toLowerCase().split(/\s+/)))];
const isGeneric = (t) => t.resourceType === 'collection' && GENERIC_COLLECTION_HANDLES.includes(t.handle);

/**
 * The first prose occurrence of the longest target anchor in the source body,
 * when it passes the context guard. Only the FIRST occurrence is considered,
 * because that is where the link builder's injectLink will put it.
 */
function firstSpot(body, target, competitors) {
  for (const anchor of targetAnchors(target)) {
    const r = injectLink(body, anchor, target.url, target.title || '');
    if (!r.applied) continue;
    if (anchorContextProblem(body, r.html, competitors)) continue;
    const ctx = linkContext(body, r.html);
    return { anchor: ctx.anchorText || anchor, sentence: clip(ctx.sentence), position: ctx.position };
  }
  return null;
}

/**
 * @param {object} a
 * @param {{handle:string,path:string,url:string,bodyHtml:string,linked?:string[]}[]} a.sources
 *   `linked`: product/collection paths the source already links to, trusted as supplied
 * @param {{handle:string,path:string,url:string,title:string,resourceType:'product'|'collection'}[]} a.targets
 * @param {{name:string,domain?:string}[]} [a.competitors]
 * @param {{notConverting?:Set<string>|string[], clusterRank?:Object<string,number>|Map<string,number>}} [a.signals]
 * @returns {object[]} numbered from 1, highest score first
 */
export function findLinkOpportunities({ sources = [], targets = [], competitors = [], signals = {}, maxPerSource = 3, maxTotal = 12, excludedTargetHandles = [], ladders = [] } = {}) {
  const never = new Set(excludedTargetHandles || []);
  const live = (targets || []).filter((t) => t && t.handle && t.path && t.url && !isGeneric(t) && !never.has(t.handle));
  const found = [];
  (sources || []).forEach((s, si) => {
    if (!s || typeof s.bodyHtml !== 'string' || !s.bodyHtml) return;
    const linked = expandLinked(s.linked || [], ladders);
    // Cheap pre-filter: injectLink re-scans the whole body (protectedRanges) per
    // anchor, so a target none of whose anchor words occur anywhere is skipped
    // without that cost (sources x targets x anchors scans otherwise).
    const lowerBody = s.bodyHtml.toLowerCase();
    const sourceCluster = clusterForText(String(s.handle || '').replace(/-+/g, ' '));
    const perSource = [];
    live.forEach((t, ti) => {
      if (t.path === s.path || linked.has(t.path)) return;
      if (!anchorWordsOf(t).some((w) => lowerBody.includes(w))) return;
      const spot = firstSpot(s.bodyHtml, t, competitors);
      if (!spot) return;
      const targetCluster = clusterForText(t.title || String(t.handle).replace(/-+/g, ' '));
      let score = 0;
      if (has(signals?.notConverting, s.path)) score += SCORE.NOT_CONVERTING;
      score += SCORE.CLUSTER_RANK[rankOf(signals?.clusterRank, targetCluster)] || 0;
      if (targetCluster && targetCluster === sourceCluster) score += SCORE.SAME_CLUSTER;
      if (spot.position <= SCORE.EARLY_MAX) score += SCORE.EARLY_POSITION;
      score += Math.max(0, wordCount(spot.anchor) - MIN_ANCHOR_WORDS) * SCORE.PER_EXTRA_WORD;
      perSource.push({
        si, ti,
        source: { handle: s.handle, path: s.path, url: s.url },
        target: { handle: t.handle, path: t.path, url: t.url, title: t.title || '', resourceType: t.resourceType },
        anchor: spot.anchor, sentence: spot.sentence, position: Math.round(spot.position * 1000) / 1000, score,
      });
    });
    const byScore = (x, y) => y.score - x.score || x.si - y.si || x.ti - y.ti;
    found.push(...perSource.sort(byScore).slice(0, Math.max(0, maxPerSource)));
  });
  return found
    .sort((x, y) => y.score - x.score || x.si - y.si || x.ti - y.ti)
    .slice(0, Math.max(0, maxTotal))
    .map(({ si: _s, ti: _t, ...o }, i) => ({ n: i + 1, ...o }));
}
