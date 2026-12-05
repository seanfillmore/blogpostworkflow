#!/usr/bin/env node
/**
 * Takes the free-soap line out of the announcement bar when the offer ends
 * (Sean, 2026-12-05: run "3 free Pure Unscented bars with any order" until Jan 5).
 *
 *   node scripts/soap-offer-end.mjs            # dry run: prints the change
 *   node scripts/soap-offer-end.mjs --apply    # writes the live header group
 *
 * The discount ends 2027-01-06T07:59:59Z (Jan 5 23:59:59 PST). The homepage slide and
 * the cart auto-add (assets/rsc-free-bars.js) stop on their own by date; the theme's
 * announcement bar cannot, so cron runs this once (DATED_SOAP_OFFER_END in
 * scripts/setup-cron.sh, 08:05 UTC Jan 6).
 *
 * It marks the `unscented-bars-60` block `disabled: true` rather than deleting it, so
 * turning it back on is one checkbox in the theme editor. It REFUSES before the end
 * instant (the offer is still live) and does nothing after 2027-01-31, which makes the
 * cron line's missing year harmless. Idempotent. The round trip is proven on the
 * unchanged file first, as in scripts/soap-announcement-switch.mjs.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectRun } from '../lib/is-direct-run.js';
import { serialize, BLOCK } from './soap-announcement-switch.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const END_AT = Date.parse('2027-01-06T07:59:59Z');
export const LAST_DAY = Date.parse('2027-01-31T23:59:59Z');

/** Pure: decide and apply. Returns { action, out? }. */
export function plan(raw, now) {
  if (now <= END_AT) return { action: 'refuse-early' };
  if (now > LAST_DAY) return { action: 'expired' };
  const m = raw.match(/^\/\*[\s\S]*?\*\/\s*/);
  const head = m ? m[0] : '';
  const obj = JSON.parse(raw.slice(head.length));
  if (serialize(head, obj) !== raw) return { action: 'refuse-roundtrip' };
  const b = obj.sections?.['announcement-bar']?.blocks?.[BLOCK];
  if (!b) return { action: 'already-done' }; // removed by hand: nothing left to hide
  if (b.disabled === true) return { action: 'already-done' };
  b.disabled = true;
  return { action: 'hide', out: serialize(head, obj) };
}

async function main() {
  const APPLY = process.argv.includes('--apply');
  const { getAccessToken } = await import('../lib/shopify.js');
  const { API_VERSION } = await import('../lib/shopify-api-version.js');
  const { notify } = await import('../lib/notify.js');
  const env = Object.fromEntries(readFileSync(join(ROOT, '.env'), 'utf8').split('\n')
    .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }));
  const H = { 'X-Shopify-Access-Token': await getAccessToken(), 'Content-Type': 'application/json' };
  const B = `https://${env.SHOPIFY_STORE}/admin/api/${API_VERSION}`;
  const theme = (await (await fetch(`${B}/themes.json`, { headers: H })).json()).themes.find((t) => t.role === 'main');
  const key = 'sections/header-group.json';
  const get = async () => (await (await fetch(`${B}/themes/${theme.id}/assets.json?asset[key]=${encodeURIComponent(key)}`, { headers: H })).json()).asset.value;

  const p = plan(await get(), Date.now());
  console.log(`soap offer end: ${p.action}`);
  if (p.action !== 'hide') {
    if (p.action === 'refuse-roundtrip') {
      await notify({ subject: 'Soap offer end: announcement bar NOT changed', body: 'header-group.json did not round-trip. Hide the "3 free Pure Unscented soap bars" announcement by hand: the discount has ended.', status: 'error', category: 'storefront' });
    }
    return;
  }
  if (!APPLY) { console.log('dry run: would hide the free-soap announcement'); return; }
  const r = await fetch(`${B}/themes/${theme.id}/assets.json`, { method: 'PUT', headers: H, body: JSON.stringify({ asset: { key, value: p.out } }) });
  if (!r.ok) throw new Error(`PUT ${key} -> ${r.status}: ${(await r.text()).slice(0, 300)}`);
  let ok = false;
  for (let i = 0; i < 6 && !ok; i += 1) { ok = plan(await get(), Date.now()).action === 'already-done'; if (!ok) await new Promise((res) => setTimeout(res, 1500)); }
  console.log(ok ? 'hidden and verified' : 'WRITE DID NOT VERIFY');
  await notify({
    subject: ok ? 'Free soap offer ended: announcement bar line hidden' : 'Soap offer end: announcement change did not verify',
    body: ok ? 'The "3 free Pure Unscented soap bars" announcement is now disabled (re-enable it in the theme editor if the offer returns).' : 'The PUT succeeded but the read-back differs. Hide the soap announcement by hand.',
    status: ok ? 'success' : 'error', category: 'storefront',
  });
}

if (isDirectRun(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
