/**
 * Growth ledger: one entry per self-applied growth recommendation, with a
 * baseline taken before the change and a verdict measured after.
 *
 * Store, page measurement and verdict math. Pure apart from file reads/writes
 * under <root>; Shopify functions are never imported here.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { aggregateGSCForUrl } from './change-log/snapshots.js';
import { gscPageUrl } from './gsc-page-url.js';

export const MEASURE_DAYS = 28;
export const MIN_CLICKS = 64;
export const MIN_SNAPSHOT_DAYS = 20;

const CLICK_UP = 0.25;
const CLICK_DOWN = -0.25;
const CTR_UP = 0.2;
const CTR_DOWN = -0.2;

export const LEDGER_PATH = (root) => join(root, 'data', 'reports', 'growth-ledger', 'ledger.json');

export function loadLedger(root) {
  const p = LEDGER_PATH(root);
  if (!existsSync(p)) return { entries: [], asks: {} };
  const raw = JSON.parse(readFileSync(p, 'utf8'));
  return { ...raw, entries: raw.entries || [], asks: raw.asks || {} };
}

export function saveLedger(root, ledger) {
  const p = LEDGER_PATH(root);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ ...ledger, entries: ledger.entries || [], asks: ledger.asks || {} }, null, 2));
  renameSync(tmp, p);
}

export function newEntry({ rec, action, handle, url, resourceType, queueItem, baseline, now = new Date() }) {
  const day = now.toISOString().slice(0, 10);
  return {
    id: `gr-${day}-${handle}-${action}`,
    rec,
    action,
    handle,
    url,
    resourceType,
    queueItem,
    baseline,
    status: 'queued',
    created_at: now.toISOString(),
  };
}

function listJson(dir, fromDate, toDate) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .filter((f) => { const d = f.replace('.json', ''); return d >= fromDate && d <= toDate; })
    .sort();
}

export function measurePage({ root, url, path, fromDate, toDate }) {
  const gscDir = join(root, 'data', 'snapshots', 'gsc');
  const { page } = aggregateGSCForUrl({
    snapshotsDir: gscDir, url: gscPageUrl(url), queries: [], fromDate, toDate,
  });
  const days = listJson(gscDir, fromDate, toDate).length;

  const shopDir = join(root, 'data', 'snapshots', 'shopify');
  let revenue = 0;
  let orders = 0;
  for (const f of listJson(shopDir, fromDate, toDate)) {
    const snap = JSON.parse(readFileSync(join(shopDir, f), 'utf8'));
    for (const o of snap.attribution?.orders || []) {
      if (!o.countsAsRevenue || o.landingPath !== path) continue;
      revenue += o.total || 0;
      orders += 1;
    }
  }
  return {
    window: { from: fromDate, to: toDate },
    days,
    clicks: page.clicks,
    impressions: page.impressions,
    ctr: page.ctr,
    position: page.position,
    revenue,
    orders,
  };
}

const rel = (base, cur) => (base > 0 ? (cur - base) / base : null);

export function enhanceVerdict(baseline, current) {
  const baseClicks = baseline.clicks || 0;
  const curClicks = current.clicks || 0;
  const deltas = {
    clicks: rel(baseClicks, curClicks),
    ctr: rel(baseline.ctr || 0, current.ctr || 0),
  };
  const thin = Math.max(baseClicks, curClicks) < MIN_CLICKS
    || (current.days != null && current.days < MIN_SNAPSHOT_DAYS)
    || (baseline.days != null && baseline.days < MIN_SNAPSHOT_DAYS);
  if (thin) return { label: 'underpowered', deltas };
  const c = deltas.clicks;
  const t = deltas.ctr;
  if ((c != null && c <= CLICK_DOWN) || (t != null && t <= CTR_DOWN)) return { label: 'regressed', deltas };
  if ((c != null && c >= CLICK_UP) || (t != null && t >= CTR_UP)) return { label: 'improved', deltas };
  return { label: 'no_change', deltas };
}

export function rollup(entries) {
  const byLabel = { improved: 0, regressed: 0, no_change: 0, underpowered: 0, confounded: 0, reverted: 0 };
  let applied = 0;
  let measuring = 0;
  let netClicks = 0;
  let netRevenue = 0;
  let measuringClicks = 0;
  for (const e of entries) {
    if (e.status === 'reverted') byLabel.reverted += 1;
    if (e.status === 'applied') {
      applied += 1;
      measuring += 1;
      if (e.progress?.clicks != null) measuringClicks += e.progress.clicks - (e.baseline?.clicks || 0);
    }
    if (e.status === 'concluded' && e.verdict) {
      applied += 1;
      if (e.verdict.label in byLabel) byLabel[e.verdict.label] += 1;
      netClicks += (e.verdict.clicks || 0) - (e.baseline?.clicks || 0);
      netRevenue += (e.verdict.revenue || 0) - (e.baseline?.revenue || 0);
    }
  }
  return { applied, measuring, byLabel, netClicks, netRevenue, measuringClicks };
}

export function openHandles(entries) {
  return new Set(entries.filter((e) => ['queued', 'held', 'applied'].includes(e.status)).map((e) => e.handle));
}
