import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncWithQueue, concludeDue, revertSerpOps, serpRevertConflicts, CHANGED_BY_ANOTHER_WRITER, EXPIRE_DAYS, RECHECK_LIMIT_DAYS } from '../../lib/growth-ledger.js';

const now = new Date('2026-12-30T00:00:00Z');
const entry = (o = {}) => ({ id: 'e1', action: 'buy-box', queueItem: 'q1.json', status: 'queued', created_at: '2026-12-25T00:00:00Z', baseline: { clicks: 100, ctr: 0.01, position: 8, window: { from: 'a', to: 'b' } }, ...o });

test('constants', () => { assert.equal(EXPIRE_DAYS, 14); assert.equal(RECHECK_LIMIT_DAYS, 56); });

test('published item becomes applied with applied_at', () => {
  const r = syncWithQueue([entry()], () => ({ status: 'published', published_at: '2026-12-28T00:00:00Z' }), now);
  assert.equal(r.entries[0].status, 'applied');
  assert.equal(r.entries[0].applied_at, '2026-12-28T00:00:00Z');
  assert.equal(r.events[0].kind, 'applied');
});

test('pending with skip reason is held; health_gate object too', () => {
  let r = syncWithQueue([entry()], () => ({ status: 'pending', autoapply: { last_skip_reason: 'edit gate' } }), now);
  assert.equal(r.entries[0].status, 'held');
  assert.equal(r.entries[0].hold_reason, 'edit gate');
  r = syncWithQueue([entry()], () => ({ status: 'pending', health_gate: { reason: 'claim' } }), now);
  assert.equal(r.entries[0].hold_reason, 'claim');
});

test('pending past 14 days expires and lists the item file', () => {
  const r = syncWithQueue([entry({ created_at: '2026-12-10T00:00:00Z' })], () => ({ status: 'pending', created_at: '2026-12-10T00:00:00Z', autoapply: { last_skip_reason: 'x' } }), now);
  assert.equal(r.entries[0].status, 'expired');
  assert.deepEqual(r.expireItems, ['q1.json']);
});

test('dismissed and missing items expire', () => {
  let r = syncWithQueue([entry()], () => ({ status: 'dismissed', dismissed_reason: 'cluster held' }), now);
  assert.equal(r.entries[0].status, 'expired');
  assert.equal(r.events[0].reason, 'cluster held');
  r = syncWithQueue([entry()], () => null, now);
  assert.equal(r.events[0].reason, 'queue item missing');
  assert.deepEqual(r.expireItems, []);
});

test('concluded entries are not touched by sync', () => {
  const e = entry({ status: 'concluded' });
  const r = syncWithQueue([e], () => null, now);
  assert.equal(r.entries[0], e);
});

const applied = (o = {}) => entry({ status: 'applied', applied_at: '2026-12-01T00:00:00Z', ...o });

test('concludeDue: not due sets progress', async () => {
  const deps = { measure: async () => ({ clicks: 5 }) };
  const r = await concludeDue([applied({ applied_at: '2026-12-20T00:00:00Z' })], deps, now);
  assert.equal(r.entries[0].status, 'applied');
  assert.equal(r.entries[0].progress.clicks, 5);
});

test('concludeDue: buy-box concludes with enhanceVerdict', async () => {
  const deps = { measure: async () => ({ clicks: 200, ctr: 0.02, impressions: 9000, days: 28, revenue: 10 }) };
  const e = applied({ baseline: { clicks: 100, ctr: 0.01, days: 28 } });
  const r = await concludeDue([e], deps, now);
  assert.equal(r.entries[0].status, 'concluded');
  assert.equal(r.entries[0].verdict.label, 'improved');
});

const serp = (o = {}) => applied({ action: 'serp-copy', original_title_tag: 'Old', baseline: { clicks: 500, ctr: 0.03, position: 8, impressions: 20000, window: { from: 'a', to: 'b' } }, ...o });

test('concludeDue: serp regression reverts once', async () => {
  let reverts = 0;
  const deps = { measure: async () => ({ clicks: 200, ctr: 0.01, position: 8, impressions: 20000, window: { from: 'c', to: 'd' } }), controlDrift: async () => 0, revertSerp: async () => { reverts += 1; } };
  const r = await concludeDue([serp()], deps, now);
  assert.equal(reverts, 1);
  assert.equal(r.entries[0].status, 'reverted');
});

test('concludeDue: serp underpowered stays applied at day 30, concludes at day 57', async () => {
  const deps = { measure: async () => ({ clicks: 1, ctr: 0.03, position: 8, impressions: 50 }), controlDrift: async () => null, revertSerp: async () => assert.fail('no revert') };
  let r = await concludeDue([serp({ applied_at: '2026-11-30T00:00:00Z' })], deps, now);
  assert.equal(r.entries[0].status, 'applied');
  assert.ok(r.entries[0].last_checked_at);
  r = await concludeDue([serp({ applied_at: '2026-11-03T00:00:00Z' })], deps, now);
  assert.equal(r.entries[0].status, 'concluded');
  assert.equal(r.entries[0].verdict.label, 'underpowered');
});

