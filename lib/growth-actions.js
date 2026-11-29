// lib/growth-actions.js
//
// Turns a validated growth recommendation (lib/growth-recs.js) into a pending
// optimization-queue item whose copy is ALREADY generated and gated, plus the
// growth-ledger entry that will measure it. agents/queue-autoapply then applies
// it through the same gates as every other item (health claim, live-article
// edit gate, editor gate, 5-a-day cap).
//
// Every failure downgrades the rec to a "needs a decision" line naming why, and
// creates nothing: no queue file, no refresh file, no ledger entry. A
// recommendation the agent could not act on is shown to Sean, never dropped.
//
// Shopify, Judge.me and the model are all injected (deps / client), so this
// module loads without credentials.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Anthropic from './anthropic.js';
import { LLM_MODELS } from '../config/llm-models.js';
import { newEntry } from './growth-ledger.js';
import { injectLink } from './internal-link-inject.js';
import { gateGeneratedCopy } from './seo-copy-gate-loop.js';
import { SEO_COPY_COMPLIANCE_RULE } from './seo-copy-health-gate.js';
import { SEO_COPY_LENGTH_RULE } from './seo-copy-length.js';
import { assessDistinctness } from './ctr-copy-distinctness.js';
import { renderedSerp, unsupportedNumbers, stripEmDashes } from './serp-copy.js';

export const MAX_GROWTH_ITEMS_PER_DAY = 3;

const KIND = { 'serp-copy': 'serp', 'buy-box': 'buy-box', 'internal-link': 'link' };
const TRIGGER = { 'serp-copy': 'growth-serp', 'buy-box': 'growth-buy-box', 'internal-link': 'growth-link' };

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const errText = (e) => String(e?.message || e);

