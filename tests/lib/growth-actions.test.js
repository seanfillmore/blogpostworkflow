import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGrowthItems, makeSerpCopyGenerator, MAX_GROWTH_ITEMS_PER_DAY, ungroundedIngredients, linkAnchorCandidates, alreadyLinks, ingredientFamilyFor, loadIngredientConfig, distinctnessIgnoringRankingWords, productNounTails, genericAnchorContextProblem } from '../../lib/growth-actions.js';
import { seoCopyViolationsForItem } from '../../lib/queue-autoapply.js';
import { LLM_MODELS } from '../../config/llm-models.js';

const NOW = new Date('2026-11-29T12:00:00Z');
const ORIGIN = 'https://www.realskincare.com';

const page = (handle, resourceType = 'article', n = 1) => {
  const path = resourceType === 'article' ? `/blogs/news/${handle}` : `/${resourceType === 'collection' ? 'collections' : 'products'}/${handle}`;
  return { n, handle, resourceType, path, url: `${ORIGIN}${path}` };
};
const serpRec = (handle, type) => ({ action: 'serp-copy', status: 'agent-doing', page: page(handle, type), move: 'Rewrite the title', evidence: 'The page has 4,200 impressions.', dollars_low: 10, dollars_high: 50 });
const buyRec = (handle) => ({ action: 'buy-box', status: 'agent-doing', page: page(handle), move: 'Add a buy box', evidence: 'No buy path.', dollars_low: 10, dollars_high: 50 });
const linkRec = (handle, anchor = 'body lotion') => ({
  action: 'internal-link', status: 'agent-doing', page: page(handle), targetPage: page('coconut-lotion', 'product'),
  anchor, move: 'Link to the lotion', evidence: 'Readers ask.', dollars_low: 10, dollars_high: 50,
});
const askRec = { action: 'ask', status: 'needs-decision', move: 'Raise the ad budget', evidence: 'x', dollars_low: 1, dollars_high: 2, ask_key: 'raise ad budget' };

const BODY = '<p>Our body lotion is made with coconut oil.</p><p>More prose here.</p>';

function makeDeps(over = {}) {
  const root = mkdtempSync(join(tmpdir(), 'growth-actions-'));
  const queueDir = join(root, 'queue');
  const refreshDir = join(root, 'refresh');
  mkdirSync(queueDir, { recursive: true });
  mkdirSync(refreshDir, { recursive: true });
  const written = [];
  return {
    queueDir, refreshDir, written,
    liveBody: async () => ({ html: BODY, articleId: 11, blogId: 22 }),
    resourceFor: async (p) => ({
      resourceId: 555,
      collectionKind: p.resourceType === 'collection' ? 'custom' : undefined,
      title: 'Old Title',
      bodyHtml: BODY,
      metafields: [
        { namespace: 'global', key: 'title_tag', value: 'Old Title Tag' },
        { namespace: 'global', key: 'description_tag', value: 'Old description tag.' },
      ],
    }),
    generateSerpCopy: async () => ({ seo_title: 'Best Natural Body Lotion for Dry Skin (2026)', seo_description: 'A clean coconut oil lotion that absorbs fast.' }),
    injectBuyBox: async (html) => ({ html: `${html}<div class="rsc-featured-product">card</div>`, skipped: false }),
    postMetaFor: () => ({ target_keyword: 'body lotion', title: 'Body Lotion' }),
    measure: async (p) => ({ window: { from: '2026-10-31', to: '2026-11-27' }, clicks: 40, ctr: 0.01, handle: p.handle }),
    writeFile: (path, text) => { written.push(path); writeFileSync(path, text); },
    ...over,
  };
}

const readItem = (deps, slug) => JSON.parse(readFileSync(join(deps.queueDir, `${slug}.json`), 'utf8'));

test('5 page recs produce at most 3 items, the rest downgraded', async () => {
  assert.equal(MAX_GROWTH_ITEMS_PER_DAY, 3);
  const deps = makeDeps();
  const recs = ['a', 'b', 'c', 'd', 'e'].map((h) => serpRec(h));
  const r = await buildGrowthItems(recs, deps, NOW);
  assert.equal(r.items.length, 3);
  assert.equal(r.entries.length, 3);
  assert.deepEqual(r.items.map((i) => i.target_handle), ['a', 'b', 'c']);
  assert.equal(r.downgraded.length, 2);
  assert.match(r.downgraded[0].reason, /daily cap of 3/);
  assert.equal(readdirSync(deps.queueDir).length, 3);
});

test('serp item carries originals from metafields and a matching ledger entry', async () => {
  const deps = makeDeps();
  const r = await buildGrowthItems([serpRec('best-lotion')], deps, NOW);
  const item = readItem(deps, 'growth-serp-best-lotion-20261129');
  assert.equal(item.trigger, 'growth-serp');
  assert.equal(item.slug, 'growth-serp-best-lotion-20261129');
  assert.equal(item.target_handle, 'best-lotion');
  assert.equal(item.resource_type, 'article');
  assert.equal(item.resource_id, 555);
  assert.equal(item.status, 'pending');
  assert.equal(item.created_at, NOW.toISOString());
  assert.equal(item.proposed_meta.original_title_tag, 'Old Title Tag');
  assert.equal(item.proposed_meta.original_description_tag, 'Old description tag.');
  assert.equal(item.proposed_meta.seo_title, 'Best Natural Body Lotion for Dry Skin (2026)');
  assert.equal(item.summary.why, 'The page has 4,200 impressions.');
  assert.equal(seoCopyViolationsForItem(item), null);

  const [entry] = r.entries;
  assert.equal(entry.queueItem, 'growth-serp-best-lotion-20261129');
  assert.equal(entry.action, 'serp-copy');
  assert.equal(entry.handle, 'best-lotion');
  assert.equal(entry.baseline.handle, 'best-lotion');
  assert.equal(entry.baseline.clicks, 40);
  assert.equal(entry.original_title_tag, 'Old Title Tag');
  assert.equal(entry.original_description_tag, 'Old description tag.');
  assert.equal(entry.resource_id, 555, 'the entry carries what a revert needs');
  assert.equal(entry.resourceType, 'article');
  assert.equal(entry.collection_kind, undefined);
  assert.equal(item.growth_rec_id, entry.id);
});

