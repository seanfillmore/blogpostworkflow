// lib/competitor-match.js
//
// Does a text name a competitor from config/competitors.json? Shared by
// lib/social-organic.js (organic post copy) and lib/growth-actions.js (link
// anchor context). Pure, no imports, so either caller can load it freely.

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** The competitor's name when `text` names one (by name or domain stem, 4+ chars, whole words), else null. */
export function competitorIn(text, competitors = []) {
  const t = ` ${norm(text)} `;
  for (const c of competitors) {
    for (const n of [c?.name, String(c?.domain || '').split('.')[0]]) {
      const k = norm(n);
      if (k.length >= 4 && t.includes(` ${k} `)) return c.name;
    }
  }
  return null;
}
