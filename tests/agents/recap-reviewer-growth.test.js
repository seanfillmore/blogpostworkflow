import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReview } from '../../agents/recap-reviewer/index.js';
import { emptyState } from '../../lib/recap-reviewer-state.js';

const AT = (hhmm) => () => new Date(`2026-11-29T${hhmm}:00.000Z`);
const MORNING = AT('11:05');

const PAGE = { n: 1, handle: 'best-lotion', path: '/blogs/news/best-lotion', url: 'https://www.realskincare.com/blogs/news/best-lotion', resourceType: 'article' };
const serpRec = () => ({ move: 'Rewrite the search title of /blogs/news/best-lotion', action: 'serp-copy', candidate: 1, evidence: 'The page has 4,200 impressions.', status: 'agent-doing', page: PAGE });
const askRec = () => ({ move: 'Raise the "Lotion Search" budget', action: 'ask', evidence: 'x', status: 'needs-decision', ask_key: 'lotion search' });

function fakeDeps(over = {}) {
  const calls = [];
  const log = (name, ret) => async (...a) => { calls.push([name, ...a]); return typeof ret === 'function' ? ret(...a) : ret; };
  let state = emptyState();
  const queueDir = mkdtempSync(join(tmpdir(), 'growth-q-'));
  const written = [];
  let ledger = { entries: [], asks: {} };
  const deps = {
    calls, queueDir, written,
    names: () => calls.map((c) => c[0]),
    getLedger: () => ledger,
    setLedger: (l) => { ledger = l; },
    loadState: () => state,
    saveState: (s) => { state = s; },
    collectInputs: async () => ({ entries: [], healthIssues: [], blockedPosts: [], needsDecision: [] }),
    readCrontab: async () => '',
    heartbeat: async () => ({ verdict: { state: 'healthy' }, schedulerProcs: [], browserProcs: [] }),
    listFixCheckouts: async () => [],
    // growth
    loadLedger: () => { calls.push(['loadLedger']); return structuredClone(ledger); },
    saveLedger: (l) => { calls.push(['saveLedger', l]); ledger = l; },
    readQueueItem: (slug) => { try { return JSON.parse(readFileSync(join(queueDir, `${slug}.json`), 'utf8')); } catch { return null; } },
    dismissQueueItem: log('dismissQueueItem', { status: 'dismissed' }),
    measureEntry: async () => ({ window: { from: '2026-10-01', to: '2026-10-29' }, days: 28, clicks: 100, impressions: 9000, ctr: 0.011, position: 8, revenue: 0, orders: 0 }),
    controlDrift: async () => 0,
    revertSerp: log('revertSerp'),
    markQueueItemReverted: log('markQueueItemReverted'),
    gatherGrowthInputs: async () => ({ quick_wins: { top: [{ slug: 'best-lotion' }] }, missing: [] }),
    growthFacts: async () => ({ mayEdit: () => ({ allowed: true }), hasBuyBox: () => true, hasLocalPost: () => true }),
    generateGrowthRecs: log('generateGrowthRecs', { recs: [serpRec(), askRec()], dropped: [] }),
    growthItemDeps: () => ({
      queueDir, refreshDir: queueDir,
      writeFile: (p, t) => { written.push(p); writeFileSync(p, t); },
      liveBody: async () => null,
      resourceFor: async () => ({ resourceId: 555, title: 'Best Lotion', bodyHtml: '<p>Lotion.</p>', metafields: [{ id: 7, namespace: 'global', key: 'title_tag', value: 'Old' }] }),
      generateSerpCopy: async () => ({ seo_title: 'Best Natural Body Lotion for Dry Skin', seo_description: 'A clean coconut oil lotion that absorbs fast.' }),
      injectBuyBox: async () => ({ skipped: true, reason: 'n/a' }),
      postMetaFor: () => null,
      measure: async () => ({ window: { from: '2026-10-31', to: '2026-11-27' }, days: 28, clicks: 40, ctr: 0.01, position: 9 }),
    }),
    writeReport: log('writeReport'),
    writeDryRun: log('writeDryRun'),
    writeDone: log('writeDone'),
    notify: log('notify'),
    ...over,
  };
  return deps;
}

const queueFiles = (deps) => readdirSync(deps.queueDir).filter((f) => f.endsWith('.json'));