test('serp on a collection carries collection_kind; absent tags record null', async () => {
  const deps = makeDeps({
    resourceFor: async () => ({ resourceId: 9, collectionKind: 'smart', title: 'Lotions', bodyHtml: '', metafields: [] }),
  });
  const r = await buildGrowthItems([serpRec('lotions', 'collection')], deps, NOW);
  const item = readItem(deps, 'growth-serp-lotions-20261129');
  assert.equal(item.collection_kind, 'smart');
  assert.equal(r.entries[0].collection_kind, 'smart');
  assert.equal(r.entries[0].resource_id, 9);
  assert.equal(item.resource_type, 'collection');
  assert.equal(item.proposed_meta.original_title_tag, null);
  assert.equal(item.proposed_meta.original_description_tag, null);
});

test('generator {error} downgrades the rec and creates nothing', async () => {
  const deps = makeDeps({ generateSerpCopy: async () => ({ error: 'health gate refused twice' }) });
  const r = await buildGrowthItems([serpRec('x')], deps, NOW);
  assert.equal(r.items.length, 0);
  assert.equal(r.entries.length, 0);
  assert.equal(r.downgraded[0].reason, 'health gate refused twice');
  assert.equal(r.recs[0].status, 'needs-decision');
  assert.equal(r.recs[0].downgraded_reason, 'health gate refused twice');
  assert.deepEqual(deps.written, []);
});

test('link with an absent anchor is downgraded', async () => {
  const deps = makeDeps();
  const r = await buildGrowthItems([linkRec('post', 'shea butter cream')], deps, NOW);
  assert.equal(r.items.length, 0);
  assert.match(r.downgraded[0].reason, /^no safe prose occurrence of "shea butter cream"/);
  assert.deepEqual(deps.written, []);
});

test('link with a present anchor writes the linked body and backup', async () => {
  const deps = makeDeps();
  const r = await buildGrowthItems([linkRec('post')], deps, NOW);
  assert.equal(r.items.length, 1);
  const item = readItem(deps, 'growth-link-post-20261129');
  assert.equal(item.trigger, 'growth-link');
  const html = readFileSync(item.refreshed_html_path, 'utf8');
  assert.match(html, /<a href="https:\/\/www\.realskincare\.com\/products\/coconut-lotion" title="Coconut Lotion">body lotion<\/a>/);
  assert.equal(readFileSync(item.backup_html_path, 'utf8'), BODY);
});

test('buy-box writes both files and an item pointing at them', async () => {
  const deps = makeDeps();
  const r = await buildGrowthItems([buyRec('post')], deps, NOW);
  const item = readItem(deps, 'growth-buy-box-post-20261129');
  assert.equal(item.trigger, 'growth-buy-box');
  assert.equal(item.target_handle, 'post');
  assert.equal(item.resource_type, 'article');
  assert.equal(item.refreshed_html_path, join(deps.refreshDir, 'post-growth-20261129.html'));
  // ensureBackup in agents/queue-autoapply keeps a backup only when it ends .backup.html
  assert.equal(item.backup_html_path, join(deps.refreshDir, 'post-growth-20261129.backup.html'));
  assert.match(readFileSync(item.refreshed_html_path, 'utf8'), /rsc-featured-product/);
  assert.equal(readFileSync(item.backup_html_path, 'utf8'), BODY);
  assert.equal(r.entries[0].queueItem, 'growth-buy-box-post-20261129');
  assert.equal(r.entries[0].baseline.clicks, 40);
});

test('buy-box skipped downgrades with the injector reason', async () => {
  const deps = makeDeps({ injectBuyBox: async (html) => ({ html, skipped: true, reason: 'no relevant product' }) });
  const r = await buildGrowthItems([buyRec('post')], deps, NOW);
  assert.equal(r.items.length, 0);
  assert.equal(r.downgraded[0].reason, 'no relevant product');
  assert.deepEqual(deps.written, []);
});

test('a dependency that throws downgrades only that rec', async () => {
  const deps = makeDeps({ liveBody: async () => { throw new Error('HTTP 429'); } });
  const r = await buildGrowthItems([buyRec('post'), serpRec('other')], deps, NOW);
  assert.equal(r.items.length, 1);
  assert.match(r.downgraded[0].reason, /HTTP 429/);
});

test('ask recs are passed through untouched', async () => {
  const deps = makeDeps();
  const r = await buildGrowthItems([askRec, serpRec('a')], deps, NOW);
  assert.equal(r.recs[0], askRec);
  assert.equal(r.items.length, 1);
  assert.equal(r.downgraded.length, 0);
});

