#!/usr/bin/env node
/**
 * Ad Test Monitor — checks each paid ad test in config/ad-tests.json against its
 * stop rules once a day and reports in the 5 AM digest. Campaign-level stop rules
 * are REPORT ONLY: stopping a whole test is Sean's call. The one write it makes:
 * a test with a `kill` block and `autoPause: true` has its LOSING CREATIVES paused
 * daily (Sean, 2026-10-07: "any identified losers are paused instead of waiting 7
 * days ... stop the bleeding"). A loser is a creative that spent `kill.maxSpendWithoutAddToCart`
 * with no add to cart or purchase; a campaign is never thinned below `kill.minActive`
 * running ads. Pauses happen only on the cron path (--notify) and are always reported.
 *
 * Per campaign it reads Meta's lifetime spend, impressions, link clicks and
 * pixel purchases since the test started, counts Shopify orders whose landing
 * URL carries the test's tag (the ground truth; see lib/ad-test-rules.js for
 * why the stop rules use the larger of the two purchase counts), and adds
 * Trybe's own attributed sales when the test runs through Trybe.
 *
 * A stop rule hit for the first time is ALSO emailed immediately, once; every
 * day's status lands in the digest as an ordinary row.
 *
 * Usage:
 *   node agents/ad-test-monitor/index.js           # print the report
 *   node agents/ad-test-monitor/index.js --notify  # also send it (cron does this)
 *
 * A test may carry `reportEveryDays` (the creative test uses 3, Sean's choice
 * 2026-10-04): the check still runs daily so a stop rule is caught the morning
 * it is hit, but the digest row appears only on that cadence. A campaign with
 * `perCreative: true` and a test-level `graduation` block adds a per-ad readout
 * against the graduation rule (lib/ad-test-rules.js evaluateGraduation).
 *
 * A test with a `killSwitch` block follows the Ecommerce Alley method instead (Sean,
 * 2026-12-01): ad sets, never single ads, are judged; one is killed when it has run
 * `minDays`, spent `minSpend` (10 x the low end of the target CPA) and sits above
 * `maxCostPerPurchase` (the high end). It is reported daily and paused only on the
 * weekly change day (`weekday`, UTC, default Monday), because the method batches
 * every change once a week.
 *
 * Cron: DAILY_AD_TEST_MONITOR, 12:10 UTC (scripts/setup-cron.sh).
 * Requires META_USER_ACCESS_TOKEN (and TRYBE_API_KEY for Trybe tests) in .env.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectRun } from '../../lib/is-direct-run.js';
import { notify } from '../../lib/notify.js';
import { listCreatorPerformance } from '../../lib/trybe.js';
import { evaluateRules, metaPurchaseCount, taggedOrders, renderTestLines, evaluateGraduation, metaAddToCartCount, adOrderTag, readoutDue, renderCreativeLines, evaluateKill, planPauses, shortCreativeName, evaluateAdSetKill, isChangeDay } from '../../lib/ad-test-rules.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG_PATH = join(ROOT, 'config', 'ad-tests.json');
const STATE_PATH = join(ROOT, 'data', 'ad-test-monitor', 'state.json');
const GRAPH = 'https://graph.facebook.com/v21.0';
/** Keep reporting this many days past a test's end date, then go quiet. */
const REPORT_DAYS_AFTER_END = 3;

function loadEnv(root = ROOT) {
  try {
    const env = {};
    for (const line of readFileSync(join(root, '.env'), 'utf8').split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const idx = t.indexOf('=');
      if (idx === -1) continue;
      env[t.slice(0, idx).trim()] = t.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    }
    return env;
  } catch { return {}; }
}

const readJson = (p, fallback) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; } };
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

async function graph(path, token, params = {}, fetchImpl = fetch) {
  const url = new URL(`${GRAPH}/${path}`);
  for (const [k, v] of Object.entries({ ...params, access_token: token })) url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  const res = await fetchImpl(url);
  const json = JSON.parse(await res.text());
  if (json.error) throw new Error(`meta: ${path}: ${json.error.message}`);
  return json;
}

/** Pause one ad. Returns null on success, else the error message. */
export async function pauseAd(id, token, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${GRAPH}/${id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ status: 'PAUSED', access_token: token }),
    });
    const json = JSON.parse(await res.text());
    return json.success ? null : (json.error?.message || 'no success flag');
  } catch (err) { return err.message; }
}

