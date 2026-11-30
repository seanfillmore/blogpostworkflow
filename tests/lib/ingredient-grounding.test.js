import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ungroundedIngredients, ingredientProblems, ingredientGroundingCheck, familyFor, familyFromText,
  groundingFor, loadIngredientConfig, buildIngredientConfig, IngredientGroundingError, ingredientGroundingRule,
} from '../../lib/ingredient-grounding.js';
import * as growth from '../../lib/growth-actions.js';

const cfg = loadIngredientConfig();

test('the 2026-11-29 collection body is caught: shea butter and aloe vera on a lotion collection', () => {
  const body = '<p>Our lotions blend organic coconut oil with <strong>shea butter</strong> and aloe vera.</p>';
  assert.deepEqual(
    ingredientProblems({ body }, { handle: 'non-toxic-body-lotion', title: 'Non-Toxic Body Lotion', config: cfg }),
    [{ field: 'body', term: 'shea butter' }, { field: 'body', term: 'aloe vera' }],
  );
});

test('grounded ingredients pass; absence statements pass', () => {
  assert.deepEqual(ingredientProblems({ body: 'Coconut oil and jojoba lotion, free of parabens and shea.' }, { handle: 'coconut-lotion', config: cfg }), []);
  assert.deepEqual(ingredientProblems({ body: 'Fluoride-free toothpaste with baking soda and peppermint.' }, { handle: 'coconut-oil-toothpaste', config: cfg }), []);
});

test('grounding is per family: lavender grounds a lotion, peppermint does not', () => {
  assert.deepEqual(ingredientProblems({ t: 'Calming lavender lotion' }, { handle: 'coconut-lotion', config: cfg }), []);
  assert.deepEqual(ingredientProblems({ t: 'Peppermint lotion' }, { handle: 'coconut-lotion', config: cfg }), [{ field: 't', term: 'peppermint' }]);
});

test('free_from never grounds: glycerin is in toothpaste free_from', () => {
  assert.deepEqual(ingredientProblems({ t: 'Toothpaste with glycerin' }, { handle: 'coconut-oil-toothpaste', config: cfg }), [{ field: 't', term: 'glycerin' }]);
});

test('family detection: exact handle, then whole-word title/handle, none or 2+ = all families', () => {
  assert.equal(familyFor({ handle: 'coconut-moisturizer', title: 'anything' }, cfg), 'cream');
  assert.equal(familyFor({ handle: 'non-toxic-body-lotion' }, cfg), 'lotion');
  assert.equal(familyFor({ handle: 'gift-ideas', title: 'Gift Ideas' }, cfg), null);
  assert.equal(familyFor({ handle: 'x', title: 'Deodorant & Lotion Set' }, cfg), null);
  assert.equal(familyFromText('floral slip'), null);
  // All-family grounding: peppermint (toothpaste) passes on an unknown page, shea never does.
  assert.equal(groundingFor({ handle: 'gift-ideas' }, cfg).family, null);
  assert.deepEqual(ingredientProblems({ t: 'peppermint and shea' }, { handle: 'gift-ideas', config: cfg }), [{ field: 't', term: 'shea' }]);
});

test('accepts a raw ingredients.json object as config', () => {
  const raw = { lotion: { shopify_handle: 'l', base_ingredients: ['coconut oil'], variations: [] } };
  assert.deepEqual(ingredientProblems({ t: 'coconut oil and aloe' }, { handle: 'l', config: raw }), [{ field: 't', term: 'aloe' }]);
  assert.equal(buildIngredientConfig(raw).byFamily.lotion.names[0], 'coconut oil');
});

test('gate-loop check reports blocking hits and a retry constraint naming the terms and the real list', () => {
  const c = ingredientGroundingCheck({ handle: 'coconut-lotion', config: cfg });
  const hits = c.check({ body: 'with shea butter', title: 'Coconut Lotion' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].category, 'ungrounded-ingredient');
  assert.match(c.constraint(hits), /"shea butter"/);
  assert.match(c.constraint(hits), /jojoba/);
  assert.match(ingredientGroundingRule({ handle: 'coconut-lotion', config: cfg }), /jojoba/);
});

test('IngredientGroundingError carries the problems', () => {
  const e = new IngredientGroundingError([{ field: 'body', term: 'aloe' }]);
  assert.equal(e.name, 'IngredientGroundingError');
  assert.match(e.message, /aloe/);
});

test('growth-actions re-exports the same functions (no second copy)', () => {
  assert.equal(growth.ungroundedIngredients, ungroundedIngredients);
  assert.equal(growth.loadIngredientConfig, loadIngredientConfig);
});

test('implied constituents: saponified soap grounds glycerin, red palm oil grounds vitamin E (measured live 2026-11-29)', () => {
  assert.deepEqual(ingredientProblems({ body: 'the glycerin made in saponification stays in the formula' }, { handle: 'foaming-hand-soap', title: 'Foaming Hand Soap', config: cfg }), []);
  assert.deepEqual(ingredientProblems({ body: 'red palm oil contributes naturally occurring vitamin E' }, { handle: 'coconut-oil-lip-balm', config: cfg }), []);
  // ...but not where the product carries neither: toothpaste lists glycerin as free_from.
  assert.deepEqual(ingredientProblems({ body: 'with glycerin and vitamin E' }, { handle: 'coconut-oil-toothpaste', config: cfg }), [{ field: 'body', term: 'vitamin e' }, { field: 'body', term: 'glycerin' }]);
  // Implied constituents never enter the names a prompt offers.
  assert.ok(!groundingFor({ handle: 'coconut-soap' }, cfg).names.some((n) => /glycerin/i.test(n)));
});