test('dry run writes no ledger and no queue file, but reports what it would queue', async () => {
  const deps = fakeDeps();
  const r = await runReview(deps, { apply: false, now: MORNING });
  assert.ok(!deps.names().includes('saveLedger'));
  assert.equal(queueFiles(deps).length, 0);
  assert.equal(deps.written.length, 0);
  assert.equal(r.growth.queued.length, 1);
  assert.equal(r.growth.queued[0].handle, 'best-lotion');
  assert.equal(r.growth.recs.length, 2);
});

test('apply run writes 1 queue item and 1 ledger entry for 1 serp rec, plus the ask history', async () => {
  const deps = fakeDeps();
  const r = await runReview(deps, { apply: true, now: MORNING });
  assert.deepEqual(queueFiles(deps), ['growth-serp-best-lotion-20261129.json']);
  const saved = deps.calls.filter((c) => c[0] === 'saveLedger');
  assert.equal(saved.length, 1);
  const { entries, asks } = saved[0][1];
  assert.equal(entries.length, 1);
  assert.equal(entries[0].queueItem, 'growth-serp-best-lotion-20261129');
  assert.equal(entries[0].resource_id, 555);
  assert.ok(asks['lotion search'], 'the ask is recorded so it is not repeated tomorrow');
  assert.deepEqual(r.growth.queued, [{ id: entries[0].id, handle: 'best-lotion', action: 'serp-copy', queue_item: 'growth-serp-best-lotion-20261129' }]);
  assert.equal(r.growth.recs.find((x) => x.action === 'serp-copy').queue_item, 'growth-serp-best-lotion-20261129');
  assert.equal(r.growth.candidatesExcluded, 1, 'the article already has a buy box');
  assert.equal(r.growth.reason, undefined);
  // The candidate list the model saw was built from the quick-wins slug.
  const cands = deps.calls.find((c) => c[0] === 'generateGrowthRecs')[2];
  assert.equal(cands.serp[0].handle, 'best-lotion');
});

test('past the cutoff: DEFERRED, ledger untouched', async () => {
  const deps = fakeDeps();
  const r = await runReview(deps, { apply: true, now: AT('14:31') });
  assert.equal(r.growth.reason, 'deferred to tomorrow');
  assert.ok(!deps.names().includes('loadLedger'));
  assert.ok(!deps.names().includes('saveLedger'));
  assert.ok(!deps.names().includes('generateGrowthRecs'));
});

test('a throwing concludeDue still lets recs generate and sets a reason', async () => {
  const deps = fakeDeps({ growthSteps: { concludeDue: async () => { throw new Error('boom'); } } });
  const r = await runReview(deps, { apply: true, now: MORNING });
  assert.match(r.growth.reason, /measure step failed: boom/);
  assert.equal(r.growth.recs.length, 2);
  assert.equal(queueFiles(deps).length, 1);
  assert.ok(deps.names().includes('saveLedger'));
});

test('sync: a published item becomes applied and is reported; an expired item is dismissed only with --apply', async () => {
  const mk = () => {
    const deps = fakeDeps({ generateGrowthRecs: async () => ({ recs: [askRec(), { ...askRec(), move: 'Fix "Brand" ads', ask_key: 'brand' }], dropped: [] }) });
    writeFileSync(join(deps.queueDir, 'q-pub.json'), JSON.stringify({ status: 'published', published_at: '2026-11-28T15:00:00Z', created_at: '2026-11-27T11:00:00Z' }));
    writeFileSync(join(deps.queueDir, 'q-old.json'), JSON.stringify({ status: 'pending', created_at: '2026-11-01T11:00:00Z' }));
    deps.setLedger({ entries: [
      { id: 'gr-a', handle: 'a', action: 'serp-copy', status: 'queued', queueItem: 'q-pub', created_at: '2026-11-27T11:00:00Z', baseline: { clicks: 10 } },
      { id: 'gr-b', handle: 'b', action: 'buy-box', status: 'queued', queueItem: 'q-old', created_at: '2026-11-01T11:00:00Z', baseline: {} },
    ], asks: {} });
    return deps;
  };
  const dry = mk();
  await runReview(dry, { apply: false, now: MORNING });
  assert.ok(!dry.names().includes('dismissQueueItem'));

  const deps = mk();
  const r = await runReview(deps, { apply: true, now: MORNING });
  const dismissed = deps.calls.filter((c) => c[0] === 'dismissQueueItem');
  assert.equal(dismissed.length, 1);
  assert.equal(dismissed[0][1], 'q-old');
  assert.match(dismissed[0][2], /not applied within 14 days/);
  assert.deepEqual(r.growth.ledger.appliedSinceLast.map((e) => e.id), ['gr-a']);
  assert.ok(r.growth.ledger.events.some((e) => e.id === 'gr-b' && e.kind === 'expired'));
  const saved = deps.calls.find((c) => c[0] === 'saveLedger')[1];
  assert.equal(saved.entries.find((e) => e.id === 'gr-a').status, 'applied');
  assert.equal(saved.entries.find((e) => e.id === 'gr-b').status, 'expired');
  assert.equal(r.growth.ledger.rollup.measuring, 1);
  assert.equal(r.growth.ledger.firstVerdictAt, '2026-12-26');
});

