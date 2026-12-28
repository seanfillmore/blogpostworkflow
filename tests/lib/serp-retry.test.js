import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { withSerpRetry, isTransientSerpError } from '../../lib/serp-retry.js';

const quiet = { sleep: async () => {}, log: () => {} };
const SE_ERROR = 'DataForSEO /serp/google/organic/live/advanced: Internal SE Server Error.';

test('isTransientSerpError: the faults seen on 2026-12-28, 5xx and dropped connections', () => {
  for (const msg of [
    SE_ERROR,
    'DataForSEO /serp/google/organic/live/advanced: Task completed with partial results. Some pages could not be retrieved',
    'DataForSEO /serp/google/organic/live/advanced → 503: upstream',
    'fetch failed',
  ]) assert.equal(isTransientSerpError(new Error(msg)), true, msg);
  const reset = new Error('fetch failed'); reset.cause = { code: 'ECONNRESET' };
  assert.equal(isTransientSerpError(reset), true);
});

test('isTransientSerpError: a refusal is not transient', () => {
  for (const msg of [
    'DataForSEO /serp/google/organic/live/advanced: Access denied. Your IP is not whitelisted.',
    'DataForSEO /serp/google/organic/live/advanced → 401: unauthorized',
    'DataForSEO /serp/google/organic/live/advanced → 402: payment required',
    'DataForSEO /serp/google/organic/live/advanced: Invalid Field: keyword',
    'dataforseo down',
  ]) assert.equal(isTransientSerpError(new Error(msg)), false, msg);
});

test('withSerpRetry: a transient failure is tried once more and the second answer is returned', async () => {
  let calls = 0; const lines = []; const waits = [];
  const search = withSerpRetry(async (kw, depth) => {
    calls++;
    if (calls === 1) throw new Error(SE_ERROR);
    return { organic: [{ url: kw, depth }] };
  }, { sleep: async (ms) => { waits.push(ms); }, log: (l) => lines.push(l), delayMs: 1234 });
  assert.deepEqual(await search('coconut oil lotion', 10), { organic: [{ url: 'coconut oil lotion', depth: 10 }] });
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1234]);
  assert.match(lines[0], /coconut oil lotion.*Internal SE Server Error/);
});

test('withSerpRetry: a second transient failure is rethrown unchanged, after exactly one retry', async () => {
  let calls = 0;
  const search = withSerpRetry(async () => { calls++; throw new Error(SE_ERROR); }, quiet);
  await assert.rejects(search('x'), { message: SE_ERROR });
  assert.equal(calls, 2);
});

test('withSerpRetry: a refusal is not retried', async () => {
  let calls = 0;
  const search = withSerpRetry(async () => { calls++; throw new Error('DataForSEO /serp: Access denied. Your IP is not whitelisted.'); }, quiet);
  await assert.rejects(search('x'), /Access denied/);
  assert.equal(calls, 1);
});

test('withSerpRetry: a success passes straight through', async () => {
  let calls = 0;
  const search = withSerpRetry(async (a, b) => { calls++; return [a, b]; }, quiet);
  assert.deepEqual(await search(1, 2), [1, 2]);
  assert.equal(calls, 1);
});
