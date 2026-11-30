/**
 * Closed, numbered candidate page lists for the growth loop. The model may only
 * pick a page by number from these lists, so every eligibility rule is applied
 * here, in code, before it sees anything. Pure: no fs, no network; the caller
 * supplies every fact (see `buildCandidates`).
 */

import { findLinkOpportunities } from './growth-link-opportunities.js';

export const MAX_PER_LIST = 12;
const SITE_ORIGIN = 'https://www.realskincare.com';
const URL_FIELDS = ['page', 'url', 'path'];

const HOST_OK = (h) => /(^|\.)realskincare\.com$/i.test(h) || /\.myshopify\.com$/i.test(h);

/** A bare path, a realskincare URL or a myshopify URL -> its resource, else null. */
export function pageFromUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  let path;
  try {
    const u = new URL(url.trim(), SITE_ORIGIN);
    if (!HOST_OK(u.hostname)) return null;
    path = u.pathname;
  } catch { return null; }
  const seg = path.split('/').filter(Boolean);
  let resourceType = null;
  let handle = null;
  if (seg[0] === 'blogs' && seg.length >= 3) { resourceType = 'article'; handle = seg[2]; }
  else if (seg[0] === 'collections' && seg[2] === 'products' && seg[3]) { resourceType = 'product'; handle = seg[3]; }
  else if (seg[0] === 'collections' && seg[1] && seg.length === 2) { resourceType = 'collection'; handle = seg[1]; }
  else if (seg[0] === 'products' && seg[1]) { resourceType = 'product'; handle = seg[1]; }
  else if (seg[0] === 'pages' && seg[1]) { resourceType = 'page'; handle = seg[1]; }
  if (!resourceType) return null;
  const canonical = resourceType === 'article' ? `/blogs/${seg[1]}/${handle}`
    : resourceType === 'product' ? `/products/${handle}`
    : `/${resourceType === 'collection' ? 'collections' : 'pages'}/${handle}`;
  return { handle, path: canonical, resourceType };
}

/**
 * Product and collection paths an article body already links to, canonicalised
 * through pageFromUrl ("/collections/x/products/y" -> "/products/y"). Pure.
 * @returns {Set<string>}
 */
export function linkedPathsFromHtml(html) {
  const out = new Set();
  for (const m of String(html || '').matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    const p = pageFromUrl(m[1]);
    if (p && (p.resourceType === 'product' || p.resourceType === 'collection')) out.add(p.path);
  }
  return out;
}

/**
 * `slugBlog`: a row carrying only a `slug` (quick-wins rows are
 * `{slug, title, position, impressions}` with no page field) is that blog post.
 */
function rowUrls(rows, { slugBlog = false } = {}) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== 'object') continue;
    const before = out.length;
    for (const f of URL_FIELDS) if (typeof r[f] === 'string') out.push(r[f]);
    if (slugBlog && out.length === before && typeof r.slug === 'string' && /^[a-z0-9-]+$/i.test(r.slug)) {
      out.push(`/blogs/news/${r.slug}`);
    }
  }
  return out;
}

/** Every array of row objects at the top level of a summarised report. */
function reportRowUrls(report, opts) {
  if (!report || typeof report !== 'object') return [];
  return Object.values(report).flatMap((v) => (Array.isArray(v) ? rowUrls(v, opts) : []));
}

/** Union, in order, of page URLs across the inputs, deduped by path. */
export function candidateUrls(inputs = {}) {
  const si = inputs.seo_impact || {};
  const all = [
    ...rowUrls(si.top_revenue), ...rowUrls(si.not_converting), ...rowUrls(si.top_growth),
    ...reportRowUrls(inputs.quick_wins, { slugBlog: true }), ...reportRowUrls(inputs.gsc_opportunity),
  ];
  const seen = new Set();
  const out = [];
  for (const u of all) {
    const p = pageFromUrl(u);
    const key = p ? p.path : String(u);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(u);
  }
  return out;
}

/**
 * The edit-gate target for a growth page, the same spelling the queue uses
 * (lib/queue-apply.js growthGateTarget): an article is gated by its handle
 * (the queue then resolves its post), any other resource by
 * `<resourceType>:<handle>` so it cannot collide with a blog post of that name.
 */
export function growthPageGateTarget(resourceType, handle) {
  return resourceType === 'article' ? handle : `${resourceType}:${handle}`;
}

const cand = (n, p) => ({ n, handle: p.handle, path: p.path, url: `${SITE_ORIGIN}${p.path}`, resourceType: p.resourceType,
  ...(p.linked ? { linked: p.linked } : {}) });
const number = (pages) => pages.slice(0, MAX_PER_LIST).map((p, i) => cand(i + 1, p));
const refused = (r) => !r || r.allowed !== true;

