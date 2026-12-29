#!/usr/bin/env node
/**
 * Answer the toothpaste objections on the toothpaste product page.
 * Dry by default. `--preview` writes to an unpublished theme; `--apply` writes to
 * LIVE and to the repo mirror (theme/templates/).
 *
 * WHY THIS EXISTS. The toothpaste persona set (data/context/voice-of-customer-
 * toothpaste.md, first built 2026-12-28 from 41 reviews, 5 survey answers and 67
 * outside records) lists eleven objections. The live page already answered the
 * foam, texture, fluoride, swallowing and mild-mint ones. It did not answer:
 *
 *   - "the oil leaves an oily feel on the toothbrush and residue in the sink"
 *   - "the dispensing cap clogs easily"
 *   - "a first hit of baking soda" in the flavor
 *   - "does it protect against cavities" (asked outright, never answered)
 *
 * and its answer to the biggest one, "it is runny and liquid rather than a paste",
 * sat under a heading about batch variation that a shopper with that worry would
 * not open.
 *
 * WHERE THE COPY CAME FROM. `pdp-builder cluster toothpaste` was run with the
 * toothpaste research and proposed these questions. Its ANSWERS were not used as
 * written: the draft said lauric acid "disrupts the lipid membrane of decay-causing
 * bacteria" and that baking soda counters "the acidic environment cavity-causing
 * bacteria need", which is a claim to prevent a disease, and it listed "no
 * glycerin" and "no preservatives", which nothing on file supports. The builder's
 * own validator passed all of it. Every AFTER below was rewritten by hand to say
 * only what the product is and how to use it.
 *
 * ONE COMPLIANCE EDIT rides along, because it was found on the same page:
 * ingredient card 2 said baking soda "lifts surface stains". Stain removal is the
 * whitening claim in cosmetic form, and there is no basis for any whitening claim
 * on this toothpaste, on any surface.
 *
 * DELIBERATELY LEFT ALONE: the hook, the buy box, the other cards, the founder
 * block and every existing answer not listed here. This is the page's one
 * material change; measure for 28 days before the next.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getThemes, getMainThemeId, getThemeAssetRaw, updateThemeAsset } from '../lib/shopify.js';
import { checkSeoCopyFields } from '../lib/seo-copy-health-gate.js';
import { applyTemplateEdits, assertParsesAsJson, countOccurrences } from '../lib/theme-template-edit.js';
import { isDirectRun } from '../lib/is-direct-run.js';

export const KEY = 'templates/product.landing-page-toothpaste.json';
export const HANDLE = 'coconut-oil-toothpaste';

/** Literal replacements inside existing string values. */
export const EDITS = [
  {
    id: 'faq-1-heading',
    why: 'the top objection is "runny, not a paste"; the heading talked about batch variation',
    before: 'Why is the texture sometimes firmer or thinner?',
    after: 'Why is it thinner than regular toothpaste?',
  },
  {
    id: 'faq-2-fluoride',
    why: 'shoppers ask outright whether it protects against cavities; say plainly that we make no such claim',
    before:
      '<p>No fluoride. We made this for people who prefer to avoid it. The cleaning comes from three things: cold-pressed coconut oil, aluminum-free baking soda and wildcrafted myrrh. If you want fluoride too, you can pair this with a fluoride rinse.</p>',
    after:
      '<p>No fluoride. We made this for people who prefer to avoid it. The cleaning comes from three things: cold-pressed coconut oil, aluminum-free baking soda and wildcrafted myrrh. We do not make a cavity claim for it. If you want fluoride too, you can pair this with a fluoride rinse, and your dentist can tell you what suits your teeth.</p>',
  },
  {
    id: 'faq-4-baking-soda-note',
    why: 'reviewers name a first hit of baking soda; the flavor answer only covered the mild mint',
    before:
      'The Cinnamon Spice variation is more assertive if you want a stronger hit, because cinnamon essential oil is naturally stronger than mint.</p>',
    after:
      'The Cinnamon Spice variation is more assertive if you want a stronger hit, because cinnamon essential oil is naturally stronger than mint. You may also notice a light baking-soda note at first. That is the baking soda itself. Nothing is added to cover it.</p>',
  },
  {
    id: 'card-2-stains',
    why: 'BLOCKING brand rule: "lifts surface stains" is a whitening claim',
    compliance: true,
    before: 'Aluminum-free baking soda lifts surface stains, and it is softer than your teeth.',
    after: 'Aluminum-free baking soda does the polishing, and it is softer than your teeth.',
  },
];

/** New question-and-answer rows. `after` is the block_order entry each one follows. */
export const NEW_ROWS = [
  {
    id: 'faq-1a',
    after: 'faq-1',
    heading: 'Why does my toothbrush feel oily?',
    row_content:
      '<p>Coconut oil is the base of this toothpaste, so a light oily feel on the brush is normal. Rinse the brush in warm water after you use it, because coconut oil loosens when it is warm, and run the warm tap for a moment so nothing settles in the sink. If you dislike any oily feel in your mouth, this may not be the toothpaste for you.</p>',
  },
  {
    id: 'faq-7',
    after: 'faq-6',
    heading: 'The cap clogs. What should I do?',
    row_content:
      '<p>The gel can dry at the tip between uses. Wipe the tip after you squeeze and close the cap. If it clogs, hold the tip under warm water for a few seconds to loosen it. Shaking the bottle before each use also keeps the gel flowing evenly.</p>',
  },
];

