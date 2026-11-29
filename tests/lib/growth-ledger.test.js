import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LEDGER_PATH, loadLedger, saveLedger, newEntry, measurePage, enhanceVerdict, rollup, openHandles,
} from '../../lib/growth-ledger.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'growth-ledger-'));

test('loadLedger: missing file gives empty ledger, unparseable throws', () => {
  const root = tmp();
  assert.deepEqual(loadLedger(root), { entries: [], asks: {} });
  mkdirSync(join(root, 'data/reports/growth-ledger'), { recursive: true });
  writeFileSync(LEDGER_PATH(root), '{not json');
  assert.throws(() => loadLedger(root));
});

test('saveLedger round-trips entries and asks', () => {
  const root = tmp();
  saveLedger(root, { entries: [{ id: 'a' }], asks: { k: 1 } });
  assert.deepEqual(loadLedger(root), { entries: [{ id: 'a' }], asks: { k: 1 } });
});

test('newEntry builds id and queued status', () => {
  const e = newEntry({ rec: { id: 'r' }, action: 'meta', handle: 'x', url: 'u', resourceType: 'article', queueItem: 'q', baseline: { clicks: 1 }, now: new Date('2026-11-29T10:00:00Z') });
  assert.equal(e.id, 'gr-2026-11-29-x-meta');
  assert.equal(e.status, 'queued');
});

test('enhanceVerdict labels', () => {
  assert.equal(enhanceVerdict({ clicks: 100, ctr: 0.01, days: 28 }, { clicks: 130, ctr: 0.0125, days: 28 }).label, 'improved');
  assert.equal(enhanceVerdict({ clicks: 100, days: 28 }, { clicks: 70, days: 28 }).label, 'regressed');
  assert.equal(enhanceVerdict({ clicks: 100, days: 28 }, { clicks: 110, days: 28 }).label, 'no_change');
  assert.equal(enhanceVerdict({ clicks: 40, days: 28 }, { clicks: 30, days: 28 }).label, 'underpowered');
  assert.equal(enhanceVerdict({ clicks: 100, days: 28 }, { clicks: 200, days: 19 }).label, 'underpowered');
});

test('measurePage aggregates GSC and Shopify for a myshopify url', () => {
  const root = tmp();
  const gsc = join(root, 'data/snapshots/gsc');
  const shop = join(root, 'data/snapshots/shopify');
  mkdirSync(gsc, { recursive: true });
  mkdirSync(shop, { recursive: true });
  const row = { page: 'https://www.realskincare.com/blogs/news/x', clicks: 3, impressions: 100, position: 8 };
  writeFileSync(join(gsc, '2026-11-01.json'), JSON.stringify({ topPages: [row] }));
  writeFileSync(join(gsc, '2026-11-02.json'), JSON.stringify({ topPages: [row] }));
  writeFileSync(join(shop, '2026-11-01.json'), JSON.stringify({ attribution: { orders: [
    { landingPath: '/blogs/news/x', total: 40, countsAsRevenue: true },
    { landingPath: '/', total: 9, countsAsRevenue: true },
  ] } }));
  const m = measurePage({ root, url: 'https://realskincare-com.myshopify.com/blogs/news/x', path: '/blogs/news/x', fromDate: '2026-11-01', toDate: '2026-11-28' });
  assert.equal(m.clicks, 6);
  assert.equal(m.impressions, 200);
  assert.equal(m.revenue, 40);
  assert.equal(m.orders, 1);
  assert.equal(m.days, 2);
});

test('rollup and openHandles', () => {
  const entries = [
    { handle: 'a', status: 'concluded', baseline: { clicks: 10 }, verdict: { label: 'improved', clicks: 30, revenue: 5 } },
    { handle: 'b', status: 'concluded', baseline: { clicks: 20 }, verdict: { label: 'regressed', clicks: 10, revenue: 0 } },
    { handle: 'c', status: 'applied' },
    { handle: 'd', status: 'queued' },
    { handle: 'e', status: 'held' },
    { handle: 'f', status: 'reverted' },
    { handle: 'g', status: 'expired' },
  ];
  const r = rollup(entries);
  assert.equal(r.netClicks, 10);
  assert.equal(r.byLabel.improved, 1);
  assert.equal(r.byLabel.regressed, 1);
  assert.equal(r.byLabel.reverted, 1);
  assert.equal(r.measuring, 1);
  assert.deepEqual([...openHandles(entries)].sort(), ['c', 'd', 'e']);
});