export function buildCandidates(inputs, facts) {
  const { open = new Set(), mayEdit, ctrProtected = new Set(), heldClusters = new Set(), clusterOf = () => null,
    hasBuyBox = () => null, hasLocalPost = () => false, liveTargets = new Set(), linkedTargets = () => new Set(),
    linkSourceBody = null, linkTargets: opportunityTargets = null, competitors = [], signals = {}, excludedTargetHandles = [], ladders = [] } = facts || {};
  // Paths a link source already links to; unknown or unreadable -> none.
  const linkedOf = (handle) => {
    try { return [...(linkedTargets(handle) || [])].filter((x) => typeof x === 'string').sort(); } catch { return []; }
  };
  const excluded = [];
  const seen = new Set();
  const seenHandles = new Set();
  const pages = [];
  // One page per HANDLE across resource types: queue slugs and ledger ids are
  // keyed on the handle, so a collection and a post sharing one would collide.
  // First occurrence wins.
  for (const u of candidateUrls(inputs)) {
    const p = pageFromUrl(u);
    if (!p || seen.has(p.path)) continue;
    seen.add(p.path);
    if (seenHandles.has(p.handle)) { excluded.push({ handle: p.handle, action: 'all', reason: 'same handle as another candidate' }); continue; }
    seenHandles.add(p.handle);
    pages.push(p);
  }

  const drop = (p, action, reason) => excluded.push({ handle: p.handle, action, reason });
  const held = (p) => {
    const c = clusterOf(p.handle.replace(/-/g, ' '));
    return c && heldClusters.has(c) ? c : null;
  };
  // Shared gate: an open recommendation or a held cluster ends every action.
  const common = (p, action) => {
    if (open.has(p.handle)) { drop(p, action, 'open recommendation already exists'); return false; }
    const c = held(p);
    if (c) { drop(p, action, `cluster on hold: ${c}`); return false; }
    return true;
  };
  const gate = (p, action, kind) => {
    const r = mayEdit ? mayEdit(growthPageGateTarget(p.resourceType, p.handle), kind) : { allowed: true };
    if (refused(r)) { drop(p, action, `edit gate: ${(r && r.reason) || 'refused'}`); return false; }
    return true;
  };

  const serp = [];
  const buyBox = [];
  const linkSources = [];
  const linkTargets = [];

  for (const p of pages) {
    const isEdit = p.resourceType === 'article' || p.resourceType === 'collection' || p.resourceType === 'product' || p.resourceType === 'page';
    if (isEdit && common(p, 'serp')) {
      if (ctrProtected.has(p.handle)) drop(p, 'serp', 'CTR experiment page');
      else if (gate(p, 'serp', 'serp')) serp.push(p);
    }
    if (p.resourceType === 'article') {
      if (common(p, 'buyBox')) {
        if (hasBuyBox(p.handle) !== false) drop(p, 'buyBox', hasBuyBox(p.handle) === true ? 'already has a buy box' : 'buy box state unknown');
        else if (!hasLocalPost(p.handle)) drop(p, 'buyBox', 'no local post');
        else if (gate(p, 'buyBox', 'enhance')) buyBox.push(p);
      }
      if (common(p, 'link')) {
        if (!hasLocalPost(p.handle)) drop(p, 'link', 'no local post');
        else if (gate(p, 'link', 'enhance')) linkSources.push({ ...p, linked: linkedOf(p.handle) });
      }
    } else if (p.resourceType === 'collection' || p.resourceType === 'product') {
      if (common(p, 'link')) {
        if (!liveTargets.has(p.path)) drop(p, 'link', 'not a live link target');
        else linkTargets.push(p);
      }
    }
  }

  const sources = number(linkSources);
  return {
    serp: number(serp),
    buyBox: number(buyBox),
    link: { sources, targets: number(linkTargets), opportunities: opportunitiesFor(sources) },
    excluded,
  };

  // Real link spots in the sources' bodies (lib/growth-link-opportunities.js),
  // only when the caller supplied bodies and the live target list. A target
  // with an open recommendation or in a held cluster is never linked to.
  function opportunitiesFor(srcs) {
    if (typeof linkSourceBody !== 'function' || !Array.isArray(opportunityTargets)) return [];
    const withBody = srcs.map((c) => {
      let bodyHtml = null;
      try { bodyHtml = linkSourceBody(c.handle); } catch { bodyHtml = null; }
      if (typeof bodyHtml !== 'string' || !bodyHtml) return null;
      // Already-linked paths: the source's own list plus what this body links.
      return { ...c, bodyHtml, linked: [...new Set([...(c.linked || []), ...linkedPathsFromHtml(bodyHtml)])] };
    }).filter(Boolean);
    const targetHeld = (t) => {
      const c = clusterOf(String(t.handle || '').replace(/-/g, ' ')) || (t.title ? clusterOf(t.title) : null);
      return c && heldClusters.has(c);
    };
    const targets = opportunityTargets.filter((t) => t && t.handle && !open.has(t.handle) && !targetHeld(t));
    try {
      return findLinkOpportunities({ sources: withBody, targets, competitors, signals, excludedTargetHandles, ladders });
    } catch { return []; }
  }
}
