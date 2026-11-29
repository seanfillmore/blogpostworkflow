import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { buildProductCounts } from '../../agents/queue-autoapply/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// The import above is itself the assertion for the guard: importing an agent
// must not run it. ~55 agents in this repo still execute on import (live
// writes, process.exit); this one does not, and this file would hang, mutate
// the queue or exit the runner if that ever regressed.
test('importing the agent does not run it', () => {
  const src = readFileSync(join(ROOT, 'agents/queue-autoapply/index.js'), 'utf8');
  assert.match(src, /const isDirectRun = process\.argv\[1\] && fileURLToPath\(import\.meta\.url\) === process\.argv\[1\]/);
  assert.match(src, /if \(isDirectRun\) \{/);
  // No top-level `run(...)` outside the guard.
  const guardAt = src.indexOf('if (isDirectRun) {');
  assert.doesNotMatch(src.slice(0, guardAt).replace(/^export async function run\(.*$/m, ''), /^run\(/m);
});

test('the agent never sends an immediate notification', () => {
  // CLAUDE.md's digest convention: routine agent output waits for the 5 AM
  // consolidated email. `immediate: true` is for outages.
  const src = readFileSync(join(ROOT, 'agents/queue-autoapply/index.js'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.doesNotMatch(code, /immediate:\s*true/);
  assert.equal((code.match(/await notify\(/g) || []).length, 1, 'exactly one notification per run');
});

// ── product counting for the collection-gap dismissal gate ───────────────────

const PRODUCTS = [
  { id: 1, title: 'Coconut Oil Toothpaste — Mint', handle: 'coconut-oil-toothpaste', tags: 'toothpaste' },
  { id: 2, title: 'Coconut Oil Toothpaste — Cinnamon', handle: 'coconut-oil-toothpaste-cinnamon', tags: 'toothpaste' },
  { id: 3, title: 'Coconut Oil Deodorant', handle: 'coconut-oil-deodorant', tags: 'deodorant' },
];

test('product counts are resolved for pending collection-gaps only', async () => {
  let calls = 0;
  const deps = { getProducts: async () => { calls++; return PRODUCTS; } };
  const counts = await buildProductCounts([
    { slug: 'glycerin-free-toothpaste', trigger: 'collection-gap', status: 'pending', signal_source: { keyword: 'glycerin free toothpaste' } },
    { slug: 'already-live', trigger: 'collection-gap', status: 'published', signal_source: { keyword: 'coconut oil' } },
    { slug: 'a-post', trigger: 'quick-win', status: 'pending' },
  ], deps);

  assert.equal(calls, 1, 'ONE product read for the whole run, not one per item');
  assert.equal(counts.get('glycerin-free-toothpaste'), 0);
  assert.equal(counts.has('already-live'), false, 'a published item is not re-evaluated');
  assert.equal(counts.has('a-post'), false);
});

test('no collection-gap items means no Shopify call at all', async () => {
  let calls = 0;
  const counts = await buildProductCounts(
    [{ slug: 'x', trigger: 'quick-win', status: 'pending' }],
    { getProducts: async () => { calls++; return PRODUCTS; } },
  );
  assert.equal(calls, 0);
  assert.equal(counts.size, 0);
});

test('a collection-gap that really does hold two products counts two', async () => {
  const counts = await buildProductCounts(
    [{ slug: 'coconut-oil-toothpaste', trigger: 'collection-gap', status: 'pending', signal_source: { keyword: 'coconut oil toothpaste' } }],
    { getProducts: async () => PRODUCTS },
  );
  assert.equal(counts.get('coconut-oil-toothpaste'), 2);
});

// ── the wiring the policy depends on ─────────────────────────────────────────

test('the agent reads cluster revenue from the report, not from a hardcoded list', () => {
  const src = readFileSync(join(ROOT, 'agents/queue-autoapply/index.js'), 'utf8');
  // The path and the classification used to be built inline here. They moved to
  // lib/cluster-hold.js when the $0-cluster HOLD was added to the refresh
  // agents, so the queue and the refreshers hold on one reading of one report
  // rather than on two copies that could drift apart.
  assert.match(src, /loadClusterHold/);
  assert.match(src, /cluster-hold\.js/);
  assert.doesNotMatch(src, /['"]toothpaste['"]/, 'no cluster may be named in the agent');
  // The path itself moved one module further along in 2026-08-23's freshness
  // work — `lib/seo-impact-freshness.js` owns it alongside the one staleness
  // policy, and `lib/cluster-hold.js` re-exports it so callers are unchanged.
  // The invariant being pinned is unchanged: exactly one module spells the path.
  const loader = readFileSync(join(ROOT, 'lib/cluster-hold.js'), 'utf8');
  assert.match(loader, /seo-impact-freshness\.js/, 'the shared loader reads the one policy module');
  const policyModule = readFileSync(join(ROOT, 'lib/seo-impact-freshness.js'), 'utf8');
  assert.match(policyModule, /seo-impact['"],\s*['"]latest\.json/, 'which owns the path');
  const policy = readFileSync(join(ROOT, 'lib/queue-autoapply.js'), 'utf8');
  assert.doesNotMatch(policy, /['"]toothpaste['"]/, 'no cluster may be named in the policy either');
});

test('the agent is wired into the daily scheduler after its producers', () => {
  const sched = readFileSync(join(ROOT, 'scheduler.js'), 'utf8');
  assert.match(sched, /agents\/queue-autoapply\/index\.js/);
  // Must run AFTER the producers that write queue items and alongside the
  // publish-approved steps, not before them.
  const autoapplyAt = sched.indexOf('agents/queue-autoapply/index.js');
  assert.ok(autoapplyAt > sched.indexOf('agents/calendar-runner/index.js --run'), 'after the content pipeline');
  assert.ok(autoapplyAt > sched.indexOf('product-optimizer/index.js --publish-approved'), 'after the approved-item publishers');
});

// ── growth items: no editor gate, no repair, no post-dir writes (final review) ──

import { mkdirSync, writeFileSync, rmSync, readdirSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { getPostDir, getMetaPath, getContentPath } from '../../lib/posts.js';
import { gateItem, ensureBackup, unstageRefresh, buildEditGate, GROWTH_GATE_SKIPPED } from '../../agents/queue-autoapply/index.js';
import { GrowthIdentityError } from '../../lib/queue-apply.js';

function withPost(handle, meta, fn) {
  const dir = getPostDir(handle);
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(getMetaPath(handle), JSON.stringify({ slug: handle, ...meta }));
    writeFileSync(getContentPath(handle), '<script type="application/ld+json">{}</script><p>mirror</p>');
    writeFileSync(join(dir, 'editor-report.md'), '## Verdict\nBLOCKED: needs_rebuild\n- missing product CTA\n');
    return fn(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const snapshot = (dir) => readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), 'utf8')]);

test('C2: a growth-buy-box with a failing editor report is passed without the editor gate or any repair', () => {
  const handle = `zz-autoapply-c2-${process.pid}`;
  withPost(handle, { shopify_handle: handle, shopify_article_id: 77 }, (dir) => {
    const before = snapshot(dir);
    const item = { slug: `growth-buy-box-${handle}-20261129`, trigger: 'growth-buy-box', target_handle: handle, shopify_article_id: 77, refreshed_html_path: join(dir, 'nope.html'), backup_html_path: join(dir, 'nope.backup.html') };
    const repair = () => { throw new Error('repair loop must not run for a growth item'); };
    const check = () => { throw new Error('editor gate must not run for a growth item'); };
    for (const dryRun of [false, true]) {
      const g = gateItem(item, { dryRun, log: () => {}, runRepair: repair, checkGate: check });
      assert.deepEqual(g, { pass: true, attempts: 0, gate: GROWTH_GATE_SKIPPED });
    }
    assert.deepEqual(snapshot(dir), before, 'nothing staged or rewritten in the post directory');
    // A non-growth item still goes through the repair loop.
    let ran = false;
    gateItem({ slug: handle, trigger: 'quick-win' }, { dryRun: false, log: () => {}, runRepair: () => { ran = true; return { gate: { pass: true }, attempts: 0 }; } });
    assert.equal(ran, true);
  });
});

test('I3: a collection growth-serp touches nothing in a same-named post directory', () => {
  const handle = `zz-autoapply-i3-${process.pid}`;
  withPost(handle, { shopify_article_id: 5 }, (dir) => {
    const before = snapshot(dir);
    const item = { slug: `growth-serp-${handle}-20261129`, trigger: 'growth-serp', target_handle: handle, resource_type: 'collection', collection_kind: 'custom', resource_id: 1 };
    assert.equal(ensureBackup(item, () => {}), null);
    assert.equal(gateItem(item, { dryRun: false, log: () => {}, runRepair: () => { throw new Error('no'); } }).gate, GROWTH_GATE_SKIPPED);
    unstageRefresh(item, () => {});
    assert.deepEqual(snapshot(dir), before);
    assert.equal(existsSync(join(ROOT, 'data', 'performance-queue', `${item.slug}.backup.html`)), false);
  });
});

test('C1: ensureBackup refuses a growth body item whose handle now resolves to another article; buildEditGate gives no verdict', () => {
  const handle = `zz-autoapply-c1-${process.pid}`;
  withPost(handle, { shopify_handle: handle, shopify_article_id: 77 }, (dir) => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'autoapply-c1-'));
    try {
      const backup = join(tmpDir, 'x.backup.html');
      writeFileSync(backup, '<p>live</p>');
      const item = { slug: `growth-link-${handle}-20261129`, trigger: 'growth-link', status: 'pending', target_handle: handle, shopify_article_id: 555, backup_html_path: backup };
      assert.throws(() => ensureBackup(item, () => {}), GrowthIdentityError);
      assert.equal(buildEditGate([item]).has(item.slug), false);
      // Same article: its own live-body backup is kept, nothing copied from the mirror.
      assert.equal(ensureBackup({ ...item, shopify_article_id: 77 }, () => {}), backup);
      unstageRefresh({ ...item, shopify_article_id: 77 }, () => {});
      assert.match(readFileSync(getContentPath(handle), 'utf8'), /ld\+json/, 'the mirror is never overwritten by the live-body backup');
    } finally { rmSync(tmpDir, { recursive: true, force: true }); }
  });
});

test('I6: the agent passes the run-time CTR experiment pages into the planner', () => {
  const src = readFileSync(join(ROOT, 'agents/queue-autoapply/index.js'), 'utf8');
  assert.match(src, /const ctrProtected = ctrProtectedHandles\(ROOT\);/);
  assert.match(src, /planRun\(items, \{ clusters, cooldown, productCounts, editGate, ctrProtected \}/);
});
