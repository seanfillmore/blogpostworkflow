import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  findLinkOpportunities, GENERIC_COLLECTION_HANDLES, targetAnchors, productNounTails,
  anchorContextProblem, SCORE, linkContext, plainText,
} from '../../lib/growth-link-opportunities.js';

const SITE = 'https://www.realskincare.com';
const src = (handle, bodyHtml, extra = {}) => ({ handle, path: `/blogs/news/${handle}`, url: `${SITE}/blogs/news/${handle}`, bodyHtml, ...extra });
const tgt = (handle, title, resourceType = 'product') => {
  const path = resourceType === 'product' ? `/products/${handle}` : `/collections/${handle}`;
  return { handle, path, url: `${SITE}${path}`, title, resourceType };
};
const COMPETITORS = [{ name: 'Dove', domain: 'dove.com' }, { name: 'Native', domain: 'nativecos.com' }];
const SOAP = tgt('organic-foaming-hand-soap', 'Organic Foaming Hand Soap');
const LOTION = tgt('coconut-lotion', 'Coconut Body Lotion');

test('finds an opportunity at a prose mention, with sentence and position', () => {
  const body = '<p>Washing often dries hands. A gentle foaming hand soap keeps them soft.</p><p>More text here to pad the article out a bit further.</p>';
  const [o, ...rest] = findLinkOpportunities({ sources: [src('dry-hands', body)], targets: [SOAP], competitors: COMPETITORS });
  assert.equal(rest.length, 0);
  assert.equal(o.n, 1);
  assert.equal(o.anchor.toLowerCase(), 'foaming hand soap');
  assert.deepEqual(o.source, { handle: 'dry-hands', path: '/blogs/news/dry-hands', url: `${SITE}/blogs/news/dry-hands` });
  assert.equal(o.target.path, '/products/organic-foaming-hand-soap');
  assert.equal(o.target.title, 'Organic Foaming Hand Soap');
  assert.equal(o.target.resourceType, 'product');
  assert.match(o.sentence, /A gentle foaming hand soap keeps them soft/);
  assert.ok(o.sentence.length <= 200);
  assert.ok(o.position > 0 && o.position < 0.5, String(o.position));
  assert.ok(Number.isFinite(o.score));
});

test('skips mentions inside headings, existing links and scripts', () => {
  const body = '<script type="application/ld+json">{"name":"foaming hand soap"}</script><h2>Foaming hand soap</h2><p>Try <a href="/x">foaming hand soap</a> today.</p>';
  assert.deepEqual(findLinkOpportunities({ sources: [src('a', body)], targets: [SOAP], competitors: COMPETITORS }), []);
});

test('skips a competitor sentence and "Dove body lotion"', () => {
  const comp = '<p>Native makes a coconut body lotion too.</p>';
  const brand = '<p>I used to buy Dove body lotion every week.</p>';
  const t = tgt('body-lotion', 'Body Lotion');
  assert.deepEqual(findLinkOpportunities({ sources: [src('a', comp)], targets: [LOTION], competitors: COMPETITORS }), []);
  assert.deepEqual(findLinkOpportunities({ sources: [src('b', brand)], targets: [t], competitors: COMPETITORS }), []);
});

test('skips a target in the source\'s supplied linked list (trusted as supplied)', () => {
  const body = '<p>A gentle foaming hand soap is best.</p>';
  assert.deepEqual(findLinkOpportunities({ sources: [src('a', body, { linked: ['/products/organic-foaming-hand-soap'] })], targets: [SOAP], competitors: [] }), []);
  assert.equal(findLinkOpportunities({ sources: [src('a', body)], targets: [SOAP], competitors: [] }).length, 1);
});

