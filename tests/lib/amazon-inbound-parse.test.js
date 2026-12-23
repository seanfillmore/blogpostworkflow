import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseShipmentEmail, linesSignature } from '../../lib/amazon-inbound-parse.js';

const { skus } = JSON.parse(readFileSync(new URL('../../config/amazon-inbound.json', import.meta.url), 'utf8'));
const parse = (t) => parseShipmentEmail(t, skus);

test("Travis's real message parses", () => {
  const r = parse('4-pack (9 cases - 108 units)\n3-pack (9 cases - 108 units)\n2-pack (5 cases - 100 unis)\n6-pack (10 cases - 120 units)');
  assert.equal(r.kind, 'shipment');
  assert.equal(r.lines.length, 4);
  const six = r.lines.find((l) => l.key === '6-pack');
  assert.equal(six.cases, 10);
  assert.equal(six.units, 120);
});

test('chatter is none', () => {
  assert.equal(parse('thanks, see you friday').kind, 'none');
});

test('unknown pack is invalid', () => {
  const r = parse('9-pack (2 cases - 24 units)');
  assert.equal(r.kind, 'invalid');
  assert.match(r.problems[0].reason, /unknown pack "9-pack"/);
  assert.equal(r.problems[0].raw, '9-pack (2 cases - 24 units)');
});

test('unit mismatch is invalid', () => {
  const r = parse('3-pack (9 cases - 100 units)');
  assert.equal(r.kind, 'invalid');
  assert.match(r.problems[0].reason, /mismatch.*9 cases x 12 = 108/);
});

test('CRLF, en dash, spaces and "3 pack" parse', () => {
  const r = parse('3 pack (9 cases – 108 units)\r\n  2-PACK  ( 5 Cases — 100 units )  \r\n');
  assert.equal(r.kind, 'shipment');
  assert.equal(r.lines.length, 2);
});

test('x separator and no separator parse', () => {
  assert.equal(parse('3-pack (9 cases x 108 units)').kind, 'shipment');
  assert.equal(parse('3-pack (9 cases 108 units)').kind, 'shipment');
});

test('one bad line makes the whole message invalid and books nothing', () => {
  const r = parse('4-pack (9 cases - 108 units)\n2-pack (five cases)');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.lines.length, 0);
  assert.equal(r.problems.length, 1);
  assert.equal(r.problems[0].raw, '2-pack (five cases)');
});

test('a quoted earlier list never books', () => {
  const r = parse('Thanks!\n\nOn Tue, Travis wrote:\n> 4-pack (9 cases - 108 units)');
  assert.equal(r.kind, 'none');
});

test('linesSignature is order-independent', () => {
  const a = parse('4-pack (9 cases - 108 units)\n6-pack (10 cases - 120 units)').lines;
  assert.equal(linesSignature(a), linesSignature([...a].reverse()));
  assert.match(linesSignature(a), /soap_oil_stick_salt2:9/);
});

test('a repeated pack with different quantities is invalid', () => {
  const r = parse('3-pack (9 cases - 108 units)\n3-pack (1 case - 12 units)');
  assert.equal(r.kind, 'invalid');
  assert.equal(r.lines.length, 0);
  assert.match(r.problems[0].reason, /duplicate pack "3-pack"/);
});

test('two identical pack lines are invalid', () => {
  const r = parse('3-pack (9 cases - 108 units)\n3 pack (9 cases - 108 units)');
  assert.equal(r.kind, 'invalid');
  assert.match(r.problems[0].reason, /duplicate pack "3-pack"/);
});

// Loose formats (2026-12-21: "3 pack (26 cases - 312)" from culinaoffice@ was refused for
// the missing word "units"; Sean: loosen the format). The safety checks stay: a known pack,
// a case count, units that agree with cases x units_per_case when given, no duplicates.
const one = (t) => {
  const r = parse(t);
  assert.equal(r.kind, 'shipment', `${t} -> ${JSON.stringify(r.problems)}`);
  assert.equal(r.lines.length, 1);
  return r.lines[0];
};