test('an item with the same slug (same-day rerun) is not overwritten', async () => {
  const deps = makeDeps();
  const path = join(deps.queueDir, 'growth-serp-a-20261129.json');
  writeFileSync(path, JSON.stringify({ slug: 'growth-serp-a-20261129', status: 'published', created_at: '2026-11-29T01:00:00Z' }));
  const r = await buildGrowthItems([serpRec('a')], deps, NOW);
  assert.equal(r.items.length, 0);
  assert.equal(r.downgraded.length, 0);
  assert.equal(r.recs[0].status, 'agent-doing');
  assert.equal(r.recs[0].queued_already, true);
  assert.equal(r.recs[0].queue_item, 'growth-serp-a-20261129');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).status, 'published');
});

test('an earlier day\'s item for the same page does not block a new one', async () => {
  const deps = makeDeps();
  const old = join(deps.queueDir, 'growth-serp-a-20261001.json');
  writeFileSync(old, JSON.stringify({ slug: 'growth-serp-a-20261001', trigger: 'growth-serp', status: 'published', created_at: '2026-10-01T00:00:00Z', revert_plan: { x: 1 } }));
  const r = await buildGrowthItems([serpRec('a')], deps, NOW);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].slug, 'growth-serp-a-20261129');
  assert.deepEqual(JSON.parse(readFileSync(old, 'utf8')).revert_plan, { x: 1 });
});

test('growth items already created today count toward the daily cap', async () => {
  const deps = makeDeps();
  writeFileSync(join(deps.queueDir, 'growth-serp-z.json'), JSON.stringify({ slug: 'growth-serp-z', trigger: 'growth-serp', status: 'pending', created_at: '2026-11-29T01:00:00Z' }));
  writeFileSync(join(deps.queueDir, 'growth-serp-y.json'), JSON.stringify({ slug: 'growth-serp-y', trigger: 'growth-serp', status: 'pending', created_at: '2026-11-28T01:00:00Z' }));
  const r = await buildGrowthItems(['a', 'b', 'c'].map((h) => serpRec(h)), deps, NOW);
  assert.equal(r.items.length, 2);
});

// ── makeSerpCopyGenerator ────────────────────────────────────────────────────

const fakeClient = (...replies) => {
  let i = 0; const calls = [];
  return {
    calls,
    messages: {
      create: async (p) => {
        calls.push(p);
        const r = replies[Math.min(i++, replies.length - 1)];
        return { content: [{ type: 'text', text: JSON.stringify(r) }], stop_reason: 'end_turn' };
      },
    },
  };
};
const ctx = { currentTitle: 'Body Lotion Guide', currentDescription: 'All about lotion.', bodyHtml: '<p>Coconut oil body lotion for dry skin.</p>' };

test('generator returns gated copy on the standard tier with em dashes stripped', async () => {
  const client = fakeClient({ seo_title: 'Body Lotion Guide for Dry Skin (2026)', seo_description: 'Clean coconut oil lotion — absorbs fast.' });
  const gen = makeSerpCopyGenerator({ client });
  const out = await gen(page('body-lotion-guide'), serpRec('body-lotion-guide'), ctx);
  assert.equal(out.seo_title, 'Body Lotion Guide for Dry Skin (2026)');
  assert.ok(!out.seo_description.includes('—'));
  assert.equal(client.calls[0].model, LLM_MODELS.standard);
  assert.match(client.calls[0].messages[0].content, /Body Lotion Guide/);
});

test('generator retries a reordered title once, then returns {error}', async () => {
  const same = { seo_title: 'Lotion Guide Body', seo_description: 'All about lotion.' };
  const client = fakeClient(same, same);
  const out = await makeSerpCopyGenerator({ client })(page('p'), serpRec('p'), ctx);
  assert.equal(client.calls.length, 2);
  assert.ok(out.error);
  assert.match(client.calls[1].messages[0].content, /cosmetic rewrite|paraphrase|new CTR-bearing/);
});

test('generator rejects a count the body does not contain', async () => {
  const bad = { seo_title: '7 Best Body Lotions for Dry Skin', seo_description: 'Our picks.' };
  const client = fakeClient(bad, bad);
  const out = await makeSerpCopyGenerator({ client })(page('p'), serpRec('p'), ctx);
  assert.ok(out.error);
  assert.match(client.calls[1].messages[0].content, /7/);
});

test('generator turns an unparseable reply into {error}', async () => {
  const client = { messages: { create: async () => ({ content: [{ type: 'text', text: 'nope' }], stop_reason: 'end_turn' }) } };
  const out = await makeSerpCopyGenerator({ client })(page('p'), serpRec('p'), ctx);
  assert.ok(out.error);
});

test('a same-day rerun with the cap already used reports queued, not over the cap', async () => {
  const deps = makeDeps();
  for (const h of ['a', 'b', 'c']) {
    writeFileSync(join(deps.queueDir, `growth-serp-${h}-20261129.json`), JSON.stringify({ slug: `growth-serp-${h}-20261129`, trigger: 'growth-serp', status: 'pending', created_at: '2026-11-29T01:00:00Z' }));
  }
  const r = await buildGrowthItems(['a', 'b', 'c'].map((h) => serpRec(h)), deps, NOW);
  assert.equal(r.downgraded.length, 0);
  assert.ok(r.recs.every((x) => x.queued_already && x.status === 'agent-doing'));
});

