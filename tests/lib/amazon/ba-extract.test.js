import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { culinaIntent, extractBrandSlices, readReportWindow } from '../../../lib/amazon/ba-extract.js';
import { normalize } from '../../../lib/keyword-index/normalize.js';

const row = (searchTerm, sfr, asin, rank, name = `${asin} product`) => ({
  departmentName: 'Amazon.com', searchTerm, searchFrequencyRank: sfr, clickedAsin: asin, clickedItemName: name,
  clickShareRank: rank, clickShare: 0.3 / rank, conversionShare: 0.2 / rank,
});
const DUMP = {
  reportSpecification: { reportType: 'GET_BRAND_ANALYTICS_SEARCH_TERMS_REPORT', dataStartTime: '2026-12-13', dataEndTime: '2026-12-19' },
  dataByDepartmentAndSearchTerm: [
    row('needoh', 1, 'B0TOY1', 1), row('needoh', 1, 'B0TOY2', 2), row('needoh', 1, 'B0TOY3', 3),
    row('cast iron cleaner', 900, 'B0COMP1', 2), row('cast iron cleaner', 900, 'B0CULINA', 3), row('cast iron cleaner', 900, 'B0COMP2', 1),
    row('Natural Deodorant', 50, 'B0NATIVE', 1), row('Natural Deodorant', 50, 'B0DOVE', 2), row('Natural Deodorant', 50, 'B0LUME', 3),
    row('cast iron skillets', 40, 'B0LODGE', 1), row('cast iron skillets', 40, 'B0LODGE2', 2), row('cast iron skillets', 40, 'B0LODGE3', 3),
    row('coconut lotion', 7000, 'B0RSC', 3), row('coconut lotion', 7000, 'B0OTHER', 1),
  ],
};
function dumpFile(gz = true) {
  const p = join(mkdtempSync(join(tmpdir(), 'bax-')), `2026-12-28-brand-analytics-production.json${gz ? '.gz' : ''}`);
  const body = JSON.stringify(DUMP, null, 2);
  writeFileSync(p, gz ? gzipSync(body) : body);
  return p;
}
const BRANDS = () => [
  { name: 'rsc', asins: new Set(['B0RSC']), tag: (_t, key) => (key === 'natural deodorant' ? 'tracked' : null) },
  { name: 'culina', asins: new Set(['B0CULINA']), tag: (t) => culinaIntent(t) },
];

test('culinaIntent: care words make a care term; the bare category is cookware; boards are their own line', () => {
  assert.equal(culinaIntent('cast iron cleaner'), 'care');
  assert.equal(culinaIntent('blackstone griddle seasoning'), 'care');
  assert.equal(culinaIntent('chainmail scrubber'), 'care');
  assert.equal(culinaIntent('chain mail scrubber cast iron'), 'care');
  assert.equal(culinaIntent('chainmail'), null, 'bare chainmail is armor');
  assert.equal(culinaIntent('chainmail coif'), null);
  assert.equal(culinaIntent('lodge cast iron cleaning kit'), 'care');
  assert.equal(culinaIntent('cast iron skillets'), 'cookware');
  assert.equal(culinaIntent('pre-seasoned cast iron skillet'), 'cookware', '"pre-seasoned" describes the pan');
  assert.equal(culinaIntent('cutting board oil'), 'board');
  assert.equal(culinaIntent('natural deodorant'), null);
  assert.equal(culinaIntent(''), null);
});

test('extractBrandSlices splits one pass by brand: own, tracked and market terms, nothing else', async () => {
  const { slices, totalRows, totalTerms } = await extractBrandSlices({ filePath: dumpFile(), brands: BRANDS() });
  assert.equal(totalRows, 14);
  assert.equal(totalTerms, 5);

  assert.deepEqual(slices.rsc.map((t) => [t.term, t.tag, t.own]), [
    ['Natural Deodorant', 'tracked', false],
    ['coconut lotion', 'own', true],
  ]);
  assert.deepEqual(slices.culina.map((t) => [t.term, t.tag, t.own]), [
    ['cast iron skillets', 'cookware', false],
    ['cast iron cleaner', 'care', true],
  ], 'sorted by search frequency rank, most searched first');

  const cleaner = slices.culina[1];
  assert.equal(cleaner.sfr, 900);
  assert.deepEqual(cleaner.products.map((p) => [p.asin, p.rank, p.own]), [['B0COMP2', 1, false], ['B0COMP1', 2, false], ['B0CULINA', 3, true]]);
  assert.equal(cleaner.products[0].name, 'B0COMP2 product');
});

test('extractBrandSlices reads a plain dump too, and passes the normalized term to tag()', async () => {
  const seen = [];
  await extractBrandSlices({ filePath: dumpFile(false), brands: [{ name: 'x', asins: new Set(), tag: (t, key) => { seen.push([t, key]); return null; } }] });
  assert.deepEqual(seen.find(([t]) => t === 'Natural Deodorant'), ['Natural Deodorant', normalize('Natural Deodorant')]);
});

test('extractBrandSlices rejects on a truncated dump instead of returning a partial slice', async () => {
  const p = join(mkdtempSync(join(tmpdir(), 'bax-')), 'cut-brand-analytics-production.json.gz');
  const whole = gzipSync(JSON.stringify(DUMP, null, 2));
  writeFileSync(p, whole.subarray(0, Math.floor(whole.length / 2)));
  await assert.rejects(extractBrandSlices({ filePath: p, brands: BRANDS() }));
});

test('readReportWindow reads the week from the header of a gzipped or plain dump', async () => {
  assert.deepEqual(await readReportWindow(dumpFile()), { start: '2026-12-13', end: '2026-12-19' });
  assert.deepEqual(await readReportWindow(dumpFile(false)), { start: '2026-12-13', end: '2026-12-19' });
});