test('bundles ground on the union of their components (config/bundles.json); a multi-pack is its product', () => {
  assert.deepEqual(ingredientProblems({ body: 'organic jojoba and beeswax and baking soda' }, { handle: 'gift-box', title: 'Gift Box', config: cfg }), []);
  assert.deepEqual(ingredientProblems({ body: 'coconut oil, olive oil and essential oils' }, { handle: 'coconut-bar-soap-4-pack', title: 'Bar Soap 4-Pack', config: cfg }), [{ field: 'body', term: 'olive oil' }]);
  assert.equal(groundingFor({ handle: 'coconut-lotion-2-pack' }, cfg).family, 'lotion');
});

test('scoped (long body) fields: only sentences about OUR products count; category talk passes', () => {
  const ctx = { handle: 'fluoride-free-toothpaste', title: 'Fluoride Free Toothpaste', config: cfg, scoped: ['body'] };
  const body = '<p>Next, consider fluoride.</p><p>Boka popularized nano-hydroxyapatite.</p><p>Some people prefer fluoride-free formulas; others want fluoride but without SLS.</p>';
  assert.deepEqual(ingredientProblems({ body }, ctx), []);
  // The same words in a sentence about our product are a claim.
  assert.deepEqual(ingredientProblems({ body: '<p>Our SLS free toothpaste relies on nano-hydroxyapatite.</p>' }, ctx), [{ field: 'body', term: 'hydroxyapatite' }]);
  assert.deepEqual(ingredientProblems({ body: '<li>Every lotion here is made with shea butter</li>' }, { handle: 'best-clean-lotion', config: cfg, scoped: ['body'] }), [{ field: 'body', term: 'shea butter' }]);
  // ...but an unscoped SERP field is always strict.
  assert.deepEqual(ingredientProblems({ meta: 'Plant-based formulas with shea butter and aloe' }, { handle: 'non-toxic-body-lotion', config: cfg, scoped: ['body'] }), [{ field: 'meta', term: 'shea butter' }, { field: 'meta', term: 'aloe' }]);
});

test('lotion collection BODIES ground on lotion + cream; SERP copy stays lotion-only', () => {
  const ctx = { handle: 'natural-body-lotion', title: 'Natural Body Lotion', config: cfg, scoped: ['body'] };
  assert.deepEqual(ingredientProblems({ body: 'Our cream adds organic beeswax and palm stearic.' }, ctx), []);
  assert.deepEqual(ingredientProblems({ meta: 'A beeswax body lotion' }, ctx), [{ field: 'meta', term: 'beeswax' }]);
});

test('a document reference is not an ingredient claim', () => {
  assert.deepEqual(ingredientProblems({ body: 'Our vanilla lotion roundup covers the best picks.' }, { handle: 'vegan-body-lotion', config: cfg, scoped: ['body'] }), []);
});

test('a hyphenated negation is an absence statement: "No-Glycerin", "no-glycerin toothpaste", "glycerin-free"', () => {
  const ctx = { handle: 'coconut-oil-toothpaste', config: cfg };
  for (const t of ['No-Glycerin Toothpaste', 'no-glycerin toothpaste', 'glycerin-free toothpaste']) {
    assert.deepEqual(ingredientProblems({ title: t }, ctx), [], t);
  }
  assert.deepEqual(ingredientProblems({ title: 'Toothpaste with glycerin' }, ctx), [{ field: 'title', term: 'glycerin' }]);
});

test('scoped bodies: an owned heading carries to the list items under it, until the next heading', () => {
  const ctx = { handle: 'non-toxic-body-lotion', title: 'Non-Toxic Body Lotion', config: cfg, scoped: ['body'] };
  assert.deepEqual(ingredientProblems({ body: '<h2>Why our lotion</h2><ul><li>Shea butter for softness</li></ul>' }, ctx), [{ field: 'body', term: 'shea butter' }]);
  // The next, unowned heading ends that scope.
  assert.deepEqual(ingredientProblems({ body: '<h2>Why our lotion</h2><ul><li>Jojoba</li></ul><h2>What to look for</h2><ul><li>Shea butter is common</li></ul>' }, ctx), []);
  // A heading without a product noun ("Why choose us") does not carry.
  assert.deepEqual(ingredientProblems({ body: '<h2>Why choose us</h2><p>Shea butter is common in lotions.</p>' }, ctx), []);
});

test('scoped bodies: a sentence with an implicit product subject is owned', () => {
  const ctx = { handle: 'non-toxic-body-lotion', config: cfg, scoped: ['body'] };
  assert.deepEqual(ingredientProblems({ body: '<p>Made with shea butter and aloe.</p>' }, ctx), [{ field: 'body', term: 'shea butter' }, { field: 'body', term: 'aloe' }]);
  for (const lead of ['Contains', 'Formulated with', 'Infused with', 'Featuring']) {
    assert.deepEqual(ingredientProblems({ body: `<p>${lead} aloe vera.</p>` }, ctx), [{ field: 'body', term: 'aloe vera' }], lead);
  }
});