test('the 2026-12-21 email parses: units word missing', () => {
  const l = one('3 pack (26 cases - 312)');
  assert.deepEqual([l.key, l.cases, l.units], ['3-pack', 26, 312]);
});

test('units left out entirely are computed from cases', () => {
  const l = one('3-pack (26 cases)');
  assert.deepEqual([l.key, l.cases, l.units, l.unitsStated], ['3-pack', 26, 312, false]);
  assert.equal(one('3-pack (26 cases - 312 units)').unitsStated, true);
});

test('no parentheses, other separators and orders parse', () => {
  for (const t of [
    '3-pack - 26 cases - 312 units',
    '3 pack: 26 cases, 312 units',
    '3 pack 26 cases 312',
    '3pk 26 cases',
    '3 pk x 26 cs',
    '26 cases of 3-pack',
    '26 cases 3 pack (312 units)',
    '3-Packs (26 Cases / 312 Units)',
    'Three pack - 26 cases',
    '- 3-pack (26 cases - 312 units)',
    '• 3 pack 26 cases',
    '1. 3-pack 26 cases',
    '3-pack: cases 26, units 312',
    '3-pack (26 cartons - 312 units)',
    '3-pack (26 case = 312 units)',
  ]) {
    const l = one(t);
    assert.deepEqual([l.key, l.cases, l.units], ['3-pack', 26, 312], t);
  }
});

test('thousands separators parse', () => {
  const l = one('2-pack (60 cases - 1,200 units)');
  assert.deepEqual([l.cases, l.units], [60, 1200]);
});

test('aliases still resolve: 5-piece is the 5-pack', () => {
  assert.equal(one('5 piece (2 cases - 24 units)').key, '5-pack');
});

test('a wrong unit count is still refused, labelled or not', () => {
  assert.equal(parse('3 pack (26 cases - 300)').kind, 'invalid');
  assert.match(parse('3 pack 26 cases 300 units').problems[0].reason, /mismatch.*26 cases x 12 = 312/);
});

test('a pack line with no case count asks for a resend instead of being ignored', () => {
  const r = parse('3 pack - 26');
  assert.equal(r.kind, 'invalid');
  assert.match(r.problems[0].reason, /case count/);
});

test('two packs on one line are refused', () => {
  const r = parse('3 pack and 4 pack (26 cases)');
  assert.equal(r.kind, 'invalid');
  assert.match(r.problems[0].reason, /more than one pack/);
});

test('a case line naming no pack is refused', () => {
  const r = parse('26 cases - 312 units');
  assert.equal(r.kind, 'invalid');
  assert.match(r.problems[0].reason, /no pack/);
});

test('unlabelled extra numbers that are not the unit count are refused', () => {
  const r = parse('3-pack 26 cases ship 12/23');
  assert.equal(r.kind, 'invalid');
  assert.match(r.problems[0].reason, /which number/);
});

test('a thank-you mentioning a pack with no numbers is still none', () => {
  assert.equal(parse('Thanks, got the 3 pack labels').kind, 'none');
});

test('chatter about cases with no numbers or pack is none', () => {
  assert.equal(parse('The cases will be ready Friday').kind, 'none');
});

test('single items and the 8-pack parse by name (culinaoffice@, 2026-12-22)', () => {
  const cfg = JSON.parse(readFileSync(new URL('../../config/amazon-inbound.json', import.meta.url), 'utf8'));
  const r = parseShipmentEmail('6-pack (8 cases - 96 units)\n oil- (5 cases - 205 units)\nsoap 2 cases\nsalt (1 case - 38 units)\nsticks 3 cs\n8 pack (2 cases - 24 units)', cfg.skus);
  assert.equal(r.kind, 'shipment');
  assert.deepEqual(r.lines.map((l) => [l.key, l.cases, l.units]),
    [['6-pack', 8, 96], ['oil', 5, 205], ['soap', 2, 82], ['salt', 1, 38], ['stick', 3, 99], ['8-pack', 2, 24]]);
  assert.equal(parseShipmentEmail('oil (5 cases - 200 units)', cfg.skus).kind, 'invalid');
  assert.equal(parseShipmentEmail('soap and oil 3 cases', cfg.skus).kind, 'invalid');
});
