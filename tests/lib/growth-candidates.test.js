import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageFromUrl, candidateUrls, buildCandidates } from '../../lib/growth-candidates.js';

const ok = () => ({ allowed: true });
const facts = (over = {}) => ({
  open: new Set(), mayEdit: ok, ctrProtected: new Set(), heldClusters: new Set(), clusterOf: () => null,
  hasBuyBox: () => false, hasLocalPost: () => true, liveTargets: new Set(['/collections/lotion', '/products/coconut-lotion']), ...over,
});
const art = (h) => ({ path: `/blogs/news/${h}` });
const inputs = (...rows) => ({ seo_impact: { top_revenue: rows } });

test('pageFromUrl handles paths, hosts and nested product paths', () => {
  assert.deepEqual(pageFromUrl('/blogs/news/x'), { handle: 'x', path: '/blogs/news/x', resourceType: 'article' });
  assert.equal(pageFromUrl('https://www.realskincare.com/blogs/news/x?utm=1#a').handle, 'x');
  assert.equal(pageFromUrl('https://realskincare-com.myshopify.com/collections/lotion/').resourceType, 'collection');
  const p = pageFromUrl('/collections/x/products/y');
  assert.equal(p.resourceType, 'product');
  assert.equal(p.handle, 'y');
  assert.equal(p.path, '/products/y');
  assert.equal(pageFromUrl('https://example.com/blogs/news/x'), null);
  assert.equal(pageFromUrl('/'), null);
  assert.equal(pageFromUrl(null), null);
});

test('candidateUrls unions sources in order, deduped by path', () => {
  const urls = candidateUrls({
    seo_impact: { top_revenue: [{ path: '/blogs/news/a' }], not_converting: [{ path: '/blogs/news/b' }], top_growth: [{ path: '/blogs/news/a' }] },
    quick_wins: { candidates: [{ page: 'https://www.realskincare.com/blogs/news/c' }] },
    gsc_opportunity: { rows: [{ url: '/blogs/news/b' }, { url: '/blogs/news/d' }] },
  });
  assert.deepEqual(urls, ['/blogs/news/a', '/blogs/news/b', 'https://www.realskincare.com/blogs/news/c', '/blogs/news/d']);
});

test('candidateUrls reads the real report shapes: quick-wins slug rows, seo-impact paths, keyword-only gsc rows', () => {
  const urls = candidateUrls({
    seo_impact: { top_revenue: [{ path: '/collections/lotion', revenue: 120 }] },
    quick_wins: { generated_at: '2026-11-23', top: [
      { slug: 'best-soap-for-tattoos', title: 'Best Soap for Tattoos', position: 14, impressions: 43827 },
      { slug: 'toothpaste-without-sls', title: 'SLS', position: 9, impressions: 1000 },
    ] },
    gsc_opportunity: { low_ctr: [{ keyword: 'sls free toothpaste', impressions: 900, ctr: 0.004 }] },
  });
  assert.deepEqual(urls, ['/collections/lotion', '/blogs/news/best-soap-for-tattoos', '/blogs/news/toothpaste-without-sls']);
  const c = buildCandidates({ quick_wins: { top: [{ slug: 'best-soap-for-tattoos' }] } }, facts());
  assert.equal(c.serp[0].handle, 'best-soap-for-tattoos');
  assert.equal(c.serp[0].resourceType, 'article');
});

test('mayEdit gets the queue gate target: article handle, else <resourceType>:<handle>', () => {
  const seen = [];
  buildCandidates(inputs(art('a'), { path: '/collections/lotion' }, { path: '/products/coconut-lotion' }, { path: '/pages/about' }), facts({
    mayEdit: (t, k) => { seen.push(`${k}|${t}`); return ok(); },
  }));
  assert.ok(seen.includes('serp|a'));
  assert.ok(seen.includes('enhance|a'));
  assert.ok(seen.includes('serp|collection:lotion'));
  assert.ok(seen.includes('serp|product:coconut-lotion'));
  assert.ok(seen.includes('serp|page:about'));
  assert.ok(!seen.some((x) => x === 'serp|lotion'));
});

