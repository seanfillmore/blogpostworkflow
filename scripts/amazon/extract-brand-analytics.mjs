/**
 * Split the newest Brand Analytics dump into one small file per brand.
 *
 *   data/amazon-explore/ba-extract/rsc-latest.json     read by the keyword-index builder
 *   data/amazon-explore/ba-extract/culina-latest.json  fetched by the Culina fleet
 *
 * One streaming pass over ~11 million rows (about 15 minutes on the server), run
 * weekly after explore-brand-analytics.mjs. A dump that was already split is skipped,
 * so a week whose download failed costs nothing. See lib/amazon/ba-extract.js.
 *
 * Usage:
 *   node scripts/amazon/extract-brand-analytics.mjs [--force]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import { culinaIntent, extractBrandSlices, readReportWindow } from '../../lib/amazon/ba-extract.js';
import { findLatestBaDump, findLatestSqpDump, parseSqpDump, BA_EXTRACT_DIR_REL } from '../../lib/keyword-index/dump-readers.js';
import { findLatestListingsDump, listAsinsByBrandFromDump } from '../../lib/keyword-index/rsc-asins.js';
import { normalize } from '../../lib/keyword-index/normalize.js';

const ROOT = process.cwd();
const force = process.argv.includes('--force');
const outDir = join(ROOT, BA_EXTRACT_DIR_REL);
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
function writeJsonAtomic(path, data) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data) + '\n');
  renameSync(tmp, path);
}

const dump = findLatestBaDump(ROOT);
if (!dump) {
  console.log('No Brand Analytics dump under data/amazon-explore/. Nothing to split.');
  process.exit(0);
}
const source = basename(dump);
const BRAND_NAMES = ['rsc', 'culina'];
const latestPath = (b) => join(outDir, `${b}-latest.json`);
if (!force && BRAND_NAMES.every((b) => readJson(latestPath(b))?.source === source)) {
  console.log(`${source} is already split (pass --force to redo).`);
  process.exit(0);
}

// Which ASINs are whose: the listings dump, classified by title (asin-classifier).
const listings = findLatestListingsDump(ROOT);
const asins = listAsinsByBrandFromDump(listings);
if (!asins.rsc.length || !asins.culina.length) {
  // Zero ASINs would silently turn every "own" match off. Unreadable is not absent.
  console.error(`Listings dump ${listings || '(none)'} gave ${asins.rsc.length} RSC and ${asins.culina.length} Culina ASINs; refusing to split without both. Run scripts/amazon/explore-listings.mjs.`);
  process.exit(1);
}

// Terms RSC already follows: its Search Query Performance queries and its keyword index.
const tracked = new Set();
const sqpPath = findLatestSqpDump(ROOT);
if (sqpPath) for (const k of Object.keys(parseSqpDump(readJson(sqpPath)))) tracked.add(normalize(k));
for (const e of Object.values(readJson(join(ROOT, 'data/keyword-index.json'))?.keywords || {})) {
  if (e?.keyword) tracked.add(normalize(e.keyword));
}
tracked.delete('');
console.log(`Splitting ${source}: ${asins.rsc.length} RSC ASINs, ${asins.culina.length} Culina ASINs, ${tracked.size} RSC tracked terms.`);

const week = await readReportWindow(dump);
const t0 = Date.now();
const { slices, totalRows, totalTerms } = await extractBrandSlices({
  filePath: dump,
  brands: [
    { name: 'rsc', asins: new Set(asins.rsc), tag: (_term, key) => (tracked.has(key) ? 'tracked' : null) },
    { name: 'culina', asins: new Set(asins.culina), tag: (term) => culinaIntent(term) },
  ],
});
if (!totalRows) {
  console.error(`${source} parsed to zero rows; keeping the previous split.`);
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });
const generatedAt = new Date().toISOString();
for (const brand of BRAND_NAMES) {
  const terms = slices[brand];
  writeJsonAtomic(latestPath(brand), {
    brand, source, week, generatedAt,
    report: { rows: totalRows, terms: totalTerms },
    counts: { terms: terms.length, own: terms.filter((t) => t.own).length },
    terms,
  });
  console.log(`  ${brand}: ${terms.length} terms (${terms.filter((t) => t.own).length} with our product in the top three) -> ${latestPath(brand)}`);
}
console.log(`Read ${totalRows.toLocaleString()} rows, ${totalTerms.toLocaleString()} terms, week ${week.start}..${week.end}, in ${Math.round((Date.now() - t0) / 1000)}s.`);