test('article serp copy is generated on the commercial surface (a condition name is refused)', async () => {
  const eczema = { seo_title: 'Best Body Lotion for Eczema (2026)', seo_description: 'A coconut oil lotion for eczema-prone skin.' };
  const client = fakeClient(eczema, eczema);
  const out = await makeSerpCopyGenerator({ client })(page('body-lotion-guide', 'article'), serpRec('body-lotion-guide'), ctx);
  assert.equal(client.calls.length, 2);
  assert.ok(out.error);
  assert.match(out.error, /disease|condition|eczema/i);
  // The queue's own stored-copy gate agrees: this copy could never ship.
  assert.notEqual(seoCopyViolationsForItem({ proposed_meta: eczema }), null);
});

test('C1: a body item records the article and blog its live body was read from', async () => {
  const deps = makeDeps();
  await buildGrowthItems([buyRec('post')], deps, NOW);
  const item = readItem(deps, 'growth-buy-box-post-20261129');
  assert.equal(item.shopify_article_id, 11);
  assert.equal(item.shopify_blog_id, 22);
});

test('C1: a live body with no article id is downgraded, nothing written', async () => {
  const deps = makeDeps({ liveBody: async () => ({ html: BODY }) });
  const r = await buildGrowthItems([buyRec('post')], deps, NOW);
  assert.equal(r.items.length, 0);
  assert.match(r.downgraded[0].reason, /which Shopify article/);
  assert.equal(deps.written.length, 0);
});

test('I5: a serp ledger entry records what the apply writes', async () => {
  const deps = makeDeps();
  const r = await buildGrowthItems([serpRec('post')], deps, NOW);
  assert.equal(r.entries[0].written_title_tag, 'Best Natural Body Lotion for Dry Skin (2026)');
  assert.equal(r.entries[0].written_description_tag, 'A clean coconut oil lotion that absorbs fast.');
});

// ── ranking words, ingredient grounding, link anchor fallbacks ──────────────

const LOTION_CFG = { text: 'organic virgin coconut oil\norganic jojoba\norganic beeswax', names: ['organic virgin coconut oil', 'organic jojoba', 'organic beeswax'] };
const collCtx = {
  currentTitle: 'Non-Toxic Body Lotion – Real Skin Care', sourceTitle: 'Non-Toxic Body Lotion – Real Skin Care',
  currentDescription: 'Shop non-toxic lotion.', bodyHtml: '<p>Our coconut oil lotion for dry skin.</p>',
};
const DRY_RUN_BAD = {
  seo_title: 'Body Lotion for Dry Skin, Paraben-Free',
  seo_description: 'Shea butter and aloe body lotion for dry skin. Plant-based, paraben-free formulas that leave skin feeling soft, smooth and comfortably hydrated all day.',
};

test('ungroundedIngredients flags shea butter and aloe, longest term once', () => {
  const hits = ungroundedIngredients(DRY_RUN_BAD.seo_description, LOTION_CFG.text);
  assert.deepEqual(hits.sort(), ['aloe', 'shea butter']);
});

test('ungroundedIngredients passes a grounded ingredient and skips absence statements', () => {
  assert.deepEqual(ungroundedIngredients('Coconut oil lotion with jojoba', LOTION_CFG.text), []);
  assert.deepEqual(ungroundedIngredients('Fluoride-free toothpaste, no glycerin, without zinc', LOTION_CFG.text), []);
  assert.deepEqual(ungroundedIngredients('Toothpaste with xylitol', LOTION_CFG.text), ['xylitol']);
});

test('the 2026-11-29 dry-run copy is refused: dropped ranking words and invented ingredients', async () => {
  const client = fakeClient(DRY_RUN_BAD, DRY_RUN_BAD);
  const out = await makeSerpCopyGenerator({ client, ingredientConfig: LOTION_CFG })(page('non-toxic-body-lotion', 'collection'), serpRec('non-toxic-body-lotion', 'collection'), collCtx);
  assert.ok(out.error);
  assert.match(out.error, /drops ranking words: non-toxic/);
  const retry = client.calls[1].messages[0].content;
  assert.match(retry, /"shea butter"/);
  assert.match(retry, /"aloe"/);
  assert.match(retry, /must keep every one of these words: non-toxic, body, lotion/);
  // The first prompt states both rules up front.
  const first = client.calls[0].messages[0].content;
  assert.match(first, /Keep these ranking words in the title, in any order: non-toxic, body, lotion/);
  assert.match(first, /Name only ingredients from this list \(the page text may be wrong about ingredients\): organic virgin coconut oil, organic jojoba, organic beeswax/);
});

test('copy naming coconut oil and keeping the ranking words passes', async () => {
  const good = { seo_title: 'Non-Toxic Body Lotion (Fragrance-Free)', seo_description: 'Coconut oil and jojoba body lotion for dry skin, made without synthetic fragrance.' };
  const client = fakeClient(good);
  const out = await makeSerpCopyGenerator({ client, ingredientConfig: LOTION_CFG })(page('non-toxic-body-lotion', 'collection'), serpRec('non-toxic-body-lotion', 'collection'), collCtx);
  assert.equal(out.error, undefined);
  assert.equal(out.seo_title, good.seo_title);
  assert.equal(client.calls.length, 1);
});

