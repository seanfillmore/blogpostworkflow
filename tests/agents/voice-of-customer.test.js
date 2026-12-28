import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXTERNAL_QUERIES,
  REDDIT_DOMAINS,
  redditSerpQuery,
  emptyCorpusFailure,
  buildAnalysisPrompt,
  collectCorpus,
  runAnalysis,
  writeArtifacts,
} from '../../agents/voice-of-customer/index.js';

// Stubs mirror the REAL return shapes of the libs collectCorpus depends on:
//   fetchAllReviews -> array of { id, product_handle, rating, body, created_at }
//   getSerpResults  -> { organic: [{ position, url, title, description }], serpFeatures }
function stubReviews(handle = 'coconut-lotion') {
  return [{ id: 1, product_handle: handle, rating: 5, body: 'Great lotion.', created_at: '2026-01-01' }];
}

function stubRedditSerpResult() {
  return {
    organic: [{ position: 1, url: 'https://www.reddit.com/r/x/comments/1/broke_me_out/', title: 'Broke me out', description: 'my skin broke out' }],
    serpFeatures: [],
  };
}

const isRedditSearch = (keyword) => keyword.startsWith('site:reddit.com ');

function stubSerpResult() {
  return {
    organic: [{ position: 1, url: 'https://example.com/review', title: 'Lotion review', description: 'It works great for dry skin.' }],
    serpFeatures: [],
  };
}

// Field-for-field the shape a real write-in has, read off the live account
// 2026-08-24: `valueType: 'dynamic-response'`, NO `answers` key at all, and
// `metadata.shopify_line_items` as one comma-separated string of product titles.
// An earlier version of this fixture guessed `valueType: 'vote'` with an
// `answers: [{ title: 'Other' }]` array — neither is what the API returns.
function stubZigpollResponses() {
  return [{
    _id: 'zp1',
    createdAt: '2026-07-30T13:47:31.000Z',
    response: 'Originally found on Amazon',
    valueType: 'dynamic-response',
    metadata: {
      shopify_line_items: 'Non-Toxic Body Lotion Made With Only 6 Clean Ingredients - Pure Unscented',
    },
  }];
}

// Every collectCorpus test supplies all four sources, so each one isolates the
// single variable it is about. Zigpoll also falls back to
// process.env.ZIGPOLL_API_KEY, so a test must own that variable rather than
// assume the developer has not exported it.
const FULL_ENV = { JUDGEME_API_TOKEN: 'x', ZIGPOLL_API_KEY: 'zp-test' };

function fullDeps(overrides = {}) {
  return {
    fetchReviews: async () => stubReviews(),
    fetchSerp: async (keyword) => (isRedditSearch(keyword) ? stubRedditSerpResult() : stubSerpResult()),
    fetchZigpoll: async () => stubZigpollResponses(),
    ...overrides,
  };
}

// Every quote here is verbatim from CORPUS below — runAnalysis now rejects a
// quote it cannot find in the corpus it handed the model.
const SOURCED = 'Great lotion.';

function fixtureAnalysis(quote = SOURCED) {
  return {
    personas: [
      {
        id: 'low', name: 'Low', summary: 's', evidence_count: 1, emotional_intensity: 1,
        angles: [{
          id: 'a1', label: 'A1', awareness: 'problem-aware', objection_addressed: 'o',
          proof: 'p', hook_examples: ['h'], source_quotes: [quote],
        }],
      },
      {
        id: 'high', name: 'High', summary: 's', evidence_count: 30, emotional_intensity: 9,
        angles: [{
          id: 'a2', label: 'A2', awareness: 'solution-aware', objection_addressed: 'o',
          proof: 'p', hook_examples: ['h'], source_quotes: [quote],
        }],
      },
    ],
    objections: [{ text: 't', evidence_count: 1, quote }],
    golden_nugget_phrases: [{ text: 't', evidence_count: 1, quote }],
    trigger_points: [{ text: 't', evidence_count: 1, quote }],
    not_for: [{ text: 't', evidence_count: 1, quote }],
  };
}

