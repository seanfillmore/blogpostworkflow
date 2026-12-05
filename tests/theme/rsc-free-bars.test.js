import { strict as assert } from 'node:assert';
import test from 'node:test';
import { readFileSync } from 'node:fs';
// Classic script, evaluated with a CommonJS `module` in scope (same as presell-buy.test.js).
const mod = { exports: {} };
new Function('module', readFileSync(new URL('../../theme/assets/rsc-free-bars.js', import.meta.url), 'utf8'))(mod);
const { plan, isMutation, requestedSections, BAR_VARIANT, END_MS, PROP } = mod.exports;

const NOW = Date.parse('2026-12-10T18:00:00Z');
const lotion = { key: 'L:1', variant_id: 44179428475050, quantity: 1, properties: {} };
const bar = (q, gift) => ({ key: gift ? 'B:gift' : 'B:own', variant_id: BAR_VARIANT, quantity: q, properties: gift ? { [PROP]: 'Free gift' } : {} });
const cart = (items, token = 't1') => ({ token, items });

test('adds 3 bars when the cart has another product and no bars', () => {
  const p = plan(cart([lotion]), null, NOW);
  assert.deepEqual([p.action, p.quantity], ['add', 3]);
  assert.deepEqual(p.memo, { token: 't1', added: true });
});

test('tops up to 3 when the shopper already has some bars', () => {
  assert.equal(plan(cart([lotion, bar(1)]), null, NOW).quantity, 2);
  assert.equal(plan(cart([lotion, bar(3)]), null, NOW).action, 'none');
});

test('does not re-add after the shopper removed them from the same cart', () => {
  assert.equal(plan(cart([lotion]), { token: 't1', added: true }, NOW).action, 'none');
  assert.equal(plan(cart([lotion], 't2'), { token: 't1', added: true }, NOW).action, 'add');
});

test('a cart of only bars gets nothing added, and added bars come back out', () => {
  assert.equal(plan(cart([]), null, NOW).action, 'none');
  assert.equal(plan(cart([bar(2)]), null, NOW).action, 'none');
  const p = plan(cart([bar(3, true)]), { token: 't1', added: true }, NOW);
  assert.deepEqual([p.action, p.keys], ['remove', ['B:gift']]);
  assert.equal(p.memo.added, false, 'adding a product again re-adds the bars');
});

test('after Jan 5 nothing is added and added bars are removed (they would cost full price)', () => {
  assert.equal(END_MS, Date.parse('2027-01-06T07:59:59Z'));
  assert.equal(plan(cart([lotion]), null, END_MS + 1000).action, 'none');
  assert.equal(plan(cart([lotion, bar(3, true)]), null, END_MS + 1000).action, 'remove');
  assert.equal(plan(cart([lotion]), null, END_MS).action, 'add');
});

test('only POSTs to cart mutation endpoints are intercepted', () => {
  assert.ok(isMutation('/cart/add.js', { method: 'POST' }));
  assert.ok(isMutation('/cart/add', { method: 'post' }));
  assert.ok(isMutation('/en-us/cart/change.js', { method: 'POST' }));
  assert.ok(isMutation('https://www.realskincare.com/cart/update.js?x=1', { method: 'POST' }));
  assert.ok(!isMutation('/cart.js', { method: 'GET' }));
  assert.ok(!isMutation('/cart/add.js', {}));
  assert.ok(!isMutation('/api/rum', { method: 'POST' }));
});

test('reads the sections a request asked for, from JSON or FormData', () => {
  assert.deepEqual(requestedSections({ body: JSON.stringify({ id: 1, sections: ['mini-cart', 'cart-icon-bubble'], sections_url: '/products/x' }) }),
    { sections: ['mini-cart', 'cart-icon-bubble'], sections_url: '/products/x' });
  const fd = new FormData(); fd.append('sections', 'mini-cart,cart-icon-bubble');
  assert.deepEqual(requestedSections({ body: fd }).sections, ['mini-cart', 'cart-icon-bubble']);
  assert.equal(requestedSections({ body: JSON.stringify({ items: [] }) }), null);
  assert.equal(requestedSections({}), null);
});
