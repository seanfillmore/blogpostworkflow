import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planCollectionGap, matchProductsForGap, publishCollectionGap, fixUnclosedHtml, isArticleGoneError, publishBlogRefresh, applyItem, publishSerpMeta, PostEditGateError, growthGateTarget,
  findPostMeta, growthEditVerdict, GrowthIdentityError, GROWTH_IDENTITY_REASON, GROWTH_LIVE_DRIFT_REASON,
} from '../../lib/queue-apply.js';
import { mkdirSync, writeFileSync, rmSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getContentPath, getMetaPath, getPostDir } from '../../lib/posts.js';
import { hasInjectedSchema } from '../../lib/injected-schema.js';

// A body long enough to clear validateCollectionSpec's 300-word floor.
const FAT_BODY = `<p>${'clean coconut oil toothpaste without sulfates '.repeat(60)}</p>`;

const PRODUCTS = [
  { id: 1, title: 'Coconut Oil Toothpaste — Mint', handle: 'coconut-oil-toothpaste', tags: 'toothpaste,sls free' },
  { id: 2, title: 'Coconut Oil Toothpaste — Cinnamon', handle: 'coconut-oil-toothpaste-cinnamon', tags: 'toothpaste,sls free' },
  { id: 3, title: 'Coconut Oil Deodorant', handle: 'coconut-oil-deodorant', tags: 'deodorant' },
];

const gapItem = (over = {}) => ({
  slug: 'sls-free-toothpaste',
  trigger: 'collection-gap',
  signal_source: { keyword: 'sls free toothpaste' },
  proposed_collection: {
    title: 'SLS Free Toothpaste',
    handle: 'sls-free-toothpaste',
    seo_title: 'SLS Free Toothpaste — Gentle Natural Oral Care',
    seo_description: 'Toothpaste without sodium lauryl sulfate, made with organic coconut oil for people whose mouths react to foaming detergents.',
    body_html: FAT_BODY,
  },
  ...over,
});

// ── the three Prime-Directive defects the approve path shipped with ──────────

test('a collection with fewer than 2 matching products is refused, not created', () => {
  // The old route built `collects` from the match and proceeded even when the
  // match was EMPTY, publishing a live collection page holding nothing.
  const onlyOne = [PRODUCTS[0], PRODUCTS[2]];
  const plan = planCollectionGap(gapItem(), onlyOne);
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /only 1 distinct product/);

  const none = planCollectionGap(gapItem({ signal_source: { keyword: 'lip scrub exfoliant' } }), PRODUCTS);
  assert.equal(none.ok, false);
  assert.match(none.errors.join(' '), /only 0 distinct products/);
});

test('two or more matching products clears the product gate', () => {
  const plan = planCollectionGap(gapItem(), PRODUCTS);
  assert.equal(plan.ok, true, plan.errors.join('; '));
  assert.equal(plan.matched.length, 2);
});

test('the collection is created as a DRAFT, matching the agent path', async () => {
  // agents/collection-creator has always passed published:false; this path
  // omitted it, so Approve put an unreviewed page straight into the index.
  const calls = [];
  const deps = {
    createCustomCollection: async (fields) => { calls.push(fields); return { id: 99 }; },
    upsertMetafield: async (...a) => { calls.push(a); },
  };
  const res = await publishCollectionGap(gapItem(), deps, { products: PRODUCTS });
  assert.equal(calls[0].published, false, 'must be created as a draft');
  assert.deepEqual(calls[0].collects, [{ product_id: 1 }, { product_id: 2 }]);
  assert.equal(res.draft, true);
  assert.equal(res.matched, 2);
});

test('an invalid spec is refused before any Shopify call', async () => {
  // "DISQUALIFIED" is a real sentinel that reached the live queue directory.
  let created = false;
  const deps = { createCustomCollection: async () => { created = true; return { id: 1 }; }, upsertMetafield: async () => {} };
  const bad = gapItem({ proposed_collection: { ...gapItem().proposed_collection, title: 'DISQUALIFIED' } });
  await assert.rejects(() => publishCollectionGap(bad, deps, { products: PRODUCTS }), /Refusing to create collection.*sentinel/s);
  assert.equal(created, false, 'nothing may be written to Shopify when the spec is invalid');
});

test('a thin body is refused', () => {
  const thin = gapItem({ proposed_collection: { ...gapItem().proposed_collection, body_html: '<p>Buy toothpaste.</p>' } });
  const plan = planCollectionGap(thin, PRODUCTS);
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /too thin/);
});

