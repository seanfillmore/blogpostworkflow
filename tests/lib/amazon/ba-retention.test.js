import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, utimesSync, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isCompleteTail, listDumps, planPrune, requiredFreeBytes, RESERVE_BYTES, DEFAULT_DUMP_BYTES, PLAIN_TO_GZ_RATIO, gzipToFile, isCompleteDumpFile } from '../../../lib/amazon/ba-retention.js';
import { findLatestBaDump } from '../../../lib/keyword-index/dump-readers.js';

const GOOD = '{"dataByDepartmentAndSearchTerm":[{"clickShare" : 0.0400,    "conversionShare" : 0.0000  } ]}';
// The real 2026-11-08 file ended exactly like this: cut off mid-record by a full disk.
const CUT = '{"dataByDepartmentAndSearchTerm":[{"searchFrequencyRank" : 2730671,    "clickedAsin" : "B0H4LKYC37",    "click';

function dir(files) {
  const root = mkdtempSync(join(tmpdir(), 'ba-'));
  const d = join(root, 'data/amazon-explore');
  mkdirSync(d, { recursive: true });
  files.forEach(([name, body], i) => {
    writeFileSync(join(d, name), body);
    const t = new Date(Date.parse('2026-11-01T00:00:00Z') + i * 86400000);
    utimesSync(join(d, name), t, t);
  });
  return { root, d };
}

test('isCompleteTail: a finished dump ends with "]}"; a cut-off one does not', () => {
  assert.equal(isCompleteTail(GOOD.slice(-64)), true);
  assert.equal(isCompleteTail(GOOD.slice(-64) + '\n'), true);
  assert.equal(isCompleteTail(CUT.slice(-64)), false);
  assert.equal(isCompleteTail(''), false);
});

test('planPrune keeps only the newest COMPLETE dump; a truncated newer one and a leftover .partial go', () => {
  const { d } = dir([
    ['2026-10-18-brand-analytics-production.json', GOOD],
    ['2026-11-01-brand-analytics-production.json', GOOD],
    ['2026-11-08-brand-analytics-production.json', CUT],
    ['2026-11-09-brand-analytics-production.json.partial', CUT],
    ['2026-11-01-listings-production.json', '{}'],
  ]);
  const dumps = listDumps(d, 'production');
  assert.equal(dumps.length, 4, 'listings files are not BA dumps');
  assert.deepEqual(planPrune(dumps), {
    keep: ['2026-11-01-brand-analytics-production.json'],
    remove: ['2026-11-09-brand-analytics-production.json.partial', '2026-11-08-brand-analytics-production.json', '2026-10-18-brand-analytics-production.json'],
  });
});

test('planPrune never deletes the last complete dump, and keeps nothing when none is complete', () => {
  const { d } = dir([['2026-11-08-brand-analytics-production.json', CUT]]);
  assert.deepEqual(planPrune(listDumps(d, 'production')), { keep: [], remove: ['2026-11-08-brand-analytics-production.json'] });
});

test('requiredFreeBytes: last complete size plus 15% plus the reserve; a default when there is none', () => {
  assert.equal(requiredFreeBytes([{ complete: false, gz: true, size: 1 }, { complete: true, gz: true, size: 1000 }]), 1150 + RESERVE_BYTES);
  assert.equal(requiredFreeBytes([]), Math.round(DEFAULT_DUMP_BYTES * 1.15) + RESERVE_BYTES);
});

test('findLatestBaDump skips a truncated newer dump and returns the newest complete one', () => {
  const { root } = dir([
    ['2026-11-01-brand-analytics-production.json', GOOD],
    ['2026-11-08-brand-analytics-production.json', CUT],
  ]);
  assert.match(findLatestBaDump(root), /2026-11-01-brand-analytics/);
});

test('findLatestBaDump ignores a .partial file being written', () => {
  const { root } = dir([
    ['2026-11-01-brand-analytics-production.json', GOOD],
    ['2026-11-08-brand-analytics-production.json.partial', GOOD],
  ]);
  assert.match(findLatestBaDump(root), /2026-11-01-brand-analytics-production\.json$/);
});

// ── gzip storage (2026-12-27) ────────────────────────────────────────────────
// The plain dump grew to 4.7 GB; keeping the old one while writing the new one
// needed 7.0 GB free on a 24 GB disk and the download was refused three Sundays
// running. It compresses about 5:1, so it is stored as .json.gz.

test('gzipToFile writes a readable .gz and reports whether the source ended complete', async () => {
  const { d } = dir([]);
  const out = join(d, 'x.json.gz');
  const r = await gzipToFile(Readable.from([Buffer.from(GOOD.slice(0, 20)), Buffer.from(GOOD.slice(20))]), out);
  assert.equal(r.complete, true);
  assert.equal(r.uncompressedBytes, Buffer.byteLength(GOOD));
  assert.equal(gunzipSync(readFileSync(out)).toString(), GOOD);
  assert.equal(isCompleteDumpFile(out), true);

  const cut = await gzipToFile(Readable.from([Buffer.from(CUT)]), join(d, 'y.json.gz'));
  assert.equal(cut.complete, false, 'a source cut off mid-record is not complete, even though the gzip is valid');
});

test('listDumps sees .json.gz dumps and their .partial; a zero-byte or non-gzip .gz is not complete', () => {
  const { d } = dir([
    ['2026-12-06-brand-analytics-production.json', GOOD],
    ['2026-12-27-brand-analytics-production.json.gz', gzipSync(GOOD)],
    ['2026-12-28-brand-analytics-production.json.gz', ''],
    ['2026-12-29-brand-analytics-production.json.gz.partial', gzipSync(GOOD)],
  ]);
  const dumps = listDumps(d, 'production');
  assert.deepEqual(dumps.map((x) => [x.f.slice(0, 10), x.gz, x.complete]), [
    ['2026-12-29', true, false],
    ['2026-12-28', true, false],
    ['2026-12-27', true, true],
    ['2026-12-06', false, true],
  ]);
  assert.deepEqual(planPrune(dumps).keep, ['2026-12-27-brand-analytics-production.json.gz']);
});

test('requiredFreeBytes sizes the new gzip from a plain predecessor at the measured ratio, not its full size', () => {
  const plain = 4_672_399_949; // the real 2026-12-06 dump
  const need = requiredFreeBytes([{ complete: true, gz: false, size: plain }]);
  assert.equal(need, Math.round(plain * PLAIN_TO_GZ_RATIO * 1.15) + RESERVE_BYTES);
  assert.ok(need < 4 * 1024 ** 3, 'must fit in the 6.3 GB that was free when the plain dump was refused');
});

test('findLatestBaDump returns a newer complete .json.gz over an older plain dump', () => {
  const { root } = dir([
    ['2026-12-06-brand-analytics-production.json', GOOD],
    ['2026-12-27-brand-analytics-production.json.gz', gzipSync(GOOD)],
  ]);
  assert.match(findLatestBaDump(root), /2026-12-27-brand-analytics-production\.json\.gz$/);
});
