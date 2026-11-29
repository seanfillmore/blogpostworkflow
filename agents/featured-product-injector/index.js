#!/usr/bin/env node
/**
 * Featured Product Injector
 *
 * Replaces the mid-article dashed CTA with a review-forward product card.
 * Sources: Shopify (product image/price), Judge.me (review quote + rating),
 *          Clarity snapshots (scroll depth positioning).
 *
 * Usage:
 *   node agents/featured-product-injector/index.js --handle <slug>   # pipeline: update local HTML file
 *   node agents/featured-product-injector/index.js --top <n>         # retroactive: update top-N Shopify posts
 */

import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getContentPath, getMetaPath, classifyPostProduct, ROOT, replacePostMeta, requirePostMeta, getPostMeta } from '../../lib/posts.js';
import { productKeyForProduct, singularize } from '../../lib/product-format.js';
import { sanitizeProductCategoryTerm } from '../../lib/product-category-terms.js';
// The SEO tier, deliberately NOT ad-studio's `hasHealthClaim`. The ad gate
// blocks the whole `toxicity` vocabulary, and "non-toxic" / "free from harmful
// chemicals" is this brand's central content position and appears verbatim in
// real customer reviews — CLAUDE.md names reusing it here as the over-correction.
import { shortProductName } from '../../lib/anchor-destination.js';
import { checkSeoCopyFields } from '../../lib/seo-copy-health-gate.js';
import { mayEditLivePost } from '../../lib/post-edit-gate.js';
import { partitionByEditGate, renderEditGateLines, gateTargetHandle } from '../../lib/edit-gate-filter.js';
import { isDirectRun } from '../../lib/is-direct-run.js';

export { ROOT };
const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Pure helpers (exported for testing) ───────────────────────────────────────

/**
 * Matches a product link and captures its handle.
 *
 * The trailing `(?:[?#][^"]*)?` is load-bearing. Without it the capture excluded
 * `?` and then demanded a literal `"`, so a link carrying a query string matched
 * NOTHING — not the handle, not even a partial. And `?variant=` is how you link
 * one specific variant, which on this catalogue is how you link a SCENT.
 *
 * The tea-tree post links its Tea Tree Bar Soap as
 * `/products/coconut-soap?variant=45828179886250` — correctly — and the injector
 * could not see it, so it featured the DEODORANT on a post about tea tree oil.
 * The most precisely targeted links in the corpus were the invisible ones.
 * Measured 2026-08-29 over 207 posts: 20 product links carry a query, and 2
 * posts gain a product they could not previously see.
 *
 * Returned as a factory, not a shared constant: a `/g` regex carries `lastIndex`
 * between calls, so two callers sharing one instance would skip matches
 * depending on who ran first.
 */
function productLinkRe() {
  return /href="(?:https?:\/\/[^"]*?)?\/products\/([^"/?#]+)(?:[?#][^"]*)?"/g;
}

/**
 * Find the most-linked /products/<handle> in the HTML.
 * Returns the handle string or null if none found.
 * Kept for back-compat — new code uses linkedProductCounts + rankLinkedProducts.
 */
export function findPrimaryProduct(html) {
  const counts = {};
  const re = productLinkRe();
  let m;
  while ((m = re.exec(html)) !== null) {
    const handle = m[1];
    counts[handle] = (counts[handle] || 0) + 1;
  }
  const entries = Object.entries(counts);
  if (entries.length === 0) return null;
  entries.sort((a, b) => b[1] - a[1]);
  return entries[0][0];
}

/**
 * Return all linked product handles with link counts, sorted descending.
 * Each entry: { handle, count }
 */
export function linkedProductCounts(html) {
  const counts = {};
  const re = productLinkRe();
  let m;
  while ((m = re.exec(html)) !== null) counts[m[1]] = (counts[m[1]] || 0) + 1;
  return Object.entries(counts).map(([handle, count]) => ({ handle, count })).sort((a, b) => b.count - a.count);
}

// Tokens are singularized so "lips" matches "lip balm" and "soaps" matches
// "soap". Without it, `petroleum jelly for lips` scored 0 against every product
// and the post got NO buy box at all. See singularize() in lib/product-format.js.
function _tokens(s) {
  return new Set((String(s || '').toLowerCase().match(/[a-z0-9]+/g) || []).map(singularize));
}

// This brand sells its scents as VARIANTS, not products: "Nourishing Tea Tree"
// is a variant of "Moisturizing Coconut Soap", and nothing in that product's
// title, handle, tags or product_type says "tea tree". So an entire scent line
// was invisible to both matchers below, and a post about one of those scents
// scored 0 against the whole catalogue.
//
// "Default Title" is Shopify's placeholder for a product with no real variants;
// it names nothing and must never become a matchable token.
function _variantText(p) {
  return ((p && p.variants) || [])
    .map((v) => (v && v.title) || '')
    .filter((t) => t && t !== 'Default Title')
    .join(' ');
}