/** A row as Shopify stores it: 10-space block indent, forward slashes escaped. */
function rowText({ id, heading, row_content }) {
  const esc = (v) => JSON.stringify(v).replace(/\//g, '\\/');
  return [
    `        "${id}": {`,
    `          "type": "collapsible_row",`,
    `          "settings": {`,
    `            "heading": ${esc(heading)},`,
    `            "row_content": ${esc(row_content)},`,
    `            "page": ""`,
    `          }`,
    `        },`,
    '',
  ].join('\n');
}

function replaceOnce(text, needle, replacement, label) {
  const n = countOccurrences(text, needle);
  if (n !== 1) throw new Error(`${label}: anchor occurs ${n} times, expected exactly 1. The live template has changed; abandon the run.`);
  return text.replace(needle, () => replacement);
}

/**
 * Add the new rows to the FAQ section. Each definition goes in front of the
 * existing `faq-6` definition (definition order is irrelevant; `block_order`
 * decides what renders), and each id goes into `block_order` after its anchor.
 * Idempotent: a row already present is reported and skipped.
 */
export function addRows(rawText, rows = NEW_ROWS) {
  let text = rawText;
  const results = [];
  for (const row of rows) {
    if (text.includes(`"${row.id}": {`)) {
      results.push({ id: row.id, outcome: 'already present' });
      continue;
    }
    text = replaceOnce(text, '        "faq-6": {\n', `${rowText(row)}        "faq-6": {\n`, `${row.id} definition`);
    // In block_order every id is on its own line, followed by a comma or the closing bracket.
    const last = `        "${row.after}"\n      ],`;
    const mid = `        "${row.after}",\n`;
    if (countOccurrences(text, last) === 1) {
      text = text.replace(last, () => `        "${row.after}",\n        "${row.id}"\n      ],`);
    } else {
      text = replaceOnce(text, mid, `${mid}        "${row.id}",\n`, `${row.id} block_order`);
    }
    results.push({ id: row.id, outcome: 'added' });
  }
  return { text, results };
}

/** Every string this run puts on the page, for the health gate. */
export function replacementFields() {
  const fields = {};
  for (const e of EDITS) fields[`${HANDLE}:${e.id}`] = e.after;
  for (const r of NEW_ROWS) {
    fields[`${HANDLE}:${r.id}:heading`] = r.heading;
    fields[`${HANDLE}:${r.id}:answer`] = r.row_content;
  }
  return fields;
}

/** Apply the whole plan to one template text. Pure. */
export function applyPlan(rawText) {
  const edited = applyTemplateEdits(rawText, EDITS, { label: KEY });
  const added = addRows(edited.text);
  assertParsesAsJson(added.text, KEY);
  return { text: added.text, results: [...edited.results, ...added.results] };
}

async function main() {
  const args = process.argv.slice(2);
  const APPLY = args.includes('--apply');
  const PREVIEW = args.includes('--preview');
  if (APPLY && PREVIEW) throw new Error('Pass --preview or --apply, not both.');

  const gate = checkSeoCopyFields(replacementFields());
  if (!gate.ok) {
    console.error('REFUSED: replacement copy fails the SEO copy health gate:');
    for (const v of gate.blocking) console.error(`  [${v.category}] ${v.field}: "${v.match}"`);
    process.exit(1);
  }
  for (const a of gate.advisory || []) console.log(`  advisory [${a.category}] ${a.field}: "${a.match}"`);
  console.log(`Health gate: PASS on ${Object.keys(replacementFields()).length} replacement strings`);

  const liveId = await getMainThemeId();
  let targetId = liveId;
  let targetName = 'LIVE';
  if (PREVIEW) {
    const unpub = (await getThemes())
      .filter((t) => t.role === 'unpublished')
      .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
    if (!unpub.length) throw new Error('No unpublished theme to preview into.');
    targetId = unpub[0].id;
    targetName = `PREVIEW "${unpub[0].name}" (${targetId})`;
  }
  console.log(`Source: live theme ${liveId} · Target: ${targetName}\n`);

  const asset = await getThemeAssetRaw(liveId, KEY);
  if (!asset || typeof asset.value !== 'string') throw new Error(`Could not read ${KEY} from theme ${liveId}.`);
  const original = asset.value;
  const { text, results } = applyPlan(original);
  for (const r of results) console.log(`  ${r.id}: ${r.outcome}${r.compliance ? ' (compliance)' : ''}`);

  if (text === original) {
    console.log('\nNo change needed.');
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = join('data', 'reports', 'theme-copy-rewrite', stamp);
  mkdirSync(dir, { recursive: true });
  const base = KEY.replace(/\//g, '__');
  writeFileSync(join(dir, `${base}.before`), original);
  writeFileSync(join(dir, `${base}.after`), text);
  writeFileSync(join(dir, 'run.json'), JSON.stringify({
    at: new Date().toISOString(), liveThemeId: liveId, targetThemeId: targetId, preview: PREVIEW, applied: APPLY, results,
  }, null, 2));
  console.log(`\n${original.length}b → ${text.length}b. Before, after and run record in ${dir}/`);

  if (!APPLY && !PREVIEW) {
    console.log('DRY RUN: pass --preview to stage on an unpublished theme, or --apply to write LIVE.');
    return;
  }
  await updateThemeAsset(targetId, KEY, text);
  console.log(`PUSHED to theme ${targetId}`);
  if (APPLY) {
    writeFileSync(join('theme', KEY), text);
    console.log(`Repo mirror theme/${KEY} updated; commit it.`);
  } else {
    console.log(`Preview: https://www.realskincare.com/products/${HANDLE}?preview_theme_id=${targetId}`);
  }
}

if (isDirectRun(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