test('a duplicate handle is refused when the existing handles are known', () => {
  const plan = planCollectionGap(gapItem(), PRODUCTS, { existingHandles: new Set(['sls-free-toothpaste']) });
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /already exists/);
});

test('a missing proposed_collection is an error, not a crash', () => {
  const plan = planCollectionGap({ slug: 'x', trigger: 'collection-gap' }, PRODUCTS);
  assert.equal(plan.ok, false);
  assert.match(plan.errors.join(' '), /No proposed_collection/);
});

// ── the product matcher ──────────────────────────────────────────────────────

test('matching is every-word across title, handle and tags', () => {
  assert.equal(matchProductsForGap({ signal_source: { keyword: 'coconut oil' } }, PRODUCTS).length, 3);
  assert.equal(matchProductsForGap({ signal_source: { keyword: 'sls free' } }, PRODUCTS).length, 2);
  assert.equal(matchProductsForGap({ signal_source: { keyword: 'griddle' } }, PRODUCTS).length, 0);
});

test('matching with no keyword at all matches nothing, rather than everything', () => {
  assert.deepEqual(matchProductsForGap({}, PRODUCTS), []);
  assert.deepEqual(matchProductsForGap({ signal_source: { keyword: '   ' } }, PRODUCTS), []);
  assert.deepEqual(matchProductsForGap(null, PRODUCTS), []);
});

test('the matcher tolerates a product with no tags', () => {
  const res = matchProductsForGap({ signal_source: { keyword: 'coconut' } }, [{ id: 1, title: 'Coconut Soap', handle: 'coconut-soap' }]);
  assert.equal(res.length, 1);
});

// ── carried-over helpers ─────────────────────────────────────────────────────

test('fixUnclosedHtml closes truncated tags and leaves void tags alone', () => {
  assert.equal(fixUnclosedHtml('<p>hi'), '<p>hi</p>');
  assert.equal(fixUnclosedHtml('<p>hi</p>'), '<p>hi</p>');
  assert.equal(fixUnclosedHtml('<p>a<br>b'), '<p>a<br>b</p>');
});

test('isArticleGoneError still separates a deleted article from a transient failure', () => {
  assert.equal(isArticleGoneError(new Error('HTTP 404: {"errors":"Not Found"}')), true);
  assert.equal(isArticleGoneError(new Error('HTTP 500')), false);
  assert.equal(isArticleGoneError(null), false);
});

// ── founder-note usage stamping on a queue-driven refresh ───────────────────