// A variant match is worth LESS than a title/tag match, and the weighting is the
// point rather than a detail. Every soap carries a "Pure Unscented" variant, so
// at equal weight an unscented-LOTION post would tie the lotion against three
// soaps and the tie would fall to array order. Scored this way a variant can
// only ever break a tie or rescue a zero — it can never displace a product that
// matched on what it actually IS. Counted only for tokens the primary haystack
// did NOT already match, so a product is never paid twice for one word.
const VARIANT_TOKEN_WEIGHT = 0.5;

function _variantBonus(want, hay, variantHay) {
  let extra = 0;
  for (const t of want) if (!hay.has(t) && variantHay.has(t)) extra++;
  return extra * VARIANT_TOKEN_WEIGHT;
}

/** The hold this agent sets, and the only one it is allowed to lift. */
const BLOCK_OWNER = 'featured-product-injector';

/**
 * Whether this run should set, clear, or leave `meta.publisher_block`.
 *
 * `publisher_block` is written here and READ only by agents/publisher. Nothing in
 * the fleet ever removed one, so a post held for "no relevant product" stayed
 * held forever — even after the reason had stopped being true. That is what kept
 * the tea-tree post failing every morning: the catalogue does carry a tea tree
 * product, the matcher simply could not see a variant title. Fixing the matcher
 * unblocks nothing on its own.
 *
 * Two asymmetries are deliberate. It clears only a block THIS agent set —
 * another agent's hold (an editor's health-claim BLOCKER, say) is not ours to
 * lift, and lifting one would silently publish what that agent refused. And an
 * INCONCLUSIVE skip neither sets nor clears: "no linked product data found in
 * Shopify" is a failed lookup, not evidence that a relevant product does or does
 * not exist.
 *
 * @returns {{action: 'set'|'clear'|'leave', block?: object}}
 */
export function resolvePublisherBlock(existing, result) {
  if (result && result.skipped && result.reason === 'no relevant product') {
    return {
      action: 'set',
      block: {
        flagged_at: new Date().toISOString(),
        flagged_by: BLOCK_OWNER,
        reason: 'no relevant product to feature — off product scope; holding for review',
      },
    };
  }

  // A successful injection proves a relevant product exists. So does finding the
  // buy box already in place — the post demonstrably carries one, so the block's
  // stated reason cannot be true of it.
  const proves = result && (!result.skipped || result.reason === 'already has rsc-featured-product');
  const ours = existing && existing.flagged_by === BLOCK_OWNER;
  if (proves && ours) return { action: 'clear' };

  return { action: 'leave' };
}

/**
 * Rank linked products by relevance to the post's keyword+title, tie-broken by link count.
 * linked: Array<{ handle, count }>
 * products: Array<Shopify product objects> (may have title, handle, tags, product_type)
 * Returns the same entries enriched with { product, relevance }, most relevant first.
 * Note: Shopify REST returns tags as a comma-separated string; split before passing,
 * or pass the raw string — _tokens handles both.
 */
export function rankLinkedProducts(linked, products, { keyword, title, ingredients = null, postProductKey = null }) {
  const want = new Set([..._tokens(keyword), ..._tokens(title)]);
  const byHandle = new Map((products || []).map((p) => [p.handle, p]));
  const scored = (linked || []).map((l) => {
    const p = byHandle.get(l.handle) || {};
    const tagsStr = Array.isArray(p.tags) ? p.tags.join(' ') : (p.tags || '');
    const hay = _tokens(`${p.title || ''} ${p.handle || l.handle} ${tagsStr} ${p.product_type || ''}`);
    let overlap = 0;
    for (const t of want) if (hay.has(t)) overlap++;
    overlap += _variantBonus(want, hay, _tokens(_variantText(p)));
    const categoryMatch = Boolean(
      postProductKey && ingredients && productKeyForProduct(p, ingredients) === postProductKey,
    );
    return { ...l, product: p, relevance: overlap, categoryMatch };
  });
  scored.sort((a, b) => (Number(b.categoryMatch) - Number(a.categoryMatch))
    || (b.relevance - a.relevance) || (b.count - a.count));
  return scored;
}

/**
 * Does any product the writer linked belong to the post's own category?
 *
 * A soap post that links only the body lotion is not miscited — "follow with a
 * moisturizer" is correct aftercare. But the FEATURED CARD is the buy box, and
 * putting lotion in it on a soap post sells the wrong thing while leaving the
 * post with no path to its own product. When nothing linked matches the
 * category, the caller falls back to the catalogue instead of promoting a
 * cross-sell into the buy box.
 */
export function linkedCoversCategory(ranked, { postProductKey }) {
  if (!postProductKey) return true;   // no category opinion → any linked product is fine
  return (ranked || []).some((r) => r.categoryMatch);
}

