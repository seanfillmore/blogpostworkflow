// lib/other-brand-guard.js
//
// Keeps other companies' names out of Real Skin Care's own SERP copy.
//
// Why it exists: on 2026-10-25 agents/product-optimizer's page-meta rewrite
// took the FAQ page's top Search Console queries ("how long does reale actives
// take to ship", "reale actives shipping time" ...), wrote the title "Reale
// Actives Shipping Time & Customer FAQs", and queue-autoapply published it.
// Reale Actives is a different company. Google began serving our FAQ as their
// support page and their customers started emailing support@realskincare.com
// to cancel orders. A query that names another brand is somebody looking for
// that company; writing to it sends us their customers, never ours.
//
// Three parts, all pure:
//   withoutOtherBrandQueries  drop such queries before they reach a prompt
//   OTHER_BRAND_RULE          tell the writer
//   otherBrandCheck           extraChecks entry for lib/seo-copy-gate-loop.js:
//                             a generated field naming another brand is a
//                             violation (one retry, then the page is skipped)
//
// The list is config/other-brands.json. Patterns are whole-word and
// case-insensitive, so "reale" never matches "real".

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CONFIG_PATH = fileURLToPath(new URL('../config/other-brands.json', import.meta.url));

export function loadOtherBrands(path = CONFIG_PATH) {
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(cfg.brands)) throw new Error('other-brands.json: "brands" must be an array');
  return cfg.brands;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Compile brand patterns once. Apostrophes match straight or curly. */
export function compileBrands(brands = loadOtherBrands()) {
  return brands.map((b) => ({
    name: b.name,
    res: (b.patterns || [b.name]).map((p) => new RegExp(`(^|[^a-z0-9])${escapeRe(p.toLowerCase()).replace(/'/g, "['\u2019]")}(?=$|[^a-z0-9])`, 'i')),
  }));
}

let cached = null;
function defaultCompiled() {
  if (!cached) cached = compileBrands();
  return cached;
}

/** The other brands a piece of text names (by display name), in list order. */
export function otherBrandsIn(text, compiled = defaultCompiled()) {
  const plain = String(text ?? '').replace(/<[^>]+>/g, ' ').toLowerCase();
  return compiled.filter((b) => b.res.some((re) => re.test(plain))).map((b) => b.name);
}

/** Drop queries that name another brand. Accepts strings or { keyword } rows. */
export function withoutOtherBrandQueries(queries, compiled = defaultCompiled()) {
  return (queries || []).filter((q) => otherBrandsIn(typeof q === 'string' ? q : q?.keyword, compiled).length === 0);
}

export const OTHER_BRAND_RULE = 'OTHER BRANDS: never put another company\'s name in the title, description or summary, even when searchers type it. '
  + 'A search that names another brand (for example "Reale Actives", a different company whose name looks like ours) is someone looking for that company, not for Real Skin Care.';

/** An extraChecks entry for gateGeneratedCopy. */
export function otherBrandCheck(compiled = defaultCompiled()) {
  return {
    name: 'other-brand',
    check: (fields) => Object.entries(fields || {}).flatMap(([field, value]) => otherBrandsIn(value, compiled).map((name) => ({
      field, category: 'other-brand', why: `names another company (${name})`, match: name,
    }))),
    constraint: (hits) => (hits?.length
      ? `OTHER BRANDS — the previous attempt named ${[...new Set(hits.map((h) => `"${h.match}"`))].join(', ')}, a different company. Remove it; write only about Real Skin Care.`
      : ''),
  };
}