/** Days until the Meta token expires, or null when it cannot be read or never expires. */
async function tokenDaysLeft(env, now, fetchImpl) {
  if (!env.FACEBOOK_APP_ID || !env.FACEBOOK_APP_SECRET) return null;
  try {
    const d = await graph('debug_token', `${env.FACEBOOK_APP_ID}|${env.FACEBOOK_APP_SECRET}`, { input_token: env.META_USER_ACCESS_TOKEN }, fetchImpl);
    const exp = d.data?.data_access_expires_at || d.data?.expires_at;
    return exp ? Math.floor((exp * 1000 - now) / 86_400_000) : null;
  } catch { return null; }
}

/**
 * One test's report. Every source is injectable for tests.
 */
export async function checkTest(test, {
  token, now = Date.now(), fetchImpl = fetch,
  loadOrders = async (from, to) => (await import('../../lib/shopify.js')).getAllOrders(from, to),
  loadTrybe = null,
}) {
  const until = ymd(Math.min(now, Date.parse(test.endDate) + 86_400_000));
  const { orders = [] } = await loadOrders(`${test.startDate}T00:00:00Z`, new Date(now).toISOString());
  const landingTags = test.landingTags || [test.landingTag];
  const shopifyOrders = taggedOrders(orders, landingTags);
  const ordersFor = (tag) => shopifyOrders.filter((o) => String(o.landing_site || '').includes(tag));

  const rows = [];
  for (const c of test.campaigns) {
    const camp = await graph(c.id, token, { fields: 'effective_status' }, fetchImpl);
    // Each ad's orders are found by the tag its link carries: Trybe names each ad
    // "..._trybe=<video id>" and tags its link the same way; our own ads carry a
    // utm_content in their url_tags. A campaign-level tag (c.landingTag) covers ads
    // that carry neither, e.g. a catalog ad.
    const ads = await graph(`${c.id}/ads`, token, { fields: 'name,effective_status,creative{url_tags}', limit: '100' }, fetchImpl);
    const adTags = new Map((ads.data || []).map((a) => [a.id, adOrderTag({ name: a.name, urlTags: a.creative?.url_tags })]));
    const tags = [...new Set([...adTags.values()].filter(Boolean))];
    const mine = shopifyOrders.filter((o) => [...tags, c.landingTag].filter(Boolean).some((t) => String(o.landing_site || '').includes(t)));
    const ins = await graph(`${c.id}/insights`, token, {
      time_range: { since: test.startDate, until }, fields: 'spend,impressions,inline_link_clicks,actions',
    }, fetchImpl);
    const r = ins.data?.[0] || {};
    const shopifyPurchases = (tags.length || c.landingTag) ? mine.length : (test.campaigns.length === 1 ? shopifyOrders.length : 0);
    const m = {
      spend: Number(r.spend) || 0,
      impressions: Number(r.impressions) || 0,
      linkClicks: Number(r.inline_link_clicks) || 0,
      metaPurchases: metaPurchaseCount(r.actions),
      shopifyPurchases,
    };
    const row = { ...m, id: c.id, label: c.label, status: camp.effective_status, eval: evaluateRules(m, c.rules || test.rules) };
    if (c.perCreative && test.graduation) {
      const byAd = await graph(`${c.id}/insights`, token, {
        level: 'ad', time_range: { since: test.startDate, until }, limit: '200',
        fields: 'ad_id,ad_name,spend,impressions,inline_link_clicks,actions',
      }, fetchImpl);
      const seen = new Map((byAd.data || []).map((x) => [x.ad_id, x]));
      row.creatives = (ads.data || []).map((a) => {
        const x = seen.get(a.id) || {};
        const tag = adTags.get(a.id);
        const purchases = Math.max(tag ? ordersFor(tag).length : 0, metaPurchaseCount(x.actions));
        const cm = { spend: Number(x.spend) || 0, impressions: Number(x.impressions) || 0, linkClicks: Number(x.inline_link_clicks) || 0, addToCarts: metaAddToCartCount(x.actions), purchases };
        return {
          id: a.id, name: a.name, status: a.effective_status, ...cm,
          eval: evaluateGraduation(cm, test.graduation),
          kill: test.kill ? evaluateKill(cm, test.kill) : null,
        };
      });
    }
    if (test.killSwitch) {
      // One theme per ad set; its orders arrive tagged utm_term=<ad set name> (url_tags).
      const sets = await graph(`${c.id}/adsets`, token, { fields: 'name,effective_status,start_time,created_time', limit: '100' }, fetchImpl);
      const bySet = await graph(`${c.id}/insights`, token, {
        level: 'adset', time_range: { since: test.startDate, until }, limit: '100', fields: 'adset_id,spend,actions',
      }, fetchImpl);
      const seen = new Map((bySet.data || []).map((x) => [x.adset_id, x]));
      row.adSets = (sets.data || []).map((s) => {
        const x = seen.get(s.id) || {};
        const shopify = ordersFor(`utm_term=${s.name}`).length;
        const purchases = Math.max(shopify, metaPurchaseCount(x.actions));
        const am = { spend: Number(x.spend) || 0, purchases, startTime: s.start_time || s.created_time };
        return { id: s.id, name: s.name, status: s.effective_status, ...am, kill: evaluateAdSetKill(am, test.killSwitch, now) };
      });
    }
    rows.push(row);
  }

  let trybe = null;
  // Trybe reports complete UTC days ending yesterday, so day 1 has nothing yet.
  if (loadTrybe && ymd(now - 86_400_000) >= test.startDate) {
    try {
      const perf = await loadTrybe(test.startDate, ymd(now - 86_400_000));
      trybe = perf.reduce((t, p) => ({ gmvCents: t.gmvCents + (Number(p.performance?.trybe_gmv_cents) || 0), conversions: t.conversions + (Number(p.performance?.trybe_conversions) || 0) }), { gmvCents: 0, conversions: 0 });
    } catch { trybe = null; }
  }
  return { rows, shopifyOrders, trybe };
}

