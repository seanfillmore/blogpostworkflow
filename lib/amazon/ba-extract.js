// lib/amazon/ba-extract.js
//
// Split the weekly Brand Analytics search-terms dump by brand.
//
// The dump is every search term on Amazon US with its three most-clicked products:
// ~11 million rows, ~4.7 GB of JSON (stored gzipped, lib/amazon/ba-retention.js). The
// seller account carries two brands, Real Skin Care and Culina, and almost none of
// those rows concern either. Before 2026-12-28 the keyword-index builder parsed the
// whole file on every build (15 minutes on the server) and kept a term only when an
// RSC product was one of its top three: 0, 0, 0, 1, 0, 0 terms over six builds.
//
// So the dump is read ONCE a week (scripts/amazon/extract-brand-analytics.mjs) and
// each brand gets a small file holding the terms that matter to it:
//   own      one of the brand's products is in the term's top three clicked
//   tracked  the term is one the brand already follows (RSC: its SQP queries and
//            keyword index), so "who wins this term" is known even when we do not
//   market   the term belongs to the brand's category vocabulary (Culina: cast iron,
//            griddle and board care), which is the demand map and the gap list
//
// The RSC file feeds the keyword index. The Culina file is fetched by the Culina
// fleet (its own repo and server); nothing in this repo acts on it.

import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createRequire } from 'node:module';
import { normalize } from '../keyword-index/normalize.js';

const require = createRequire(import.meta.url);
const { chain } = require('stream-chain');
const { parser } = require('stream-json');
const Pick = require('stream-json/filters/pick.js');
const StreamArray = require('stream-json/streamers/stream-array.js');

// ── Culina's category vocabulary ─────────────────────────────────────────────
// Measured on the 2026-12-13..19 report: about 2,700 of 3.7 million terms match.
// Bare "chainmail" is armor and costumes, so it needs a scrubbing word or "cast iron".
const CULINA_MARKET = /cast iron|castiron|griddle|blackstone|carbon steel|chain ?mail (scrub|clean|scraper)|(scrubber|cleaner) chain ?mail|skillet (clean|soap|scrub|oil|season)|seasoning (oil|wax|stick|spray|paste)|dutch oven (clean|season)|flat ?top (clean|season)|cutting board (oil|wax|cream|conditioner)|butcher block (oil|wax|conditioner)/i;
const BOARD = /cutting board|butcher block/i;
// A care word turns a cookware term into one a care product can answer. "pre-seasoned"
// describes the pan, not a wish to season it, so it is removed before the test.
const CARE = /\b(clean\w*|soap|scrub\w*|season\w*|rust\w*|oil|wax|conditioner|conditioning|restor\w*|chain ?mail|care|brush|scraper|polish)\b/i;

/**
 * Culina's reading of a search term, or null when it is not in the category:
 *   care      cast iron / griddle term with a care word (what Culina sells)
 *   board     cutting board and butcher block care (the adjacent line)
 *   cookware  the category without a care word (topic demand, not product demand)
 */
export function culinaIntent(term) {
  const t = String(term || '');
  if (!CULINA_MARKET.test(t)) return null;
  if (BOARD.test(t)) return 'board';
  return CARE.test(t.replace(/pre[- ]?seasoned/gi, ' ')) ? 'care' : 'cookware';
}

/** Report window from the dump's header, e.g. { start: '2026-12-13', end: '2026-12-19' }. */
export async function readReportWindow(filePath) {
  const head = await new Promise((resolve, reject) => {
    const raw = createReadStream(filePath);
    const src = filePath.endsWith('.gz') ? raw.pipe(createGunzip()) : raw;
    let buf = '';
    const done = () => { raw.destroy(); resolve(buf); };
    src.on('data', (c) => { buf += c.toString('utf8'); if (buf.length >= 2048) done(); });
    src.on('end', done);
    src.on('error', reject);
    raw.on('error', reject);
  });
  const pick = (k) => head.match(new RegExp(`"${k}"\\s*:\\s*"(\\d{4}-\\d{2}-\\d{2})`))?.[1] || null;
  return { start: pick('dataStartTime'), end: pick('dataEndTime') };
}

/**
 * One streaming pass over the dump. `brands` is a list of
 *   { name, asins: Set<string>, tag: (term, normalizedTerm) => string|null }
 * and the result is { [name]: [{ term, sfr, tag, own, products }] } where a term is
 * kept for a brand when one of its ASINs is in the top three (`own`) or `tag` returns
 * a label. `products` are the term's top-clicked products, best first.
 * Rejects on a truncated or corrupt dump: never a partial slice.
 */
export async function extractBrandSlices({ filePath, brands }) {
  const out = Object.fromEntries(brands.map((b) => [b.name, []]));
  let term = null;
  let sfr = null;
  let rows = [];
  let totalRows = 0;
  let totalTerms = 0;

  function flush() {
    if (term === null) return;
    totalTerms++;
    const key = normalize(term);
    for (const b of brands) {
      const own = rows.some((r) => b.asins.has(r.asin));
      const tag = b.tag ? b.tag(term, key) : null;
      if (!own && !tag) continue;
      out[b.name].push({
        term, sfr, tag: tag || 'own', own,
        products: rows
          .slice()
          .sort((x, y) => (x.rank ?? 99) - (y.rank ?? 99))
          .map((r) => ({ asin: r.asin, name: r.name, rank: r.rank, clickShare: r.clickShare, conversionShare: r.conversionShare, own: b.asins.has(r.asin) })),
      });
    }
    rows = [];
  }

  await new Promise((resolve, reject) => {
    const gz = filePath.endsWith('.gz');
    const stream = gz ? createReadStream(filePath) : createReadStream(filePath, { encoding: 'utf8' });
    const gunzip = gz ? createGunzip() : null;
    if (gunzip) { gunzip.setEncoding('utf8'); gunzip.on('error', reject); }
    const arrayStream = chain([
      ...(gunzip ? [stream, gunzip] : [stream]),
      parser(),
      Pick.pick({ filter: 'dataByDepartmentAndSearchTerm' }),
      StreamArray.streamArray(),
    ]);
    arrayStream.on('data', ({ value: row }) => {
      totalRows++;
      const t = row?.searchTerm ?? null;
      if (term !== null && t !== term) flush();
      term = t;
      sfr = row?.searchFrequencyRank ?? null;
      if (row?.clickedAsin) {
        rows.push({ asin: row.clickedAsin, name: row.clickedItemName ?? null, rank: row.clickShareRank ?? null, clickShare: row.clickShare ?? null, conversionShare: row.conversionShare ?? null });
      }
    });
    arrayStream.on('end', () => { flush(); resolve(); });
    arrayStream.on('error', reject);
    stream.on('error', reject);
  });

  for (const list of Object.values(out)) list.sort((a, b) => (a.sfr ?? Infinity) - (b.sfr ?? Infinity));
  return { slices: out, totalRows, totalTerms };
}