test('a due serp entry that regressed is reverted only with --apply; a dry run never reverts', async () => {
  const mk = () => {
    const deps = fakeDeps({ measureEntry: async () => ({ window: { from: '2026-10-01', to: '2026-10-29' }, days: 28, clicks: 20, impressions: 20000, ctr: 0.001, position: 8, revenue: 0 }) });
    deps.setLedger({ entries: [{
      id: 'gr-s', handle: 's', action: 'serp-copy', status: 'applied', queueItem: 'growth-serp-s-20261001', applied_at: '2026-10-01T15:00:00Z', resourceType: 'article', resource_id: 9,
      baseline: { window: { from: '2026-09-03', to: '2026-09-30' }, days: 28, clicks: 200, impressions: 20000, ctr: 0.01, position: 8 },
    }], asks: {} });
    return deps;
  };
  const dry = mk();
  const rd = await runReview(dry, { apply: false, now: MORNING });
  assert.ok(!dry.names().includes('revertSerp'));
  assert.ok(!dry.names().includes('saveLedger'));
  assert.ok(rd.growth.ledger.events.some((e) => e.id === 'gr-s'));

  const deps = mk();
  const r = await runReview(deps, { apply: true, now: MORNING });
  assert.equal(deps.calls.filter((c) => c[0] === 'revertSerp').length, 1);
  assert.deepEqual(r.growth.ledger.concludedToday.map((e) => [e.id, e.status]), [['gr-s', 'reverted']]);
  // minor d: the queue item is marked reverted too, only with --apply.
  const marks = deps.calls.filter((c) => c[0] === 'markQueueItemReverted');
  assert.equal(marks.length, 1);
  assert.equal(marks[0][1], 'growth-serp-s-20261001');
  assert.ok(!dry.names().includes('markQueueItemReverted'));
});

test('an unreadable ledger saves nothing and downgrades page recs instead of queueing unmeasured work', async () => {
  const deps = fakeDeps({ loadLedger: () => { throw new Error('Unexpected token'); } });
  const r = await runReview(deps, { apply: true, now: MORNING });
  assert.match(r.growth.reason, /ledger unreadable/);
  assert.ok(!deps.names().includes('saveLedger'));
  assert.equal(queueFiles(deps).length, 0);
  const serp = r.growth.recs.find((x) => x.action === 'serp-copy');
  assert.equal(serp.status, 'needs-decision');
  assert.match(serp.downgraded_reason, /ledger/);
});

test('the ledger is saved BEFORE any queue item is written; a failed save writes no item', async () => {
  const order = [];
  const ok = fakeDeps();
  const baseItemDeps = ok.growthItemDeps;
  ok.growthItemDeps = () => ({ ...baseItemDeps(), writeFile: (p, t) => { order.push('write'); writeFileSync(p, t); } });
  const baseSave = ok.saveLedger;
  ok.saveLedger = (l) => { order.push('save'); baseSave(l); };
  await runReview(ok, { apply: true, now: MORNING });
  assert.deepEqual(order, ['save', 'write']);

  const deps = fakeDeps({ saveLedger: () => { throw new Error('disk full'); } });
  const r = await runReview(deps, { apply: true, now: MORNING });
  assert.equal(deps.written.length, 0, 'no queue or refresh file');
  assert.equal(queueFiles(deps).length, 0);
  assert.match(r.growth.reason, /saving the growth ledger failed: disk full/);
  assert.deepEqual(r.growth.queued, []);
  const serp = r.growth.recs.find((x) => x.action === 'serp-copy');
  assert.equal(serp.status, 'needs-decision');
  assert.equal(serp.queue_item, undefined);
  assert.match(serp.downgraded_reason, /could not be saved/);
});