// Tokens that carry NO discriminating signal for matching a post to a product.
// Two groups: (1) generic English/marketing filler, and (2) brand-ubiquitous
// terms — every RSC product is "coconut oil"/"natural"/"organic", so those words
// match everything and must be ignored, leaving only the CATEGORY tokens
// (deodorant, toothpaste, lotion, soap, lip balm…) to discriminate.
const RELEVANCE_STOPWORDS = new Set([
  // generic / marketing
  'best', 'top', 'good', 'great', 'the', 'a', 'an', 'and', 'or', 'for', 'to', 'of', 'with', 'in', 'on',
  'is', 'are', 'how', 'what', 'why', 'vs', 'your', 'you', 'my', 'our', 'that', 'this', 'use', 'using',
  'guide', 'review', 'reviews', 'benefits', 'formula', 'all', 'new', '2024', '2025', '2026',
  'oz', '1oz', '2oz', '3oz', '4oz', 'ounce', 'ounces',
  // brand-ubiquitous (present across the whole catalog → non-discriminating)
  'real', 'skin', 'skincare', 'care', 'natural', 'organic', 'clean', 'coconut', 'oil', 'pure', 'based',
]);

function _contentTokens(s) {
  const out = new Set();
  for (const t of _tokens(s)) if (!RELEVANCE_STOPWORDS.has(t)) out.add(t);
  return out;
}

/**
 * Rank the WHOLE catalog by relevance to the post's keyword+title. Scores only on
 * DISCRIMINATING tokens (stopwords + brand-ubiquitous terms removed) so a post
 * matches on its product CATEGORY, not on filler like "best"/"coconut oil" that
 * every product shares. Used to choose a buy-box product when the writer linked
 * none, so an off-scope-leaning article still carries a relevant product instead
 * of dead-ending at the publisher gate.
 * Returns [{ product, relevance }], most relevant first (relevance-0 retained).
 */
export function rankProductsByRelevance(products, { keyword, title, ingredients = null, postProductKey = null }) {
  const want = _contentTokens(`${keyword || ''} ${title || ''}`);
  const scored = (products || []).map((p) => {
    const tagsStr = Array.isArray(p.tags) ? p.tags.join(' ') : (p.tags || '');
    const hay = _contentTokens(`${p.title || ''} ${p.handle || ''} ${tagsStr} ${p.product_type || ''}`);
    let overlap = 0;
    for (const t of want) if (hay.has(t)) overlap++;
    overlap += _variantBonus(want, hay, _contentTokens(_variantText(p)));

    // CATEGORY/FORMAT match. Token overlap alone cannot tell a bar from a pump
    // or a 4oz jar from a 32oz refill: on "coconut soap benefits" the bar, the
    // foaming pump and a 32oz refill all scored 1 and the tie was broken by
    // ARRAY ORDER, handing a benefits post a refill. When the post resolves to a
    // product key and this product IS that key, say so. A product absent from
    // config/ingredients.json (a refill) gets no bonus and so can never win the tie.
    const categoryMatch = Boolean(
      postProductKey && ingredients && productKeyForProduct(p, ingredients) === postProductKey,
    );
    return { product: p, relevance: overlap, categoryMatch };
  });
  // Category match outranks token overlap — it is a statement about what the
  // product IS, where overlap is a statement about which words happen to appear.
  scored.sort((a, b) => (Number(b.categoryMatch) - Number(a.categoryMatch)) || (b.relevance - a.relevance));
  return scored;
}

/**
 * Pick the single best buy-box product for a post that linked none. Returns the
 * product object, or null when nothing is genuinely relevant (relevance 0) —
 * the caller then HOLDS the post for review rather than forcing a random product.
 */
export function pickRelevantProduct(products, { keyword, title, ingredients = null, postProductKey = null }) {
  const best = rankProductsByRelevance(products, { keyword, title, ingredients, postProductKey })[0];
  if (!best || !best.product || !best.product.title) return null;
  // A category match is sufficient on its own: `petroleum jelly for lips` shares
  // no discriminating token with "Natural Coconut Oil Lip Balm" yet is plainly a
  // lip-balm post. Without this it scored 0 and the post got no buy box.
  return (best.categoryMatch || best.relevance > 0) ? best.product : null;
}

/**
 * Build conversion-oriented CTA copy for the featured product card.
 * Returns { headline, buttonText }.
 *
 * THE KEYWORD IS SANITIZED FOR PRODUCT-CATEGORY ACCURACY, and this is the one place in
 * the fleet where the misnomer was actually reaching live pages. The headline reads
 * `Our pick for <target_keyword>: <product>` — a sentence whose subject is
 * unambiguously OUR product — so a post targeting "travel size antiperspirant" produced
 * `Our pick for travel size antiperspirant: Best Coconut Oil Deodorant`, inside the buy
 * box, calling a cosmetic by an OTC-drug category name. Two live articles carried
 * exactly that on 2026-08-24 (`travel-size-antiperspirant-…`,
 * `aluminum-free-antiperspirant-…-2`), and because this line is GENERATED, any hand fix
 * would have been undone by the next injector run.
 *
 * It SANITIZES rather than refusing. Those keywords are real queries the pages rank for,
 * and refusing here would drop the buy box off a page that has traffic — by the Prime
 * Directive a worse outcome than the inaccuracy. See `lib/product-category-terms.js`.
 */