test('the real config grounds coconut oil and not shea', () => {
  const grounded = readFileSync(new URL('../../config/ingredients.json', import.meta.url), 'utf8');
  assert.deepEqual(ungroundedIngredients('coconut oil lotion', grounded), []);
  assert.deepEqual(ungroundedIngredients('shea lotion', grounded), ['shea']);
});

test('planSerp passes the title_tag as the ranking-word source', async () => {
  let seen;
  const deps = makeDeps({ generateSerpCopy: async (p, r, c) => { seen = c; return { seo_title: 'x', seo_description: 'y' }; } });
  await buildGrowthItems([serpRec('a')], deps, NOW);
  assert.equal(seen.sourceTitle, 'Old Title Tag');
});

test('linkAnchorCandidates orders model anchor, title, handle, stripped handle', () => {
  assert.deepEqual(linkAnchorCandidates('our foaming soap', 'Organic Foaming Hand Soap', 'organic-foaming-hand-soap'),
    ['our foaming soap', 'Organic Foaming Hand Soap', 'foaming hand soap', 'Hand Soap']);
});

test('link falls back to the target title when the model anchor is absent', async () => {
  const deps = makeDeps({
    liveBody: async () => ({ html: '<p>Try a coconut lotion after the shower.</p>', articleId: 11, blogId: 22 }),
    targetTitle: async () => 'Coconut Lotion',
  });
  const r = await buildGrowthItems([linkRec('post', 'our SLS-free coconut oil lotion')], deps, NOW);
  assert.equal(r.items.length, 1);
  const item = readItem(deps, 'growth-link-post-20261129');
  assert.equal(item.anchor_used, 'Coconut Lotion');
  assert.match(readFileSync(item.refreshed_html_path, 'utf8'), /<a href="[^"]+coconut-lotion" title="Coconut Lotion">coconut lotion<\/a>/);
  assert.match(item.summary.what_changed, /linked "Coconut Lotion"/);
});

test('link falls back to the handle phrase without a leading organic', async () => {
  const deps = makeDeps({
    liveBody: async () => ({ html: '<p>Keep a foaming hand soap by the sink.</p>', articleId: 11, blogId: 22 }),
    targetTitle: async () => 'Organic Foaming Hand Soap (3 Pack)',
  });
  const rec = { ...linkRec('post', 'organic foaming hand soap'), targetPage: page('organic-foaming-hand-soap', 'product') };
  const r = await buildGrowthItems([rec], deps, NOW);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].anchor_used, 'foaming hand soap');
});

test('link with no applicable anchor at all is downgraded', async () => {
  const deps = makeDeps({ targetTitle: async () => 'Coconut Lotion' });
  const rec = { ...linkRec('post', 'shea butter cream'), targetPage: page('rose-cream', 'product') };
  const r = await buildGrowthItems([rec], deps, NOW);
  assert.equal(r.items.length, 0);
  assert.match(r.downgraded[0].reason, /no safe prose occurrence of "shea butter cream"/);
  assert.deepEqual(deps.written, []);
});

// ── review rulings ──────────────────────────────────────────────────────────

test('negated lists: a term inside a no/without/free-of list is not a claim', () => {
  assert.deepEqual(ungroundedIngredients('Lotion free of parabens and aloe.', LOTION_CFG.text), []);
  assert.deepEqual(ungroundedIngredients('Made without added fragrance or shea.', LOTION_CFG.text), []);
  assert.deepEqual(ungroundedIngredients('Free of parabens, made with aloe.', LOTION_CFG.text), ['aloe']);
  assert.deepEqual(ungroundedIngredients('No parabens. Rich in shea.', LOTION_CFG.text), ['shea']);
  assert.deepEqual(ungroundedIngredients('Zero waste shea butter lotion', LOTION_CFG.text), ['shea butter']);
  assert.deepEqual(ungroundedIngredients('Without synthetic fragrance, our shea butter lotion soothes', LOTION_CFG.text), ['shea butter']);
  assert.deepEqual(ungroundedIngredients('No added aloe', LOTION_CFG.text), []);
  assert.deepEqual(ungroundedIngredients('Without parabens, soothes with aloe', LOTION_CFG.text), ['aloe']);
});

test('new terms are covered (cocoa, mango butter, castor, chamomile, vanilla, lemon, witch hazel, green tea, salicylic)', () => {
  const hits = ungroundedIngredients('cocoa, mango butter, castor, chamomile, vanilla, lemon, witch hazel, green tea and salicylic', LOTION_CFG.text);
  assert.deepEqual(hits.sort(), ['castor', 'chamomile', 'cocoa', 'green tea', 'lemon', 'mango butter', 'salicylic', 'vanilla', 'witch hazel']);
});

