// lib/queue-revert.js
//
// Undo an applied optimization-queue item — for real, on Shopify.
//
// The dashboard's rollback route was dead code twice over. It called
// `require('node:fs')` inside an ESM module, so every request threw
// `ReferenceError: require is not defined` and answered 500. And even with
// that fixed it only rewrote the LOCAL file `data/posts/<slug>/content.html`,
// leaving the bad content live on the storefront. A revert that leaves the live
// page unchanged is worse than no revert at all: it reports success and the
// operator stops looking.
//
// Auto-apply is only defensible if revert genuinely works, so this module owns
// both halves — what a revert would need (recorded at apply time, while the
// previous values are still knowable) and performing it.
//
// Shopify functions are injected for the same reason as in lib/queue-apply.js.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { getContentPath, getPostMeta, resolveArticleHandle } from './posts.js';
import { findPostMeta, metafieldResourceFor, isGrowthBodyItem } from './queue-apply.js';
import { preserveInjectedSchema } from './injected-schema.js';

/**
 * Describe what reverting this item would take, computed BEFORE it is applied.
 *
 * A metafield revert is only possible if we know the previous value, and after
 * the write we no longer do — so `previous` is captured by the caller ahead of
 * time and stamped onto the item. `null` means "this item cannot be reverted
 * automatically", which is a fact worth recording rather than hiding.
 *
 * @param {object} item
 * @param {{previous?: object}} [opts] previously-live values, read before writing
 * @returns {object|null}
 */
export function revertPlanFor(item, { previous } = {}) {
  if (!item) return null;
  const trigger = item.trigger;

  if (trigger === 'page-meta-rewrite') {
    return {
      kind: 'metafield',
      resource: 'pages',
      resource_id: item.resource_id ?? null,
      previous: previous || {
        title_tag: item.proposed_meta?.original_title ?? null,
        description_tag: item.proposed_meta?.original_description ?? null,
      },
    };
  }
  if (trigger === 'growth-serp') {
    let resource = null;
    try { resource = metafieldResourceFor(item); } catch { /* unrevertable: no resource */ }
    if (!resource) return null;
    return {
      kind: 'metafield',
      resource,
      resource_id: item.resource_id ?? null,
      // The tags the apply writes. Revert refuses to report success while any
      // of these is neither restored nor deleted.
      written: ['title_tag', 'description_tag'].filter((k) => item.proposed_meta?.[k === 'title_tag' ? 'seo_title' : 'seo_description']),
      previous: previous || {
        title_tag: item.proposed_meta?.original_title_tag ?? null,
        description_tag: item.proposed_meta?.original_description_tag ?? null,
      },
    };
  }
  if (trigger === 'product-meta-rewrite') {
    return {
      kind: 'metafield',
      resource: 'products',
      resource_id: item.resource_id ?? null,
      previous: previous || {
        title_tag: item.proposed_meta?.original_title ?? null,
        description_tag: item.proposed_meta?.original_description ?? null,
      },
    };
  }
  if (trigger === 'collection-gap' || trigger === 'collection-content'
      || trigger === 'product-description-rewrite' || trigger === 'product-title-rewrite') {
    // Deliberately unhandled: reverting these means deleting a collection or
    // restoring a product body/handle we never captured. Say so rather than
    // stamp a plan that would fail when someone reaches for it.
    return null;
  }

  // Everything else edits a blog post body, including a seo-opportunity whose
  // executor (refresh-runner) auto-publishes.
  if (!item.backup_html_path) return null;
  return {
    kind: 'blog-html',
    // A growth item's slug is a namespaced queue key; the article is target_handle.
    slug: String(trigger || '').startsWith('growth-') && item.target_handle ? item.target_handle : item.slug,
    backup_html_path: item.backup_html_path,
    // A growth body item records the article it was built from; revert writes
    // that article, never whatever a same-named directory now declares.
    ...(isGrowthBodyItem(item) && item.shopify_article_id != null
      ? { shopify_article_id: item.shopify_article_id, shopify_blog_id: item.shopify_blog_id ?? null }
      : {}),
    note: trigger === 'seo-opportunity'
      ? 'restores the article body captured before the executor ran; any collection links the executor added are not undone'
      : 'restores the article body captured before the refresh was applied',
  };
}

/**
 * Perform the revert. Restores Shopify FIRST, then the local file — a failed
 * Shopify write must not leave local and live disagreeing in the direction that
 * makes the site look fixed when it is not.
 *
 * @param {object} item queue item carrying `revert_plan` (or enough to derive one)
 * @param {object} deps { getBlogs, updateArticle, upsertMetafield }
 * @returns {Promise<{reverted:true, kind:string, detail:string}>}
 */
