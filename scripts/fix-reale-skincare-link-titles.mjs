#!/usr/bin/env node
/**
 * Replace the misspelled link title `title="Reale Skincare"` with
 * `title="Real Skin Care"` in live article bodies and their local mirrors.
 *
 * Why: 39 live articles (42 links, all to /collections/all-products) carried
 * our own name misspelled as "Reale Skincare", left over from the legacy blog
 * import. Reale Actives is a different company that Google confused us with
 * (see lib/other-brand-guard.js and agents/support-inbox). Operator-approved
 * 2026-12-18.
 *
 * Exact string replacement only: the article body is otherwise byte-identical,
 * which is checked before every write. Edit kind `repair` (lib/post-edit-gate.js
 * allows it on every page, frozen and locked ones included). Every body is
 * backed up first; the read-back must contain no "Reale Skincare".
 *
 * RUN ON THE SERVER: the mirrors (data/posts/<slug>/content.html and
 * content-refreshed.html) live there, and a stale mirror would be pushed back
 * by the daily link-repair republish.
 *
 *   node scripts/fix-reale-skincare-link-titles.mjs                 dry run
 *   node scripts/fix-reale-skincare-link-titles.mjs --apply --limit 1
 *   node scripts/fix-reale-skincare-link-titles.mjs --apply
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBlogs, getArticles, getArticle, updateArticle } from '../lib/shopify.js';
import { mayEditLivePost } from '../lib/post-edit-gate.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BEFORE = 'title="Reale Skincare"';
const AFTER = 'title="Real Skin Care"';
const apply = process.argv.includes('--apply');
const li = process.argv.indexOf('--limit');
const limit = li > -1 ? Number(process.argv[li + 1]) : Infinity;
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupDir = join(ROOT, 'data', 'backups', 'reale-skincare-link-titles', stamp);

function fixBody(html) {
  const n = html.split(BEFORE).length - 1;
  const out = html.split(BEFORE).join(AFTER);
  // Only the attribute may change: undo it and the body must be identical.
  if (out.split(AFTER).join(BEFORE) !== html.split(AFTER).join(BEFORE)) throw new Error('unexpected diff');
  return { out, n };
}

const targets = [];
for (const b of await getBlogs()) {
  let since = 0;
  for (;;) {
    const page = await getArticles(b.id, { limit: 250, since_id: since, fields: 'id,handle,body_html' });
    if (!page.length) break;
    for (const a of page) { if ((a.body_html || '').includes(BEFORE)) targets.push({ blogId: b.id, ...a }); since = a.id; }
    if (page.length < 250) break;
  }
}
console.log(`${targets.length} live article(s) carry ${BEFORE}${apply ? '' : ' (DRY RUN)'}`);

let done = 0;
const record = [];
for (const t of targets.slice(0, limit)) {
  const gate = mayEditLivePost(t.handle, 'repair');
  if (!gate.allowed) { console.log(`  SKIP ${t.handle}: ${gate.reason}`); record.push({ handle: t.handle, skipped: gate.reason }); continue; }
  const { out, n } = fixBody(t.body_html);
  console.log(`  ${t.handle}: ${n} link title(s)`);
  if (!apply) continue;
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(join(backupDir, `${t.handle}.html`), t.body_html);
  await updateArticle(t.blogId, t.id, { body_html: out });
  const back = await getArticle(t.blogId, t.id);
  const live = back.body_html ?? back.article?.body_html ?? '';
  if (live.includes(BEFORE)) throw new Error(`read-back still carries ${BEFORE}: ${t.handle}`);
  record.push({ handle: t.handle, article_id: t.id, replaced: n });
  done++;
}

// Mirrors: every post dir's content.html / content-refreshed.html.
let mirrors = 0;
const postsDir = join(ROOT, 'data', 'posts');
if (apply && limit === Infinity && existsSync(postsDir)) {
  for (const slug of readdirSync(postsDir)) {
    for (const f of ['content.html', 'content-refreshed.html']) {
      const p = join(postsDir, slug, f);
      if (!existsSync(p)) continue;
      const html = readFileSync(p, 'utf8');
      if (!html.includes(BEFORE)) continue;
      mkdirSync(join(backupDir, 'mirrors', slug), { recursive: true });
      writeFileSync(join(backupDir, 'mirrors', slug, f), html);
      writeFileSync(p, fixBody(html).out);
      mirrors++;
    }
  }
}
if (apply) {
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(join(backupDir, 'run.json'), JSON.stringify({ stamp, articles: record, mirrors }, null, 2));
}
console.log(`${apply ? 'Fixed' : 'Would fix'} ${apply ? done : Math.min(targets.length, limit)} article(s)${apply ? `, ${mirrors} mirror file(s); backups in ${backupDir}` : ''}`);
