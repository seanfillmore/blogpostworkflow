import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { revertPlanFor, revertQueueItem } from '../../lib/queue-revert.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'queue-revert-'));

// ── what a revert would need, captured before the write ──────────────────────

test('a page-meta rewrite records the previously-live metafields', () => {
  const plan = revertPlanFor({
    trigger: 'page-meta-rewrite',
    resource_id: 93868261546,
    proposed_meta: { seo_title: 'new', original_title: 'FAQS', original_description: null },
  });
  assert.equal(plan.kind, 'metafield');
  assert.equal(plan.resource, 'pages');
  assert.equal(plan.resource_id, 93868261546);
  assert.equal(plan.previous.title_tag, 'FAQS');
});

test('values read live at apply time win over the ones stored in the item', () => {
  // The stored `original_*` were captured when the item was QUEUED, which for
  // the live faqs item was a month ago. Whatever is on the page right now is
  // what a revert has to put back.
  const plan = revertPlanFor(
    { trigger: 'product-meta-rewrite', resource_id: 7, proposed_meta: { original_title: 'stale' } },
    { previous: { title_tag: 'actually live', description_tag: 'live desc' } },
  );
  assert.equal(plan.resource, 'products');
  assert.equal(plan.previous.title_tag, 'actually live');
});

test('a blog refresh reverts from its backup HTML', () => {
  const plan = revertPlanFor({ trigger: 'quick-win', slug: 'coconut-lotion', backup_html_path: '/q/coconut-lotion.backup.html' });
  assert.equal(plan.kind, 'blog-html');
  assert.equal(plan.backup_html_path, '/q/coconut-lotion.backup.html');
});

test('a seo-opportunity is revertible only because a backup is taken before the executor runs', () => {
  assert.equal(revertPlanFor({ trigger: 'seo-opportunity', slug: 'seo-opp-x' }), null,
    'no backup captured → say so rather than promise a revert that would fail');
  const plan = revertPlanFor({ trigger: 'seo-opportunity', slug: 'seo-opp-x', backup_html_path: '/q/x.backup.html' });
  assert.equal(plan.kind, 'blog-html');
  assert.match(plan.note, /not undone/, 'the caveat about executor side effects is recorded, not hidden');
});

test('item types with no honest automatic revert record null', () => {
  for (const trigger of ['collection-gap', 'collection-content', 'product-description-rewrite', 'product-title-rewrite']) {
    assert.equal(revertPlanFor({ trigger, slug: 's', backup_html_path: '/x' }), null, trigger);
  }
  assert.equal(revertPlanFor(null), null);
});

// ── performing the revert ────────────────────────────────────────────────────

test('a refresh with no Shopify article id refuses rather than reverting only the local file', async (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const backup = join(dir, 'b.html');
  writeFileSync(backup, '<p>original</p>');
  const puts = [];
  await assert.rejects(
    () => revertQueueItem(
      { revert_plan: { kind: 'blog-html', slug: '__no_such_post__', backup_html_path: backup } },
      { getBlogs: async () => [{ id: 1 }], updateArticle: async (...a) => puts.push(a) },
    ),
    /refusing to revert only the local file/i,
  );
  assert.equal(puts.length, 0);
});

test('reverting metafields restores both tags, including one that was empty', async () => {
  const calls = [];
  await revertQueueItem(
    { revert_plan: { kind: 'metafield', resource: 'pages', resource_id: 12, previous: { title_tag: 'FAQS', description_tag: '' } } },
    { upsertMetafield: async (...a) => calls.push(a) },
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ['pages', 12, 'global', 'title_tag', 'FAQS']);
  assert.deepEqual(calls[1], ['pages', 12, 'global', 'description_tag', ''],
    'a previously-empty description must be restored to empty, not skipped');
});

test('a revert with nothing captured fails loudly instead of reporting success', async () => {
  await assert.rejects(
    () => revertQueueItem({ revert_plan: { kind: 'metafield', resource: 'pages', resource_id: 12, previous: {} } }, {}),
    /No previous title\/description/,
  );
  await assert.rejects(
    () => revertQueueItem({ trigger: 'collection-gap', slug: 'x' }, {}),
    /records no way to revert/,
  );
  await assert.rejects(
    () => revertQueueItem({ revert_plan: { kind: 'blog-html', slug: 'x', backup_html_path: '/nope/missing.html' } }, {}),
    /Backup HTML missing/,
  );
});

test('growth-serp revert plan targets the right resource and falls back to original tags', async () => {
  const { revertPlanFor } = await import('../../lib/queue-revert.js');
  const item = {
    trigger: 'growth-serp', slug: 'x', resource_type: 'collection', collection_kind: 'smart', resource_id: 9,
    proposed_meta: { original_title_tag: 'Old T', original_description_tag: 'Old D' },
  };
  const plan = revertPlanFor(item);
  assert.equal(plan.resource, 'smart_collections');
  assert.deepEqual(plan.previous, { title_tag: 'Old T', description_tag: 'Old D' });
  assert.deepEqual(revertPlanFor(item, { previous: { title_tag: 'P', description_tag: null } }).previous, { title_tag: 'P', description_tag: null });
  assert.equal(revertPlanFor({ ...item, resource_type: 'article' }).resource, 'articles');
});

