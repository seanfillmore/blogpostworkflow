/**
 * Parse the case list Travis (or the Culina office) emails for a Culina inbound shipment.
 *
 * Input is already-unquoted text (lib/hushmail.js rows carry stripQuoted text).
 * Lines starting with ">" are never shipment lines, so a quote that slipped
 * past stripQuoted cannot book.
 *
 * The layout is loose (2026-12-21: "3 pack (26 cases - 312)" was refused for the missing
 * word "units"; Sean: loosen the format). A line needs a known pack and a case count, in any
 * order, with or without parentheses, separators or a unit count:
 *   3-pack (26 cases - 312 units) / 3 pack (26 cases - 312) / 3pk 26 cs / 26 cases of 3 pack
 * What stays strict, because a wrong booking costs real money:
 *   - a unit count, labelled or not, must equal cases x units_per_case;
 *   - a line naming two packs, no pack, or no case count is refused;
 *   - unlabelled extra numbers that are not the unit count are refused (we cannot tell which
 *     number is which);
 *   - a pack listed twice is refused.
 * Any line that looks like a shipment (a case word plus a number, or a pack plus a number)
 * but fails these makes the whole message 'invalid': nothing is booked from a message we
 * only half understand, and the sender is asked to resend.
 */

const WORD_NUMS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const CASE_WORD = '(?:cases?|cs|cartons?|ctns?|boxes|box)';
const UNIT_WORD = '(?:units?|unis|unts|untis)';
const PACK_RE = new RegExp(
  `\\b(\\d+|${Object.keys(WORD_NUMS).join('|')})\\s*-?\\s*(?:packs?|pks?|pieces?|pcs?)\\b`, 'gi');
const CASES_BEFORE = new RegExp(`(\\d+)\\s*${CASE_WORD}\\b`, 'gi');
const CASES_AFTER = new RegExp(`\\b${CASE_WORD}\\s*[:=#]?\\s*(\\d+)`, 'gi');
const UNITS_BEFORE = new RegExp(`(\\d+)\\s*${UNIT_WORD}\\b`, 'gi');
const UNITS_AFTER = new RegExp(`\\b${UNIT_WORD}\\s*[:=#]?\\s*(\\d+)`, 'gi');
const HAS_CASE_WORD = new RegExp(`\\b${CASE_WORD}\\b`, 'i');

const normName = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();

function findSku(name, skus) {
  const n = normName(name);
  return skus.find((s) => s.key === n || (s.aliases || []).includes(n));
}

// "3 pk", "three-pack", "3 packs" -> "3-pack". A "5 piece" is NOT turned into "5-pack" here:
// only a config alias ("5-piece") maps a piece count to a pack.
function packCandidates(text) {
  const t = normName(text);
  const out = [t, t.replace(/\s*-\s*|\s+/, '-'), t.replace(/\s*-\s*/, ' ')];
  const m = /^(\S+?)\s*-?\s*(?:packs?|pks?)$/.exec(t);
  if (m) {
    const n = WORD_NUMS[m[1]] ?? Number(m[1]);
    if (Number.isFinite(n)) out.push(`${n}-pack`);
  }
  return out;
}

// Removes every match of re from s (blanking it so offsets of later matches still work)
// and returns the captured numbers.
function take(s, re) {
  const nums = [];
  const rest = s.replace(re, (m, d) => { nums.push(Number(d)); return ' '.repeat(m.length); });
  return { nums, rest };
}