export function buildCtaCopy({ product, keyword }) {
  const name = (product && product.title) || 'this pick';
  const kw = sanitizeProductCategoryTerm(keyword || 'what you need');

  // The buy box is a REGULATED SURFACE: this copy renders in live article
  // body_html directly above an Add-to-Cart button, which is marketing material
  // and therefore evidence of intended use. `sanitizeProductCategoryTerm` above
  // already handles the "call it a deodorant, never an antiperspirant" rule
  // (Arm B); this handles health claims, which that arm does not see.
  //
  // The keyword is the live hazard: the headline interpolates `target_keyword`
  // verbatim, so a post targeting "body lotion for eczema" would ship a disease
  // name above the buy button. Measured live 2026-08-31, exactly one page had
  // that shape and it was an unpublished draft — so this is preventative.
  //
  // DEGRADE, NEVER REFUSE. Dropping the buy box off a page that earns traffic is
  // a worse outcome than the inaccuracy (Prime Directive), and it is the same
  // call Arm B makes on this very line. So: try the keyword-free form, then give
  // up the headline entirely. The product link, price and button always ship.
  const clean = (s) => checkSeoCopyFields({ 'cta headline': s }).ok;

  let headline = `Our pick for ${kw}: ${name}`;
  if (!clean(headline)) {
    // Keyword-free fallback — still names and links the product.
    headline = `Our pick: ${name}`;
    // Only reachable when the PRODUCT TITLE is itself the claim. The catalogue
    // really has one ("Natural Wound Care ... Heal every cut and scrape"), and
    // no rewriting of ours can fix a product's own name.
    if (!clean(headline)) headline = null;
  }

  // The button repeats the title, so it fails exactly when the headline's
  // keyword-free form does. 'Add to Cart' is buildFeaturedProductHtml's own
  // default, so this is the no-copy path rather than a new string.
  // The product's short name, never a blind character cut: .slice(0, 60) left
  // "…Fluoride Fr →" on 25 live buy boxes (2026-10-22).
  const shopLabel = `Shop ${shortProductName(name)}`;
  const buttonText = checkSeoCopyFields({ 'cta button': shopLabel }).ok ? shopLabel : 'Add to Cart';

  return { headline, buttonText };
}

/**
 * Render a decimal rating as filled/empty star characters.
 * Uses Math.round — 4.8 → 5 stars, 4.2 → 4 stars.
 */
export function renderStars(rating) {
  const filled = Math.round(rating);
  const clamped = Math.max(0, Math.min(5, filled));
  return '★'.repeat(clamped) + '☆'.repeat(5 - clamped);
}

/**
 * Remove the writer's mid-article dashed <section> CTA.
 * Pattern: <section ...border:1px dashed...>...</section>
 */
export function removeMidArticleCta(html) {
  return html.replace(/<section[^>]*border:1px dashed[^>]*>[\s\S]*?<\/section>/gi, '');
}

/**
 * Find the index to insert after, targeting the </p> whose cumulative word
 * count first meets or exceeds targetWords. Falls back to end of content.
 */
export function findInsertionPoint(html, targetWords) {
  let pos = 0;
  let cumulative = 0;
  while (pos < html.length) {
    const next = html.indexOf('</p>', pos);
    if (next === -1) break;
    const chunk = html.slice(pos, next + 4);
    const words = chunk.replace(/<[^>]+>/g, ' ').trim().split(/\s+/).filter(Boolean).length;
    cumulative += words;
    pos = next + 4;
    if (cumulative >= targetWords) return pos;
  }
  // Fallback: before </article> or at end
  const articleEnd = html.lastIndexOf('</article>');
  return articleEnd > 0 ? articleEnd : html.length;
}

/**
 * Build the rsc-featured-product HTML block.
 * All fields are optional except title and handle — missing fields are omitted gracefully.
 * ctaHeadline — conversion-oriented benefit headline above the card (from buildCtaCopy)
 * ctaButtonText — CTA button label (from buildCtaCopy); defaults to "Add to Cart"
 */
