/**
 * The ingredient-grounding gate at the last line before a live write
 * (lib/queue-apply.js) and in the pure planner (lib/queue-autoapply.js).
 * Same contract as the health-claim gate: refuse, leave pending, never dismiss,
 * and skip before the per-run cap.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, planRun, MAX_APPLIES_PER_RUN, ingredientViolationsForItem } from '../../lib/queue-autoapply.js';
import { assertItemCopyIsCompliant, IngredientClaimError, SeoCopyClaimError } from '../../lib/queue-apply.js';

const pageMeta = (desc, slug = 'faqs', created = '2026-08-01T00:00:00Z') => ({
  slug, trigger: 'page-meta-rewrite', status: 'pending', resource_id: 1, created_at: created,
  proposed_meta: { seo_title: 'Natural Skincare FAQ | Real Skin Care', seo_description: desc },
});
const serp = (desc) => ({
  slug: 'growth-serp-non-toxic-body-lotion-20261129', trigger: 'growth-serp', status: 'pending',
  target_handle: 'non-toxic-body-lotion', resource_type: 'collection', created_at: '2026-11-29T00:00:00Z',
  proposed_meta: { seo_title: 'Non-Toxic Body Lotion', seo_description: desc },
});

test('the live 2026-11-29 description is refused at the write site, typed, not as a health claim', () => {
  const item = serp('Shop body lotion without chemicals at Real Skin Care. Plant-based, paraben-free formulas with shea butter and aloe for gentle, effective daily hydration.');
  assert.throws(() => assertItemCopyIsCompliant(item), (e) => e instanceof IngredientClaimError && !(e instanceof SeoCopyClaimError)
    && e.ingredientRefusal === true && /shea butter/.test(e.message));
  assert.equal(item.status, 'pending');
});

test('grounded copy passes', () => {
  assert.doesNotThrow(() => assertItemCopyIsCompliant(serp('Coconut oil and jojoba body lotion, paraben-free and made in small batches.')));
  assert.equal(ingredientViolationsForItem(pageMeta('Answers on ingredients, scents and shipping.')), null);
});

test('decide() skips with a clear reason and never dismisses', () => {
  const d = decide(pageMeta('Our lotions with shea butter and aloe vera.'));
  assert.equal(d.action, 'skip');
  assert.equal(d.gate, 'ingredient-grounding');
  assert.match(d.reason, /ingredient gate/);
  assert.match(d.reason, /shea butter/);
});

test('an ingredient-gated item never consumes a slot under the cap', () => {
  const items = [pageMeta('Lotion with shea butter.'), ...Array.from({ length: MAX_APPLIES_PER_RUN }, (_, n) => pageMeta('Answers on scents and shipping.', `clean-${n}`, `2026-08-0${n + 2}T00:00:00Z`))];
  const plan = planRun(items, {}, { cap: MAX_APPLIES_PER_RUN });
  assert.equal(plan.apply.length, MAX_APPLIES_PER_RUN);
  assert.ok(plan.apply.every((p) => p.item.slug.startsWith('clean-')));
  assert.equal(plan.dismiss.length, 0);
  assert.equal(plan.skip.filter((s) => s.gate === 'ingredient-grounding').length, 1);
});

test('a collection-gap body: category talk passes, a claim about our products is gated (not dismissed)', () => {
  const gap = (body) => ({
    slug: 'no-sls-toothpaste', trigger: 'collection-gap', status: 'pending',
    signal_source: { keyword: 'no sls toothpaste' },
    proposed_collection: { handle: 'no-sls-toothpaste', title: 'No SLS Toothpaste', body_html: body },
  });
  const counts = new Map([['no-sls-toothpaste', 3]]);
  assert.equal(ingredientViolationsForItem(gap('<p>Next, consider fluoride. Boka popularized nano-hydroxyapatite.</p>')), null);
  const d = decide(gap('<p>Our SLS free toothpaste relies on nano-hydroxyapatite.</p>'), { productCounts: counts });
  assert.equal(d.action, 'skip');
  assert.equal(d.gate, 'ingredient-grounding');
});

test('blog refresh items are out of scope (editorial)', () => {
  assert.equal(ingredientViolationsForItem({ trigger: 'quick-win', proposed_meta: { seo_description: 'shea butter' } }), null);
});