test('the opportunities module does not import lib/growth-candidates.js (no cycle)', () => {
  const code = readFileSync(new URL('../../lib/growth-link-opportunities.js', import.meta.url), 'utf8');
  assert.ok(!/from\s+['"]\.\/growth-candidates\.js['"]/.test(code));
});

test('shared guard: script and style text is not measured; the sentence keeps its closing punctuation once', () => {
  const before = '<script type="application/ld+json">{"name":"Dove"}</script><style>.x{}</style><p>Try a gentle hand soap today.</p>';
  const after = before.replace('hand soap', '<a href="/x" title="x">hand soap</a>');
  const ctx = linkContext(before, after);
  assert.equal(ctx.sentence, 'Try a gentle hand soap today.');
  assert.ok(ctx.position > 0.3 && ctx.position < 0.6, String(ctx.position));
  // "Dove" sits only inside the JSON-LD, so it is no competitor sentence.
  assert.equal(anchorContextProblem(before, after, [{ name: 'Dove', domain: 'dove.com' }]), null);
  assert.ok(!plainText('<p>Done today.</p><p>Next.</p>').includes('..'));
});

test('a target whose anchor words appear nowhere in the body is skipped before any scan', () => {
  const body = '<p>Nothing relevant here at all.</p>';
  assert.deepEqual(findLinkOpportunities({ sources: [src('a', body)], targets: [SOAP, LOTION], competitors: [] }), []);
});

test('excludes generic collections', () => {
  for (const h of ['all', 'all-products', 'frontpage', 'on-sale', 'sale', 'best-sellers', 'bestsellers', 'new', 'new-arrivals', 'featured']) {
    assert.ok(GENERIC_COLLECTION_HANDLES.includes(h), h);
  }
  const body = '<p>Browse all products and see our best sellers here.</p>';
  const targets = [tgt('all-products', 'All Products', 'collection'), tgt('best-sellers', 'Best Sellers', 'collection')];
  assert.deepEqual(findLinkOpportunities({ sources: [src('a', body)], targets, competitors: [] }), []);
});

test('respects maxPerSource and maxTotal', () => {
  const body = '<p>A coconut body lotion, a foaming hand soap, a coconut oil toothpaste and a natural lip balm.</p>';
  const targets = [LOTION, SOAP, tgt('coconut-oil-toothpaste', 'Coconut Oil Toothpaste'), tgt('lip-balm', 'Natural Lip Balm')];
  const one = findLinkOpportunities({ sources: [src('a', body)], targets, competitors: [], maxPerSource: 2 });
  assert.equal(one.length, 2);
  const many = findLinkOpportunities({ sources: [src('a', body), src('b', body), src('c', body)], targets, competitors: [], maxPerSource: 3, maxTotal: 5 });
  assert.equal(many.length, 5);
  assert.deepEqual(many.map((o) => o.n), [1, 2, 3, 4, 5]);
  for (const h of ['a', 'b', 'c']) assert.ok(many.filter((o) => o.source.handle === h).length <= 3);
});

test('sorting: a not-converting source with a same-cluster target ranks first', () => {
  const body = '<p>Some padding text to begin the article. A coconut body lotion helps. Also a foaming hand soap.</p>';
  const sources = [src('hand-soap-guide', body), src('best-lotion-tips', body)];
  const opps = findLinkOpportunities({
    sources, targets: [SOAP, LOTION], competitors: [],
    signals: { notConverting: new Set(['/blogs/news/best-lotion-tips']), clusterRank: { lotion: 1, soap: 2 } },
  });
  assert.equal(opps[0].source.handle, 'best-lotion-tips');
  assert.equal(opps[0].target.handle, 'coconut-lotion');
  const expected = SCORE.NOT_CONVERTING + SCORE.CLUSTER_RANK[1] + SCORE.SAME_CLUSTER + SCORE.PER_EXTRA_WORD * 1;
  assert.equal(opps[0].score, expected);
  for (let i = 1; i < opps.length; i++) assert.ok(opps[i - 1].score >= opps[i].score);
});

test('the early-position bonus applies at position <= 0.33', () => {
  const pad = '<p>' + 'Padding words go here. '.repeat(30) + '</p>';
  const early = findLinkOpportunities({ sources: [src('a', `<p>A foaming hand soap.</p>${pad}`)], targets: [SOAP], competitors: [] })[0];
  const late = findLinkOpportunities({ sources: [src('a', `${pad}<p>A foaming hand soap.</p>`)], targets: [SOAP], competitors: [] })[0];
  assert.equal(early.score - late.score, SCORE.EARLY_POSITION);
});

test('targetAnchors: title head, handle words, noun tails; 2+ words; longest first', () => {
  const a = targetAnchors({ title: 'Organic Foaming Hand Soap (3 Pack)', handle: 'organic-foaming-hand-soap' });
  assert.equal(a[0].toLowerCase(), 'organic foaming hand soap');
  assert.ok(a.map((x) => x.toLowerCase()).includes('hand soap'));
  assert.ok(a.every((x) => x.split(/\s+/).length >= 2));
  assert.deepEqual(targetAnchors({ title: 'Soap', handle: 'soap' }), []);
});

test('productNounTails and anchorContextProblem are exported from here', () => {
  assert.deepEqual(productNounTails('Organic Foaming Hand Soap'), ['Foaming Hand Soap', 'Hand Soap']);
  const before = "<p>Try Dr. Bronner's hand soap.</p>";
  const after = "<p>Try Dr. Bronner's <a href=\"/x\">hand soap</a>.</p>";
  assert.match(anchorContextProblem(before, after, []), /possessive/);
});

test('a source with no body and a target with the source path produce nothing', () => {
  assert.deepEqual(findLinkOpportunities({ sources: [src('a', null)], targets: [SOAP], competitors: [] }), []);
  assert.deepEqual(findLinkOpportunities({ sources: [], targets: [SOAP] }), []);
});

// ── bundle / pack exclusions ────────────────────────────────────────────────
import { bundleLinkExclusions } from '../../lib/growth-link-opportunities.js';

const CFG = {
  bundles: [{ handle: 'sensitive-skin-starter-set' }],
  ladders: [{ base: 'coconut-lotion', tiers: ['coconut-lotion', 'coconut-lotion-2-pack', 'coconut-lotion-4-pack'] }],
};
const LOTION_BODY = '<p>Try a coconut body lotion daily. Our coconut lotion 2 pack saves money too.</p><p>Padding text to make this longer for position.</p>';

test('bundleLinkExclusions: bundle handles and non-base tiers excluded, base kept', () => {
  const { excludedTargetHandles, ladders } = bundleLinkExclusions(CFG);
  assert.deepEqual(excludedTargetHandles, ['coconut-lotion-2-pack', 'coconut-lotion-4-pack', 'sensitive-skin-starter-set']);
  assert.equal(ladders.length, 1);
});

test('bundleLinkExclusions: missing or malformed config gives empties', () => {
  for (const c of [null, undefined, {}, { bundles: 'x', ladders: [{ base: 'a' }] }]) {
    assert.deepEqual(bundleLinkExclusions(c), { excludedTargetHandles: [], ladders: [] });
  }
});

test('pack listings are never link targets', () => {
  const pack = tgt('coconut-lotion-2-pack', 'Coconut Lotion 2 Pack');
  const ex = bundleLinkExclusions(CFG);
  const without = findLinkOpportunities({ sources: [src('a', LOTION_BODY)], targets: [pack] });
  assert.ok(without.length > 0, 'precondition: pack would be linked');
  assert.equal(findLinkOpportunities({ sources: [src('a', LOTION_BODY)], targets: [pack], ...ex }).length, 0);
});

test('base product is treated as linked when a source links one of its tiers', () => {
  const ex = bundleLinkExclusions(CFG);
  const base = tgt('coconut-lotion', 'Coconut Body Lotion');
  const linkedPack = src('a', LOTION_BODY, { linked: ['/products/coconut-lotion-2-pack'] });
  assert.equal(findLinkOpportunities({ sources: [linkedPack], targets: [base], ...ex }).length, 0);
  assert.ok(findLinkOpportunities({ sources: [src('a', LOTION_BODY)], targets: [base], ...ex }).length > 0);
});

test('unrelated products are unaffected by exclusions', () => {
  const ex = bundleLinkExclusions(CFG);
  const body = '<p>A gentle foaming hand soap keeps them soft.</p><p>More text here to pad the article out a bit further.</p>';
  assert.equal(findLinkOpportunities({ sources: [src('a', body, { linked: ['/products/coconut-lotion-2-pack'] })], targets: [SOAP], ...ex }).length, 1);
});

test('anchors must contain a product noun: the long lotion title never yields "clean ingredients"', () => {
  const t = tgt('non-toxic-body-lotion', 'Non-Toxic Body Lotion Made With Only 6 Clean Ingredients');
  const anchors = targetAnchors(t).map((a) => a.toLowerCase());
  assert.ok(anchors.includes('body lotion'));
  assert.ok(anchors.includes('non-toxic body lotion'));
  for (const a of anchors) assert.ok(/lotion/.test(a), a);
  assert.ok(!anchors.some((a) => /clean ingredients/.test(a)));
  assert.deepEqual(productNounTails(t.title), ['Non-Toxic Body Lotion', 'Body Lotion']);
});

test('product-noun anchors: existing shapes hold, no-noun titles yield nothing', () => {
  assert.deepEqual(productNounTails('Organic Foaming Hand Soap'), ['Foaming Hand Soap', 'Hand Soap']);
  assert.deepEqual(productNounTails('Coconut Oil Toothpaste'), ['Coconut Oil Toothpaste']);
  assert.deepEqual(productNounTails('Everyday Essentials Pack'), []);
  assert.deepEqual(targetAnchors(tgt('everyday-essentials', 'Everyday Essentials Pack')), []);
});
