#!/usr/bin/env node
/**
 * Install (or remove) the free-bars auto-add script in the live theme.
 *
 *   node scripts/upload-free-bars-theme.mjs            # dry run
 *   node scripts/upload-free-bars-theme.mjs --apply    # upload asset + snippet, add render tag
 *   node scripts/upload-free-bars-theme.mjs --remove --apply   # take the render tag out (after the offer)
 *
 * Uploads theme/assets/rsc-free-bars.js and theme/snippets/rsc-free-bars.liquid, and
 * adds `{% render 'rsc-free-bars' %}` before </body> in layout/theme.liquid if it is not
 * there. Same pattern as scripts/upload-rum-theme.mjs: layout/theme.liquid is backed up
 * to theme/backups/ before any write, and every write is read back.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMainThemeId, getThemeAsset, updateThemeAsset } from '../lib/shopify.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RENDER_TAG = "{% render 'rsc-free-bars' %}";
const APPLY = process.argv.includes('--apply');
const REMOVE = process.argv.includes('--remove');

async function readAsset(themeId, key) {
  try { return await getThemeAsset(themeId, key); } catch (err) {
    if (/HTTP 404/.test(String(err.message))) return null;
    throw err;
  }
}

async function writeVerified(themeId, key, value) {
  await updateThemeAsset(themeId, key, value);
  for (let i = 0; i < 6; i += 1) {
    if ((await readAsset(themeId, key)) === value) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`${key}: write did not read back`);
}

async function main() {
  const themeId = await getMainThemeId();
  if (!themeId) throw new Error('no main theme found');
  console.log(`Live theme: ${themeId}${APPLY ? '' : '  (dry run)'}`);

  const layoutKey = 'layout/theme.liquid';
  const layout = await readAsset(themeId, layoutKey);
  if (!layout) throw new Error(`could not read ${layoutKey}`);
  const has = layout.includes("render 'rsc-free-bars'");

  let patched = null;
  if (REMOVE) {
    if (!has) { console.log(`  = ${layoutKey} does not render the snippet`); return; }
    patched = layout.split('\n').filter((l) => !l.includes("render 'rsc-free-bars'")).join('\n');
    console.log(`  ~ ${layoutKey}: removing ${RENDER_TAG}`);
  } else {
    for (const f of [
      { local: join(ROOT, 'theme', 'assets', 'rsc-free-bars.js'), key: 'assets/rsc-free-bars.js' },
      { local: join(ROOT, 'theme', 'snippets', 'rsc-free-bars.liquid'), key: 'snippets/rsc-free-bars.liquid' },
    ]) {
      const value = readFileSync(f.local, 'utf8');
      const current = await readAsset(themeId, f.key);
      if (current === value) { console.log(`  = ${f.key} already current`); continue; }
      console.log(`  ${current == null ? '+' : '~'} ${f.key} (${value.length} bytes)`);
      if (APPLY) await writeVerified(themeId, f.key, value);
    }
    if (has) { console.log(`  = ${layoutKey} already renders the snippet`); }
    else {
      const idx = layout.lastIndexOf('</body>');
      if (idx === -1) throw new Error(`no </body> in ${layoutKey}; refusing to guess an insertion point`);
      patched = `${layout.slice(0, idx)}  ${RENDER_TAG}\n${layout.slice(idx)}`;
      console.log(`  ~ ${layoutKey}: inserting ${RENDER_TAG} before </body>`);
    }
  }

  if (patched && APPLY) {
    const dir = join(ROOT, 'theme', 'backups');
    mkdirSync(dir, { recursive: true });
    const backup = join(dir, `theme.liquid.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`);
    writeFileSync(backup, layout);
    console.log(`  backed up ${layoutKey} -> ${backup}`);
    await writeVerified(themeId, layoutKey, patched);
  }
  console.log(APPLY ? '\nApplied and read back.' : '\nDry run: nothing written.');
}

main().catch((err) => { console.error(err.message); process.exit(1); });
