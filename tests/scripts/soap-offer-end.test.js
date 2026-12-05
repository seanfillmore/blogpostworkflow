import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan, END_AT, LAST_DAY } from '../../scripts/soap-offer-end.mjs';
import { serialize } from '../../scripts/soap-announcement-switch.mjs';
import { promoSettings } from '../../scripts/build-homepage.mjs';
import { readFileSync } from 'node:fs';

const live = () => serialize('/* auto-generated */\n', {
  sections: { 'announcement-bar': { type: 'announcement-bar', blocks: {
    'unscented-bars-60': { type: 'announcement', settings: { text: '3 free Pure Unscented soap bars with any order', link: 'shopify://collections/all-products' } },
    other: { type: 'announcement', settings: { text: 'Free Shipping on Orders Over $45' } },
  } } },
});

test('ends at the same instant as the discount, Jan 5 23:59:59 PST', () => {
  assert.equal(END_AT, Date.parse('2027-01-06T07:59:59Z'));
  assert.equal(plan(live(), END_AT).action, 'refuse-early');
  assert.equal(plan(live(), LAST_DAY + 1).action, 'expired');
});

test('disables only the soap block, keeps escaping, and is idempotent', () => {
  const p = plan(live(), END_AT + 1000);
  assert.equal(p.action, 'hide');
  assert.match(p.out, /shopify:\\\/\\\/collections/);
  const obj = JSON.parse(p.out.replace(/^\/\*[\s\S]*?\*\/\s*/, ''));
  assert.equal(obj.sections['announcement-bar'].blocks['unscented-bars-60'].disabled, true);
  assert.equal(obj.sections['announcement-bar'].blocks.other.disabled, undefined);
  assert.equal(plan(p.out, END_AT + 2000).action, 'already-done');
});

test('the homepage soap slide carries the same end date', () => {
  const cfg = JSON.parse(readFileSync(new URL('../../config/homepage.json', import.meta.url), 'utf8'));
  assert.equal(promoSettings(cfg.hero.promo).promo_end, String(END_AT / 1000));
  assert.equal(promoSettings({ enabled: true }).promo_end, '');
  const liquid = readFileSync(new URL('../../theme/sections/home-hero-split.liquid', import.meta.url), 'utf8');
  assert.match(liquid, /"id": "promo_end"/);
  assert.match(liquid, /promo_now_s > promo_end_s/);
});