export function buildFeaturedProductHtml({ title, handle, imageUrl, price, quote, verified, stars, reviewCount, ctaHeadline, ctaButtonText }) {
  const imgHtml = imageUrl
    ? `<div style="flex-shrink:0;align-self:stretch;padding:5px;display:flex;align-items:center"><img src="${escHtml(imageUrl)}" style="width:130px;height:100%;object-fit:contain;border-radius:10px;display:block" alt="${escHtml(title)}"></div>`
    : '';

  const quoteHtml = quote
    ? `<div style="font-size:13px;color:#374151;font-family:sans-serif;font-style:italic;line-height:1.5;margin-bottom:10px;padding-left:10px;border-left:3px solid #AEDEAC">&ldquo;${escHtml(quote)}&rdquo;</div>`
    : '';

  const reviewLineHtml = (stars && reviewCount != null)
    ? `<div style="font-size:11px;color:#6b7280;font-family:sans-serif;margin-bottom:12px">&#8212; Verified Buyer &nbsp;&middot;&nbsp; <span style="color:#f59e0b">${stars}</span> &nbsp;&middot;&nbsp; ${reviewCount} reviews</div>`
    : '';

  const priceHtml = price != null
    ? `<span style="font-size:18px;font-weight:800;color:#111">$${escHtml(String(price))}</span>`
    : '';

  const headlineHtml = ctaHeadline
    ? `<div style="font-size:11px;color:#4b5563;font-family:sans-serif;font-style:italic;margin-bottom:6px">${escHtml(ctaHeadline)}</div>`
    : '';

  const buttonLabel = ctaButtonText || 'Add to Cart';

  return (
    '<style>.rsc-featured-product{max-width:80%}@media(max-width:768px){.rsc-featured-product{max-width:100%}}</style>' +
    '<div class="rsc-featured-product" style="border:2px solid #e5e7eb;border-radius:14px;overflow:hidden;margin:28px 0;background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.06)">' +
    '<div style="display:flex;gap:0">' +
    imgHtml +
    '<div style="padding:16px 18px;flex:1">' +
    '<div style="font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#6b7280;font-family:sans-serif;margin-bottom:4px">Featured Pick</div>' +
    `<div style="font-size:15px;font-weight:800;color:#111;font-family:sans-serif;margin-bottom:6px;line-height:1.3">${escHtml(title)}</div>` +
    headlineHtml +
    quoteHtml +
    reviewLineHtml +
    '<div style="display:flex;align-items:center;gap:10px;font-family:sans-serif">' +
    priceHtml +
    `<a href="https://www.realskincare.com/products/${handle}" style="background:#1e1b4b;color:#fff;padding:8px 18px;border-radius:8px;text-decoration:none;font-size:13px;font-weight:700">${escHtml(buttonLabel)} &#x2192;</a>` +
    '</div>' +
    '</div>' +
    '</div>' +
    '</div>'
  );
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function loadEnv() {
  try {
    const lines = readFileSync(join(ROOT, '.env'), 'utf8').split('\n');
    const env = {};
    for (const line of lines) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const idx = t.indexOf('=');
      if (idx === -1) continue;
      env[t.slice(0, idx).trim()] = t.slice(idx + 1).trim();
    }
    return env;
  } catch { return {}; }
}

function extractArticleContent(html) {
  const start = html.indexOf('<article');
  const end = html.lastIndexOf('</article>');
  if (start !== -1 && end > start) {
    return html.slice(html.indexOf('>', start) + 1, end);
  }
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<meta[^>]*\/?>/gi, '')
    .replace(/<title[^>]*>[\s\S]*?<\/title>/gi, '');
}

export function loadAvgScrollDepth() {
  const dir = join(ROOT, 'data', 'snapshots', 'clarity');
  if (!existsSync(dir)) return 40;
  const files = readdirSync(dir)
    .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort()
    .slice(-60);
  const depths = files
    .map(f => { try { return JSON.parse(readFileSync(join(dir, f), 'utf8'))?.scrollDepth; } catch { return null; } })
    .filter(d => typeof d === 'number');
  return depths.length > 0 ? depths.reduce((a, b) => a + b, 0) / depths.length : 40;
}

