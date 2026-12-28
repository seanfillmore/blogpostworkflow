// lib/serp-retry.js
//
// One retry for a DataForSEO search that failed for a reason on THEIR side.
//
// WHY. On 2026-12-28 the live Google SERP endpoint failed intermittently with
// "Internal SE Server Error" and "Task completed with partial results": 4 of 40
// demand-miner seeds, then 1 of 3 and later 2 of 6 voice-of-customer searches. Both
// agents skip a failed search and mark the run partial, which is right for a search
// that cannot work and wasteful for one that would have worked seconds later. Those
// two agents run monthly, so a skipped search stays missing for a month.
//
// WHAT IS RETRIED. Only failures that look transient: a search-engine or task fault
// on DataForSEO's side, an HTTP 5xx, or a dropped connection. A refusal is never
// retried: "Access denied" (IP not whitelisted), a bad request and an exhausted
// balance fail the same way on the second call, and repeating them only delays the
// run. After the retry the error is rethrown unchanged, so the caller's own
// skip-and-mark-partial handling still decides.
//
// This module imports nothing, so a test can load it without credentials
// (lib/dataforseo.js throws on import when .env is missing).

const TRANSIENT = [
  /Internal SE Server Error/i,
  /partial results/i,
  /Internal Server Error/i,
  /→ 5\d\d\b/,
  /\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|UND_ERR_\w+)\b/,
  /fetch failed|socket hang up|timed? ?out/i,
];

export function isTransientSerpError(err) {
  const text = `${(err && err.message) || err || ''} ${(err && err.cause && err.cause.code) || ''}`;
  return TRANSIENT.some((re) => re.test(text));
}

/**
 * Wrap an async search function so a transient failure is tried again.
 *
 * @param {Function} fn        the search, e.g. getSerpResults
 * @param {object} [opts]
 * @param {number} [opts.retries=1]   extra attempts after the first
 * @param {number} [opts.delayMs=5000] wait before each retry
 * @param {Function} [opts.sleep]     injected for tests
 * @param {Function} [opts.log]       called with one line per retry
 */
export function withSerpRetry(fn, {
  retries = 1,
  delayMs = 5000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = (line) => console.warn(line),
} = {}) {
  return async (...args) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn(...args);
      } catch (err) {
        if (attempt >= retries || !isTransientSerpError(err)) throw err;
        log(`  [serp-retry] "${String(args[0]).slice(0, 80)}" failed (${err.message}); retrying in ${Math.round(delayMs / 1000)}s`);
        await sleep(delayMs);
      }
    }
  };
}
