import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPlan, addRows, replacementFields, EDITS, NEW_ROWS } from '../../scripts/pdp-toothpaste-voc-objections.mjs';
import { checkSeoCopyFields } from '../../lib/seo-copy-health-gate.js';

// The template as Shopify stores it, cut down to what the plan touches.
const row = (id, heading, content) => `        "${id}": {\n          "type": "collapsible_row",\n          "settings": {\n            "heading": ${JSON.stringify(heading)},\n            "row_content": ${JSON.stringify(content).replace(/\//g, '\\/')},\n            "page": ""\n          }\n        }`;
const TEMPLATE = `{
  "sections": {
    "cards": { "blocks": { "ingredient-card-2": { "settings": { "text": "<p><em>A gentle polish.<\\/em> ${EDITS[3].before} More.<\\/p>" } } } },
    "collapsible-content": {
      "blocks": {
${row('faq-1', EDITS[0].before, '<p>x</p>')},
${row('faq-2', 'Does this toothpaste contain fluoride?', EDITS[1].before)},
${row('faq-4', 'Why is the mint flavor so mild?', `<p>Mint. ${EDITS[2].before}`)},
${row('faq-6', 'How do I use it?', '<p>y</p>')}
      },
      "block_order": [
        "faq-1",
        "faq-2",
        "faq-4",
        "faq-6"
      ],
      "settings": {}
    }
  }
}`;

test('the plan rewrites four strings and adds two rows in the right places', () => {
  JSON.parse(TEMPLATE);
  const { text, results } = applyPlan(TEMPLATE);
  assert.deepEqual(results.map((r) => `${r.id}:${r.outcome}`), [
    'faq-1-heading:rewritten', 'faq-2-fluoride:rewritten', 'faq-4-baking-soda-note:rewritten',
    'card-2-stains:rewritten', 'faq-1a:added', 'faq-7:added',
  ]);
  const faq = JSON.parse(text).sections['collapsible-content'];
  assert.deepEqual(faq.block_order, ['faq-1', 'faq-1a', 'faq-2', 'faq-4', 'faq-6', 'faq-7']);
  assert.ok(faq.block_order.every((id) => faq.blocks[id]), 'every ordered row is defined');
  assert.equal(faq.blocks['faq-1'].settings.heading, 'Why is it thinner than regular toothpaste?');
  assert.equal(faq.blocks['faq-7'].settings.row_content, NEW_ROWS[1].row_content);
  assert.ok(text.includes('<\\/p>'), 'new rows keep Shopify\'s escaped slashes');
  assert.doesNotMatch(text, /lifts surface stains/);
});

test('a second run changes nothing', () => {
  const once = applyPlan(TEMPLATE).text;
  const twice = applyPlan(once);
  assert.equal(twice.text, once);
  assert.ok(twice.results.every((r) => /already/.test(r.outcome)));
});

test('a template missing its anchor is refused, never half-edited', () => {
  assert.throws(() => addRows(TEMPLATE.replace('"faq-6": {', '"faq-9": {')), /anchor occurs 0 times/);
  assert.throws(() => applyPlan(TEMPLATE.replace(EDITS[0].before, 'Something else')), /expected exactly 1 occurrence/);
});

test('every new string passes the health gate and makes no forbidden claim', () => {
  const fields = replacementFields();
  assert.equal(checkSeoCopyFields(fields).ok, true);
  const all = Object.values(fields).join(' ');
  assert.doesNotMatch(all, /whit(e|en)|stain|antiperspirant|bacteria|prevent|—/i);
  // Naming the condition is allowed only to say we make no claim about it.
  assert.match(all, /We do not make a cavity claim for it\./);
  assert.equal((all.match(/cavit/gi) || []).length, 1);
});
