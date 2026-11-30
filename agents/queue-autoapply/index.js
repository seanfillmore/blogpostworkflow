#!/usr/bin/env node
/**
 * Queue Auto-Apply
 *
 * Drains data/performance-queue/ without a human clicking Approve.
 *
 * The Optimization Queue was a manual review chore that nobody was doing: 21
 * items pending, the oldest 37 days old, every one of them waiting on a click.
 * Work that sits in a queue earns $0, which under the Prime Directive makes the
 * queue itself the bug.
 *
 * POLICY — "auto-apply, revenue-gated":
 *
 *   APPLY    seo-opportunity, quick-win, flop-refresh, page-meta-rewrite,
 *            low-ctr-meta, legacy-flop — each only AFTER the existing editorial
 *            gate (lib/edit-gate-repair.js) passes. An item the editor blocks
 *            goes into that library's repair loop, not onto a human's list.
 *   DISMISS  collection-gap items that hold fewer than 2 distinct products, or
 *            that sit in a cluster proven to earn $0. Cluster revenue is read
 *            from data/reports/seo-impact/latest.json through the shared
 *            lib/cluster-hold.js loader — the same evidence, read the same way,
 *            as every agent that puts a $0 cluster on hold. No cluster is named
 *            in code. Only the 2+ products rule is hardcoded (CLAUDE.md).
 *   REFUSE   any item whose STORED copy trips the blocking tier of
 *            lib/seo-copy-health-gate.js. This is the last line before a live
 *            write and it applies copy some other agent generated, possibly days
 *            ago — there is no prompt here, so it cannot regenerate. It refuses
 *            the write, leaves the item PENDING (never dismissed, never deleted)
 *            and names it in the report and the digest. The check runs in the
 *            pure planner, before the editor gate and before the per-run cap, so
 *            a refused item spends nothing and eats nobody's slot.
 *   LEAVE    everything else, including the pdp-builder artifacts that share
 *            this directory with a different schema.
 *
 * Growth items (growth-serp / growth-buy-box / growth-link, from
 * lib/growth-actions.js) skip the editor gate and its repair loop entirely: a
 * growth-serp writes two metafields and touches no post directory, and a body
 * item is the LIVE body plus one deterministic card or link, so there is no
 * prose for the editor to judge and nothing for a repair agent to rewrite.
 * They still pass the health-claim gate, the live-article edit gate, the CTR
 * experiment check and the per-run cap, and a body item is refused (dismissed)
 * at write time if its article or its live body changed since it was built.
 *
 * At most 5 LIVE applies per run (lib/queue-autoapply.js MAX_APPLIES_PER_RUN);
 * dismissals are uncapped because they touch nothing but a local JSON file.
 * Every applied item gets a backup captured BEFORE the write and a
 * `revert_plan` stamped onto it, so the dashboard's rollback route can actually
 * undo it (see lib/queue-revert.js).
 *
 * Usage:
 *   node agents/queue-autoapply/index.js              # DRY RUN — decides, changes nothing
 *   node agents/queue-autoapply/index.js --apply      # what the scheduler runs
 *   node agents/queue-autoapply/index.js --apply --limit 2
 *
 * Scheduled from scheduler.js after the queue producers and alongside the
 * publisher step that ships `approved` items.
 */

import { writeFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { listQueueItems, writeItem } from '../performance-engine/lib/queue.js';
import { getContentPath, ROOT as POSTS_ROOT } from '../../lib/posts.js';
import { loadClusterHold, corroboratedClassification, holdBanner } from '../../lib/cluster-hold.js';
import { planRun, cooldownTargets, targetSlugFor, editKindForItem, MAX_APPLIES_PER_RUN, DECISION_LABELS, ingredientGateStatus } from '../../lib/queue-autoapply.js';
import {
  applyItem, findPostMeta, matchProductsForGap, editGateTargetFor, metafieldResourceFor, growthGateTarget, growthEditVerdict,
  resolveGrowthArticle, isGrowthBodyItem, GrowthIdentityError, PostEditGateError,
} from '../../lib/queue-apply.js';
import { ctrProtectedHandles } from '../../lib/ctr-protected.js';
import { mayEditLivePost } from '../../lib/post-edit-gate.js';
import { revertPlanFor } from '../../lib/queue-revert.js';
import { checkEditGate, runEditGateWithRepair } from '../../lib/edit-gate-repair.js';
import { renderGateRefusalLines } from '../../lib/seo-copy-health-gate.js';
import { buildTriggerCommand, agentForOpportunityItem } from '../dashboard/lib/opportunity-trigger.js';
import { notify } from '../../lib/notify.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '..');
const QUEUE_DIR = join(ROOT, 'data', 'performance-queue');
const REPORT_DIR = join(ROOT, 'data', 'reports', 'queue-autoapply');

const REFRESH_TRIGGERS = new Set(['quick-win', 'flop-refresh', 'low-ctr-meta', 'legacy-flop', 'growth-buy-box', 'growth-link']);
const isGrowthItem = (item) => typeof item?.trigger === 'string' && item.trigger.startsWith('growth-');
export const GROWTH_GATE_SKIPPED = 'skipped (growth item)';

/**
 * Shopify calls, imported lazily. lib/shopify.js throws at import time without
 * OAuth credentials, and a dry run must be able to report its plan on a laptop
 * that has none.
 */
async function shopifyDeps() {
  const s = await import('../../lib/shopify.js');
  return {
    getBlogs: s.getBlogs,
    getArticle: s.getArticle,
    updateArticle: s.updateArticle,
    getProducts: s.getProducts,
    getMetafields: s.getMetafields,
    updateProduct: s.updateProduct,
    createCustomCollection: s.createCustomCollection,
    upsertMetafield: s.upsertMetafield,
  };
}

/**
 * How many distinct products each pending collection-gap item would hold.
 * One Shopify product read for the whole run, and only when there is at least
 * one such item — the common case makes no call at all.
 */
export async function buildProductCounts(items, deps) {
  const gaps = items.filter((i) => i?.trigger === 'collection-gap' && i.status === 'pending');
  const counts = new Map();
  if (!gaps.length) return counts;
  const products = await deps.getProducts();
  for (const item of gaps) counts.set(item.slug, matchProductsForGap(item, products).length);
  return counts;
}

/**
 * Make sure a backup of the current live body exists before anything is
 * applied, and return its path. Nothing is applied without one — "revertible"
 * has to be true at the moment of the write, not aspirationally afterwards.
 *
 * Growth items never copy anything: a growth-serp writes only metafields (no
 * backup, no post directory touched), and a growth body item carries its own
 * `.backup.html`, the LIVE body it was built from. A body item's article is
 * resolved by handle and checked against the id it recorded (throws
 * GrowthIdentityError; the caller dismisses it).
 *
 * @returns {string|null} backup path, or null when this item edits no post body
 */
export function ensureBackup(item, log) {
  if (item?.trigger === 'growth-serp') return null;
  if (isGrowthBodyItem(item)) {
    resolveGrowthArticle(item);
    const own = item.backup_html_path;
    return own && own.endsWith('.backup.html') && existsSync(own) ? own : null;
  }
  const postSlug = findPostMeta(targetSlugFor(item))?.meta?.slug || targetSlugFor(item);
  const contentPath = getContentPath(postSlug);
  if (!existsSync(contentPath)) return null; // page/product items have no post body
  const backupPath = item.backup_html_path && item.backup_html_path.endsWith('.backup.html')
    ? item.backup_html_path
    : join(QUEUE_DIR, `${item.slug}.backup.html`);
  // Never overwrite an existing backup: performance-engine wrote it from the
  // PRE-refresh body, which is the state a revert has to reach. Re-taking it
  // here would snapshot the refresh we are about to apply.
  if (!existsSync(backupPath)) {
    mkdirSync(QUEUE_DIR, { recursive: true });
    copyFileSync(contentPath, backupPath);
    log(`      backup captured → ${backupPath.replace(ROOT + '/', '')}`);
  }
  return backupPath;
}

/**
 * Run the editorial gate for an item, repairing rather than escalating.
 *
 * For a refresh item the artifact being judged is `refreshed_html_path`, not
 * the post's current `content.html` — and both the editor and every repair
 * agent in lib/edit-gate-repair.js operate on the post directory. So the
 * refreshed body is STAGED into content.html first (the backup above is what
 * makes that safe), gated, repaired in place, and then copied back so the
 * repairs are part of what ships. A gate that never clears puts the original
 * body back before returning.
 *
 * Growth items skip it entirely (see the header): no staging, no editor run,
 * no repair agent, and nothing written to the post directory.
 *
 * @returns {{pass:boolean, reason?:string, attempts:number, gate?:string}}
 */
export function gateItem(item, { dryRun, log, runRepair = runEditGateWithRepair, checkGate = checkEditGate }) {
  if (isGrowthItem(item)) return { pass: true, attempts: 0, gate: GROWTH_GATE_SKIPPED };
  const postSlug = findPostMeta(targetSlugFor(item))?.meta?.slug || targetSlugFor(item);
  const contentPath = getContentPath(postSlug);
  const staged = REFRESH_TRIGGERS.has(item.trigger)
    && item.refreshed_html_path && existsSync(item.refreshed_html_path)
    && existsSync(contentPath);

  if (dryRun) {
    // Read the standing verdict only. Staging and repair both mutate the post
    // directory and spend Anthropic calls, which a dry run must not do.
    const gate = checkGate(postSlug);
    return { ...gate, attempts: 0, dry: true };
  }

  const backupPath = item.backup_html_path;
  if (staged) {
    copyFileSync(item.refreshed_html_path, contentPath);
    log('      staged refreshed HTML for the editor gate');
  }

  const { gate, attempts } = runRepair(postSlug, { log: (m) => log(`   ${m}`) });

  if (staged) {
    if (gate.pass) {
      // Repairs land in content.html; ship those, not the pre-repair draft.
      copyFileSync(contentPath, item.refreshed_html_path);
    } else if (backupPath && existsSync(backupPath)) {
      copyFileSync(backupPath, contentPath);
      log('      gate failed — original body restored locally, nothing pushed');
    }
  }
  return { ...gate, attempts };
}

/**
 * Put the pre-refresh body back into content.html after a failed apply, so a
 * local file never claims a change that never reached Shopify.
 */
export function unstageRefresh(item, log) {
  if (!REFRESH_TRIGGERS.has(item.trigger)) return;
  // Growth items are never staged (gateItem skips them), and their backup is
  // the live body, not the mirror: copying it over content.html would drop the
  // mirror's injected schema for nothing.
  if (isGrowthItem(item)) return;
  if (!item.backup_html_path || !existsSync(item.backup_html_path)) return;
  const postSlug = findPostMeta(targetSlugFor(item))?.meta?.slug || targetSlugFor(item);
  const contentPath = getContentPath(postSlug);
  if (!existsSync(contentPath)) return;
  copyFileSync(item.backup_html_path, contentPath);
  log('      local content.html restored to the pre-refresh body');
}

/** A seo-opportunity is a recommendation: approving it RUNS the executor agent. */
function runOpportunity(item, log) {
  const cmd = buildTriggerCommand(item); // throws → caller records a failure
  log(`      executor: ${cmd.agent} ${cmd.args.join(' ')}`);
  execFileSync(process.execPath, [join(ROOT, cmd.script), ...cmd.args], { cwd: ROOT, stdio: 'inherit' });
  return { agent: cmd.agent };
}

/** Previously-live SEO metafields, read before we overwrite them. */
async function capturePreviousMeta(item, deps) {
  let resource = item.trigger === 'page-meta-rewrite' ? 'pages'
    : item.trigger === 'product-meta-rewrite' ? 'products' : null;
  if (item.trigger === 'growth-serp') {
    try { resource = metafieldResourceFor(item); } catch { return undefined; }
  }
  if (!resource || !item.resource_id) return undefined;
  try {
    const fields = await deps.getMetafields(resource, item.resource_id);
    const find = (key) => fields.find((f) => f.namespace === 'global' && f.key === key);
    // A successful read that finds no tag records ABSENCE (revert deletes what
    // the apply creates); a failed read returns undefined = unknown.
    const absent = ['title_tag', 'description_tag'].filter((k) => !find(k));
    return { title_tag: find('title_tag')?.value ?? null, description_tag: find('description_tag')?.value ?? null, absent };
  } catch {
    return undefined; // fall back to the item's stored original_* values
  }
}

/**
 * Live-article edit-gate verdicts for every pending item that would edit a live
 * blog article (lib/post-edit-gate.js). Computed here — I/O — and handed to the
 * pure planner as data, so it can skip a held page BEFORE the per-run cap.
 * @returns {Map<string, object>} item.slug → verdict (+ kind, target)
 */
export function buildEditGate(items) {
  const out = new Map();
  for (const item of items) {
    if (item?.status !== 'pending' || typeof item.slug !== 'string') continue;
    let opportunityAgent = null;
    if (item.trigger === 'seo-opportunity') {
      try { opportunityAgent = agentForOpportunityItem(item); } catch { /* unknown: not gated here */ }
    }
    const kind = editKindForItem(item, { opportunityAgent });
    if (!kind) continue;
    const slug = targetSlugFor(item);
    if (isGrowthItem(item)) {
      let target;
      // An article that no longer matches is dismissed at apply (ensureBackup);
      // no verdict here, so the planner does not hold it as "edit gate".
      try { target = growthGateTarget(item); } catch (err) { if (err instanceof GrowthIdentityError) continue; throw err; }
      out.set(item.slug, { ...growthEditVerdict(target, kind), target });
      continue;
    }
    const target = editGateTargetFor(findPostMeta(slug)?.meta, slug);
    out.set(item.slug, { ...mayEditLivePost(target, kind), target });
  }
  return out;
}

// ── main ──────────────────────────────────────────────────────────────────────

export async function run({ dryRun = true, cap = MAX_APPLIES_PER_RUN, log = console.log } = {}) {
  log(`\nQueue Auto-Apply${dryRun ? ' — DRY RUN (nothing will be changed)' : ''}\n`);

  const items = listQueueItems();
  // Same evidence, same loader, as every agent that puts a $0 cluster on hold —
  // this used to classify the report inline, which was a second copy of the
  // load waiting to drift away from the rest of the fleet.
  const hold = loadClusterHold({ root: ROOT });
  // The CORROBORATED view, not the raw one: dismissing a collection-gap is a
  // decision not to build a commercial page, and an uncorroborated $0 is an
  // attribution artifact, not evidence the category cannot sell.
  const clusters = corroboratedClassification(hold);
  const banner = holdBanner(hold);
  if (banner) log(banner);
  if (!hold.available) {
    log('    The 2+ distinct products rule still applies; it needs no revenue data.');
  }
  const cooldown = cooldownTargets(items);

  const deps = await shopifyDeps().catch((err) => {
    log(`  ⚠ Shopify unavailable (${err.message}) — collection-gap product counts cannot be resolved.`);
    return null;
  });
  const productCounts = deps ? await buildProductCounts(items, deps) : new Map();

  const editGate = buildEditGate(items);
  // CTR experiment pages at run time: a page can join a wave after its growth
  // item was built, and a rewrite there removes the control for the whole wave.
  const ctrProtected = ctrProtectedHandles(ROOT);
  // A disarmed ingredient gate reads exactly like a clean run, so say so.
  const ingredientGateOff = ingredientGateStatus();
  if (ingredientGateOff) log(`  ⚠ ingredient gate is OFF this run: ${ingredientGateOff}`);
  const plan = planRun(items, { clusters, cooldown, productCounts, editGate, ctrProtected }, { cap });
  log(`  ${items.length} item(s) in the queue → ${plan.apply.length} to apply, ${plan.dismiss.length} to dismiss, ${plan.skip.length} left alone (cap ${cap}/run).\n`);

  const applied = [];
  const dismissed = [];
  const gated = [];
  const failed = [];
  const editHeld = [];

  // ── dismissals first: cheap, local-only, and they shrink the queue a human
  //    would otherwise scroll past.
  for (const { item, reason } of plan.dismiss) {
    log(`  ✗ dismiss  ${item.slug} — ${reason}`);
    if (!dryRun) {
      item.status = 'dismissed';
      item.dismissed_reason = reason;
      item.dismissed_by = 'queue-autoapply';
      item.dismissed_at = new Date().toISOString();
      writeItem(item);
    }
    dismissed.push({ slug: item.slug, trigger: item.trigger, reason });
  }

  // ── applies
  for (const { item } of plan.apply) {
    log(`\n  → apply    ${item.slug} [${item.trigger}]`);

    if (!dryRun || isGrowthBodyItem(item)) {
      try {
        const backup = ensureBackup(item, log);
        if (!dryRun) item.backup_html_path = backup || item.backup_html_path;
      } catch (err) {
        if (!(err instanceof GrowthIdentityError)) throw err;
        log(`      ✗ dismiss: ${err.message}`);
        if (!dryRun) {
          item.status = 'dismissed';
          item.dismissed_reason = err.dismissReason;
          item.dismissed_by = 'queue-autoapply';
          item.dismissed_at = new Date().toISOString();
          writeItem(item);
        }
        dismissed.push({ slug: item.slug, trigger: item.trigger, reason: err.dismissReason });
        continue;
      }
    }

    // A refresh OVERWRITES a live article body. Without a backup that write is
    // irreversible, so it does not happen — no exception, no override.
    // (page/product meta items are covered by capturePreviousMeta below, and a
    // seo-opportunity targeting a collection has no body to back up; those
    // record `revertible: false` rather than being blocked.)
    if (!dryRun && REFRESH_TRIGGERS.has(item.trigger) && !(item.backup_html_path && existsSync(item.backup_html_path))) {
      log('      ✗ no backup of the current body — refusing to overwrite a live article irreversibly');
      failed.push({ slug: item.slug, trigger: item.trigger, error: 'no backup available — refused rather than apply irreversibly' });
      continue;
    }

    let gate;
    try {
      gate = gateItem(item, { dryRun, log });
    } catch (err) {
      log(`      ✗ editor gate errored: ${err.message}`);
      failed.push({ slug: item.slug, trigger: item.trigger, error: `editor gate: ${err.message}` });
      continue;
    }

    if (!gate.pass) {
      log(`      ⊘ gated after ${gate.attempts} repair attempt(s): ${gate.reason}`);
      if (!dryRun) {
        const attempts = (Number(item.autoapply?.gate_attempts) || 0) + 1;
        item.autoapply = { ...(item.autoapply || {}), gate_attempts: attempts, last_gated_at: new Date().toISOString(), last_gate_reason: gate.reason };
        writeItem(item); // stays PENDING — the repair loop owns it, not a human queue
      }
      gated.push({ slug: item.slug, trigger: item.trigger, reason: gate.reason, repair_attempts: gate.attempts });
      continue;
    }

    if (dryRun) { applied.push({ slug: item.slug, trigger: item.trigger, dry: true }); continue; }
    if (!deps) {
      failed.push({ slug: item.slug, trigger: item.trigger, error: 'Shopify credentials unavailable' });
      continue;
    }

    try {
      const previous = await capturePreviousMeta(item, deps);
      const revertPlan = revertPlanFor(item, previous ? { previous } : undefined);

      if (item.trigger === 'seo-opportunity') {
        item.status = 'in_progress';
        item.triggered_at = new Date().toISOString();
        writeItem(item);
        const { agent } = runOpportunity(item, log);
        item.status = 'completed';
        item.completed_at = new Date().toISOString();
        item.triggered_agent = agent;
        delete item.error;
      } else {
        const result = await applyItem(item, deps);
        if (result?.dismissed) {
          item.status = 'dismissed';
          item.dismissed_reason = result.reason;
          item.dismissed_by = 'queue-autoapply';
          item.dismissed_at = new Date().toISOString();
          writeItem(item);
          log(`      retired: ${result.reason}`);
          dismissed.push({ slug: item.slug, trigger: item.trigger, reason: result.reason });
          continue;
        }
        item.status = 'published';
        item.published_at = new Date().toISOString();
      }

      item.approved_at = new Date().toISOString();
      item.approved_by = 'queue-autoapply';
      if (revertPlan) item.revert_plan = revertPlan;
      item.autoapply = { ...(item.autoapply || {}), applied_at: new Date().toISOString(), gate_attempts: gate.attempts, revertible: !!revertPlan, ...(gate.gate ? { gate: gate.gate } : {}) };
      writeItem(item);

      log(`      ✓ applied${revertPlan ? '' : ' (NOT automatically revertible — recorded)'}`);
      applied.push({ slug: item.slug, trigger: item.trigger, revertible: !!revertPlan });
    } catch (err) {
      if (err instanceof PostEditGateError) {
        // The write-site gate refused (the planner's verdict went stale inside
        // this run, e.g. another writer just stamped the page). Not a failure:
        // left PENDING, unstaged, asked again next run.
        log(`      ⏸ ${err.message}`);
        unstageRefresh(item, log);
        editHeld.push({ slug: item.slug, trigger: item.trigger, target: err.target, kind: err.kind, reason: err.reason, until: err.until });
        continue;
      }
      log(`      ✗ apply failed: ${err.message}`);
      // The gate STAGED the refreshed body into content.html. If the Shopify
      // write then failed, local and live disagree in the worst direction:
      // the checkout looks updated while the storefront serves the old body,
      // and the next agent to read content.html would treat the un-shipped
      // refresh as canonical. Put the original back.
      unstageRefresh(item, log);
      item.status = item.trigger === 'seo-opportunity' ? 'failed' : 'pending';
      item.error = String(err.message).slice(0, 500);
      if (item.status === 'failed') item.failed_at = new Date().toISOString();
      writeItem(item);
      failed.push({ slug: item.slug, trigger: item.trigger, error: err.message });
    }
  }

  // A health-claim skip is not an ordinary skip. It means stored copy was
  // refused at the last line before a live write, by a layer that cannot
  // regenerate it — so it needs its own row in the report and its own lines in
  // the digest body, or it reads as "over the cap" and nobody ever looks.
  // It is NOT `status: 'error'` and never `immediate: true`: the gate refusing
  // is the policy working. The item stays pending; nothing is dismissed.
  const healthGated = plan.skip
    .filter((s) => s.gate === 'health-claim')
    .map(({ item, reason, violations }) => ({ slug: item?.slug || null, trigger: item?.trigger || null, reason, violations }));
  for (const g of healthGated) {
    const words = [...new Set((g.violations || []).map((v) => `${v.field}: "${v.match}"`))].join(', ');
    log(`  ⊘ health-claim  ${g.slug} [${g.trigger}] — ${words} (refused, left pending, nothing written)`);
  }

  // Ingredient-grounding skips: stored commercial copy names an ingredient our
  // products do not contain (lib/ingredient-grounding.js). Same treatment as a
  // health-claim skip: its own row and digest lines, left pending, never an error.
  const ingredientGated = plan.skip
    .filter((s) => s.gate === 'ingredient-grounding')
    .map(({ item, reason, violations }) => ({ slug: item?.slug || null, trigger: item?.trigger || null, reason, violations }));
  for (const g of ingredientGated) {
    const words = [...new Set((g.violations || []).map((v) => `${v.field}: "${v.match}"`))].join(', ');
    log(`  ⊘ ingredient  ${g.slug} [${g.trigger}] — ${words} (refused, left pending, nothing written)`);
  }

  // Edit-gate holds: skipped before the cap by the planner, or refused at the
  // write site. Named in the console AND the digest body; never an error.
  for (const s of plan.skip.filter((x) => x.gate === 'edit-gate')) {
    editHeld.push({ slug: s.item.slug, trigger: s.item.trigger, target: s.editGate?.target || targetSlugFor(s.item), kind: s.editGate?.kind || null, reason: s.editGate?.reason || s.reason, until: s.editGate?.until || null });
  }
  for (const h of editHeld) log(`  ⏸ edit gate  ${h.slug} [${h.trigger}] — ${h.reason} (left pending)`);

  // The growth ledger shows why a growth item is held from this field.
  if (!dryRun) {
    for (const { item, reason } of plan.skip) {
      if (typeof item?.trigger !== 'string' || !item.trigger.startsWith('growth-')) continue;
      item.autoapply = { ...(item.autoapply || {}), last_skip_reason: reason, last_skipped_at: new Date().toISOString() };
      writeItem(item);
    }
  }

  for (const { item, reason, gate } of plan.skip) {
    if (gate === 'health-claim' || gate === 'ingredient-grounding' || gate === 'edit-gate') continue; // already reported above
    log(`  ·  skip     ${item?.slug || '(malformed item)'} — ${reason}`);
  }

  const report = {
    generated_at: new Date().toISOString(),
    dry_run: dryRun,
    cap,
    queue_size: items.length,
    seo_impact_generated_at: hold.generatedAt,
    applied,
    dismissed,
    gated,
    health_gated: healthGated,
    ingredient_gated: ingredientGated,
    ingredient_gate_off: ingredientGateOff,
    edit_gate_held: editHeld,
    failed,
    skipped: plan.skip.map(({ item, reason }) => ({ slug: item?.slug || null, trigger: item?.trigger || item?.type || null, reason })),
    // The skips no automated run will ever clear — see DECISION_LABELS in
    // lib/queue-autoapply.js. `skipped[]` above flattens these together with
    // cooldowns and over-cap items, so "waiting" and "the robot gave up" read
    // identically there; this array is the one the 5 AM digest reads.
    //
    // The digest reads THIS REPORT, never data/performance-queue/ — the queue is
    // the fleet's workspace and reading it directly is what produced a daily
    // to-do list of work a robot finished two hours later (PR #907).
    needs_decision: plan.decisions.map(({ item, decision, reason }) => ({
      slug: item?.slug || null,
      title: item?.title || null,
      trigger: item?.trigger || item?.type || null,
      created_at: item?.created_at || null,
      decision,
      reason,
      label: DECISION_LABELS[decision] || null,
      gate_attempts: Number(item?.autoapply?.gate_attempts) || 0,
      last_gate_reason: item?.autoapply?.last_gate_reason || null,
    })),
  };
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(join(REPORT_DIR, 'latest.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(REPORT_DIR, `${report.generated_at.slice(0, 10)}.json`), JSON.stringify(report, null, 2));

  // ONE deferred notification per run. Never `immediate: true` — this is
  // routine housekeeping and belongs in the 5 AM digest with everything else.
  const lines = [
    `Applied ${applied.length} · dismissed ${dismissed.length} · gated ${gated.length} · health-claim refused ${healthGated.length} · failed ${failed.length} (queue ${items.length}, cap ${cap}/run)`,
    '',
    ...applied.map((a) => `APPLIED   ${a.slug} [${a.trigger}]${a.revertible === false ? ' — no automatic revert' : ''}`),
    ...dismissed.map((d) => `DISMISSED ${d.slug} [${d.trigger}] — ${d.reason}`),
    ...gated.map((g) => `GATED     ${g.slug} [${g.trigger}] — ${g.reason} (${g.repair_attempts} repair attempts; stays pending for the repair loop)`),
    ...(healthGated.length ? ['', ...renderGateRefusalLines(healthGated.map((g) => ({ label: g.slug, resource: g.trigger, violations: g.violations })))] : []),
    ...(ingredientGateOff ? ['', `⚠ Ingredient gate is OFF this run: ${ingredientGateOff}. Stored copy was not checked for ingredients.`] : []),
    ...(ingredientGated.length ? ['', `Ingredient gate refused ${ingredientGated.length} item(s) (copy names an ingredient our products do not contain; left pending):`,
      ...ingredientGated.map((g) => `  - ${g.slug} [${g.trigger}]: ${[...new Set((g.violations || []).map((v) => `${v.field}: "${v.match}"`))].join(', ')}`)] : []),
    ...(editHeld.length ? ['', `Edit gate held ${editHeld.length} page(s) (left pending, asked again next run):`] : []),
    ...editHeld.map((h) => `HELD      ${h.target || h.slug} [${h.trigger}] — ${h.reason}`),
    ...(failed.length ? [''] : []),
    ...failed.map((f) => `FAILED    ${f.slug} [${f.trigger}] — ${f.error}`),
  ];
  await notify({
    subject: `Queue auto-apply: ${applied.length} applied, ${dismissed.length} dismissed${healthGated.length ? `, ${healthGated.length} health-claim refused` : ''}${ingredientGated.length ? `, ${ingredientGated.length} ingredient refused` : ''}${editHeld.length ? `, ${editHeld.length} edit-gate held` : ''}${dryRun ? ' (dry run)' : ''}`,
    body: lines.join('\n'),
    // ALWAYS 'success'. One item failing to apply is a FINDING (named in the body
    // above), not the agent breaking — "1 applied, 1 failed" is a working run.
    // Same rule as blocked-post-resolver and refresh-runner; genuine breakage is
    // the catch in main().
    status: 'success',
    category: 'pipeline',
  });

  log(`\n  Report: data/reports/queue-autoapply/latest.json`);
  return report;
}

// ── CLI ───────────────────────────────────────────────────────────────────────
// Importing this module must never run the agent. `POSTS_ROOT` is imported only
// so a misconfigured SEO_CLAUDE_ROOT is visible in the log rather than silently
// pointing the editor gate at another tree.
const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const cap = limitIdx !== -1 ? Math.max(0, Math.min(MAX_APPLIES_PER_RUN, parseInt(args[limitIdx + 1], 10) || 0)) : MAX_APPLIES_PER_RUN;
  if (POSTS_ROOT !== ROOT) console.warn(`  ⚠ posts root is ${POSTS_ROOT}, agent root is ${ROOT}`);
  run({ dryRun: !args.includes('--apply'), cap })
    .then(() => console.log('\nDone.\n'))
    .catch((err) => { console.error('Error:', err.message); process.exit(1); });
}
