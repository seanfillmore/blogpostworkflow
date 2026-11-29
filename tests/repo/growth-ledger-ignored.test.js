// The growth ledger is server-written state (what the reviewer changed and what
// it earned). It must never be committed, and it must be in the offsite backup
// because it cannot be regenerated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('the growth ledger is gitignored', () => {
  assert.doesNotThrow(() => execFileSync('git', ['check-ignore', '-q', '--', 'data/reports/growth-ledger/ledger.json'], { cwd: ROOT }));
});

test('.gitignore names the ledger directory explicitly', () => {
  const gi = readFileSync(join(ROOT, '.gitignore'), 'utf8').split('\n').map((l) => l.trim());
  assert.ok(gi.includes('data/reports/growth-ledger/'));
});

test('the offsite server-state backup includes the ledger', () => {
  assert.match(readFileSync(join(ROOT, 'scripts/backup-snapshots-offsite.sh'), 'utf8'), /data\/reports\/growth-ledger/);
});