function stubClient(payload, { stopReason = 'end_turn' } = {}) {
  return {
    messages: {
      create: async () => ({
        stop_reason: stopReason,
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      }),
    },
  };
}

const CORPUS = {
  generated_at: '2026-08-01T00:00:00Z',
  cluster: 'skin',
  partial: false,
  records: [
    { source: 'judgeme', id: 'judgeme:1', url: null, handle: 'coconut-lotion', rating: 5, text: 'Great lotion.' },
    { source: 'reddit', id: 'reddit:x', url: 'https://reddit.com/x', handle: null, rating: null, text: 'Broke me out.' },
  ],
};

test('EXTERNAL_QUERIES covers the skin cluster and is scoped by domain, not by the word "reddit"', () => {
  assert.ok(EXTERNAL_QUERIES.length >= 4);
  // Regression: "reddit <query>" is a search term, not a filter — it returned
  // the Reddit Wikipedia page and the Reddit App Store listing.
  assert.ok(
    EXTERNAL_QUERIES.every((q) => !/\breddit\b/i.test(q)),
    'the domain filter replaces the "reddit" keyword',
  );
  assert.deepEqual(REDDIT_DOMAINS, ['reddit.com']);
});

test('collectCorpus runs every external query as a site:reddit.com search', async () => {
  const seen = [];
  const corpus = await collectCorpus({
    env: FULL_ENV,
    deps: fullDeps({
      fetchSerp: async (keyword) => { seen.push(keyword); return isRedditSearch(keyword) ? stubRedditSerpResult() : stubSerpResult(); },
    }),
  });
  const scoped = seen.filter(isRedditSearch);
  assert.deepEqual(scoped, EXTERNAL_QUERIES.map((q) => `site:reddit.com ${q}`));
  assert.equal(redditSerpQuery('a b'), 'site:reddit.com a b');
  assert.ok(corpus.records.some((r) => r.source === 'reddit' && /broke out/.test(r.text)));
});

// The site: operator is a request, not a guarantee. An off-domain result must not
// be weighted as forum friction, which is the failure the "reddit " prefix caused.
test('collectCorpus drops a non-reddit result from a site:reddit.com search', async () => {
  const corpus = await collectCorpus({
    env: FULL_ENV,
    deps: fullDeps({
      fetchSerp: async (keyword) => (isRedditSearch(keyword)
        ? { organic: [{ url: 'https://en.wikipedia.org/wiki/Reddit', title: 'Reddit', description: 'Reddit is a site' }] }
        : stubSerpResult()),
    }),
  });
  assert.ok(!corpus.records.some((r) => /wikipedia/.test(r.url || '')));
  assert.equal(corpus.partial, true, 'zero reddit records is partial');
});

test('buildAnalysisPrompt includes every corpus record and labels its source', () => {
  const prompt = buildAnalysisPrompt(CORPUS);
  assert.match(prompt, /Great lotion\./);
  assert.match(prompt, /Broke me out\./);
  assert.match(prompt, /judgeme/);
  assert.match(prompt, /reddit/);
});

test('buildAnalysisPrompt tells the model not to invent quotes', () => {
  assert.match(buildAnalysisPrompt(CORPUS), /verbatim/i);
});

test('runAnalysis returns the parsed analysis on a valid response', async () => {
  const { analysis } = await runAnalysis({ corpus: CORPUS, client: stubClient(fixtureAnalysis()) });
  assert.equal(analysis.personas.length, 2);
});

test('runAnalysis throws when the model hits the token cap', async () => {
  const client = stubClient(fixtureAnalysis(), { stopReason: 'max_tokens' });
  await assert.rejects(
    () => runAnalysis({ corpus: CORPUS, client }),
    /max_tokens/,
  );
});

