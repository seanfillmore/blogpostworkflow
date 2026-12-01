// tests/theme/presell-popup.test.js
//
// The pre-sell pages do NOT suppress Klaviyo's signup forms. Sean, 2026-12-02:
// "We should not be coding our way out of presenting the pop up." Where a popup
// appears is decided in Klaviyo's own targeting (URL rules), never by theme code.
//
// History, so nobody re-adds it: from 2026-10-19 presell.css hid Klaviyo's
// POPUP/FLYOUT dialogs and presell-buy.js clicked their close button. On
// 2026-12-01 the same approach was extended to the new mystery-offer form, which
// the script could not close; the invisible dialog's inner layers kept
// pointer-events:auto and swallowed every tap on the landing pages from ~6s
// after load ("Choose your pack" did nothing). Hiding a third-party form from
// the theme fails silently and in exactly that way.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const files = [
  ...readdirSync(join(ROOT, 'theme/assets')).filter((f) => /^presell/.test(f)).map((f) => `theme/assets/${f}`),
  ...readdirSync(join(ROOT, 'theme/sections')).filter((f) => /^presell-/.test(f)).map((f) => `theme/sections/${f}`),
];
// Comments may explain the history; only code is checked.
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/{%-?\s*comment\s*-?%}[\s\S]*?{%-?\s*endcomment\s*-?%}/g, ' ').replace(/^\s*\/\/.*$/gm, ' ');

test('no pre-sell asset or section hides, closes or targets a Klaviyo form', () => {
  assert.ok(files.length >= 5, files.join(', '));
  for (const f of files) {
    const c = code(readFileSync(join(ROOT, f), 'utf8'));
    for (const pat of [/klaviyo/i, /kl-teaser/, /data-testid=\\?"(POPUP|FLYOUT)/, /aria-label="(POPUP|FLYOUT) Form"/, /blockPopups/]) {
      assert.doesNotMatch(c, pat, `${f} matches ${pat}`);
    }
  }
});

test('presell-buy.js no longer exports or runs a popup blocker', () => {
  const mod = { exports: {} };
  new Function('module', readFileSync(join(ROOT, 'theme/assets/presell-buy.js'), 'utf8'))(mod);
  assert.equal(mod.exports.blockPopups, undefined);
  assert.equal(typeof mod.exports.createBuy, 'function');
});
