import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadEnabled } from '../../agents/ugc-reels/index.js';

test('loadEnabled: default true, false only when set false', () => {
  const d = mkdtempSync(join(tmpdir(), 'ugc-en-'));
  assert.equal(loadEnabled(join(d, 'missing.json')), true);
  writeFileSync(join(d, 'a.json'), '{}');
  assert.equal(loadEnabled(join(d, 'a.json')), true);
  writeFileSync(join(d, 'b.json'), '{"enabled": false}');
  assert.equal(loadEnabled(join(d, 'b.json')), false);
});

test('config: Instagram Reel posting is off (Sean, 2026-12-20)', () => {
  const cfg = JSON.parse(readFileSync(new URL('../../config/ugc-reels.json', import.meta.url), 'utf8'));
  assert.equal(cfg.enabled, false);
});