test('ingredients ground on the page family when known, all families when not', async () => {
  const cfg = loadIngredientConfig();
  assert.equal(ingredientFamilyFor(page('non-toxic-body-lotion', 'collection'), 'Non-Toxic Body Lotion', cfg), 'lotion');
  assert.equal(ingredientFamilyFor(page('coconut-lotion', 'product'), 'Whatever', cfg), 'lotion');
  assert.equal(ingredientFamilyFor(page('gift-ideas', 'collection'), 'Gift Ideas', cfg), null);
  assert.equal(ingredientFamilyFor(page('deodorant-lotion-set', 'collection'), 'Deodorant & Lotion Set', cfg), null);
  assert.equal(ingredientFamilyFor(page('rose-floral-lotion', 'collection'), 'Rose Floral Lotion', cfg), 'lotion');
  assert.equal(ingredientFamilyFor(page('foaming-hand-soap', 'collection'), 'Foaming Hand Soap', cfg), 'liquid_soap');
  // Beeswax is in the cream and lip balm, not the lotion: refused on a lotion page.
  const bees = { seo_title: 'Non-Toxic Body Lotion (Fragrance-Free)', seo_description: 'A beeswax body lotion for dry skin, made without synthetic fragrance or dyes at all.' };
  const c1 = fakeClient(bees, bees);
  const out = await makeSerpCopyGenerator({ client: c1 })(page('non-toxic-body-lotion', 'collection'), serpRec('non-toxic-body-lotion', 'collection'), collCtx);
  assert.ok(out.error);
  assert.match(out.error, /beeswax/);
  // Unknown family: all families ground it.
  const giftCtx = { ...collCtx, currentTitle: 'Gift Ideas – Real Skin Care', sourceTitle: 'Gift Ideas – Real Skin Care' };
  const gift = { seo_title: 'Gift Ideas (Fragrance-Free Picks)', seo_description: 'Beeswax lip balm and coconut oil gifts for anyone with dry skin, made without synthetic fragrance.' };
  const c2 = fakeClient(gift);
  const ok = await makeSerpCopyGenerator({ client: c2 })(page('gift-ideas', 'collection'), serpRec('gift-ideas', 'collection'), giftCtx);
  assert.equal(ok.error, undefined, ok.error);
});

test('a standalone year in the old title is never a required ranking word', async () => {
  const yrCtx = { ...collCtx, currentTitle: 'Best Body Lotion 2025 – Real Skin Care', sourceTitle: 'Best Body Lotion 2025 – Real Skin Care' };
  const good = { seo_title: 'Body Lotion for Dry Skin (Fragrance-Free)', seo_description: 'Coconut oil and jojoba body lotion for dry skin, made without synthetic fragrance.' };
  const client = fakeClient(good);
  const out = await makeSerpCopyGenerator({ client, ingredientConfig: LOTION_CFG })(page('best-body-lotion', 'article'), serpRec('best-body-lotion'), yrCtx);
  assert.equal(out.error, undefined, out.error);
  assert.doesNotMatch(client.calls[0].messages[0].content, /ranking words in the title, in any order: [^\n]*2025/);
});

test('fallback anchors need two words', () => {
  assert.deepEqual(linkAnchorCandidates('our lotion pick', 'Lotion', 'lotion'), ['our lotion pick']);
});

test('alreadyLinks matches the target path on any host', () => {
  const t = page('coconut-lotion', 'product');
  assert.equal(alreadyLinks('<a href="https://realskincare-com.myshopify.com/products/coconut-lotion?v=1">x</a>', t), true);
  assert.equal(alreadyLinks('<a href="/products/coconut-lotion-2">x</a>', t), false);
});

test('no fallback anchor when the article already links to the target', async () => {
  const deps = makeDeps({
    liveBody: async () => ({ html: '<p>See <a href="/products/coconut-lotion">this</a>. A coconut lotion helps.</p>', articleId: 11, blogId: 22 }),
    targetTitle: async () => 'Coconut Lotion',
  });
  const r = await buildGrowthItems([linkRec('post', 'our SLS-free coconut oil lotion')], deps, NOW);
  assert.equal(r.items.length, 0);
  assert.match(r.downgraded[0].reason, /no safe prose occurrence/);
});

// ── distinctness judged without the required ranking words ───────────────────

test('distinctness ignores the ranking words and brand: the 2026-11-29 zero-output case', () => {
  const orig = 'Non-Toxic Body Lotion – Real Skin Care';
  const keep = ['non-toxic', 'body', 'lotion'];
  const good = distinctnessIgnoringRankingWords(orig, 'Non-Toxic Body Lotion for Dry, Sensitive Skin', 'Shop non-toxic lotion.', 'Coconut oil lotion for dry, sensitive skin.', keep);
  assert.equal(good.ok, true, good.reasons.join('; '));
  const bad = distinctnessIgnoringRankingWords(orig, 'Body Lotion, Non-Toxic', 'Shop non-toxic lotion.', 'Coconut oil lotion.', keep);
  assert.equal(bad.ok, false);
  assert.ok(bad.reasons.some((r) => /add at least two new descriptive words/.test(r)), bad.reasons.join('; '));
});

test('with free words on both sides the paraphrase ceiling still applies', () => {
  const d = distinctnessIgnoringRankingWords('Body Lotion for Dry Cracked Hands', 'Body Lotion for Cracked Dry Hands (Unscented)', '', '', ['body', 'lotion']);
  assert.equal(d.ok, false);
  assert.ok(d.reasons.some((r) => /paraphrase/.test(r)));
});

test('the generator accepts a ranking-word-keeping rewrite of a title made only of ranking words', async () => {
  // 41 characters, so it renders within 60 and spends no length retry.
  const good = { seo_title: 'Non-Toxic Body Lotion for Dry, Rough Skin', seo_description: 'Coconut oil and jojoba body lotion for dry, rough skin, made without synthetic fragrance.' };
  const client = fakeClient(good);
  const out = await makeSerpCopyGenerator({ client, ingredientConfig: LOTION_CFG })(page('non-toxic-body-lotion', 'collection'), serpRec('non-toxic-body-lotion', 'collection'), collCtx);
  assert.equal(out.error, undefined, out.error);
  assert.equal(client.calls.length, 1);
});

