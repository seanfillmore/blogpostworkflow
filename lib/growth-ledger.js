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
import { decideOutcome } from './meta-ab-decision.js';
import { serpRevertOps } from './serp-copy.js';

export const EXPIRE_DAYS = 14;
export const MEASURE_DAYS = 28;
export const RECHECK_LIMIT_DAYS = 56;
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

const DAY_MS = 86400000;
const dayStr = (d) => new Date(d).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(new Date(iso).getTime() + n * DAY_MS);

function holdReason(item) {
  const a = item.autoapply || {};
  const hg = item.health_gate;
  const gate = hg && typeof hg === 'object' ? (hg.reason || hg.message || JSON.stringify(hg)) : hg;
  return a.last_skip_reason || a.last_gate_reason || gate || item.error || null;
}

/**
 * Follow each queued/held entry to its queue item's real state. A dismissed or
 * missing item, or a pending one older than EXPIRE_DAYS, ends the entry as
 * `expired`; items past the window are returned in expireItems so the caller
 * can dismiss the queue file. Entries already applied/concluded are untouched.
 */
export function syncWithQueue(entries, readItem, now = new Date()) {
  const events = [];
  const expireItems = [];
  const out = entries.map((e) => {
    if (e.status !== 'queued' && e.status !== 'held') return e;
    const item = readItem(e.queueItem);
    if (!item) {
      events.push({ id: e.id, kind: 'expired', reason: 'queue item missing' });
      return { ...e, status: 'expired', expired_reason: 'queue item missing' };
    }
    if (item.status === 'published' || item.status === 'applied') {
      const at = item.published_at || item.applied_at || now.toISOString();
      events.push({ id: e.id, kind: 'applied', reason: null });
      return { ...e, status: 'applied', applied_at: at, hold_reason: undefined };
    }
    if (item.status === 'dismissed') {
      const reason = item.dismissed_reason || 'dismissed';
      events.push({ id: e.id, kind: 'expired', reason });
      return { ...e, status: 'expired', expired_reason: reason };
    }
    const reason = holdReason(item);
    const created = item.created_at || e.created_at;
    if (created && now.getTime() - new Date(created).getTime() > EXPIRE_DAYS * DAY_MS) {
      const why = `not applied within ${EXPIRE_DAYS} days${reason ? `: ${reason}` : ''}`;
      events.push({ id: e.id, kind: 'expired', reason: why });
      expireItems.push(e.queueItem);
      return { ...e, status: 'expired', expired_reason: why };
    }
    if (reason) {
      if (e.status !== 'held' || e.hold_reason !== reason) events.push({ id: e.id, kind: 'held', reason });
      return { ...e, status: 'held', hold_reason: reason };
    }
    return e.status === 'held' ? { ...e, status: 'queued', hold_reason: undefined } : e;
  });
  return { entries: out, events, expireItems };
}

export const CHANGED_BY_ANOTHER_WRITER = 'changed by another writer';

/**
 * The tags a search-title entry wrote whose LIVE value no longer equals what it
 * wrote (changed, or deleted, by another writer since). A revert must leave all
 * of them alone, so any hit cancels the whole revert. An entry that never
 * recorded what it wrote cannot be checked and reports every key it may have
 * written as unverifiable.
 * @returns {string[]} metafield keys
 */
export function serpRevertConflicts(entry, currentMetafields) {
  const written = [['title_tag', entry?.written_title_tag], ['description_tag', entry?.written_description_tag]];
  if (written.every(([, v]) => v == null)) return ['title_tag', 'description_tag'];
  const cur = (k) => (Array.isArray(currentMetafields) ? currentMetafields : []).find((m) => m?.namespace === 'global' && m?.key === k);
  return written.filter(([k, v]) => v != null && String(cur(k)?.value ?? '') !== String(v)).map(([k]) => k);
}

/** The pure revert plan for a search-title entry; deps.revertSerp performs it. */
export function revertSerpOps(entry, currentMetafields) {
  return serpRevertOps(
    { originalTitleTag: entry.original_title_tag, originalDescriptionTag: entry.original_description_tag },
    currentMetafields,
  );
}