test('concludeDue: throwing measure leaves entry applied and records event', async () => {
  const e = applied();
  const r = await concludeDue([e], { measure: async () => { throw new Error('boom'); } }, now);
  assert.equal(r.entries[0], e);
  assert.equal(r.events[0].kind, 'measure-failed');
});

test('revertSerpOps restores original or deletes', () => {
  const ops = revertSerpOps({ original_title_tag: 'Old', original_description_tag: null }, [{ id: 7, namespace: 'global', key: 'description_tag' }]);
  assert.deepEqual(ops, [{ op: 'set', key: 'title_tag', value: 'Old' }, { op: 'delete', key: 'description_tag', id: 7 }]);
});

test('concludeDue: serp re-check measures a window ending now, up to day 56', async () => {
  const tos = [];
  const deps = { measure: async (_e, w) => { tos.push(w.to); return { clicks: 1, ctr: 0.03, position: 8, impressions: 50 }; }, controlDrift: async () => null, revertSerp: async () => {} };
  const d40 = new Date('2026-12-10T00:00:00Z');
  const e = serp({ applied_at: '2026-11-01T00:00:00Z' });
  await concludeDue([e], deps, d40);
  assert.equal(tos[0], '2026-12-10');
  await concludeDue([e], deps, new Date('2027-02-01T00:00:00Z'));
  assert.equal(tos[1], '2026-12-27');
});

test('concludeDue: failed revert emits revert-failed and keeps entry applied', async () => {
  const deps = { measure: async () => ({ clicks: 200, ctr: 0.01, position: 8, impressions: 20000 }), controlDrift: async () => 0, revertSerp: async () => { throw new Error('shopify down'); } };
  const e = serp();
  const r = await concludeDue([e], deps, now);
  assert.equal(r.entries[0], e);
  assert.equal(r.events[0].kind, 'revert-failed');
});

test('concludeDue: serp flat maps to no_change', async () => {
  const deps = { measure: async () => ({ clicks: 500, ctr: 0.03, position: 8, impressions: 20000 }), controlDrift: async () => 0, revertSerp: async () => {} };
  const r = await concludeDue([serp()], deps, now);
  assert.equal(r.entries[0].verdict.label, 'no_change');
});

test('concludeDue: serp verdict totals are scaled to 28 days', async () => {
  const deps = { measure: async () => ({ clicks: 56, ctr: 0.03, position: 8, impressions: 20000, revenue: 20 }), controlDrift: async () => 0, revertSerp: async () => {} };
  const r = await concludeDue([serp({ applied_at: '2026-11-03T00:00:00Z' })], deps, new Date('2026-12-29T00:00:00Z'));
  assert.equal(r.entries[0].verdict.window_days, 56);
  assert.equal(r.entries[0].verdict.clicks, 28);
  assert.equal(r.entries[0].verdict.revenue, 10);
  assert.equal(r.entries[0].verdict.current.clicks, 56);
});

test('minor b: a pending item with an error is held with that error', () => {
  const r = syncWithQueue([entry()], () => ({ status: 'pending', created_at: '2026-12-25T00:00:00Z', error: 'HTTP 500 from Shopify' }), now);
  assert.equal(r.entries[0].status, 'held');
  assert.equal(r.entries[0].hold_reason, 'HTTP 500 from Shopify');
});

test('I5: serpRevertConflicts names a written tag whose live value changed or vanished', () => {
  const e = { written_title_tag: 'New T', written_description_tag: 'New D' };
  const mf = (t, d) => [
    ...(t == null ? [] : [{ id: 1, namespace: 'global', key: 'title_tag', value: t }]),
    ...(d == null ? [] : [{ id: 2, namespace: 'global', key: 'description_tag', value: d }]),
  ];
  assert.deepEqual(serpRevertConflicts(e, mf('New T', 'New D')), []);
  assert.deepEqual(serpRevertConflicts(e, mf('Someone else', 'New D')), ['title_tag']);
  assert.deepEqual(serpRevertConflicts(e, mf('New T', null)), ['description_tag']);
  assert.deepEqual(serpRevertConflicts({ written_title_tag: 'New T', written_description_tag: null }, mf('New T', 'x')), []);
  assert.deepEqual(serpRevertConflicts({}, mf('a', 'b')), ['title_tag', 'description_tag'], 'unrecorded writes cannot be verified');
});

test('I5: a revert that finds another writer\'s change concludes the entry confounded, not reverted', async () => {
  const e = entry({ action: 'serp-copy', status: 'applied', applied_at: '2026-11-01T00:00:00Z', baseline: { clicks: 200, impressions: 20000, ctr: 0.01, position: 8, window: { from: 'a', to: 'b' } } });
  const res = await concludeDue([e], {
    measure: async () => ({ window: { from: 'c', to: 'd' }, clicks: 20, impressions: 20000, ctr: 0.001, position: 8, revenue: 0 }),
    controlDrift: async () => 0,
    revertSerp: async () => ({ conflict: CHANGED_BY_ANOTHER_WRITER }),
  }, now);
  assert.equal(res.entries[0].status, 'concluded');
  assert.equal(res.entries[0].verdict.label, 'confounded');
  assert.equal(res.entries[0].verdict.reason, 'changed by another writer');
  assert.ok(!res.events.some((x) => x.kind === 'reverted'));
});