async function main() {
  const send = process.argv.includes('--notify');
  const env = loadEnv();
  const token = env.META_USER_ACCESS_TOKEN || process.env.META_USER_ACCESS_TOKEN;
  if (!token) throw new Error('META_USER_ACCESS_TOKEN is not in .env');
  const now = Date.now();
  const tests = (readJson(CONFIG_PATH, { tests: [] }).tests || [])
    .filter((t) => now >= Date.parse(t.startDate) && now <= Date.parse(t.endDate) + (REPORT_DAYS_AFTER_END + 1) * 86_400_000);
  if (!tests.length) { console.log('No ad tests in their reporting window.'); return; }

  const state = readJson(STATE_PATH, { alerted: {} });
  const daysLeft = await tokenDaysLeft(env, now);
  const lines = [];
  const newStops = [];
  const paused = [];
  const daily = [];
  for (const test of tests) {
    const loadTrybe = (test.landingTags || [test.landingTag]).some((t) => String(t).startsWith('trybe')) && env.TRYBE_API_KEY
      ? (start, end) => listCreatorPerformance({ apiKey: env.TRYBE_API_KEY, startDate: start, endDate: end })
      : null;
    const r = await checkTest(test, { token, now, loadTrybe });
    // Daily loser pause: runs every day, independent of the readout cadence.
    const pausedLines = [];
    if (test.kill?.autoPause) {
      for (const row of r.rows) {
        if (!row.creatives) continue;
        const { pause, held } = planPauses(row.creatives, test.kill);
        for (const c of pause) {
          const err = send ? await pauseAd(c.id, token) : 'dry run (no --notify), not paused';
          if (!err) c.status = 'PAUSED';
          pausedLines.push(`  ${err ? 'COULD NOT PAUSE' : 'PAUSED'}: ${shortCreativeName(c.name)} · ${c.kill}${err ? ` (${err})` : ''}`);
        }
        for (const c of held) pausedLines.push(`  KEPT RUNNING (would leave fewer than ${test.kill.minActive ?? 3} active): ${shortCreativeName(c.name)} · ${c.kill}`);
      }
    }
    // Ad-set kill switch: judged daily, applied only on the weekly change day.
    const adSetLines = [];
    if (test.killSwitch) {
      const changeDay = isChangeDay(now, test.killSwitch.weekday ?? 1);
      for (const row of r.rows) {
        for (const s of row.adSets || []) {
          if (s.status !== 'ACTIVE') continue;
          const head = `${s.name}: $${s.spend.toFixed(2)} spent · ${s.purchases} purchase(s)${s.purchases ? ` · $${(s.spend / s.purchases).toFixed(2)} each` : ''}`;
          if (!s.kill) { adSetLines.push(`  ad set ${head}`); continue; }
          if (!changeDay) { pausedLines.push(`  KILL ON THE NEXT CHANGE DAY: ${head} · ${s.kill}`); continue; }
          const err = send ? await pauseAd(s.id, token) : 'dry run (no --notify), not paused';
          if (!err) s.status = 'PAUSED';
          pausedLines.push(`  ${err ? 'COULD NOT PAUSE' : 'PAUSED'} AD SET: ${head} · ${s.kill}${err ? ` (${err})` : ''}`);
        }
      }
    }
    if (pausedLines.length) paused.push(`${test.name}:`, ...pausedLines, '');
    // The daily spend check: one line per perCreative test, every day.
    for (const row of r.rows) {
      if (row.adSets && !row.creatives) daily.push(`${test.name} · ${row.label}: $${row.spend.toFixed(2)} spent to date · ${row.shopifyPurchases} Shopify / ${row.metaPurchases} Meta purchase(s) · ${row.adSets.filter((s) => s.status === 'ACTIVE').length} ad sets running`, ...adSetLines);
      if (!row.creatives) continue;
      const active = row.creatives.filter((c) => c.status === 'ACTIVE').length;
      const ready = row.creatives.filter((c) => c.status === 'ACTIVE' && c.eval.status === 'ready').length;
      daily.push(`${test.name} · ${row.label}: $${row.spend.toFixed(2)} spent to date · ${row.shopifyPurchases} Shopify / ${row.metaPurchases} Meta purchase(s) · ${active} creatives running${ready ? ` · ${ready} ready to graduate` : ''}`);
    }
    // A test with reportEveryDays reports on that cadence only, except on a day a
    // stop rule is hit (that is also emailed immediately below, once).
    const due = !test.reportEveryDays || readoutDue(state.lastReadout?.[test.name], now, test.reportEveryDays);
    const anyStop = r.rows.some((row) => row.eval.status === 'stop');
    if (due || anyStop) {
      lines.push(...renderTestLines(test, r.rows, { ...r, tokenDaysLeft: daysLeft, now }));
      for (const row of r.rows) if (row.creatives) lines.push(`  ${row.label}:`, ...renderCreativeLines(row.creatives, test.graduation));
      lines.push('');
      if (due && test.reportEveryDays) (state.lastReadout ||= {})[test.name] = new Date(now).toISOString();
    } else {
      console.log(`${test.name}: next readout due ${test.reportEveryDays} day(s) after ${state.lastReadout[test.name].slice(0, 10)}; no stop rule hit today.`);
    }
    for (const row of r.rows) {
      for (const reason of row.eval.reasons) {
        const key = `${row.id}:${reason.split(' ').slice(0, 3).join(' ')}`;
        if (!state.alerted[key]) { state.alerted[key] = new Date(now).toISOString(); newStops.push(`${test.name} · ${row.label}: ${reason}`); }
      }
    }
  }
  if (daily.length || paused.length) {
    const n = paused.filter((l) => l.includes('PAUSED:')).length;
    const dbody = [...daily, '', ...(paused.length
      ? [...paused, 'Rules: a test with kill.autoPause pauses a creative that spends about one average order with no add to cart or purchase. A test with killSwitch pauses a whole AD SET only on its weekly change day, once it has run 7 days, spent past the kill switch and sits outside the target range. Re-enable in Ads Manager to overrule.']
      : ['No losing creatives to pause today.'])].join('\n').trim();
    const dsubject = `Ad tests daily check${n ? `: paused ${n} losing creative(s)` : ': nothing paused'}`;
    console.log(`${dsubject}\n${dbody}\n`);
    // A pause is the policy working, so 'info'; a failed pause is still only a row to read.
    if (send) await notify({ subject: dsubject, body: dbody, status: 'info', category: 'paid-ads' });
  }
  if (!lines.length) {
    console.log('No readout due today.');
    if (send) { mkdirSync(dirname(STATE_PATH), { recursive: true }); writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); }
    return;
  }
  const stops = lines.filter((l) => l.includes('STOP RULE HIT')).length;
  const ready = lines.filter((l) => l.includes('READY TO GRADUATE')).length;
  const subject = `Ad tests: ${stops ? `${stops} campaign(s) hit a stop rule` : 'all within rules'}${ready ? ` · ${ready} creative(s) ready to graduate` : ''}`;
  const body = lines.join('\n').trim();
  console.log(`${subject}\n\n${body}`);
  if (!send) return;

  // A rule hit is a finding, not a broken agent: 'info', never 'error'.
  await notify({ subject, body, status: 'info', category: 'paid-ads' });
  if (newStops.length) {
    await notify({
      subject: `Ad test stop rule hit: ${newStops.length} new`,
      body: `${newStops.join('\n')}\n\nNothing was paused. Pause in Ads Manager if you agree.\n\n${body}`,
      status: 'info', category: 'paid-ads', immediate: true,
    });
  }
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

if (isDirectRun(import.meta.url)) {
  main().catch(async (err) => {
    console.error(err);
    try { await notify({ subject: 'Ad test monitor failed', body: String(err?.stack || err), status: 'error', category: 'paid-ads' }); } catch { /* logged */ }
    process.exit(1);
  });
}