export async function revertQueueItem(item, deps) {
  // Already undone (the growth ledger auto-reverts a regressed title and marks
  // the item): restoring it again would overwrite whatever was written since.
  if (item?.status === 'reverted') {
    throw new Error(`Already reverted${item.reverted_by ? ` by ${item.reverted_by}` : ''}${item.reverted_at ? ` on ${String(item.reverted_at).slice(0, 10)}` : ''}; nothing to undo.`);
  }
  const plan = item?.revert_plan || revertPlanFor(item);
  if (!plan) throw new Error('This item records no way to revert it automatically — revert by hand.');

  if (plan.kind === 'metafield') {
    if (!plan.resource_id) throw new Error('No resource_id recorded — cannot revert the metafields.');
    const prev = plan.previous || {};
    // `absent` lists tags that did NOT exist before the apply (distinct from
    // unknown): the revert deletes what the apply created.
    const absent = new Set(Array.isArray(prev.absent) ? prev.absent : []);
    const keys = ['title_tag', 'description_tag'];
    const restorable = (k) => prev[k] != null;
    if (!keys.some((k) => restorable(k) || absent.has(k))) {
      throw new Error('No previous title/description was captured — cannot revert the metafields.');
    }
    // Never report success while a tag the apply wrote is still live.
    for (const k of plan.written || []) {
      if (!restorable(k) && !absent.has(k)) {
        throw new Error(`The previous ${k} is unknown — cannot revert the ${k} the apply wrote.`);
      }
    }
    // A previously-EMPTY metafield is restored as an empty string, not skipped:
    // skipping would leave the agent's value live and report success.
    const deletions = keys.filter((k) => !restorable(k) && absent.has(k));
    let current = [];
    if (deletions.length) {
      if (!deps.getMetafields || !deps.deleteMetafield) throw new Error('Cannot delete a created metafield: getMetafields/deleteMetafield not provided.');
      current = await deps.getMetafields(plan.resource, plan.resource_id);
    }
    for (const k of keys) {
      if (restorable(k)) await deps.upsertMetafield(plan.resource, plan.resource_id, 'global', k, String(prev[k]));
    }
    for (const k of deletions) {
      const cur = (current || []).find((m) => m?.namespace === 'global' && m?.key === k);
      if (cur?.id != null) await deps.deleteMetafield(cur.id);
    }
    return { reverted: true, kind: plan.kind, detail: `restored ${plan.resource}/${plan.resource_id} SEO metafields` };
  }

  if (plan.kind === 'blog-html') {
    if (!plan.backup_html_path || !existsSync(plan.backup_html_path)) {
      throw new Error(`Backup HTML missing at ${plan.backup_html_path || '(unset)'} — nothing to restore.`);
    }
    const backup = readFileSync(plan.backup_html_path, 'utf8');
    if (plan.shopify_article_id != null) {
      const slug = resolveArticleHandle(plan.slug);
      const meta = slug ? getPostMeta(slug) : null;
      const blogId = plan.shopify_blog_id ?? (await deps.getBlogs())[0].id;
      await deps.updateArticle(blogId, plan.shopify_article_id, { body_html: backup });
      let local = 'no local mirror';
      if (meta && String(meta.shopify_article_id) === String(plan.shopify_article_id)) {
        const p = getContentPath(slug);
        const before = existsSync(p) ? readFileSync(p, 'utf8') : '';
        writeFileSync(p, preserveInjectedSchema(before, backup));
        local = `data/posts/${slug}/content.html`;
      }
      return { reverted: true, kind: plan.kind, detail: `restored Shopify article ${plan.shopify_article_id} and ${local}` };
    }
    const found = findPostMeta(plan.slug);
    if (!found?.meta?.shopify_article_id) {
      throw new Error(`No Shopify article id for "${plan.slug}" — refusing to revert only the local file, which would leave the bad content live.`);
    }
    const blogs = await deps.getBlogs();
    await deps.updateArticle(blogs[0].id, found.meta.shopify_article_id, { body_html: backup });
    writeFileSync(getContentPath(found.meta.slug || plan.slug), backup);
    return { reverted: true, kind: plan.kind, detail: `restored Shopify article ${found.meta.shopify_article_id} and data/posts/${plan.slug}/content.html` };
  }

  throw new Error(`Unknown revert plan kind "${plan.kind}".`);
}