test('an eligible article lands in serp, buyBox and link sources, numbered from 1', () => {
  const r = buildCandidates(inputs(art('a'), art('b')), facts());
  for (const list of [r.serp, r.buyBox, r.link.sources]) assert.deepEqual(list.map((c) => c.n), [1, 2]);
  assert.equal(r.serp[0].url, 'https://www.realskincare.com/blogs/news/a');
});

test('open handle is dropped everywhere and recorded', () => {
  const r = buildCandidates(inputs(art('a')), facts({ open: new Set(['a']) }));
  assert.equal(r.serp.length + r.buyBox.length + r.link.sources.length, 0);
  assert.ok(r.excluded.some((e) => e.handle === 'a' && e.action === 'serp' && /open/.test(e.reason)));
});

test('serp drops ctrProtected and serp edit refusals', () => {
  const r = buildCandidates(inputs(art('a'), art('b')), facts({
    ctrProtected: new Set(['a']),
    mayEdit: (h, k) => (h === 'b' && k === 'serp' ? { allowed: false, reason: 'frozen' } : ok()),
  }));
  assert.equal(r.serp.length, 0);
  assert.equal(r.buyBox.length, 2);
  assert.ok(r.excluded.some((e) => e.handle === 'b' && /frozen/.test(e.reason)));
});

test('buyBox needs an article, no existing box, a local post and enhance allowed', () => {
  const r = buildCandidates(inputs(art('has'), art('unk'), art('nolocal'), art('gated'), art('good'), { path: '/collections/lotion' }), facts({
    hasBuyBox: (h) => (h === 'has' ? true : h === 'unk' ? null : false),
    hasLocalPost: (h) => h !== 'nolocal',
    mayEdit: (h, k) => (h === 'gated' && k === 'enhance' ? { allowed: false, reason: 'window' } : ok()),
  }));
  assert.deepEqual(r.buyBox.map((c) => c.handle), ['good']);
});

test('link sources are local articles; targets are live collections/products', () => {
  const r = buildCandidates(inputs(art('a'), art('nolocal'), { path: '/collections/lotion' }, { path: '/collections/dead' }, { path: '/collections/x/products/coconut-lotion' }),
    facts({ hasLocalPost: (h) => h !== 'nolocal' }));
  assert.deepEqual(r.link.sources.map((c) => c.handle), ['a']);
  assert.deepEqual(r.link.targets.map((c) => c.handle), ['lotion', 'coconut-lotion']);
  assert.ok(r.excluded.some((e) => e.handle === 'dead'));
});

test('held clusters drop pages from every list, using hyphen-free text', () => {
  const seen = [];
  const r = buildCandidates(inputs(art('best-toothpaste'), { path: '/collections/lotion' }), facts({
    clusterOf: (t) => { seen.push(t); return t.includes('toothpaste') ? 'toothpaste' : null; },
    heldClusters: new Set(['toothpaste']),
  }));
  assert.ok(seen.includes('best toothpaste'));
  assert.equal(r.serp.some((c) => c.handle === 'best-toothpaste'), false);
  assert.equal(r.link.targets.length, 1);
});

test('13 eligible pages keep 12', () => {
  const rows = Array.from({ length: 13 }, (_, i) => art(`p${i}`));
  const r = buildCandidates(inputs(...rows), facts());
  assert.equal(r.serp.length, 12);
  assert.equal(r.serp[11].n, 12);
});

test('every page excluded leaves every list empty', () => {
  const r = buildCandidates(inputs(art('a'), { path: '/collections/lotion' }), facts({ open: new Set(['a', 'lotion']) }));
  assert.deepEqual([r.serp, r.buyBox, r.link.sources, r.link.targets], [[], [], [], []]);
  assert.ok(r.excluded.length >= 2);
});

test('minor a: a handle shared across resource types is kept once (first wins), the rest excluded', () => {
  const c = buildCandidates(inputs(art('lotion'), { path: '/collections/lotion' }), facts());
  const all = [...c.serp, ...c.buyBox, ...c.link.sources, ...c.link.targets];
  assert.ok(all.every((p) => p.resourceType === 'article'));
  assert.equal(c.serp.length, 1);
  assert.deepEqual(c.excluded.filter((e) => e.reason === 'same handle as another candidate'), [{ handle: 'lotion', action: 'all', reason: 'same handle as another candidate' }]);
});