async function withRefreshPost(metaExtra, fn) {
  const slug = `zz-founder-notes-test-${process.pid}-${Date.now()}`;
  const dir = getPostDir(slug);
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(getMetaPath(slug), JSON.stringify({ slug, shopify_article_id: 77, ...metaExtra }));
    const refreshed = `${dir}/content-refreshed.html`;
    writeFileSync(refreshed, '<p>refreshed body</p>');
    await fn({ slug, item: { slug, refreshed_html_path: refreshed } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const refreshDeps = (over = {}) => {
  const writes = [];
  return {
    writes,
    getBlogs: async () => [{ id: 1 }],
    getArticle: async () => ({}),
    updateArticle: async () => ({}),
    mayEditLivePost: () => ({ allowed: true }),
    recordMaterialEdit: () => {},
    writePostMeta: (slug, changes) => writes.push(changes),
    now: () => '2026-10-21T00:00:00.000Z',
    ...over,
  };
};

test('publishBlogRefresh stamps founder note uses from the refreshed HTML', async () => {
  await withRefreshPost({ founder_notes_offered: ['a', 'b'], founder_notes_used: ['a'] }, async ({ slug, item }) => {
    const calls = [];
    const deps = refreshDeps({ stampFounderNoteUses: (args) => { calls.push(args); return ['b']; } });
    const r = await publishBlogRefresh(item, deps);
    assert.equal(r.published, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].text, '<p>refreshed body</p>');
    assert.deepEqual(calls[0].offered, ['a', 'b']);
    assert.equal(calls[0].surface, 'editorial');
    assert.equal(calls[0].ref, slug);
    assert.deepEqual(deps.writes.at(-1), { founder_notes_used: ['a', 'b'] });
  });
});

test('publishBlogRefresh is not failed by a throwing founder note stamp', async () => {
  await withRefreshPost({ founder_notes_offered: ['a'] }, async ({ item }) => {
    const deps = refreshDeps({ stampFounderNoteUses: () => { throw new Error('boom'); } });
    const r = await publishBlogRefresh(item, deps);
    assert.equal(r.published, true);
  });
});

test('publishBlogRefresh skips stamping when no notes were offered', async () => {
  await withRefreshPost({}, async ({ item }) => {
    let called = false;
    const deps = refreshDeps({ stampFounderNoteUses: () => { called = true; return []; } });
    await publishBlogRefresh(item, deps);
    assert.equal(called, false);
  });
});

// ── growth triggers ──────────────────────────────────────────────────────────

const serpItem = (over = {}) => ({
  slug: 'best-soap', trigger: 'growth-serp', resource_type: 'article', resource_id: 42,
  proposed_meta: { seo_title: 'Best Soap for Tattoos', seo_description: 'A gentle bar for new tattoos.' },
  ...over,
});

function serpDeps(over = {}) {
  const writes = []; const gates = []; const records = [];
  return {
    writes, gates, records,
    upsertMetafield: async (...a) => { writes.push(a); },
    mayEditLivePost: (t, k) => { gates.push([t, k]); return { allowed: true }; },
    recordMaterialEdit: (...a) => records.push(a),
    ...over,
  };
}

test('growth-serp writes both metafields to the right resource and records serp', async () => {
  for (const [item, resource] of [
    [serpItem(), 'articles'],
    [serpItem({ resource_type: 'product' }), 'products'],
    [serpItem({ resource_type: 'page' }), 'pages'],
    [serpItem({ resource_type: 'collection', collection_kind: 'custom' }), 'custom_collections'],
    [serpItem({ resource_type: 'collection', collection_kind: 'smart' }), 'smart_collections'],
  ]) {
    const deps = serpDeps();
    await applyItem(item, deps);
    assert.deepEqual(deps.writes.map((w) => [w[0], w[1], w[3]]), [[resource, 42, 'title_tag'], [resource, 42, 'description_tag']]);
    const article = item.resource_type === 'article';
    assert.deepEqual(deps.gates, [[article ? 'best-soap' : `${item.resource_type}:best-soap`, 'serp']]);
    assert.deepEqual(deps.records, article ? [['best-soap', 'serp', 'queue-apply']] : []);
  }
});

test('growth-serp refused by the gate throws PostEditGateError and writes nothing', async () => {
  const deps = serpDeps({ mayEditLivePost: () => ({ allowed: false, reason: 'frozen' }) });
  await assert.rejects(() => publishSerpMeta(serpItem(), deps), PostEditGateError);
  assert.equal(deps.writes.length, 0);
  assert.equal(deps.records.length, 0);
});

test('growth-serp on a collection with no collection_kind is refused before any write', async () => {
  const deps = serpDeps();
  await assert.rejects(() => publishSerpMeta(serpItem({ resource_type: 'collection' }), deps), /collection_kind/);
  assert.equal(deps.writes.length, 0);
});

test('growth-buy-box uses the enhance kind and does not stamp last_refreshed_at', async () => {
  await withGrowthPost({}, async ({ item }) => {
    const gates = []; const records = [];
    const deps = growthDeps({
      mayEditLivePost: (t, k) => { gates.push(k); return { allowed: true }; },
      recordMaterialEdit: (t, k) => records.push(k),
    });
    const r = await applyItem(item, deps);
    assert.equal(r.published, true);
    assert.deepEqual(gates, ['enhance']);
    assert.deepEqual(records, ['enhance']);
    assert.equal(deps.writes.some((w) => 'last_refreshed_at' in w), false);
  });
});

test('quick-win still gates and records rewrite and stamps last_refreshed_at', async () => {
  await withRefreshPost({}, async ({ item }) => {
    const gates = []; const records = [];
    const deps = refreshDeps({
      mayEditLivePost: (t, k) => { gates.push(k); return { allowed: true }; },
      recordMaterialEdit: (t, k) => records.push(k),
    });
    await applyItem({ ...item, trigger: 'quick-win' }, deps);
    assert.deepEqual(gates, ['rewrite']);
    assert.deepEqual(records, ['rewrite']);
    assert.ok(deps.writes.some((w) => 'last_refreshed_at' in w));
  });
});

// ── growth slug / gate-target scheme ─────────────────────────────────────────

test('collection growth-serp is gated as collection:<handle>, never via a same-named post', async () => {
  const handle = `zz-growth-coll-${process.pid}`;
  const dir = getPostDir(handle);
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(getMetaPath(handle), JSON.stringify({ slug: handle, shopify_article_id: 5 }));
    const item = serpItem({ slug: `growth-serp-${handle}`, target_handle: handle, resource_type: 'collection', collection_kind: 'custom' });
    const deps = serpDeps();
    await applyItem(item, deps);
    assert.deepEqual(deps.gates, [[`collection:${handle}`, 'serp']]);
    assert.equal(deps.records.length, 0, 'nothing recorded for a non-article');
    assert.equal(growthGateTarget(item), `collection:${handle}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('article growth-serp resolves through the post, and planner and writer agree', async () => {
  await withRefreshPost({ shopify_handle: 'the-live-handle' }, async ({ slug }) => {
    const item = serpItem({ slug: `growth-serp-${slug}`, target_handle: slug, resource_type: 'article' });
    const deps = serpDeps();
    await applyItem(item, deps);
    assert.deepEqual(deps.gates, [['the-live-handle', 'serp']]);
    assert.deepEqual(deps.records, [['the-live-handle', 'serp', 'queue-apply']]);
    assert.equal(growthGateTarget(item), 'the-live-handle');
  });
});

test('growth-buy-box finds the post by target_handle, not the namespaced slug', async () => {
  await withGrowthPost({}, async ({ item }) => {
    const deps = growthDeps();
    const r = await applyItem(item, deps);
    assert.equal(r.published, true);
    assert.deepEqual(deps.updates.map((u) => [u[0], u[1]]), [[3, 77]]);
  });
});

// ── growth body items: identity, live drift, mirror schema (final review) ────

const LIVE = '<p>Live body about lotion.</p>\n';
const LD = '<script type="application/ld+json">{"@type":"BreadcrumbList"}</script>';

/**
 * A real post `<handle>-post` declaring article `handle` (id 77, blog 3), with
 * a mirror carrying injected JSON-LD, plus the growth item's refreshed body and
 * its `.backup.html` (the live body it was built from). `shadow: true` also
 * creates a directory NAMED for the handle that declares another article.
 */
async function withGrowthPost({ shadow = false, item: itemOver = {}, metaExtra = {} } = {}, fn) {
  const handle = `zz-growth-body-${process.pid}-${Date.now()}`;
  const realSlug = `${handle}-post`;
  const dirs = [getPostDir(realSlug)];
  const tmp = mkdtempSync(join(tmpdir(), 'growth-body-'));
  try {
    mkdirSync(getPostDir(realSlug), { recursive: true });
    writeFileSync(getMetaPath(realSlug), JSON.stringify({ slug: realSlug, shopify_handle: handle, shopify_article_id: 77, shopify_blog_id: 3, ...metaExtra }));
    writeFileSync(getContentPath(realSlug), `${LD}\n<p>Old mirror.</p>`);
    if (shadow) {
      dirs.push(getPostDir(handle));
      mkdirSync(getPostDir(handle), { recursive: true });
      writeFileSync(getMetaPath(handle), JSON.stringify({ slug: handle, shopify_handle: `${handle}-2`, shopify_article_id: 999, shopify_blog_id: 3 }));
      writeFileSync(getContentPath(handle), '<p>Other article.</p>');
    }
    const refreshed = join(tmp, `${handle}-growth-20261129.html`);
    const backup = join(tmp, `${handle}-growth-20261129.backup.html`);
    writeFileSync(refreshed, `${LIVE}<div class="rsc-featured-product">Buy</div>`);
    writeFileSync(backup, LIVE);
    const item = {
      slug: `growth-buy-box-${handle}-20261129`, trigger: 'growth-buy-box', target_handle: handle, resource_type: 'article',
      refreshed_html_path: refreshed, backup_html_path: backup, shopify_article_id: 77, shopify_blog_id: 3, ...itemOver,
    };
    await fn({ handle, realSlug, item });
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
}

const growthDeps = (over = {}) => {
  const deps = refreshDeps({ getArticle: async () => ({ body_html: LIVE }), ...over });
  deps.updates = [];
  const inner = over.updateArticle || (async () => ({}));
  deps.updateArticle = async (...a) => { deps.updates.push(a); return inner(...a); };
  return deps;
};

test('C1: a shadow directory named for the handle is never the article written; the declaring post is', async () => {
  await withGrowthPost({ shadow: true }, async ({ handle, realSlug, item }) => {
    assert.equal(findPostMeta(handle).meta.shopify_article_id, 999, 'the old lookup would have picked the shadow');
    const deps = growthDeps();
    const r = await applyItem(item, deps);
    assert.equal(r.published, true);
    assert.deepEqual(deps.updates.map((u) => [u[0], u[1]]), [[3, 77]]);
    assert.match(readFileSync(getContentPath(realSlug), 'utf8'), /rsc-featured-product/);
    assert.equal(readFileSync(getContentPath(handle), 'utf8'), '<p>Other article.</p>', 'shadow mirror untouched');
  });
});

test('C1: an item built from another article id is dismissed, nothing written', async () => {
  await withGrowthPost({ shadow: true, item: { shopify_article_id: 999 } }, async ({ item }) => {
    const deps = growthDeps();
    const r = await applyItem(item, deps);
    assert.equal(r.dismissed, true);
    assert.equal(r.reason, GROWTH_IDENTITY_REASON);
    assert.equal(deps.updates.length, 0);
    assert.throws(() => growthGateTarget(item), GrowthIdentityError);
  });
});

test('C1: an item that recorded no article id is refused, not guessed', async () => {
  await withGrowthPost({ item: { shopify_article_id: undefined } }, async ({ item }) => {
    const deps = growthDeps();
    const r = await applyItem(item, deps);
    assert.equal(r.reason, GROWTH_IDENTITY_REASON);
    assert.equal(deps.updates.length, 0);
  });
});

test('I1: a live body that changed since the item was built is dismissed, nothing written', async () => {
  await withGrowthPost({}, async ({ realSlug, item }) => {
    const before = readFileSync(getContentPath(realSlug), 'utf8');
    const deps = growthDeps({ getArticle: async () => ({ body_html: '<p>Someone edited this.</p>' }) });
    const r = await applyItem(item, deps);
    assert.deepEqual([r.dismissed, r.reason], [true, GROWTH_LIVE_DRIFT_REASON]);
    assert.equal(deps.updates.length, 0);
    assert.equal(readFileSync(getContentPath(realSlug), 'utf8'), before);
  });
});

test('I1: trailing whitespace alone is not drift', async () => {
  await withGrowthPost({}, async ({ item }) => {
    const deps = growthDeps({ getArticle: async () => ({ body_html: `${LIVE.trimEnd()}   \n\n` }) });
    const r = await applyItem(item, deps);
    assert.equal(r.published, true);
    assert.equal(deps.updates.length, 1);
  });
});

test('I2: the mirror keeps its injected JSON-LD when the live-derived body has none', async () => {
  await withGrowthPost({}, async ({ realSlug, item }) => {
    await applyItem(item, growthDeps());
    const after = readFileSync(getContentPath(realSlug), 'utf8');
    assert.equal(hasInjectedSchema(after), true);
    assert.ok(after.startsWith(LD));
    assert.match(after, /rsc-featured-product/);
    assert.doesNotMatch(after, /Old mirror/);
  });
});

test('minor c: a growth body apply never stamps founder note uses', async () => {
  await withGrowthPost({ metaExtra: { founder_notes_offered: ['a'] } }, async ({ item }) => {
    let called = false;
    const deps = growthDeps({ stampFounderNoteUses: () => { called = true; return ['a']; } });
    const r = await applyItem(item, deps);
    assert.equal(r.published, true);
    assert.equal(called, false);
  });
});

// ── I4: non-article cooldown from the change-event history ──────────────────

test('I4: growthEditVerdict holds a collection inside 28 days of its last title event; an article is unchanged', () => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  const allow = () => ({ allowed: true, reason: 'ok' });
  const recent = () => '2026-11-20T00:00:00Z';
  const held = growthEditVerdict('collection:soap', 'serp', { mayEdit: allow, lastSerpAt: recent, now });
  assert.equal(held.allowed, false);
  assert.match(held.reason, /2026-11-20/);
  assert.equal(growthEditVerdict('collection:soap', 'serp', { mayEdit: allow, lastSerpAt: () => '2026-10-01T00:00:00Z', now }).allowed, true);
  assert.equal(growthEditVerdict('collection:soap', 'enhance', { mayEdit: allow, lastSerpAt: recent, now }).allowed, true);
  let asked = false;
  assert.equal(growthEditVerdict('soap', 'serp', { mayEdit: allow, lastSerpAt: () => { asked = true; return recent(); }, now }).allowed, true);
  assert.equal(asked, false, 'articles are covered by mayEditLivePost already');
});

test('I4: publishSerpMeta refuses a collection whose title changed inside the window', async () => {
  const deps = serpDeps({ lastSerpEventAt: (h) => (h === 'soap' ? new Date(Date.now() - 3 * 86400000).toISOString() : null) });
  await assert.rejects(
    () => publishSerpMeta(serpItem({ slug: 'growth-serp-soap', target_handle: 'soap', resource_type: 'collection', collection_kind: 'custom' }), deps),
    PostEditGateError,
  );
  assert.equal(deps.writes.length, 0);
});
