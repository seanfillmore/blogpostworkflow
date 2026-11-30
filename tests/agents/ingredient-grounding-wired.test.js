/**
 * Every writer of COMMERCIAL copy about our products is wired to the
 * ingredient-grounding check (lib/ingredient-grounding.js).
 *
 * A SOURCE SCAN, for the reason tests/agents/seo-copy-writers-gated.test.js
 * gives: importing an agent entry point RUNS it. The check itself is unit-tested
 * in tests/lib/ingredient-grounding.test.js and the queue layer in
 * tests/lib/queue-apply-ingredient-gate.test.js.
 *
 * Why: on 2026-11-29 a live collection body written by an agent said our
 * lotions contain shea butter and aloe vera. No product contains either.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const IMPORT = /from '\.\.\/\.\.\/lib\/ingredient-grounding\.js'/;

/** Each gateGeneratedCopy( call's options object carries ingredientGroundingCheck. */
function gateCallsWithoutCheck(src) {
  const out = [];
  for (const m of src.matchAll(/gateGeneratedCopy\(/g)) {
    if (src.slice(Math.max(0, m.index - 40), m.index).includes('import')) continue;
    const window = src.slice(m.index, m.index + 1600);
    const end = window.search(/\n\s*\);?\s*\n/);
    const call = end > 0 ? window.slice(0, end) : window;
    if (!/ingredientGroundingCheck\(/.test(call)) out.push(src.slice(0, m.index).split('\n').length);
  }
  return out;
}

for (const file of ['agents/collection-content-optimizer/index.js', 'agents/product-optimizer/index.js']) {
  test(`${file} imports the ingredient check and every generation passes it to the gate loop`, () => {
    const src = read(file);
    assert.match(src, IMPORT);
    const calls = (src.match(/await gateGeneratedCopy\(/g) || []).length;
    assert.ok(calls > 0);
    assert.deepEqual(gateCallsWithoutCheck(src), [], 'gateGeneratedCopy call(s) without ingredientGroundingCheck at these lines');
  });

  test(`${file} --publish-approved drain refuses ungrounded stored copy`, () => {
    const src = read(file);
    assert.match(src, /ingredientProblems\(/);
    assert.match(src, /health_gate = \{/);
  });
}

test('product-optimizer covers every product generation path (title, meta, page meta, FAQ, body)', () => {
  const src = read('agents/product-optimizer/index.js');
  assert.equal((src.match(/await gateGeneratedCopy\(/g) || []).length, 5, 'a new generation path must be wired here too');
  assert.ok((src.match(/ingredientGroundingCheck\(/g) || []).length >= 5);
});

test('tech-seo-steward checks meta rewrites for products, collections and pages, not articles', () => {
  const src = read('agents/tech-seo-steward/index.js');
  assert.match(src, IMPORT);
  assert.match(src, /const commercial = res\.resource !== 'articles';/);
  assert.match(src, /commercial \? ingredientGroundingCheck\(/);
  assert.match(src, /extraChecks: \[ingredientCheck\]/);
});

test('growth-actions uses the shared lib, not a second copy', () => {
  const src = read('lib/growth-actions.js');
  assert.match(src, /from '\.\/ingredient-grounding\.js'/);
  assert.ok(!/const INGREDIENT_TERMS = /.test(src));
  assert.ok(!/function isNegated/.test(src));
});

test('queue: write-site refusal and planner skip are both wired', () => {
  assert.match(read('lib/queue-apply.js'), /ingredientViolationsForItem\(item\)[\s\S]{0,80}throw new IngredientClaimError/);
  const plan = read('lib/queue-autoapply.js');
  const gateAt = plan.indexOf("gate: 'ingredient-grounding'");
  const cooldownAt = plan.indexOf('cooldown.has(target)');
  assert.ok(gateAt > 0 && gateAt < cooldownAt, 'the ingredient gate runs before the cooldown/cap checks');
  for (const m of plan.matchAll(/\{\s*action:\s*'(\w+)',\s*gate:\s*'ingredient-grounding'/g)) assert.equal(m[1], 'skip');
});

test('queue-autoapply surfaces a disarmed ingredient gate in the digest', () => {
  const src = read('agents/queue-autoapply/index.js');
  assert.match(src, /const ingredientGateOff = ingredientGateStatus\(\);/);
  assert.match(src, /Ingredient gate is OFF this run/);
});