test('crossing the cutoff before recommendations: no generation, no items, reason says deferred, ledger still saved', async () => {
  let late = false;
  const deps = fakeDeps({ loadLedger: () => { late = true; return { entries: [], asks: {} }; } });
  const clock = () => new Date(late ? '2026-11-29T14:31:00.000Z' : '2026-11-29T11:05:00.000Z');
  const r = await runReview(deps, { apply: true, now: clock });
  assert.ok(!deps.names().includes('generateGrowthRecs'));
  assert.equal(queueFiles(deps).length, 0);
  assert.match(r.growth.reason, /deferred to tomorrow/);
  assert.ok(deps.names().includes('saveLedger'));
});

test('held entries are reported in ledger.held with their reason', async () => {
  const deps = fakeDeps({ generateGrowthRecs: async () => ({ recs: [askRec()], dropped: [] }) });
  writeFileSync(join(deps.queueDir, 'q-h.json'), JSON.stringify({ status: 'pending', created_at: '2026-11-28T11:00:00Z', autoapply: { last_skip_reason: 'health gate' } }));
  deps.setLedger({ entries: [{ id: 'gr-h', handle: 'h', action: 'buy-box', status: 'queued', queueItem: 'q-h', created_at: '2026-11-28T11:00:00Z', baseline: {} }], asks: {} });
  const r = await runReview(deps, { apply: true, now: MORNING });
  assert.deepEqual(r.growth.ledger.held, [{ handle: 'h', action: 'buy-box', status_reason: 'health gate' }]);
});

test('an internal-link rec picked by opportunity number ends as a queued growth-link item', async () => {
  const { generateGrowthRecs } = await import('../../lib/growth-recs.js');
  const BODY = '<p>Washing often dries hands. A gentle foaming hand soap keeps them soft.</p>';
  const SOAP = { handle: 'organic-foaming-hand-soap', path: '/products/organic-foaming-hand-soap', url: 'https://www.realskincare.com/products/organic-foaming-hand-soap', title: 'Organic Foaming Hand Soap', resourceType: 'product' };
  const linkRec = { action: 'internal-link', opportunity: 1, move: 'Link the hand soap mention to the product', evidence: 'The page has 4,200 impressions.', dollars_low: 10, dollars_high: 40 };
  const client = { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify([linkRec, { ...askRec(), dollars_low: 1, dollars_high: 2 }]) }] }) } };
  const base = fakeDeps();
  const deps = fakeDeps({
    gatherGrowthInputs: async () => ({ quick_wins: { top: [{ slug: 'best-lotion' }] }, seo_impact: { totals: { clicks: 4200 } }, missing: [] }),
    growthFacts: async () => ({
      mayEdit: () => ({ allowed: true }), hasBuyBox: () => true, hasLocalPost: () => true,
      linkSourceBody: () => BODY, linkTargets: [SOAP], competitors: [],
    }),
    generateGrowthRecs: async (inputs, candidates) => {
      deps.calls.push(['generateGrowthRecs', inputs, candidates]);
      return generateGrowthRecs({ inputs, candidates, client });
    },
    growthItemDeps: () => ({ ...base.growthItemDeps(), queueDir: deps.queueDir, refreshDir: deps.queueDir,
      writeFile: (p, t) => { deps.written.push(p); writeFileSync(p, t); },
      liveBody: async () => ({ html: BODY, articleId: 11, blogId: 22 }) }),
  });
  const r = await runReview(deps, { apply: true, now: MORNING });
  assert.ok(queueFiles(deps).includes('growth-link-best-lotion-20261129.json'), JSON.stringify(r.growth));
  const item = JSON.parse(readFileSync(join(deps.queueDir, 'growth-link-best-lotion-20261129.json'), 'utf8'));
  assert.equal(item.trigger, 'growth-link');
  assert.equal(item.anchor_used.toLowerCase(), 'foaming hand soap');
  assert.match(item.opportunity_sentence, /foaming hand soap keeps them soft/);
  assert.deepEqual(r.growth.queued.map((q) => q.action), ['internal-link']);
});

// ── real-deps: safe revert (I5), queue mark (minor d), non-article cooldown (I4) ──

import { performSerpRevert, markQueueItemRevertedIn, lookupTargetTitle } from '../../agents/recap-reviewer/real-deps.js';

function fakeShop(current) {
  const log = { upserts: [], deletes: [] };
  return {
    log,
    getMetafields: async () => current,
    upsertMetafield: async (...a) => { log.upserts.push([a[0], a[1], a[3], a[4]]); },
    deleteMetafield: async (id) => { log.deletes.push(id); },
  };
}
const serpEntry = (o = {}) => ({
  resourceType: 'collection', collection_kind: 'custom', resource_id: 9,
  original_title_tag: 'Old T', original_description_tag: null,
  written_title_tag: 'New T', written_description_tag: 'New D', ...o,
});

