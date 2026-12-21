import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_PASSWORD ||= 'dGVzdA==';
const { queryGemini } = await import('../../lib/llm-clients.js');

// DataForSEO retired gemini-2.5-flash from llm_responses: every Gemini citation query
// came back 40501 Invalid Field (DataForSEO emailed Sean 2026-12-06 and 2026-12-13).
// Its /ai_optimization/gemini/llm_responses/models list on 2026-12-21 offers
// gemini-3.8-flash, which Culina's ai-visibility already uses with web search.
test('queryGemini asks DataForSEO for a Gemini model it still offers', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body)[0] });
    return { ok: true, json: async () => ({ status_code: 20000, tasks: [{ status_code: 20000, result: [{ items: [{ sections: [{ type: 'text', text: 'ok' }] }] }] }] }) };
  };
  try {
    const r = await queryGemini('best natural deodorant');
    assert.equal(r.error, null);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.match(sent[0].url, /\/ai_optimization\/gemini\/llm_responses\/live$/);
  assert.equal(sent[0].body.model_name, 'gemini-3.8-flash');
  assert.equal(sent[0].body.web_search, true);
});