function parseLine(line, skus) {
  // List markers ("- ", "* ", "• ", "1. ", "2) ") and thousands separators.
  let s = line.replace(/^\s*(?:[-*•·]|\d+[.)])\s+/, '').replace(/(\d),(\d{3})\b/g, '$1$2');

  const packs = [...s.matchAll(PACK_RE)];
  if (packs.length > 1) return { reason: 'more than one pack on one line; put each pack on its own line' };
  let sku;
  let packText;
  if (packs.length === 1) {
    packText = packs[0][0];
    sku = packCandidates(packText).map((c) => findSku(c, skus)).find(Boolean);
    if (!sku) return { reason: `unknown pack "${packText.trim()}"` };
    s = s.slice(0, packs[0].index) + ' '.repeat(packText.length) + s.slice(packs[0].index + packText.length);
  } else {
    // A config alias that is not "<n> pack" shaped.
    const lower = s.toLowerCase();
    const hits = skus.filter((k) => [k.key, ...(k.aliases || [])].some((a) => new RegExp(`\\b${a.replace(/[-]/g, '[- ]?')}\\b`, 'i').test(lower)));
    if (hits.length === 0) return { reason: 'no pack named (expected e.g. "3-pack")' };
    if (hits.length > 1) return { reason: 'more than one pack on one line; put each pack on its own line' };
    sku = hits[0];
  }

  let { nums: cases, rest } = take(s, CASES_BEFORE);
  if (cases.length === 0) ({ nums: cases, rest } = take(s, CASES_AFTER));
  if (cases.length === 0) return { reason: 'no case count (expected e.g. "26 cases")', sku };
  if (cases.length > 1) return { reason: 'more than one case count on one line', sku };

  let units;
  let unitsStated = false;
  let r = take(rest, UNITS_BEFORE);
  if (r.nums.length === 0) r = take(rest, UNITS_AFTER);
  const expected = cases[0] * sku.units_per_case;
  if (r.nums.length > 1) return { reason: 'more than one unit count on one line', sku };
  if (r.nums.length === 1) {
    units = r.nums[0];
    unitsStated = true;
  } else {
    // No "units" label: any number left over is read as the unit count.
    const left = (rest.match(/\d+/g) || []).map(Number);
    if (left.length === 1) { units = left[0]; unitsStated = true; }
    else if (left.length > 1) {
      if (!left.includes(expected)) {
        return { reason: `could not tell which number is the unit count (${left.join(', ')}); expected ${expected}`, sku };
      }
      units = expected; unitsStated = true;
    } else units = expected;
  }
  return { sku, cases: cases[0], units, unitsStated };
}

export function parseShipmentEmail(text, skus) {
  const lines = [];
  const problems = [];
  let looksLikeShipment = false;

  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('>')) continue;
    // A shipment line: a case word next to any number or pack (so "2-pack (five cases)" is
    // caught and refused, never silently skipped while its siblings book), or a pack plus a
    // number ("3 pack - 26"). Chatter like "the cases are ready" stays out.
    const hasPack = new RegExp(PACK_RE.source, 'i').test(line);
    const numOutsidePack = /\d/.test(line.replace(new RegExp(PACK_RE.source, 'gi'), ' '));
    const numWord = new RegExp(`\\b(?:${Object.keys(WORD_NUMS).join('|')})\\b`, 'i').test(line);
    const caseLine = HAS_CASE_WORD.test(line) && (/\d/.test(line) || hasPack || numWord);
    if (!caseLine && !(hasPack && numOutsidePack)) continue;
    looksLikeShipment = true;

    const p = parseLine(line, skus);
    if (p.reason) {
      problems.push({ raw: line, reason: p.reason });
      continue;
    }
    const { sku, cases, units, unitsStated } = p;
    if (cases < 1) {
      problems.push({ raw: line, reason: 'case count must be at least 1' });
      continue;
    }
    if (cases * sku.units_per_case !== units) {
      problems.push({
        raw: line,
        reason: `unit mismatch for ${sku.key}: ${cases} cases x ${sku.units_per_case} = ${cases * sku.units_per_case}, email says ${units}`,
      });
      continue;
    }
    if (lines.some((l) => l.key === sku.key)) {
      problems.push({ raw: line, reason: `duplicate pack "${sku.key}"` });
      continue;
    }
    lines.push({
      key: sku.key, sku: sku.sku, asin: sku.asin,
      cases, units, unitsStated, unitsPerCase: sku.units_per_case, raw: line,
    });
  }

  if (!looksLikeShipment) return { kind: 'none', lines: [], problems: [] };
  if (problems.length) return { kind: 'invalid', lines: [], problems };
  return { kind: 'shipment', lines, problems: [] };
}

export function linesSignature(lines) {
  return lines.map((l) => `${l.sku}:${l.cases}`).sort().join('|');
}