test('growth-buy-box and growth-link revert from backup_html_path like a blog refresh', async () => {
  const { revertPlanFor } = await import('../../lib/queue-revert.js');
  for (const trigger of ['growth-buy-box', 'growth-link']) {
    const plan = revertPlanFor({ trigger, slug: 'a', backup_html_path: '/tmp/a.backup.html' });
    assert.equal(plan.kind, 'blog-html');
    assert.equal(plan.backup_html_path, '/tmp/a.backup.html');
  }
});

function revertDeps(existing) {
  const log = { upserts: [], deletes: [] };
  return {
    log,
    getMetafields: async () => existing,
    upsertMetafield: async (...a) => { log.upserts.push(a.slice(0, 5)); },
    deleteMetafield: async (id) => { log.deletes.push(id); },
  };
}
const growthPlan = (previous) => ({ revert_plan: { kind: 'metafield', resource: 'articles', resource_id: 7, written: ['title_tag', 'description_tag'], previous } });

test('revert deletes both tags the apply created when neither existed', async () => {
  const deps = revertDeps([{ id: 1, namespace: 'global', key: 'title_tag' }, { id: 2, namespace: 'global', key: 'description_tag' }]);
  const r = await revertQueueItem(growthPlan({ title_tag: null, description_tag: null, absent: ['title_tag', 'description_tag'] }), deps);
  assert.equal(r.reverted, true);
  assert.deepEqual(deps.log.deletes, [1, 2]);
  assert.equal(deps.log.upserts.length, 0);
});

test('revert restores a tag that existed and deletes one that did not', async () => {
  const deps = revertDeps([{ id: 1, namespace: 'global', key: 'title_tag' }, { id: 2, namespace: 'global', key: 'description_tag' }]);
  await revertQueueItem(growthPlan({ title_tag: 'Old', description_tag: null, absent: ['description_tag'] }), deps);
  assert.deepEqual(deps.log.upserts, [['articles', 7, 'global', 'title_tag', 'Old']]);
  assert.deepEqual(deps.log.deletes, [2]);
});

test('revert never reports success while a growth-written tag is unknown', async () => {
  const deps = revertDeps([]);
  await assert.rejects(() => revertQueueItem(growthPlan({ title_tag: 'Old', description_tag: null }), deps), /unknown/);
  assert.equal(deps.log.upserts.length, 0);
});

test('C1: a growth body revert writes the article the item was built from, even behind a shadow directory', async () => {
  const { getPostDir, getMetaPath, getContentPath } = await import('../../lib/posts.js');
  const handle = `zz-revert-growth-${process.pid}-${Date.now()}`;
  const dir = tmp();
  try {
    mkdirSync(getPostDir(handle), { recursive: true });
    writeFileSync(getMetaPath(handle), JSON.stringify({ slug: handle, shopify_handle: `${handle}-2`, shopify_article_id: 999 }));
    writeFileSync(getContentPath(handle), '<p>other</p>');
    const backup = join(dir, 'x.backup.html');
    writeFileSync(backup, '<p>live before</p>');
    const item = { trigger: 'growth-link', slug: `growth-link-${handle}-20261129`, target_handle: handle, backup_html_path: backup, shopify_article_id: 77, shopify_blog_id: 3 };
    const plan = revertPlanFor(item);
    assert.deepEqual([plan.shopify_article_id, plan.shopify_blog_id], [77, 3]);
    const updates = [];
    const r = await revertQueueItem({ ...item, revert_plan: plan }, { getBlogs: async () => [{ id: 1 }], updateArticle: async (...a) => updates.push(a) });
    assert.deepEqual(updates, [[3, 77, { body_html: '<p>live before</p>' }]]);
    assert.equal(readFileSync(getContentPath(handle), 'utf8'), '<p>other</p>', 'the shadow mirror is never overwritten');
    assert.match(r.detail, /article 77/);
  } finally {
    rmSync(getPostDir(handle), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('minor d: an item the growth ledger already reverted cannot be reverted again', async () => {
  const item = { trigger: 'growth-serp', status: 'reverted', reverted_by: 'recap-reviewer', reverted_at: '2026-11-29T11:05:00Z', revert_plan: { kind: 'metafield', resource: 'articles', resource_id: 7, previous: { title_tag: 'Old' } } };
  const deps = revertDeps([]);
  await assert.rejects(() => revertQueueItem(item, deps), /Already reverted by recap-reviewer/);
  assert.equal(deps.log.upserts.length, 0);
});