test('buildAnalysisPrompt explains every source label a record can carry', () => {
  const prompt = buildAnalysisPrompt(CORPUS);
  for (const label of ['judgeme', 'reddit', 'web', 'serp']) {
    assert.match(prompt, new RegExp(`\\s${label}\\s+—`), `legend is missing ${label}`);
  }
});

// Provenance is structural, not a matter of the model having obeyed the prompt.
test('runAnalysis rejects an analysis containing a quote that is not in the corpus', async () => {
  let calls = 0;
  const client = {
    messages: {
      create: async () => {
        calls += 1;
        return {
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: JSON.stringify(fixtureAnalysis('This lotion cured my eczema overnight.')) }],
        };
      },
    },
  };
  await assert.rejects(() => runAnalysis({ corpus: CORPUS, client }), /unsourced quote/i);
  assert.equal(calls, 2, 'an unsourced quote gets the same retry-once-then-throw path as a validation failure');
});

test('runAnalysis accepts on the retry when the second attempt sources its quotes', async () => {
  let calls = 0;
  const client = {
    messages: {
      create: async () => {
        calls += 1;
        const payload = calls === 1 ? fixtureAnalysis('Invented out of thin air.') : fixtureAnalysis();
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(payload) }] };
      },
    },
  };
  const { analysis } = await runAnalysis({ corpus: CORPUS, client });
  assert.equal(calls, 2);
  assert.equal(analysis.objections[0].quote, SOURCED);
});

test('runAnalysis retries once then throws on schema-invalid output', async () => {
  let calls = 0;
  const client = {
    messages: {
      create: async () => {
        calls += 1;
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ personas: [] }) }] };
      },
    },
  };
  await assert.rejects(() => runAnalysis({ corpus: CORPUS, client }), /validation/i);
  assert.equal(calls, 2, 'should attempt exactly twice');
});