test('I5: performSerpRevert restores and deletes only while the live tags still hold what the item wrote', async () => {
  const s = fakeShop([{ id: 1, namespace: 'global', key: 'title_tag', value: 'New T' }, { id: 2, namespace: 'global', key: 'description_tag', value: 'New D' }]);
  const r = await performSerpRevert(serpEntry(), s);
  assert.equal(r.reverted, true);
  assert.deepEqual(s.log.upserts, [['custom_collections', 9, 'title_tag', 'Old T']]);
  assert.deepEqual(s.log.deletes, [2]);
});

test('I5: performSerpRevert writes nothing when another writer changed a tag since', async () => {
  const s = fakeShop([{ id: 1, namespace: 'global', key: 'title_tag', value: 'Hand-edited title' }, { id: 2, namespace: 'global', key: 'description_tag', value: 'New D' }]);
  const r = await performSerpRevert(serpEntry(), s);
  assert.deepEqual([r.conflict, r.keys], ['changed by another writer', ['title_tag']]);
  assert.deepEqual([s.log.upserts.length, s.log.deletes.length], [0, 0]);
});

test('minor d: markQueueItemRevertedIn stamps the item so the dashboard cannot revert it again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'growth-mark-'));
  writeFileSync(join(dir, 'growth-serp-x-20261001.json'), JSON.stringify({ slug: 'growth-serp-x-20261001', status: 'published' }));
  markQueueItemRevertedIn(dir, 'growth-serp-x-20261001', 'regressed', new Date('2026-11-29T11:05:00Z'));
  const item = JSON.parse(readFileSync(join(dir, 'growth-serp-x-20261001.json'), 'utf8'));
  assert.deepEqual([item.status, item.reverted_by, item.reverted_at, item.reverted_reason], ['reverted', 'recap-reviewer', '2026-11-29T11:05:00.000Z', 'regressed']);
});

test('I4: the candidate edit fact uses growthEditVerdict, so a collection sees its own change events', () => {
  const src = readFileSync('agents/recap-reviewer/real-deps.js', 'utf8');
  assert.match(src, /mayEdit: \(target, kind\) => growthEditVerdict\(target, kind\)/);
});

test('lookupTargetTitle is best effort: a Shopify error returns null', async () => {
  const boom = async () => { throw new Error('HTTP 429'); };
  assert.equal(await lookupTargetTitle({ handle: 'coconut-lotion', resourceType: 'product' }, boom, boom), null);
  const s = async () => ({ getProducts: async () => { throw new Error('HTTP 500'); } });
  assert.equal(await lookupTargetTitle({ handle: 'coconut-lotion', resourceType: 'product' }, s, boom), null);
  const ok = async () => ({ getProducts: async () => [{ handle: 'coconut-lotion-2', title: 'Wrong' }, { handle: 'coconut-lotion', title: 'Coconut Lotion' }] });
  assert.equal(await lookupTargetTitle({ handle: 'coconut-lotion', resourceType: 'product' }, ok, boom), 'Coconut Lotion');
});

test('growthSignals: not-converting paths and cluster ranks from the inputs', async () => {
  const { growthSignals } = await import('../../agents/recap-reviewer/real-deps.js');
  const s = growthSignals({
    seo_impact: { not_converting: [{ path: '/blogs/news/a' }, { page: 'https://www.realskincare.com/blogs/news/b?x=1' }, { foo: 1 }] },
    cluster_efficiency: { ranking: [{ rank: 1, cluster: 'lotion' }, { rank: 2, cluster: 'soap' }] },
  });
  assert.deepEqual([...s.notConverting], ['/blogs/news/a', '/blogs/news/b']);
  assert.deepEqual(s.clusterRank, { lotion: 1, soap: 2 });
  assert.deepEqual(growthSignals(undefined), { notConverting: new Set(), clusterRank: {} });
});

test('real growthFacts supplies the link-opportunity facts', () => {
  const src = readFileSync(new URL('../../agents/recap-reviewer/real-deps.js', import.meta.url), 'utf8');
  for (const k of ['linkSourceBody:', 'linkTargets,', 'competitors:', 'signals: growthSignals(inputs)', '...bundleExclusions', "'bundles.json'"]) assert.ok(src.includes(k), k);
});
