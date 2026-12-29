// agents/pdp-builder/lib/load-foundation.js
import { readFileSync, existsSync } from 'node:fs';
import { vocForCopy, wiredExtraVocClusters, vocContextFiles } from '../../../lib/voice-of-customer.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = join(__dirname, '..', '..', '..');

/**
 * Loads the foundation content from disk.
 *
 * Returns:
 *   {
 *     voice:                string  // raw markdown of data/brand/voice-and-pov.md
 *     clusterPOVs:          string  // raw markdown of data/brand/cluster-povs.md
 *     ingredientStories:    object  // parsed JSON of data/brand/ingredient-stories.json
 *     comparisonFramework:  string  // raw markdown of data/brand/comparison-framework.md
 *     founderNarrative:     string  // raw markdown of data/brand/founder-narrative.md
 *     ingredientsByCluster: object  // parsed JSON of config/ingredients.json (existing source-of-truth)
 *     voiceOfCustomer:      string  // raw markdown, '' when the VOC agent has not run yet
 *   }
 *
 * Throws (loud failure) if any required file is missing or malformed.
 * The caller never publishes without the foundation in hand — falling back
 * to defaults would let mass-market copy slip through.
 */
export function loadFoundation({ root = DEFAULT_ROOT } = {}) {
  const required = [
    { path: join(root, 'data', 'brand', 'voice-and-pov.md'),         key: 'voice',               type: 'text' },
    { path: join(root, 'data', 'brand', 'cluster-povs.md'),          key: 'clusterPOVs',         type: 'text' },
    { path: join(root, 'data', 'brand', 'ingredient-stories.json'),  key: 'ingredientStories',   type: 'json' },
    { path: join(root, 'data', 'brand', 'comparison-framework.md'),  key: 'comparisonFramework', type: 'text' },
    { path: join(root, 'data', 'brand', 'founder-narrative.md'),     key: 'founderNarrative',    type: 'text' },
    { path: join(root, 'config', 'ingredients.json'),                key: 'ingredientsByCluster', type: 'json' },
  ];

  const out = {};
  for (const file of required) {
    if (!existsSync(file.path)) {
      throw new Error(`Foundation missing: ${file.path}`);
    }
    let raw;
    try {
      raw = readFileSync(file.path, 'utf8');
    } catch (e) {
      throw new Error(`Foundation unreadable (${file.path}): ${e.message}`);
    }
    if (file.type === 'json') {
      try {
        out[file.key] = JSON.parse(raw);
      } catch (e) {
        throw new Error(`Foundation malformed (${file.path}): ${e.message}`);
      }
    } else {
      out[file.key] = raw;
    }
  }

  // Optional foundation files. Unlike `required` above these must never throw —
  // voice-of-customer.md does not exist until agents/voice-of-customer has run,
  // and pdp-builder has to keep working before and after that.
  const optional = [
    { path: join(root, 'data', 'context', 'voice-of-customer.md'), key: 'voiceOfCustomer', type: 'text' },
  ];
  for (const file of optional) {
    const raw = existsSync(file.path) ? readFileSync(file.path, 'utf8') : '';
    // voice-of-customer.md is handed WHOLE to the PDP copy prompt, so it goes
    // through the health-claims gate on the way out. The file on disk keeps its
    // research intact; what reaches a copy model does not name conditions.
    out[file.key] = file.key === 'voiceOfCustomer' ? vocForCopy(raw) : raw;
  }

  // The research for each wired product group other than skin (toothpaste since
  // 2026-12-28), keyed by cluster. Same gate, same never-throw rule; a group
  // whose file is absent is simply not in the map.
  out.voiceOfCustomerByCluster = {};
  for (const key of wiredExtraVocClusters()) {
    const path = join(root, 'data', 'context', vocContextFiles(key).vocMd);
    const text = existsSync(path) ? vocForCopy(readFileSync(path, 'utf8')).trim() : '';
    if (text) out.voiceOfCustomerByCluster[key] = text;
  }
  return out;
}
