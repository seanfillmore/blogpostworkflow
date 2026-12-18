import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  otherBrandsIn, withoutOtherBrandQueries, otherBrandCheck, OTHER_BRAND_RULE, loadOtherBrands,
} from '../../lib/other-brand-guard.js';

test('the 2026-10-25 FAQ title is caught', () => {
  assert.deepEqual(otherBrandsIn('Reale Actives Shipping Time & Customer FAQs'), ['Reale Actives']);
  assert.deepEqual(otherBrandsIn('How long does Reale take to ship?'), ['Reale Actives']);
});

test('our own name never matches', () => {
  for (const s of ['Real Skin Care', 'real skincare', 'Really gentle soap', 'realskincare.com', 'Real ingredients, real results']) {
    assert.deepEqual(otherBrandsIn(s), [], s);
  }
});

test('whole words only, case-insensitive, curly apostrophes, html stripped', () => {
  assert.deepEqual(otherBrandsIn('<b>SCHMIDT’S</b> alternative'), ["Schmidt's"]);
  assert.deepEqual(otherBrandsIn('piperwaiting'), []);
});

test('queries naming another brand are dropped, others kept (strings or rows)', () => {
  const rows = [
    { keyword: 'how long does reale actives take to ship' },
    { keyword: 'how many days for shipping' },
    { keyword: 'real skincare' },
    'reale actives return policy',
  ];
  assert.deepEqual(withoutOtherBrandQueries(rows), [{ keyword: 'how many days for shipping' }, { keyword: 'real skincare' }]);
});

test('extraCheck reports the field and builds a retry constraint', () => {
  const c = otherBrandCheck();
  const hits = c.check({ title: 'Reale Actives Shipping Time', meta: 'Fast shipping from Real Skin Care' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].field, 'title');
  assert.match(c.constraint(hits), /"Reale Actives"/);
  assert.equal(c.constraint([]), '');
});

test('config is valid and the prompt rule names the Reale case', () => {
  const brands = loadOtherBrands();
  assert.ok(brands.length > 0 && brands.every((b) => b.name && Array.isArray(b.patterns) && b.patterns.length));
  assert.match(OTHER_BRAND_RULE, /Reale Actives/);
});

test('product-optimizer wires the guard into all three query-driven SERP modes', () => {
  const src = readFileSync(new URL('../../agents/product-optimizer/index.js', import.meta.url), 'utf8');
  assert.equal((src.match(/withoutOtherBrandQueries\(topQueries\)/g) || []).length, 3);
  assert.equal((src.match(/\$\{OTHER_BRAND_RULE\}/g) || []).length, 3);
  assert.equal((src.match(/otherBrandCheck\(\)/g) || []).length, 3);
});