function stripText(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function wordCount(text) {
  return text.split(/\s+/).filter(Boolean).length;
}

// ── per-article injection ─────────────────────────────────────────────────────

/**
 * @param {string} rawHtml
 * @param {number} avgScrollDepth
 * @param {string|null} judgemeToken
 * @param {string|null} judgemeShopDomain
 * @param {{ target_keyword?: string, title?: string }} [postMeta] — from meta.json; used for relevance ranking
 * @param {{ getProducts?: Function }} [opts] — product lookup; defaults to lib/shopify.js
 *        (imported lazily, so a caller that injects its own never loads it)
 */
export async function injectIntoHtml(rawHtml, avgScrollDepth, judgemeToken, judgemeShopDomain, postMeta = {}, opts = {}) {
  const html = extractArticleContent(rawHtml);

  // Idempotency check — must be first
  if (html.includes('rsc-featured-product')) {
    return { html: rawHtml, skipped: true, reason: 'already has rsc-featured-product' };
  }

  const keyword = postMeta.target_keyword || '';
  const postTitle = postMeta.title || '';
  const getProducts = opts.getProducts || (await import('../../lib/shopify.js')).getProducts;

  // Find all linked products (handle + link count), sorted by count descending
  const linked = linkedProductCounts(html);

  let product = null;
  let productHandle = null;
  let fallbackInjected = false;

  if (linked.length === 0) {
    // The writer linked no product. Rather than dead-ending the post at the
    // publisher gate (the old "no /products/ links found" block → Kill/re-scope),
    // pick the most relevant product from the catalog and embed a buy box for it.
    // Only HOLD the post for review if nothing in the catalog is relevant.
    const all = await getProducts().catch(() => []);
    // Give the picker the post's product CATEGORY, not just its words — see
    // rankProductsByRelevance. Without it a "coconut soap benefits" post could
    // be handed a 32oz refill on an array-order tie.
    let ingredientsCfg = null;
    try {
      ingredientsCfg = JSON.parse(readFileSync(join(ROOT, 'config', 'ingredients.json'), 'utf8'));
    } catch { /* no config → fall back to pure token relevance */ }
    // postMeta.slug, not a bare `slug` — injectIntoHtml receives postMeta and has
    // no slug binding of its own.
    const postProductKey = classifyPostProduct(keyword, postMeta.slug || '');
    product = pickRelevantProduct(all, {
      keyword, title: postTitle, ingredients: ingredientsCfg, postProductKey,
    });
    if (!product) {
      return { html: rawHtml, skipped: true, reason: 'no relevant product' };
    }
    productHandle = product.handle;
    fallbackInjected = true;
  } else {
    // Fetch Shopify product data for each linked handle (≤ ~3 usually)
    const fetchedProducts = (
      await Promise.all(
        linked.map(({ handle }) =>
          getProducts({ handle }).then((res) => res?.[0] ?? null).catch(() => null)
        )
      )
    ).filter(Boolean);

    // Rank by category first, then relevance to keyword + title, then link count
    let ingredientsCfg = null;
    try {
      ingredientsCfg = JSON.parse(readFileSync(join(ROOT, 'config', 'ingredients.json'), 'utf8'));
    } catch { /* no config → pure token relevance, as before */ }
    const postProductKey = classifyPostProduct(keyword, postMeta.slug || '');
    const ranked = rankLinkedProducts(linked, fetchedProducts, {
      keyword, title: postTitle, ingredients: ingredientsCfg, postProductKey,
    });

    // Pick the top-ranked product; fall back through the list if fetch failed
    for (const entry of ranked) {
      if (entry.product && entry.product.title) {
        product = entry.product;
        productHandle = entry.handle;
        break;
      }
    }

    // Every linked handle is DEAD — the writer linked products, but not one of
    // them resolves in Shopify any more (renamed, deleted, or a handle that was
    // never right). That is functionally "the writer linked nothing", and the
    // catalogue fallback above exists for exactly that, so use it rather than
    // dead-ending. Dead-ending here left a live post with no buy box AND no
    // publisher block, because "no linked product data found in Shopify" is an
    // inconclusive skip: silent, and invisible in the digest.
    //
    // Real case: the tea-tree post's mirror linked organic-lip-balm,
    // organic-body-lotion, organic-body-cream and natural-deodorant — all four
    // 404 in Shopify — so it lost its buy box on a page earning 5,744
    // impressions/90d. A page with traffic and no buy path is a bug to fix.
    if (!product) {
      const all = await getProducts().catch(() => []);
      const rescued = pickRelevantProduct(all, {
        keyword, title: postTitle, ingredients: ingredientsCfg, postProductKey,
      });
      if (rescued && rescued.handle) {
        product = rescued;
        productHandle = rescued.handle;
        fallbackInjected = true;
      } else {
        // Genuinely nothing relevant in the catalogue — the same verdict the
        // no-links branch reaches, and it must report the SAME reason so the
        // publisher block is set rather than left to an inconclusive skip.
        return { html: rawHtml, skipped: true, reason: 'no relevant product' };
      }
    }

    // Nothing the writer linked belongs to this post's category — a soap post
    // linking only the lotion it recommends as aftercare. Take the buy box from
    // the catalogue rather than promoting a cross-sell into it.
    if (!linkedCoversCategory(ranked, { postProductKey })) {
      const all = await getProducts().catch(() => []);
      const better = pickRelevantProduct(all, {
        keyword, title: postTitle, ingredients: ingredientsCfg, postProductKey,
      });
      if (better && better.handle) {
        product = better;
        productHandle = better.handle;
      }
    }

    if (!product) {
      return { html: rawHtml, skipped: true, reason: 'no linked product data found in Shopify' };
    }
  }

  const imageUrl = product.images?.[0]?.src ?? null;
  const price = product.variants?.[0]?.price ?? null;

  // Fetch Judge.me data (both calls in parallel)
  const { fetchTopReview, fetchProductStats } = await import('../../lib/judgeme.js');
  // The quote is a verbatim customer sentence going into live marketing copy
  // above an Add-to-Cart button, and the SAME top review is reused on every page
  // featuring this product (measured 2026-08-31: one quote on 40 live pages), so
  // one bad review would publish across all of them unattended. Screening here
  // makes fetchTopReview fall through to the next 5-star review at no extra API
  // cost; if none is clean it returns null and the card renders with no quote.
  const [reviewData, statsData] = await Promise.all([
    judgemeToken ? fetchTopReview(productHandle, judgemeShopDomain, judgemeToken, {
      isQuotable: (quote) => checkSeoCopyFields({ 'review quote': quote }).ok,
    }).catch(() => null) : Promise.resolve(null),
    judgemeToken ? fetchProductStats(productHandle, judgemeShopDomain, judgemeToken).catch(() => null) : Promise.resolve(null),
  ]);

  const stars = statsData ? renderStars(statsData.rating) : null;
  const reviewCount = statsData?.reviewCount ?? null;

  // Build CTA copy from relevance context
  const ctaCopy = buildCtaCopy({ product, keyword: keyword || null });

  // Build featured product block
  const block = buildFeaturedProductHtml({
    title: product.title,
    handle: productHandle,
    imageUrl,
    price,
    quote: reviewData?.quote ?? null,
    verified: reviewData?.verified ?? false,
    stars,
    reviewCount,
    ctaHeadline: ctaCopy.headline,
    ctaButtonText: ctaCopy.buttonText,
  });

  // Remove mid-article dashed CTA, then insert block at scroll-depth position
  let processed = removeMidArticleCta(rawHtml);
  const articleStart = processed.indexOf('<article');
  const contentStart = articleStart !== -1 ? processed.indexOf('>', articleStart) + 1 : 0;
  const innerHtml = articleStart !== -1 ? processed.slice(contentStart, processed.lastIndexOf('</article>')) : processed;
  const plainText = stripText(innerHtml);
  const total = wordCount(plainText);
  const targetWords = Math.floor(avgScrollDepth / 100 * total * 0.9);
  const insertIdx = findInsertionPoint(innerHtml, targetWords);
  const absoluteIdx = contentStart + insertIdx;

  const result = processed.slice(0, absoluteIdx) + block + processed.slice(absoluteIdx);

  return { html: result, skipped: false, productHandle, productTitle: product.title, fallbackInjected };
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const env = loadEnv();
  const judgemeToken = process.env.JUDGEME_API_TOKEN || env.JUDGEME_API_TOKEN || null;
  const judgemeShopDomain = process.env.SHOPIFY_STORE || env.SHOPIFY_STORE || null;

  if (!judgemeToken || !judgemeShopDomain) {
    throw new Error('Missing JUDGEME_API_TOKEN or SHOPIFY_STORE in .env');
  }

  const args = process.argv.slice(2);
  const handleIdx = args.indexOf('--handle');
  const topIdx = args.indexOf('--top');
  const handle = handleIdx !== -1 ? args[handleIdx + 1] : null;
  const topN = topIdx !== -1 ? parseInt(args[topIdx + 1], 10) : null;

  if (!handle && (!topN || !Number.isInteger(topN) || topN < 1)) {
    console.error('Usage: node index.js --handle <slug>  OR  --top <n>');
    process.exit(1);
  }

  const avgScrollDepth = loadAvgScrollDepth();
  console.log(`Featured Product Injector\n`);
  console.log(`  Avg scroll depth: ${avgScrollDepth.toFixed(1)}% (target insertion: ${(avgScrollDepth * 0.9).toFixed(1)}%)`);

  const { notify } = await import('../../lib/notify.js');

  // ── Pipeline mode: update local HTML file ──────────────────────────────────
  if (handle) {
    console.log(`  Mode: pipeline\n  Handle: ${handle}`);
    const filePath = getContentPath(handle);
    if (!existsSync(filePath)) {
      throw new Error(`No HTML file found at ${filePath}. Run the blog post writer first.`);
    }
    const rawHtml = readFileSync(filePath, 'utf8');
    // Load meta for relevance ranking (target_keyword + title)
    const metaPath = getMetaPath(handle);
    let pipelineMeta = {};
    if (existsSync(metaPath)) {
      try { pipelineMeta = requirePostMeta(metaPath); } catch { /* ignore */ }
    }
    const result = await injectIntoHtml(rawHtml, avgScrollDepth, judgemeToken, judgemeShopDomain, pipelineMeta);

    if (result.skipped) {
      console.log(`  Skipped: ${result.reason}`);
    } else {
      writeFileSync(filePath, result.html);
      const how = result.fallbackInjected ? ' (auto-selected — writer linked none)' : '';
      console.log(`  Injected featured product: "${result.productTitle}"${how} → ${filePath}`);
    }

    // Auto-remediation: when the writer linked no product we now pick the most
    // relevant one and embed a buy box (above), so a near-on-scope article still
    // ships with a commercial CTA instead of dead-ending. We only block — and
    // only to HOLD for review, never to auto-kill — when nothing in the catalog
    // is relevant at all (genuinely off scope, e.g. headphones). The strategist's
    // product-scope filter remains the primary guard; this is the last-mile catch.
    {
      const metaPath = getMetaPath(handle);
      if (existsSync(metaPath)) {
        try {
          const meta = requirePostMeta(metaPath);
          const decision = resolvePublisherBlock(meta.publisher_block, result);
          if (decision.action === 'set') {
            meta.publisher_block = decision.block;
            replacePostMeta(metaPath, meta);
            console.log('  ⚠ publisher_block set — no relevant product (held for review)');
          } else if (decision.action === 'clear') {
            delete meta.publisher_block;
            replacePostMeta(metaPath, meta);
            console.log('  ✓ publisher_block cleared — this post now has a relevant product');
          }
        } catch (e) {
          console.log(`  ⚠ Could not update publisher_block: ${e.message}`);
        }
      }
    }

    await notify({
      subject: `Featured Product Injector: ${handle}`,
      body: result.skipped
        ? `Skipped — ${result.reason}`
        : `Injected "${result.productTitle}"${result.fallbackInjected ? ' (auto-selected)' : ''} into ${handle}`,
      // "no relevant product" is a SCOPE decision the agent is supposed to make
      // — an off-catalogue post (tea tree oil, stretch marks) genuinely has no
      // product to feature, and the publisher block it sets is the real signal.
      // Reporting the decision itself as a failure put the same two posts in the
      // Failures block every morning.
      status: result.skipped && result.reason === 'no relevant product' ? 'info' : 'success',
    }).catch(() => {});
    return;
  }

  // ── Retroactive mode: update top-N Shopify posts ───────────────────────────
  console.log(`  Mode: retroactive (top ${topN})`);

  // Find top-N blog posts from GSC snapshot
  const gscDir = join(ROOT, 'data', 'snapshots', 'gsc');
  const gscFiles = readdirSync(gscDir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  if (gscFiles.length === 0) throw new Error('No GSC snapshots found in data/snapshots/gsc/');
  const gscSnap = JSON.parse(readFileSync(join(gscDir, gscFiles.at(-1)), 'utf8'));
  const rankedPages = (gscSnap.topPages || gscSnap.pages || [])
    .filter(p => (p.page || p.url || '').includes('/blogs/news/'))
    .sort((a, b) => (b.clicks || 0) - (a.clicks || 0));
  // Live-article edit gate BEFORE the top-N cap: injecting a buy box into a live
  // article is an `enhance` edit (lib/post-edit-gate.js), refused only on a
  // frozen page. A frozen page must not take one of the N slots.
  const { kept: gatePages, held: editGateHeld } = partitionByEditGate(rankedPages, {
    kind: 'enhance', mayEdit: mayEditLivePost, targetOf: (p) => gateTargetHandle(p.page || p.url),
  });
  const editGateLines = renderEditGateLines(editGateHeld);
  for (const line of editGateLines) console.log(`  ${line}`);
  const blogPages = gatePages.slice(0, topN);

  if (blogPages.length === 0) throw new Error('No blog pages found in GSC snapshot');
  console.log(`  Top ${blogPages.length} pages: ${blogPages.map(p => (p.page || p.url).split('/').at(-1)).join(', ')}`);

  // Fetch all articles from Shopify once
  const { getBlogs, getArticles, updateArticle } = await import('../../lib/shopify.js');
  const blogs = await getBlogs();
  const newsBlog = blogs.find(b => b.handle === 'news');
  if (!newsBlog) throw new Error('Blog "news" not found');
  const articles = await getArticles(newsBlog.id, { limit: 250 });
  const articleMap = new Map(articles.map(a => [a.handle, a]));

  const results = [];
  for (const page of blogPages) {
    const pageHandle = (page.page || page.url).split('/').at(-1);
    const article = articleMap.get(pageHandle);
    if (!article) {
      console.log(`  ⚠  Article not found in Shopify: ${pageHandle}`);
      results.push({ handle: pageHandle, status: 'not_found' });
      continue;
    }

    console.log(`  Processing: ${pageHandle}`);
    // Load local meta for relevance ranking if available; fall back to article title as keyword proxy
    let retroMeta = {};
    if (existsSync(getMetaPath(pageHandle))) {
      // Merged view — a raw read hid target_keyword's server-side siblings.
      try { retroMeta = getPostMeta(pageHandle) || {}; } catch { /* ignore */ }
    }
    if (!retroMeta.target_keyword) retroMeta.target_keyword = (article.title || pageHandle).toLowerCase();
    if (!retroMeta.title) retroMeta.title = article.title || pageHandle;
    const result = await injectIntoHtml(article.body_html || '', avgScrollDepth, judgemeToken, judgemeShopDomain, retroMeta);

    if (result.skipped) {
      console.log(`    Skipped: ${result.reason}`);
      results.push({ handle: pageHandle, status: 'skipped', reason: result.reason });
      continue;
    }

    await updateArticle(newsBlog.id, article.id, { body_html: result.html });
    console.log(`    Injected: "${result.productTitle}"`);
    results.push({ handle: pageHandle, status: 'injected', product: result.productTitle });
  }

  // Save report
  const reportsDir = join(ROOT, 'data', 'reports', 'featured-product');
  mkdirSync(reportsDir, { recursive: true });
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const reportLines = [
    `# Featured Product Injector Report — ${today}`,
    '',
    `Mode: retroactive (top ${topN})`,
    `Avg scroll depth: ${avgScrollDepth.toFixed(1)}%`,
    '',
    '## Results',
    ...results.map(r => `- **${r.handle}**: ${r.status}${r.product ? ` — "${r.product}"` : ''}${r.reason ? ` — ${r.reason}` : ''}`),
    ...(editGateLines.length ? ['', ...editGateLines] : []),
  ];
  writeFileSync(join(reportsDir, `${today}.md`), reportLines.join('\n'));
  console.log(`\n  Report saved to data/reports/featured-product/${today}.md`);

  const injected = results.filter(r => r.status === 'injected').length;
  await notify({
    subject: `Featured Product Injector: ${injected}/${results.length} posts updated`,
    body: reportLines.join('\n'),
    status: 'success',
  }).catch(() => {});
}

if (isDirectRun(import.meta.url)) {
  main().catch(async err => {
    console.error('Error:', err.message);
    const { notify } = await import('../../lib/notify.js');
    await notify({ subject: 'Featured Product Injector failed', body: err.message, status: 'error' }).catch(() => {});
    process.exit(1);
  });
}