test('writeArtifacts writes all three files with personas rank-ordered', () => {
  const root = mkdtempSync(join(tmpdir(), 'voc-'));
  mkdirSync(join(root, 'data', 'context'), { recursive: true });
  mkdirSync(join(root, 'data', 'reports', 'voice-of-customer'), { recursive: true });

  const paths = writeArtifacts({ analysis: fixtureAnalysis(), corpus: CORPUS, root });

  const json = JSON.parse(readFileSync(paths.personasJsonPath, 'utf8'));
  assert.equal(json.personas[0].id, 'high', 'personas must be rank-ordered');
  assert.equal(json.cluster, 'skin');
  assert.equal(json.partial, false);
  assert.equal(json.status, undefined, 'no approval gate — status must not be written');

  const personasMd = readFileSync(paths.personasMdPath, 'utf8');
  assert.ok(personasMd.indexOf('High') < personasMd.indexOf('Low'));

  const vocMd = readFileSync(paths.vocMdPath, 'utf8');
  assert.match(vocMd, /## Objections/);
});

test('writeArtifacts carries the partial flag into personas.json and the markdown', () => {
  const root = mkdtempSync(join(tmpdir(), 'voc-'));
  mkdirSync(join(root, 'data', 'context'), { recursive: true });
  mkdirSync(join(root, 'data', 'reports', 'voice-of-customer'), { recursive: true });

  const corpus = { ...CORPUS, partial: true, partial_reasons: ['Google page 1: 1 of 3 searches failed'] };
  const paths = writeArtifacts({ analysis: fixtureAnalysis(), corpus, root });

  assert.equal(JSON.parse(readFileSync(paths.personasJsonPath, 'utf8')).partial, true);
  assert.match(readFileSync(paths.vocMdPath, 'utf8'), /Partial corpus\.\*\* Incomplete on this run: Google page 1: 1 of 3 searches failed/);
});

// Regression: getSerpResults() returns { organic, serpFeatures }, not a bare array.
// A live run against the real lib surfaced `(items || []).map is not a function`
// because collectCorpus originally treated the whole result as the array.
test('collectCorpus reads the .organic array out of the real getSerpResults shape', async () => {
  const corpus = await collectCorpus({ env: FULL_ENV, deps: fullDeps() });
  assert.ok(corpus.records.some((r) => r.source === 'serp'), 'expected at least one serp record');
  assert.equal(corpus.partial, false);
});

test('collectCorpus sets partial:true when every fetchSerp call throws, without aborting other sources', async () => {
  const corpus = await collectCorpus({
    env: FULL_ENV,
    deps: fullDeps({ fetchSerp: async () => { throw new Error('dataforseo down'); } }),
  });
  assert.equal(corpus.partial, true);
  assert.ok(corpus.records.some((r) => r.source === 'judgeme'), 'judge.me records should still be present');
  assert.ok(corpus.records.some((r) => r.source === 'zigpoll'), 'zigpoll records should still be present');
});

test('collectCorpus keeps the reddit records when only the plain SERP pass throws', async () => {
  const corpus = await collectCorpus({
    env: FULL_ENV,
    deps: fullDeps({
      fetchSerp: async (keyword) => { if (!isRedditSearch(keyword)) throw new Error('dataforseo down'); return stubRedditSerpResult(); },
    }),
  });
  assert.equal(corpus.partial, true);
  assert.deepEqual(corpus.partial_reasons, ['Google page 1: 3 of 3 searches failed']);
  assert.ok(corpus.records.some((r) => r.source === 'reddit'), 'reddit records should still be present');
});

// Regression: the Tavily route returned an empty list for every reddit.com-scoped
// search with no error (2026-12-28). Without counting records the corpus claimed to
// be complete while holding zero forum friction.
test('collectCorpus sets partial:true when every reddit search returns no results', async () => {
  const corpus = await collectCorpus({
    env: FULL_ENV,
    deps: fullDeps({
      fetchSerp: async (keyword) => (isRedditSearch(keyword) ? { organic: [] } : stubSerpResult()),
    }),
  });
  assert.equal(corpus.partial, true);
  assert.deepEqual(corpus.partial_reasons, ['Reddit: no threads from any of the 6 searches']);
  assert.ok(!corpus.records.some((r) => r.source === 'reddit'));
  assert.ok(corpus.records.some((r) => r.source === 'judgeme'));
  assert.ok(corpus.records.some((r) => r.source === 'serp'));
});

test('collectCorpus yields partial:false when all four sources succeed', async () => {
  const corpus = await collectCorpus({ env: FULL_ENV, deps: fullDeps() });
  assert.equal(corpus.partial, false);
  assert.deepEqual(corpus.partial_reasons, []);
});

// ── zigpoll source ──────────────────────────────────────────────────────────

test('collectCorpus keeps an in-scope zigpoll verbatim as a corpus record', async () => {
  const corpus = await collectCorpus({ env: FULL_ENV, deps: fullDeps() });
  const zp = corpus.records.filter((r) => r.source === 'zigpoll');
  assert.equal(zp.length, 1);
  assert.equal(zp[0].text, 'Originally found on Amazon');
});

test('collectCorpus drops a zigpoll response whose order is another cluster', async () => {
  const corpus = await collectCorpus({
    env: FULL_ENV,
    deps: fullDeps({
      fetchZigpoll: async () => [{
        ...stubZigpollResponses()[0],
        metadata: { shopify_line_items: 'Coconut Oil Toothpaste | Fluoride Free' },
      }],
    }),
  });
  assert.ok(!corpus.records.some((r) => r.source === 'zigpoll'));
  assert.equal(corpus.partial, false, 'an out-of-scope response is not a source failure');
});

test('collectCorpus drops a zigpoll response with no order attached', async () => {
  // Exit-intent and cart surveys — nothing says which cluster the visitor saw.
  const corpus = await collectCorpus({
    env: FULL_ENV,
    deps: fullDeps({
      fetchZigpoll: async () => [{ _id: 'x', response: 'too expensive', valueType: 'text', metadata: {} }],
    }),
  });
  assert.ok(!corpus.records.some((r) => r.source === 'zigpoll'));
});

test('collectCorpus drops a zigpoll fixed-choice vote, keeping only free text', async () => {
  const corpus = await collectCorpus({
    env: FULL_ENV,
    deps: fullDeps({
      fetchZigpoll: async () => [{
        ...stubZigpollResponses()[0],
        response: 'Google',
        valueType: 'vote',
      }],
    }),
  });
  assert.ok(!corpus.records.some((r) => r.source === 'zigpoll'));
});

// Regression: a real customer typed "Google" into the Other box on a survey
// that already offered Google as an option. Screening free text by comparing it
// against answer-option titles would have silently discarded that verbatim.
test('collectCorpus keeps a write-in whose text matches an existing option title', async () => {
  const corpus = await collectCorpus({
    env: FULL_ENV,
    deps: fullDeps({
      fetchZigpoll: async () => [{ ...stubZigpollResponses()[0], response: 'Google' }],
    }),
  });
  const zp = corpus.records.filter((r) => r.source === 'zigpoll');
  assert.equal(zp.length, 1);
  assert.equal(zp[0].text, 'Google');
});

test('collectCorpus sets partial:true when the zigpoll call throws, without aborting other sources', async () => {
  const corpus = await collectCorpus({
    env: FULL_ENV,
    deps: fullDeps({ fetchZigpoll: async () => { throw new Error('zigpoll 401'); } }),
  });
  assert.equal(corpus.partial, true);
  assert.ok(corpus.records.some((r) => r.source === 'judgeme'), 'judge.me records should still be present');
  assert.ok(corpus.records.some((r) => r.source === 'serp'), 'serp records should still be present');
});

test('collectCorpus sets partial:true when ZIGPOLL_API_KEY is missing', async () => {
  const saved = process.env.ZIGPOLL_API_KEY;
  delete process.env.ZIGPOLL_API_KEY;
  try {
    const corpus = await collectCorpus({
      env: { JUDGEME_API_TOKEN: 'x' }, // no ZIGPOLL_API_KEY
      deps: fullDeps({ fetchZigpoll: async () => { throw new Error('must not be called'); } }),
    });
    assert.equal(corpus.partial, true);
    assert.ok(corpus.records.some((r) => r.source === 'judgeme'), 'judge.me records should still be present');
  } finally {
    if (saved === undefined) delete process.env.ZIGPOLL_API_KEY;
    else process.env.ZIGPOLL_API_KEY = saved;
  }
});

// ── empty-corpus guard ──────────────────────────────────────────────────────
// Regression: a broken JUDGEME_API_TOKEN used to make the monthly run a silent
// no-op — exit 0, "✓ complete" in the scheduler log, notify() never called.
test('emptyCorpusFailure returns null when the corpus has Judge.me reviews', () => {
  assert.equal(emptyCorpusFailure(CORPUS), null);
});

test('emptyCorpusFailure fires when the corpus has no Judge.me reviews, and names the likely cause', () => {
  const corpus = { ...CORPUS, records: CORPUS.records.filter((r) => r.source !== 'judgeme') };
  const failure = emptyCorpusFailure(corpus);
  assert.ok(failure, 'an empty review corpus must be reported as a failure');
  assert.match(failure.subject, /FAILED/);
  assert.match(failure.body, /ZERO Judge\.me reviews/);
  assert.match(failure.body, /JUDGEME_API_TOKEN/, 'must name the likely cause');
  assert.match(failure.body, /NOT refreshed/);
});

test('emptyCorpusFailure fires on a completely empty corpus', () => {
  assert.ok(emptyCorpusFailure({ records: [] }));
  assert.ok(emptyCorpusFailure({}));
});

test('the empty-corpus notification is sent with immediate:true, bypassing the digest', () => {
  // Errors must email now, not at 5 AM with the digest. Asserted against the
  // call site because main() is not importable without running the CLI.
  const src = readFileSync(new URL('../../agents/voice-of-customer/index.js', import.meta.url), 'utf8');
  const calls = [...src.matchAll(/notify\(\{[\s\S]*?\}\)/g)].map((m) => m[0]);
  const errorCalls = calls.filter((c) => /status: 'error'/.test(c) || /emptyFailure/.test(c));
  assert.ok(errorCalls.length >= 2, `expected both error notify() calls, found ${errorCalls.length}`);
  for (const call of errorCalls) assert.match(call, /immediate: true/);
});

// Regression: writeArtifacts used to render-and-write one file at a time, so a
// throw in the second renderer left personas.json fresh and the two markdown
// files from last month — three artifacts that must agree, silently skewed.
test('writeArtifacts writes nothing when a later renderer throws', () => {
  const root = mkdtempSync(join(tmpdir(), 'voc-'));
  mkdirSync(join(root, 'data', 'context'), { recursive: true });
  mkdirSync(join(root, 'data', 'reports', 'voice-of-customer'), { recursive: true });

  const stale = join(root, 'data', 'context', 'personas.json');
  writeFileSync(stale, '{"personas":"LAST MONTH"}', 'utf8');

  // personas render fine; the voice-of-customer markdown blows up on a null entry.
  const analysis = { ...fixtureAnalysis(), objections: [null] };
  assert.throws(() => writeArtifacts({ analysis, corpus: CORPUS, root }));

  assert.equal(readFileSync(stale, 'utf8'), '{"personas":"LAST MONTH"}', 'personas.json must not be half-updated');
  assert.equal(existsSync(join(root, 'data', 'context', 'personas.md')), false);
  assert.equal(existsSync(join(root, 'data', 'context', 'voice-of-customer.md')), false);
});

// ── health claims never reach the persona artifacts ──────────────────────────
//
// personas.json is copy input: four agents paste its persona and angle prose into ad-copy
// prompts, and personas[0].angles[0] is the documented default angle. The corpus this agent
// reads is full of reviewers saying "eczema", "psoriasis" and "the steroids my doctor gave
// me", and on 2026-07-27 the model carried that language straight into every copy-facing
// field of the top-ranked persona.
//
// Removal, not rewriting, and no retry: runAnalysis's retry re-sends the SAME prompt with no
// feedback, so a re-roll at Opus prices has no reason to come back clean, and snipping the
// offending clause (or asking a model to) would be this agent inventing research.

function dirtyAnalysis(over = {}) {
  const base = fixtureAnalysis();
  return { ...base, personas: base.personas.map((p) => ({ ...p })), ...over };
}

test('writeArtifacts deletes an angle whose copy-facing field carries a health claim', () => {
  const root = mkdtempSync(join(tmpdir(), 'voc-'));
  mkdirSync(join(root, 'data', 'context'), { recursive: true });
  mkdirSync(join(root, 'data', 'reports', 'voice-of-customer'), { recursive: true });

  const analysis = dirtyAnalysis();
  analysis.personas[1] = {
    ...analysis.personas[1],
    angles: [
      { ...analysis.personas[1].angles[0], id: 'a2', proof: 'A reviewer with severe eczema.' },
      { id: 'a3', label: 'Clean', awareness: 'solution-aware', objection_addressed: 'o',
        proof: 'p', hook_examples: ['h'], source_quotes: [SOURCED] },
    ],
  };

  const paths = writeArtifacts({ analysis, corpus: CORPUS, root });
  const json = JSON.parse(readFileSync(paths.personasJsonPath, 'utf8'));
  const high = json.personas.find((p) => p.id === 'high');
  assert.deepEqual(high.angles.map((a) => a.id), ['a3'], 'the eczema angle must not be written');
  assert.equal(json.health_claim_drops.length, 1, 'and the loss is recorded in the artifact itself');
  assert.equal(json.health_claim_drops[0].angleId, 'a2');
  assert.equal(json.health_claim_drops[0].category, 'disease');

  // personas.md is rendered from the SAME sanitized set — the two must never disagree.
  assert.doesNotMatch(readFileSync(paths.personasMdPath, 'utf8'), /eczema/i);
  assert.equal(paths.drops.length, 1);
});

test('writeArtifacts deletes a persona whose own name or summary carries a health claim', () => {
  const root = mkdtempSync(join(tmpdir(), 'voc-'));
  mkdirSync(join(root, 'data', 'context'), { recursive: true });
  mkdirSync(join(root, 'data', 'reports', 'voice-of-customer'), { recursive: true });

  const analysis = dirtyAnalysis();
  analysis.personas[1] = { ...analysis.personas[1], name: 'The Eczema-Exhausted Parent' };

  const paths = writeArtifacts({ analysis, corpus: CORPUS, root });
  const json = JSON.parse(readFileSync(paths.personasJsonPath, 'utf8'));
  assert.deepEqual(json.personas.map((p) => p.id), ['low'], 'a disease cannot be the audience');
  assert.equal(json.personas.length, paths.personaCount);
});

test('writeArtifacts keeps source_quotes verbatim — they are evidence, not copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'voc-'));
  mkdirSync(join(root, 'data', 'context'), { recursive: true });
  mkdirSync(join(root, 'data', 'reports', 'voice-of-customer'), { recursive: true });

  // The real 2026-08-16 quote. It must survive intact: findUnsourcedQuotes matches it
  // against the corpus, and no consumer feeds source_quotes to a copy writer.
  const quote = 'I have tried prescription strength lotions, steroids, you name it.';
  const analysis = dirtyAnalysis();
  analysis.personas[1] = {
    ...analysis.personas[1],
    angles: [{ ...analysis.personas[1].angles[0], source_quotes: [quote] }],
  };

  const paths = writeArtifacts({ analysis, corpus: CORPUS, root });
  const json = JSON.parse(readFileSync(paths.personasJsonPath, 'utf8'));
  assert.deepEqual(json.personas.find((p) => p.id === 'high').angles[0].source_quotes, [quote]);
  assert.deepEqual(json.health_claim_drops, []);
});

