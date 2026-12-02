import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluateAdSetKill, isChangeDay } from '../../lib/ad-test-rules.js';

// Kill switch for a $28 target CPA (range $28-56): 10 x $28 = $280.
const ks = { minDays: 7, minSpend: 280, maxCostPerPurchase: 56 };
const now = Date.parse('2026-12-15T12:10:00Z');
const daysAgo = (d) => new Date(now - d * 86_400_000).toISOString();

test('under 7 days is never killed, whatever it spent', () => {
  assert.equal(evaluateAdSetKill({ spend: 900, purchases: 0, startTime: daysAgo(6.5) }, ks, now), null);
});

test('under the kill switch spend is never killed', () => {
  assert.equal(evaluateAdSetKill({ spend: 279, purchases: 0, startTime: daysAgo(14) }, ks, now), null);
});

test('inside the target range keeps running however much it spent', () => {
  assert.equal(evaluateAdSetKill({ spend: 560, purchases: 10, startTime: daysAgo(14) }, ks, now), null);
});

test('all three: 7 days, past the kill switch, outside the range', () => {
  assert.match(evaluateAdSetKill({ spend: 300, purchases: 0, startTime: daysAgo(8) }, ks, now), /no purchase/);
  assert.match(evaluateAdSetKill({ spend: 300, purchases: 5, startTime: daysAgo(8) }, ks, now), /\$60\.00 per purchase/);
});

test('an unreadable start time is never killed', () => {
  assert.equal(evaluateAdSetKill({ spend: 900, purchases: 0, startTime: undefined }, ks, now), null);
});

test('changes happen on the one weekly day only', () => {
  assert.equal(isChangeDay(Date.parse('2026-12-07T12:10:00Z'), 1), true);
  assert.equal(isChangeDay(Date.parse('2026-12-08T12:10:00Z'), 1), false);
});

test('the live product test carries the method rule and no per-ad auto-pause', () => {
  const cfg = JSON.parse(readFileSync(new URL('../../config/ad-tests.json', import.meta.url), 'utf8'));
  const t = cfg.tests.find((x) => x.killSwitch);
  assert.ok(t, 'a test with a killSwitch block');
  assert.equal(t.killSwitch.minSpend, 10 * t.targetCpa);
  assert.equal(t.killSwitch.minDays, 7);
  assert.notEqual(t.kill?.autoPause, true);
});