/**
 * For applied entries: refresh in-progress measurement, and conclude those
 * whose MEASURE_DAYS have passed. Search-title entries go through decideOutcome
 * (a regression is reverted; confounded/underpowered are re-checked until
 * RECHECK_LIMIT_DAYS). Others use enhanceVerdict. A failed measurement leaves
 * the entry untouched.
 *
 * deps: measure(entry, {from, to}) -> measurePage shape;
 *       controlDrift(baselineWindow, currentWindow) -> number|null;
 *       revertSerp(entry) -> performs the Shopify write, or returns
 *         {conflict: reason} when another writer has since changed what the
 *         entry wrote (nothing is written; the entry concludes `confounded`).
 */
export async function concludeDue(entries, deps, now = new Date()) {
  const events = [];
  const out = [];
  for (const e of entries) {
    if (e.status !== 'applied' || !e.applied_at) { out.push(e); continue; }
    const dueAt = addDays(e.applied_at, MEASURE_DAYS);
    const due = dueAt.getTime() <= now.getTime();
    try {
      if (!due) {
        const progress = await deps.measure(e, { from: dayStr(e.applied_at), to: dayStr(now) });
        out.push({ ...e, progress });
        continue;
      }
      // Search-title re-checks widen the current window (up to RECHECK_LIMIT_DAYS)
      // so a confounded/underpowered result can change as impressions accrue;
      // CTR and position are rates, comparable to the 28-day baseline.
      const endAt = e.action === 'serp-copy'
        ? new Date(Math.min(now.getTime(), addDays(e.applied_at, RECHECK_LIMIT_DAYS).getTime()))
        : dueAt;
      const win = { from: dayStr(e.applied_at), to: dayStr(endAt) };
      const current = await deps.measure(e, win);
      if (e.action === 'serp-copy') {
        const drift = await deps.controlDrift(e.baseline?.window || null, current.window || win);
        const d = decideOutcome({
          baselineCtr: e.baseline?.ctr,
          currentCtr: current.ctr,
          controlDrift: drift,
          baselinePosition: e.baseline?.position,
          currentPosition: current.position,
          impressionsPerArm: current.impressions,
        });
        // Normalize totals to MEASURE_DAYS so rollup nets compare with the 28-day baseline.
        const windowDays = Math.max(1, Math.round((new Date(win.to) - new Date(win.from)) / DAY_MS));
        const scale = MEASURE_DAYS / windowDays;
        const verdict = {
          label: d.outcome === 'flat' ? 'no_change' : d.outcome,
          deltas: { ctr: d.delta },
          clicks: Math.round((current.clicks || 0) * scale),
          revenue: Math.round((current.revenue || 0) * scale * 100) / 100,
          window_days: windowDays,
          current,
        };
        if (d.shouldRevert) {
          let res;
          try {
            res = await deps.revertSerp(e);
          } catch (err) {
            events.push({ id: e.id, kind: 'revert-failed', reason: String(err?.message || err) });
            out.push(e);
            continue;
          }
          if (res?.conflict) {
            events.push({ id: e.id, kind: 'concluded', reason: `confounded: ${res.conflict}` });
            out.push({ ...e, status: 'concluded', verdict: { ...verdict, label: 'confounded', reason: res.conflict }, concluded_at: now.toISOString() });
            continue;
          }
          events.push({ id: e.id, kind: 'reverted', reason: `ctr ${d.delta}` });
          out.push({ ...e, status: 'reverted', verdict, concluded_at: now.toISOString() });
          continue;
        }
        const ageDays = (now.getTime() - new Date(e.applied_at).getTime()) / DAY_MS;
        if (!d.concluded && ageDays < RECHECK_LIMIT_DAYS) {
          out.push({ ...e, progress: current, last_checked_at: now.toISOString() });
          continue;
        }
        events.push({ id: e.id, kind: 'concluded', reason: verdict.label });
        out.push({ ...e, status: 'concluded', verdict, concluded_at: now.toISOString() });
        continue;
      }
      const v = enhanceVerdict(e.baseline || {}, current);
      events.push({ id: e.id, kind: 'concluded', reason: v.label });
      out.push({ ...e, status: 'concluded', verdict: { ...v, clicks: current.clicks, revenue: current.revenue, current }, concluded_at: now.toISOString() });
    } catch (err) {
      events.push({ id: e.id, kind: 'measure-failed', reason: String(err?.message || err) });
      out.push(e);
    }
  }
  return { entries: out, events };
}