test('writeArtifacts refuses to write an empty persona set rather than blanking the context files', () => {
  const root = mkdtempSync(join(tmpdir(), 'voc-'));
  mkdirSync(join(root, 'data', 'context'), { recursive: true });
  mkdirSync(join(root, 'data', 'reports', 'voice-of-customer'), { recursive: true });
  writeFileSync(join(root, 'data', 'context', 'personas.json'), '{"personas":"LAST MONTH"}', 'utf8');

  const analysis = dirtyAnalysis();
  analysis.personas = analysis.personas.map((p) => ({ ...p, summary: 'Burned through prescription steroids.' }));

  assert.throws(() => writeArtifacts({ analysis, corpus: CORPUS, root }), /health claim/i);
  assert.equal(readFileSync(join(root, 'data', 'context', 'personas.json'), 'utf8'), '{"personas":"LAST MONTH"}',
    'last month\'s artifacts stay in place');
});

test('the analysis prompt tells the model the rule before it costs a call to enforce it', () => {
  const prompt = buildAnalysisPrompt(CORPUS);
  assert.match(prompt, /HEALTH-CLAIM RULE/);
  assert.match(prompt, /eczema/, 'name the disease words so the model can avoid them');
  assert.match(prompt, /steroids/, 'and the drug words');
  assert.match(prompt, /source_quotes` is the ONE exception/, 'without this it would launder quotes to comply');
});

// ── every product group, not only skin (2026-12-28) ─────────────────────────

test('collectCorpus scopes reviews, survey answers and searches to the cluster asked for', async () => {
  const seen = [];
  const corpus = await collectCorpus({
    env: FULL_ENV,
    cluster: 'toothpaste',
    deps: fullDeps({
      fetchReviews: async () => [
        { id: 1, product_handle: 'coconut-lotion', rating: 5, body: 'Great lotion.' },
        { id: 2, product_handle: 'coconut-oil-toothpaste', rating: 4, body: 'Tastes clean.' },
      ],
      fetchZigpoll: async () => [
        ...stubZigpollResponses(),
        { _id: 'zp2', response: 'My dentist mentioned it', valueType: 'dynamic-response', metadata: { shopify_line_items: 'Coconut Oil Toothpaste' } },
      ],
      fetchSerp: async (keyword) => { seen.push(keyword); return isRedditSearch(keyword) ? stubRedditSerpResult() : stubSerpResult(); },
    }),
  });
  assert.equal(corpus.cluster, 'toothpaste');
  const texts = corpus.records.map((r) => r.text);
  assert.ok(texts.includes('Tastes clean.'));
  assert.ok(!texts.includes('Great lotion.'), 'a lotion review is not toothpaste evidence');
  assert.ok(texts.includes('My dentist mentioned it'));
  assert.ok(!texts.includes('Originally found on Amazon'), 'a lotion order is not toothpaste evidence');
  assert.ok(seen.every((k) => !EXTERNAL_QUERIES.includes(k.replace('site:reddit.com ', ''))), 'no skin query runs');
  assert.ok(seen.some((k) => /toothpaste/.test(k)));
});

test('collectCorpus refuses an unknown cluster instead of running skin', async () => {
  await assert.rejects(() => collectCorpus({ env: FULL_ENV, cluster: 'hair', deps: fullDeps() }), /unknown cluster "hair"/);
});

test('writeArtifacts gives a non-skin cluster its own files and leaves the skin files alone', () => {
  const root = mkdtempSync(join(tmpdir(), 'voc-'));
  const ctx = join(root, 'data', 'context');
  mkdirSync(ctx, { recursive: true });
  writeFileSync(join(ctx, 'personas.json'), '{"cluster":"skin"}');

  const paths = writeArtifacts({ analysis: fixtureAnalysis(), corpus: { ...CORPUS, cluster: 'deodorant' }, root });

  assert.match(paths.personasJsonPath, /personas-deodorant\.json$/);
  assert.match(paths.personasMdPath, /personas-deodorant\.md$/);
  assert.match(paths.vocMdPath, /voice-of-customer-deodorant\.md$/);
  assert.equal(readFileSync(join(ctx, 'personas.json'), 'utf8'), '{"cluster":"skin"}', 'the skin file five agents read is untouched');
  const json = JSON.parse(readFileSync(paths.personasJsonPath, 'utf8'));
  assert.equal(json.cluster, 'deodorant');
  assert.deepEqual(json.source_counts, { judgeme: 1, reddit: 1 });
  assert.match(readFileSync(paths.personasMdPath, 'utf8'), /^# Personas — deodorant/);
  assert.ok(existsSync(join(root, 'data', 'reports', 'voice-of-customer', 'deodorant', 'latest.json')));
  assert.ok(!existsSync(join(root, 'data', 'reports', 'voice-of-customer', 'latest.json')), 'the skin summary is not overwritten');
});

test('buildAnalysisPrompt names the cluster, carries its brand rule and flags thin first-party evidence', () => {
  const thin = {
    ...CORPUS,
    cluster: 'deodorant',
    records: [
      CORPUS.records[0],
      CORPUS.records[1],
      { source: 'reddit', id: 'reddit:y', url: 'https://reddit.com/y', handle: null, rating: null, text: 'Gave me a rash.' },
    ],
  };
  const prompt = buildAnalysisPrompt(thin);
  assert.match(prompt, /for the deodorant: coconut oil deodorant/);
  assert.match(prompt, /never an antiperspirant/);
  assert.match(prompt, /THIN FIRST-PARTY EVIDENCE: only 1 of these 3 records/);

  const skin = buildAnalysisPrompt({ ...CORPUS, records: [CORPUS.records[0]] });
  assert.match(skin, /for the skin cluster: coconut lotion/);
  assert.doesNotMatch(skin, /BRAND RULES|THIN FIRST-PARTY/);
  assert.match(buildAnalysisPrompt({ ...CORPUS, cluster: 'toothpaste' }), /Never make a whitening claim/);
});