// ── link anchor sub-phrases ──────────────────────────────────────────────────

test('productNounTails: 2-4 word tails ending in the product noun, filler-led tails skipped', () => {
  assert.deepEqual(productNounTails('Organic Foaming Hand Soap'), ['Foaming Hand Soap', 'Hand Soap']);
  assert.deepEqual(productNounTails('Coconut Oil Toothpaste'), ['Coconut Oil Toothpaste']);
  assert.deepEqual(productNounTails('Shea Body Butter Bar'), ['Shea Body Butter Bar', 'Body Butter Bar']);
  assert.deepEqual(productNounTails('Organic Foaming Hand Soap (3 Pack)'), ['Foaming Hand Soap', 'Hand Soap']);
  assert.deepEqual(productNounTails('The Best Soap'), []);
  assert.deepEqual(productNounTails('Soap'), []);
});

test('link falls back to a title sub-phrase: "hand soap" for Organic Foaming Hand Soap', async () => {
  const deps = makeDeps({
    liveBody: async () => ({ html: '<p>Wash with a gentle hand soap before you moisturize.</p>', articleId: 11, blogId: 22 }),
    targetTitle: async () => 'Organic Foaming Hand Soap',
  });
  const rec = { ...linkRec('post', 'organic foaming hand soap'), targetPage: page('organic-foaming-hand-soap', 'product') };
  const r = await buildGrowthItems([rec], deps, NOW);
  assert.equal(r.items.length, 1, r.downgraded[0]?.reason);
  assert.equal(r.items[0].anchor_used, 'Hand Soap');
  assert.match(readFileSync(r.items[0].refreshed_html_path, 'utf8'), /<a href="[^"]+organic-foaming-hand-soap" title="Organic Foaming Hand Soap">hand soap<\/a>/);
});

test('link falls back to the title for Coconut Oil Toothpaste', async () => {
  const deps = makeDeps({
    liveBody: async () => ({ html: '<p>Many readers switch to a coconut oil toothpaste.</p>', articleId: 11, blogId: 22 }),
    targetTitle: async () => 'Coconut Oil Toothpaste',
  });
  const rec = { ...linkRec('post', 'our SLS-free coconut oil toothpaste'), targetPage: page('coconut-oil-toothpaste', 'product') };
  const r = await buildGrowthItems([rec], deps, NOW);
  assert.equal(r.items.length, 1, r.downgraded[0]?.reason);
  assert.equal(r.items[0].anchor_used, 'Coconut Oil Toothpaste');
});

test('sub-phrase fallbacks are skipped when the article already links the target', async () => {
  const deps = makeDeps({
    liveBody: async () => ({ html: '<p><a href="/products/organic-foaming-hand-soap">x</a> and a gentle hand soap.</p>', articleId: 11, blogId: 22 }),
    targetTitle: async () => 'Organic Foaming Hand Soap',
  });
  const rec = { ...linkRec('post', 'organic foaming hand soap'), targetPage: page('organic-foaming-hand-soap', 'product') };
  const r = await buildGrowthItems([rec], deps, NOW);
  assert.equal(r.items.length, 0);
});

// ── generic fallback anchor context ──────────────────────────────────────────

const lotionTarget = (over = {}) => ({
  liveBody: async () => ({ html: '<p>Some prose.</p>', articleId: 11, blogId: 22 }),
  targetTitle: async () => 'Organic Coconut Body Lotion',
  ...over,
});
const lotionRec = () => ({ ...linkRec('post', 'organic coconut body lotion'), targetPage: page('organic-coconut-body-lotion', 'product') });

test('a generic fallback after a brand name is refused: "Dove body lotion"', async () => {
  const deps = makeDeps(lotionTarget({ liveBody: async () => ({ html: '<p>Many people grab Dove body lotion first.</p>', articleId: 11, blogId: 22 }) }));
  const r = await buildGrowthItems([lotionRec()], deps, NOW);
  assert.equal(r.items.length, 0);
  assert.match(r.downgraded[0].reason, /no safe prose occurrence/);
});

test('a generic fallback after a possessive is refused', () => {
  const before = '<p>I tried Bronner\'s hand soap once.</p>';
  const after = '<p>I tried Bronner\'s <a href="/products/x" title="X">hand soap</a> once.</p>';
  assert.match(genericAnchorContextProblem(before, after, []), /possessive/);
});

test('"a gentle hand soap" applies via the generic fallback', async () => {
  const deps = makeDeps({
    liveBody: async () => ({ html: '<p>Wash with a gentle hand soap before you moisturize.</p>', articleId: 11, blogId: 22 }),
    targetTitle: async () => 'Organic Foaming Hand Soap',
  });
  const rec = { ...linkRec('post', 'organic foaming hand soap'), targetPage: page('organic-foaming-hand-soap', 'product') };
  const r = await buildGrowthItems([rec], deps, NOW);
  assert.equal(r.items.length, 1, r.downgraded[0]?.reason);
  assert.equal(r.items[0].anchor_used, 'Hand Soap');
});