/** "coconut-lotion" -> "Coconut Lotion", the link title when the target has none. */
function titleFromHandle(handle) {
  return String(handle || '').split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

function readQueueFile(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/** Growth items already filed today (UTC), so a second run cannot exceed the daily cap. */
function growthItemsCreatedOn(queueDir, now) {
  if (!queueDir || !existsSync(queueDir)) return 0;
  const day = now.toISOString().slice(0, 10);
  let n = 0;
  for (const f of readdirSync(queueDir)) {
    if (!f.startsWith('growth-') || !f.endsWith('.json')) continue;
    const item = readQueueFile(join(queueDir, f));
    if (item && String(item.trigger || '').startsWith('growth-') && String(item.created_at || '').slice(0, 10) === day) n += 1;
  }
  return n;
}


class Downgrade extends Error {}
const refuse = (reason) => { throw new Downgrade(reason); };

async function planSerp(rec, page, deps) {
  const res = await deps.resourceFor(page);
  if (!res?.resourceId) refuse('could not resolve the Shopify resource for this page');
  if (page.resourceType === 'collection' && !['custom', 'smart'].includes(res.collectionKind)) {
    refuse('could not tell whether this collection is custom or smart');
  }
  const serp = renderedSerp({ article: { title: res.title || '', body_html: res.bodyHtml || '' }, metafields: res.metafields });
  const originalTitle = serp.titleTag;
  const originalDescription = serp.descriptionTag;
  const copy = await deps.generateSerpCopy(page, rec, {
    currentTitle: serp.title, currentDescription: serp.description, bodyHtml: res.bodyHtml || '',
  });
  if (!copy || copy.error) refuse(copy?.error || 'no copy generated');
  const proposed = {
    seo_title: copy.seo_title,
    seo_description: copy.seo_description,
    original_title_tag: originalTitle,
    original_description_tag: originalDescription,
  };
  return {
    fields: {
      resource_id: res.resourceId,
      ...(page.resourceType === 'collection' ? { collection_kind: res.collectionKind } : {}),
      proposed_meta: proposed,
    },
    whatChanged: `search title "${serp.title}" to "${copy.seo_title}"`,
    // The resource identity travels with the entry so a regression can be
    // reverted (deps.revertSerp) without re-resolving the page.
    entryExtra: {
      original_title_tag: originalTitle,
      original_description_tag: originalDescription,
      // What the apply writes. A revert only restores a key whose live value
      // still equals this, so it never undoes another writer's later change.
      written_title_tag: copy.seo_title || null,
      written_description_tag: copy.seo_description || null,
      resource_id: res.resourceId,
      ...(page.resourceType === 'collection' ? { collection_kind: res.collectionKind } : {}),
    },
    files: [],
  };
}

async function planBody(rec, page, deps, now) {
  const live = await deps.liveBody(page.handle);
  if (!live?.html) refuse('could not read the live article body');
  if (live.articleId == null) refuse('could not tell which Shopify article the live body belongs to');
  let html;
  let whatChanged;
  if (rec.action === 'buy-box') {
    const r = await deps.injectBuyBox(live.html, deps.postMetaFor(page.handle) || {});
    if (!r || r.skipped) refuse(r?.reason || 'buy box not injected');
    html = r.html;
    whatChanged = `added a buy box${r.productTitle ? ` for ${r.productTitle}` : ''}`;
  } else {
    const target = rec.targetPage;
    if (!target?.url) refuse('no link target page');
    const r = injectLink(live.html, rec.anchor, target.url, target.title || titleFromHandle(target.handle));
    if (!r.applied) refuse(`no safe prose occurrence of "${rec.anchor}"`);
    html = r.html;
    whatChanged = `linked "${rec.anchor}" to ${target.path || target.url}`;
  }
  if (!html || html === live.html) refuse('the new body is identical to the live one');
  const base = join(deps.refreshDir, `${page.handle}-growth-${ymd(now)}`);
  // `.backup.html`: agents/queue-autoapply's ensureBackup keeps an item's own
  // backup only under that suffix, and this one is the LIVE body, not the mirror.
  const refreshed = `${base}.html`;
  const backup = `${base}.backup.html`;
  return {
    // The article the body was read from. queue-apply refuses to write it onto
    // any other article (a same-named directory declaring another one).
    fields: {
      refreshed_html_path: refreshed,
      backup_html_path: backup,
      shopify_article_id: live.articleId,
      shopify_blog_id: live.blogId ?? null,
    },
    whatChanged,
    entryExtra: {},
    files: [[refreshed, html], [backup, live.html]],
  };
}

/**
 * @param {object[]} recs validated recs from generateGrowthRecs (asks included)
 * @param {object} deps see the task brief; all I/O but queue-dir reads is injected
 * @returns {Promise<{items:object[], entries:object[], downgraded:{rec:object, reason:string}[], recs:object[]}>}
 *   `recs` is the input list with each downgraded rec replaced by its
 *   `needs-decision` form; ask recs are the same objects, untouched.
 */
export async function buildGrowthItems(recs, deps, now = new Date()) {
  const items = [];
  const entries = [];
  const downgraded = [];
  const out = [];
  let room = MAX_GROWTH_ITEMS_PER_DAY - growthItemsCreatedOn(deps.queueDir, now);

  for (const rec of recs || []) {
    const kind = KIND[rec?.action];
    if (!kind) { out.push(rec); continue; }
    const down = (reason) => {
      downgraded.push({ rec, reason });
      out.push({ ...rec, status: 'needs-decision', downgraded_reason: reason });
    };
    const page = rec.page;
    if (!page?.handle) { down('no page resolved for this recommendation'); continue; }

    // Dated, so a later measured change to the same page gets its own file and
    // never overwrites an earlier item's revert plan. Nothing parses the slug;
    // the page is target_handle.
    const slug = `growth-${kind}-${page.handle}-${ymd(now)}`;
    const queuePath = join(deps.queueDir, `${slug}.json`);
    // Same slug = same page, same action, same day: a rerun. The item is already
    // queued, so the rec is still the agent's; never overwrite, never re-count.
    if (existsSync(queuePath)) { out.push({ ...rec, queue_item: slug, queued_already: true }); continue; }
    if (room <= 0) { down(`over the daily cap of ${MAX_GROWTH_ITEMS_PER_DAY} growth items`); continue; }
    try {
      const plan = rec.action === 'serp-copy' ? await planSerp(rec, page, deps) : await planBody(rec, page, deps, now);
      const baseline = await deps.measure(page);
      const entry = {
        ...newEntry({ rec, action: rec.action, handle: page.handle, url: page.url, resourceType: page.resourceType, queueItem: slug, baseline, now }),
        ...plan.entryExtra,
      };
      const item = {
        trigger: TRIGGER[rec.action],
        slug,
        target_handle: page.handle,
        resource_type: page.resourceType,
        status: 'pending',
        created_at: now.toISOString(),
        ...plan.fields,
        growth_rec_id: entry.id,
        summary: { what_changed: plan.whatChanged, why: rec.evidence },
      };
      for (const [path, text] of plan.files) deps.writeFile(path, text);
      deps.writeFile(queuePath, JSON.stringify(item, null, 2));
      items.push(item);
      entries.push(entry);
      out.push({ ...rec, queue_item: slug });
      room -= 1;
    } catch (err) {
      down(err instanceof Downgrade ? err.message : `failed: ${errText(err)}`);
    }
  }
  return { items, entries, downgraded, recs: out };
}

function serpPrompt(page, rec, ctx, constraint) {
  return `You are an SEO copywriter for Real Skin Care (realskincare.com), a natural skincare and personal care brand.

Rewrite the search result title and meta description for this page so more searchers click it.

PAGE: ${page.url}
CURRENT TITLE: ${ctx.currentTitle || '(none)'}
CURRENT META DESCRIPTION: ${ctx.currentDescription || '(none)'}
WHY THIS PAGE: ${rec.evidence}

Write a title and meta description that:
- Keep the page's main topic words near the start of the title
- Are specific and benefit-driven, and introduce at least one concrete element the current title lacks (a year, a named audience, a bracketed qualifier, an explicit exclusion)
- Never state a count or number the page does not contain
- Sound clean, expert and trustworthy, not salesy
- Use no em dashes

${SEO_COPY_COMPLIANCE_RULE}

${SEO_COPY_LENGTH_RULE}
${constraint ? `\n${constraint}\n` : ''}
Return ONLY a JSON object: {"seo_title": "...", "seo_description": "..."}
No explanation, no markdown fences.`;
}

/**
 * The real `generateSerpCopy`: one `standard` model call per attempt through
 * gateGeneratedCopy, so health claims, distinctness and invented numbers all
 * share the same two-attempt budget. Returns `{seo_title, seo_description}` or
 * `{error}`; never throws for a bad reply.
 */
export function makeSerpCopyGenerator({ client } = {}) {
  const c = client || new Anthropic();
  return async function generateSerpCopy(page, rec, ctx = {}) {
    const generate = async (constraint) => {
      const res = await c.messages.create({
        model: LLM_MODELS.standard,
        max_tokens: 512,
        messages: [{ role: 'user', content: serpPrompt(page, rec, ctx, constraint) }],
      });
      if (res?.stop_reason === 'max_tokens') return null;
      const raw = (res?.content || []).filter((x) => x.type === 'text').map((x) => x.text).join('').trim()
        .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return null; }
      return {
        seo_title: stripEmDashes(parsed?.seo_title, { kind: 'title' }),
        seo_description: stripEmDashes(parsed?.seo_description, { kind: 'meta' }),
      };
    };

    const distinctCheck = {
      check: (f) => {
        const d = assessDistinctness({
          originalTitle: ctx.currentTitle || '', proposedTitle: f.title || '',
          originalMeta: ctx.currentDescription || '', proposedMeta: f.meta || '',
        });
        return d.ok ? [] : d.reasons.map((why) => ({ field: 'title', category: 'distinctness', why, match: f.title || '' }));
      },
      constraint: (hits) => `The previous attempt was rejected as a cosmetic rewrite: ${hits.map((h) => h.why).join('; ')}. `
        + 'Produce a materially DIFFERENT title, not a reordering or a synonym swap, that introduces at least one new concrete element. Never invent a number.',
    };
    const numberCheck = {
      check: (f) => unsupportedNumbers(`${f.title || ''} ${f.meta || ''}`, ctx.bodyHtml || '')
        .map((n) => ({ field: 'title', category: 'unsupported-number', why: 'the page does not contain this number', match: String(n) })),
      constraint: (hits) => `The previous attempt used the number(s) ${hits.map((h) => h.match).join(', ')}, which the page does not contain. `
        + 'Do not state any count, quantity or number the page does not literally contain.',
    };

    try {
      const gated = await gateGeneratedCopy(generate, {
        extract: (r) => ({ title: r?.seo_title, meta: r?.seo_description }),
        required: ['title', 'meta'],
        lengths: { title: 'title', meta: 'description' },
        // Default (commercial) surface for every resource, articles included:
        // the queue re-checks stored copy on that surface (seoCopyViolationsForItem),
        // so copy generated more leniently would only be refused there.
        extraChecks: [distinctCheck, numberCheck],
      });
      if (!gated.ok) {
        const why = [...new Set(gated.violations.map((v) => `${v.category}: ${v.why}`))].join('; ');
        return { error: `search copy refused after ${gated.attempts} attempts (${why})` };
      }
      return { seo_title: gated.proposed.seo_title, seo_description: gated.proposed.seo_description };
    } catch (err) {
      return { error: `search copy generation failed: ${errText(err)}` };
    }
  };
}