test('linkedPathsFromHtml canonicalises product and collection links only', async () => {
  const { linkedPathsFromHtml } = await import('../../lib/growth-candidates.js');
  const html = '<a href="https://www.realskincare.com/products/coconut-lotion?v=1">a</a> <a href=\'/collections/best/products/coconut-soap\'>b</a>'
    + ' <a href="/collections/lotion/">c</a> <a href="/blogs/news/x">d</a> <a href="https://example.com/products/z">e</a>';
  assert.deepEqual([...linkedPathsFromHtml(html)].sort(), ['/collections/lotion', '/products/coconut-lotion', '/products/coconut-soap']);
  assert.equal(linkedPathsFromHtml('').size, 0);
});

test('link sources carry what they already link; unknown or throwing -> empty', () => {
  const r = buildCandidates(inputs(art('a'), art('b'), art('c'), { path: '/collections/lotion' }), facts({
    linkedTargets: (h) => {
      if (h === 'a') return new Set(['/products/coconut-lotion']);
      if (h === 'b') throw new Error('unreadable');
      return undefined;
    },
  }));
  assert.deepEqual(r.link.sources.map((s) => [s.handle, s.linked]), [['a', ['/products/coconut-lotion']], ['b', []], ['c', []]]);
  assert.equal(r.link.targets[0].linked, undefined);
});

// ---- link opportunities ----
const SITE_URL = 'https://www.realskincare.com';
const soapTarget = { handle: 'organic-foaming-hand-soap', path: '/products/organic-foaming-hand-soap', url: `${SITE_URL}/products/organic-foaming-hand-soap`, title: 'Organic Foaming Hand Soap', resourceType: 'product' };

test('link.opportunities is empty unless linkSourceBody and linkTargets are supplied', () => {
  const c = buildCandidates(inputs(art('dry-hands')), facts());
  assert.deepEqual(c.link.opportunities, []);
});

test('link.opportunities finds real spots in the link sources\' bodies', () => {
  const c = buildCandidates(inputs(art('dry-hands')), facts({
    linkSourceBody: (h) => (h === 'dry-hands' ? '<p>A gentle foaming hand soap keeps hands soft.</p>' : null),
    linkTargets: [soapTarget, { ...soapTarget, handle: 'all-products', path: '/collections/all-products', url: `${SITE_URL}/collections/all-products`, title: 'All Products', resourceType: 'collection' }],
    competitors: [],
  }));
  assert.equal(c.link.opportunities.length, 1);
  const o = c.link.opportunities[0];
  assert.equal(o.n, 1);
  assert.equal(o.source.path, '/blogs/news/dry-hands');
  assert.equal(o.target.path, '/products/organic-foaming-hand-soap');
});

test('link.opportunities skip targets in a held cluster or with an open recommendation; a throwing body is none', () => {
  const body = () => '<p>A gentle foaming hand soap keeps hands soft.</p>';
  const held = buildCandidates(inputs(art('dry-hands')), facts({
    linkSourceBody: body, linkTargets: [soapTarget], clusterOf: (t) => (/soap/.test(t) ? 'soap' : null), heldClusters: new Set(['soap']),
  }));
  assert.deepEqual(held.link.opportunities, []);
  const open = buildCandidates(inputs(art('dry-hands')), facts({ linkSourceBody: body, linkTargets: [soapTarget], open: new Set(['organic-foaming-hand-soap']) }));
  assert.deepEqual(open.link.opportunities, []);
  const boom = buildCandidates(inputs(art('dry-hands')), facts({ linkSourceBody: () => { throw new Error('x'); }, linkTargets: [soapTarget] }));
  assert.deepEqual(boom.link.opportunities, []);
});

test('opportunity sources carry what their body already links, so a linked target is skipped', () => {
  const c = buildCandidates(inputs(art('dry-hands')), facts({
    linkSourceBody: () => '<p>A gentle foaming hand soap is best. See <a href="https://www.realskincare.com/products/organic-foaming-hand-soap?v=1">ours</a>.</p>',
    linkTargets: [soapTarget], competitors: [],
  }));
  assert.deepEqual(c.link.opportunities, []);
});