test('a generic fallback in a sentence naming a competitor is refused', async () => {
  const deps = makeDeps({
    liveBody: async () => ({ html: '<p>If you liked the hand soap from Native, read on.</p>', articleId: 11, blogId: 22 }),
    targetTitle: async () => 'Organic Foaming Hand Soap',
  });
  const rec = { ...linkRec('post', 'organic foaming hand soap'), targetPage: page('organic-foaming-hand-soap', 'product') };
  const r = await buildGrowthItems([rec], deps, NOW);
  assert.equal(r.items.length, 0);
  const html = '<p>If you liked the <a href="/x" title="x">hand soap</a> from Native, read on.</p>';
  assert.match(genericAnchorContextProblem('<p>If you liked the hand soap from Native, read on.</p>', html, [{ name: 'Native', domain: 'nativecos.com' }]), /competitor Native/);
});

test('a sentence-initial capital word does not block a generic fallback', () => {
  const before = '<p>Ok. Gentle hand soap works.</p>';
  const after = '<p>Ok. Gentle <a href="/x" title="x">hand soap</a> works.</p>';
  assert.equal(genericAnchorContextProblem(before, after, []), null);
});

// ---- link opportunities (lib/growth-link-opportunities.js) ----
const oppRec = (over = {}) => ({
  ...linkRec('post', 'foaming hand soap'),
  targetPage: { ...page('organic-foaming-hand-soap', 'product'), title: 'Organic Foaming Hand Soap' },
  opportunity: 1, opportunity_sentence: 'A gentle foaming hand soap keeps hands soft.',
  ...over,
});

test('a link item is built from the opportunity anchor against the live body and records the sentence', async () => {
  const deps = makeDeps({ liveBody: async () => ({ html: '<p>A gentle foaming hand soap keeps hands soft.</p>', articleId: 11, blogId: 22 }) });
  const r = await buildGrowthItems([oppRec()], deps, NOW);
  assert.equal(r.items.length, 1, r.downgraded[0]?.reason);
  const item = r.items[0];
  assert.equal(item.anchor_used, 'foaming hand soap');
  assert.equal(item.opportunity_sentence, 'A gentle foaming hand soap keeps hands soft.');
  assert.match(readFileSync(item.refreshed_html_path, 'utf8'), /<a href="https:\/\/www\.realskincare\.com\/products\/organic-foaming-hand-soap" title="Organic Foaming Hand Soap">foaming hand soap<\/a>/);
});

test('an opportunity anchor that now sits in a competitor sentence on the live body is refused', async () => {
  const deps = makeDeps({ liveBody: async () => ({ html: '<p>Native also sells a foaming hand soap.</p>', articleId: 11, blogId: 22 }) });
  const r = await buildGrowthItems([oppRec()], deps, NOW);
  assert.equal(r.items.length, 0);
  assert.match(r.downgraded[0].reason, /no safe prose occurrence/);
});

test('productNounTails and the context guard live in lib/growth-link-opportunities.js (one copy)', async () => {
  const src = readFileSync(new URL('../../lib/growth-actions.js', import.meta.url), 'utf8');
  assert.ok(!/const TAIL_BAD_START/.test(src));
  assert.ok(!/const BLOCK_END/.test(src));
  assert.match(src, /from '\.\/growth-link-opportunities\.js'/);
});

test('the distinctness reason names the words counted and says what to add', () => {
  const d = distinctnessIgnoringRankingWords('Non-Toxic Body Lotion – Real Skin Care', 'Non-Toxic Body Lotion Natural', '', '', ['non-toxic', 'body', 'lotion']);
  const why = d.reasons.find((r) => /adds only/.test(r));
  assert.ok(why, d.reasons.join('; '));
  assert.match(why, /"natural"/);
  assert.match(why, /non-toxic, body, lotion/);
  assert.match(why, /at least two new descriptive words/);
  assert.doesNotMatch(why, /Dry, Sensitive/);
  assert.match(why, /true for this page/);
  const none = distinctnessIgnoringRankingWords('', 'Natural', '', '', []).reasons.find((r) => /adds only/.test(r));
  assert.ok(none && !/required words \(/.test(none), none);
});

test('a page body naming shea and aloe does not ground copy: only config does', async () => {
  const bad = { seo_title: 'Non-Toxic Body Lotion', seo_description: 'Non-toxic body lotion with shea butter and aloe. Plant-based, paraben-free formulas that leave skin soft, smooth and comfortably hydrated all day.' };
  const ctx = { ...collCtx, bodyHtml: '<p>Plant-based ingredients like shea butter, coconut oil, and aloe vera.</p>' };
  const client = fakeClient(bad, bad);
  const out = await makeSerpCopyGenerator({ client, ingredientConfig: LOTION_CFG })(page('non-toxic-body-lotion', 'collection'), serpRec('non-toxic-body-lotion', 'collection'), ctx);
  assert.match(out.error || '', /ungrounded-ingredient/);
  assert.match(client.calls[1].messages[0].content, /"shea butter"/);
  assert.match(client.calls[1].messages[0].content, /"aloe"/);
});

test('copy naming coconut oil and jojoba passes even with a wrong body', async () => {
  const good = { seo_title: 'Non-Toxic Body Lotion (Fragrance-Free)', seo_description: 'Coconut oil and jojoba body lotion for dry skin, made without synthetic fragrance.' };
  const ctx = { ...collCtx, bodyHtml: '<p>Contains shea butter and aloe vera.</p>' };
  const out = await makeSerpCopyGenerator({ client: fakeClient(good), ingredientConfig: LOTION_CFG })(page('non-toxic-body-lotion', 'collection'), serpRec('non-toxic-body-lotion', 'collection'), ctx);
  assert.equal(out.error, undefined);
});
