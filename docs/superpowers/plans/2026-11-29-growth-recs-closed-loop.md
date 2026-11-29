# How-to-grow Closed Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Page-level "How to grow" recommendations become Optimization Queue items that `queue-autoapply` applies, and a ledger measures each one at 28 days and reports it in the recap email.

**Architecture:** `lib/growth-candidates.js` builds a closed, gated list of pages per action; `lib/growth-recs.js` asks the model to pick from it by number; `lib/growth-actions.js` turns picks into queue items with copy already generated and gated; `lib/queue-autoapply.js`/`lib/queue-apply.js` apply them; `lib/growth-ledger.js` records baselines, follows queue state, computes verdicts and reverts losing titles; `agents/recap-reviewer` Unit D orchestrates; `agents/daily-summary` renders.

**Tech Stack:** Node 22 ESM, `node:test`, existing libs (`lib/post-edit-gate.js`, `lib/ctr-protected.js`, `lib/cluster-hold.js`, `lib/seo-copy-gate-loop.js`, `lib/serp-copy.js`, `lib/meta-ab-decision.js`, `lib/internal-link-inject.js`, `lib/change-log/snapshots.js`).

**Spec:** `docs/superpowers/specs/2026-11-29-growth-recs-closed-loop-design.md`

## Global Constraints

- Work in worktree `.claude/worktrees/growth-loop`, branch `feature/growth-recs-closed-loop`. Run `nvm use` (Node 22). Check the **cancelled** count in test output, not only fail.
- Never import `@anthropic-ai/sdk`; LLM calls go through `lib/anthropic.js`; model tiers from `config/llm-models.js` (copy writing = `standard`, rec generation stays `flagship`).
- Never import `lib/shopify.js` at module top level in a lib that tests import (it throws without OAuth): inject Shopify functions as `deps`.
- Importing an agent must not run it (`isDirectRun`).
- No em dashes in any generated copy.
- Actions: `serp-copy` (kind `serp`), `buy-box` (kind `enhance`), `internal-link` (kind `enhance`), `ask` (never applied).
- Queue triggers: `growth-serp`, `growth-buy-box`, `growth-link`. At most **3** growth items enqueued per day. Existing 5/day apply cap unchanged.
- Pending growth items expire **14** days after `created_at`.
- Ledger: `data/reports/growth-ledger/ledger.json`, gitignored, in the `server-state` offsite backup set; unreadable ledger THROWS.
- Measurement window **28** days before / after `applied_at`. buy-box/link labels: ±25% clicks, ±20% CTR, `underpowered` below **64** baseline-or-current clicks. serp-copy labels from `decideOutcome`; `confounded`/`underpowered` re-checked until **56** days, then concluded with that label.
- Revenue = Shopify entry-page revenue from `data/snapshots/shopify/*.json` `attribution.orders[]` (`landingPath` equals page path, `countsAsRevenue` true, sum `total`). Never GA4. Revenue never decides a label.
- Ask repeats: shown as "still open since <date>", at most once per 7 days after first shown.
- `notify()` severity: nothing here uses `status: 'error'` for a finding or `immediate: true`.

## Review Focus

1. **A page touched by another agent between enqueue and apply** (edit gate now refuses): item stays pending, ledger shows `held` with the gate reason, and it expires at 14 days instead of sitting forever. Test in Task 5 and Task 3.
2. **No candidates at all** (every page locked/in window/protected): the model may only return `ask` recs and no queue items are created; the section still renders. Test in Task 2 and Task 4.
3. **Snapshots missing for part of a window** (server gap): a verdict over a window with fewer than 20 of 28 GSC snapshot days is `underpowered`, never `regressed`. Test in Task 1.
4. **The model returns a candidate number out of range or a duplicate page**: that rec is dropped with the reason, not mapped to the wrong page. Test in Task 4.
5. **A queue item file deleted by hand**: ledger entry becomes `expired` with reason `queue item missing`, never crashes Unit D. Test in Task 3.

---

### Task 1: Ledger store, baseline and verdict math (`lib/growth-ledger.js`)

**Files:**
- Create: `lib/growth-ledger.js`
- Test: `tests/lib/growth-ledger.test.js`

**Interfaces:**
- Produces:
  - `LEDGER_PATH(root): string` → `<root>/data/reports/growth-ledger/ledger.json`
  - `loadLedger(root): {entries: Entry[]}` (missing file → `{entries: []}`; unparseable → throws)
  - `saveLedger(root, ledger): void` (temp file + rename)
  - `newEntry({rec, action, handle, url, resourceType, queueItem, baseline, now}): Entry` (`id` = `gr-<yyyy-mm-dd>-<handle>-<action>`, `status:'queued'`)
  - `measurePage({root, url, path, fromDate, toDate}): {window:{from,to}, days, clicks, impressions, ctr, position, revenue, orders}` using `aggregateGSCForUrl` (url passed through `gscPageUrl`) and Shopify snapshots; `days` = GSC snapshot files found
  - `enhanceVerdict(baseline, current): {label, deltas}` labels `improved|regressed|no_change|underpowered`
  - `rollup(entries): {applied, measuring, byLabel:{improved,regressed,no_change,underpowered,confounded,reverted}, netClicks, netRevenue, measuringClicks}`
  - `openHandles(entries): Set<string>` handles with status in `queued|held|applied` (applied and not concluded)

- [ ] **Step 1: Write failing tests** in `tests/lib/growth-ledger.test.js`:
  - `loadLedger` returns `{entries: []}` for a missing file and throws on `"{not json"`.
  - `enhanceVerdict({clicks:100,ctr:0.01,days:28},{clicks:130,ctr:0.0125,days:28}).label === 'improved'`; `{clicks:70}` vs 100 → `'regressed'`; 100 → 110 → `'no_change'`; `{clicks:30}` vs `{clicks:40}` → `'underpowered'`; current `days:19` with large gain → `'underpowered'` (Review Focus 3).
  - `measurePage` over a temp root with two GSC snapshots (`topPages:[{page:'https://www.realskincare.com/blogs/news/x',clicks:3,impressions:100,position:8}]`) and one Shopify snapshot (`attribution.orders:[{landingPath:'/blogs/news/x',total:40,countsAsRevenue:true},{landingPath:'/',total:9,countsAsRevenue:true}]`) returns `clicks:6, impressions:200, revenue:40, orders:1, days:2`, given a myshopify URL.
  - `rollup` sums `netClicks` = Σ(verdict.clicks − baseline.clicks) over concluded entries and counts `reverted` separately.
  - `openHandles` includes queued/held/applied-unconcluded and excludes concluded/expired/reverted.
- [ ] **Step 2: Run** `node --test tests/lib/growth-ledger.test.js` → FAIL (module not found).
- [ ] **Step 3: Implement** `lib/growth-ledger.js`. Read Shopify snapshot files by their filename date within `[fromDate, toDate]`. CTR delta compared relatively (`(cur-base)/base`), clicks likewise; improved if clicks ≥ +25% or CTR ≥ +20% with neither regressing past −25%/−20%; regressed if clicks ≤ −25% or CTR ≤ −20%.
- [ ] **Step 4: Run** the test file → PASS, cancelled 0.
- [ ] **Step 5: Commit** `feat(growth): ledger store, page measurement and verdict math`.

### Task 2: Candidate pages (`lib/growth-candidates.js`)

**Files:**
- Create: `lib/growth-candidates.js`
- Test: `tests/lib/growth-candidates.test.js`

**Interfaces:**
- Consumes: `openHandles` (Task 1).
- Produces:
  - `pageFromUrl(url): {handle, path, resourceType:'article'|'collection'|'product'|'page'}|null`
  - `candidateUrls(inputs): string[]` — union, in order, of page URLs in `inputs.seo_impact.{top_revenue,not_converting,top_growth}`, `inputs.quick_wins` rows, `inputs.gsc_opportunity` rows (any field named `page`/`url`), deduped by path.
  - `buildCandidates(inputs, facts): {serp: Cand[], buyBox: Cand[], link: {sources: Cand[], targets: Cand[]}, excluded: {handle, action, reason}[]}` where `Cand = {n, handle, path, url, resourceType}` numbered from 1 per list, max **12** per list. `facts = { open:Set, mayEdit:(handle,kind)=>{allowed,reason}, ctrProtected:Set, heldClusters:Set, clusterOf:(text)=>string|null, hasBuyBox:(handle)=>boolean|null, hasLocalPost:(handle)=>boolean, liveTargets:Set<path> }`.
  - Rules: drop if `open.has(handle)`; serp drops `ctrProtected` and `mayEdit(h,'serp')` refusals; buy-box only `article`, drops `hasBuyBox !== false`, `!hasLocalPost`, `mayEdit(h,'enhance')` refusals; link sources = articles with local post and enhance allowed; link targets = collections/products whose path is in `liveTargets`; all drop held clusters. Every drop recorded in `excluded`.
- [ ] **Step 1: Write failing tests**: each drop rule above with one fixture each; numbering restarts at 1 per list; 13 eligible URLs → 12 kept; all pages excluded → every list empty (Review Focus 2); `/collections/x/products/y` maps to product `y`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** (pure; no fs).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(growth): closed candidate lists per action`.

### Task 3: Ledger sync with the queue, expiry, verdict scheduling and title revert (`lib/growth-ledger.js` cont.)

**Files:**
- Modify: `lib/growth-ledger.js`
- Test: `tests/lib/growth-ledger-sync.test.js`

**Interfaces:**
- Consumes: Task 1 functions; `decideOutcome` (`lib/meta-ab-decision.js`); `serpRevertOps` (`lib/serp-copy.js`).
- Produces:
  - `EXPIRE_DAYS = 14`, `MEASURE_DAYS = 28`, `RECHECK_LIMIT_DAYS = 56`
  - `syncWithQueue(entries, readItem:(file)=>item|null, now): {entries, events: {id, kind:'applied'|'held'|'expired'|'refused', reason}[], expireItems: string[]}` — item `status` `published|applied` → entry `applied` with `applied_at` (item `published_at`/`applied_at`); pending with `autoapply.last_skip_reason` or `health_gate` → `held` + reason; pending older than 14 days → entry `expired`, item file listed in `expireItems`; missing item → `expired`, reason `queue item missing` (Review Focus 5).
  - `async concludeDue(entries, deps, now): {entries, events}` — for `applied` entries with `applied_at + 28d <= now`: `current = deps.measure(entry)`; serp-copy → `decideOutcome({baselineCtr, currentCtr, controlDrift: await deps.controlDrift(baselineWindow, currentWindow), baselinePosition, currentPosition, impressionsPerArm: current.impressions})`; `shouldRevert` → `await deps.revertSerp(entry)` then status `reverted`; `confounded|underpowered` before 56 days → stay `applied`, set `last_checked_at`; else `concluded` with label. Others → `enhanceVerdict`, `concluded`. A thrown `deps.measure` leaves the entry untouched and records an event.
  - `revertSerpOps(entry, currentMetafields)` = `serpRevertOps({originalTitleTag: entry.original_title_tag, originalDescriptionTag: entry.original_description_tag}, currentMetafields)`.
- [ ] **Step 1: Write failing tests**: each status transition above; expiry at day 14 lists the item file; serp regression calls `revertSerp` once and marks `reverted`; serp `underpowered` at day 30 stays applied, at day 57 concludes `underpowered`; buy-box concludes with `enhanceVerdict` label; a throwing `measure` leaves the entry `applied`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** Task 1 and 3 test files → PASS.
- [ ] **Step 5: Commit** `feat(growth): ledger follows queue state, expires holds, concludes and reverts`.

### Task 4: Typed recommendations (`lib/growth-recs.js`)

**Files:**
- Modify: `lib/growth-recs.js`
- Test: `tests/lib/growth-recs.test.js` (extend; keep existing tests passing, updating fixtures to the new shape)

**Interfaces:**
- Consumes: `buildCandidates` output (Task 2).
- Produces:
  - Rec shape: `{action:'serp-copy'|'buy-box'|'internal-link'|'ask', candidate?:number, target?:number, anchor?:string, move, evidence, dollars_low, dollars_high}`; after validation the lib adds `page:Cand`, `targetPage?:Cand`, `status` (`agent-doing` for page actions, `needs-decision` for ask) and `ask_key` (ask only).
  - `generateGrowthRecs({inputs, candidates, client})` — candidates rendered into the user message as numbered lists per action with the line "If a list is empty you may not use that action"; model no longer returns `status`.
  - `growthRecProblems(rec, inputsText, inputsObj, candidates)` adds: unknown action; page action without a valid `candidate` number in its list (Review Focus 4); `internal-link` needs `target` in targets and a non-empty `anchor` of ≤ 6 words; the same page used twice in one reply (second is the problem).
  - `askKey(rec): string` — lowercase, from the first `/path` or quoted campaign name in `move`, else the first 6 content words of `move`.
  - `filterRepeatAsks(recs, askHistory:{[key]:{first_shown, last_shown}}, now): {recs, history}` — an ask seen within 7 days is removed; one seen earlier keeps rendering with `since: first_shown`. History is stored in the ledger file under `asks`.
- [ ] **Step 1: Write failing tests**: out-of-range `candidate` → problem naming the number; duplicate page → problem; `ask` with no candidate passes; `status` is derived (model-supplied `status` ignored); empty candidate lists produce a prompt containing "may not use"; `filterRepeatAsks` hides a 3-day-old repeat and shows an 8-day-old one with `since`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Update `GROWTH_PROMPT`: drop the `status` rule; describe the four actions and that page actions must cite a candidate number; ads, pricing, offers and homepage are always `ask`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(growth): typed recommendations picked from closed candidate lists`.

### Task 5: Queue triggers and apply paths (`lib/queue-autoapply.js`, `lib/queue-apply.js`)

**Files:**
- Modify: `lib/queue-autoapply.js`, `lib/queue-apply.js`, `agents/queue-autoapply/index.js` (only if its gate builder needs the new kinds passed through)
- Test: `tests/lib/queue-autoapply.test.js`, `tests/lib/queue-apply.test.js` (extend)

**Interfaces:**
- Produces:
  - `AUTO_APPLY_TRIGGERS` gains `growth-serp`, `growth-buy-box`, `growth-link`.
  - `editKindForItem`: `growth-serp` → `serp`, `growth-buy-box`/`growth-link` → `enhance`.
  - `RESOURCE_PATH = {article:'articles', collection:'collections', product:'products', page:'pages'}` (verify the Admin REST metafield resource names used by `lib/shopify.js` `upsertMetafield`; collections use `custom_collections`/`smart_collections` per `item.collection_kind`).
  - `publishSerpMeta(item, deps)` for `growth-serp`: requires `item.proposed_meta.{seo_title|seo_description}`, `item.resource_type`, `item.resource_id`; checks `mayEditLivePost(item.slug,'serp')` (throw `PostEditGateError`); writes `title_tag`/`description_tag`; `recordMaterialEdit(item.slug,'serp','queue-apply')`.
  - `publishBlogRefresh(item, deps, { kind = 'rewrite' } = {})`: gate check and `recordMaterialEdit` use `kind`; `last_refreshed_at` is stamped only when `kind === 'rewrite'`. `applyItem` routes `growth-buy-box`/`growth-link` with `{kind:'enhance'}`.
  - `growthExpired(item, now): boolean` (trigger starts `growth-`, `status:'pending'`, `created_at` older than 14 days); `decide()` returns `{action:'dismiss', reason:'growth item expired after 14 days: <last skip reason>'}` for it, before the edit-gate check.
- [ ] **Step 1: Write failing tests**: `decide` applies a pending `growth-serp` with an allowing gate; skips it with a refusing gate (Review Focus 1); dismisses a 15-day-old pending growth item; `applyItem` on `growth-serp` with stub deps writes both metafields to the right resource and records `serp`; a refusing gate throws `PostEditGateError` and writes nothing; `growth-buy-box` calls `mayEditLivePost(..., 'enhance')`, records `enhance`, and does not stamp `last_refreshed_at`; existing `quick-win` path still records `rewrite`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test tests/lib/queue-autoapply.test.js tests/lib/queue-apply.test.js tests/lib/queue-apply-health-gate.test.js` → PASS.
- [ ] **Step 5: Commit** `feat(queue): growth-serp, growth-buy-box and growth-link triggers`.

### Task 6: Building queue items (`lib/growth-actions.js`, buy-box extraction)

**Files:**
- Modify: `agents/featured-product-injector/index.js` — export `injectIntoHtml`, with `getProducts` injectable via `postMeta`-independent option `{ getProducts }` (default: dynamic import as today). Confirm the bottom-of-file `main()` call is `isDirectRun`-guarded; add the guard if not.
- Create: `lib/growth-actions.js`
- Test: `tests/lib/growth-actions.test.js`

**Interfaces:**
- Consumes: validated recs (Task 4), `newEntry`/`measurePage` (Task 1), triggers (Task 5).
- Produces:
  - `MAX_GROWTH_ITEMS_PER_DAY = 3`
  - `async buildGrowthItems(recs, deps, now): {items: Item[], entries: Entry[], downgraded: {rec, reason}[]}` — takes page recs in order up to 3. `deps = { liveBody(handle)→{html, articleId, blogId}, resourceFor(page)→{resourceId, collectionKind?, metafields}, generateSerpCopy(page, rec)→{seo_title, seo_description}|{error}, injectBuyBox(html, postMeta)→{html, skipped, reason}, postMetaFor(handle)→meta|null, measure(page)→baseline, writeFile(path, text), queueDir, refreshDir }`.
  - serp: item `{trigger:'growth-serp', slug:handle, status:'pending', created_at, resource_type, resource_id, collection_kind?, proposed_meta:{seo_title, seo_description, original_title_tag, original_description_tag}, growth_rec_id, summary:{what_changed, why:rec.evidence}}`. `original_*` read from current metafields.
  - buy-box / link: write `<refreshDir>/<handle>-growth-<date>.html` (new body) and `-backup.html` (live body); item `{trigger:'growth-buy-box'|'growth-link', slug, refreshed_html_path, backup_html_path, ...}`. Link uses `injectLink(html, rec.anchor, targetPage.url, targetTitle)`; `applied:false` → downgraded with reason `no safe prose occurrence of "<anchor>"`. Buy-box `skipped` → downgraded with its reason.
  - Every failure downgrades the rec to `ask`-like display (`status:'needs-decision'`, `downgraded_reason`) and creates nothing.
  - `generateSerpCopy` real implementation (exported `makeSerpCopyGenerator({client})`): one `standard` model call through `gateGeneratedCopy` with `SEO_COPY_COMPLIANCE_RULE`, `SEO_COPY_LENGTH_RULE`, surface `EDITORIAL_SURFACE` for articles else default, `extraChecks` = `assessDistinctness` against current title/description and `unsupportedNumbers` against the live body; em dashes stripped with `stripEmDashes`.
- [ ] **Step 1: Write failing tests** with stub deps: 5 page recs → 3 items; serp item carries originals from metafields; generator `{error}` → downgraded, no item; link with absent anchor → downgraded; buy-box writes both files and an item pointing at them; each item has a matching ledger entry with the baseline from `deps.measure`; `ask` recs are passed through untouched.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Item filename: `<queueDir>/growth-<action>-<handle>-<yyyymmdd>.json`.
- [ ] **Step 4: Run** → PASS; also `node --test tests/agents/` for the injector's existing tests.
- [ ] **Step 5: Commit** `feat(growth): turn recommendations into gated queue items`.

### Task 7: Unit D orchestration (`agents/recap-reviewer`)

**Files:**
- Modify: `agents/recap-reviewer/index.js` (Unit D block), `agents/recap-reviewer/real-deps.js`
- Test: `tests/agents/recap-reviewer-growth.test.js` (follow the existing recap-reviewer test pattern of injected deps)

**Interfaces:**
- Consumes: everything above.
- Produces: `report.growth = { recs, dropped, reason?, candidatesExcluded: number, queued: [{id, handle, action}], downgraded: [...], ledger: { events, rollup, concludedToday: Entry[], appliedSinceLast: Entry[] } }`.
- Unit D order, inside the existing `pastCutoff()` guard and try/catch: (1) `loadLedger`; (2) `syncWithQueue` and dismiss `expireItems` (only with `--apply`); (3) `concludeDue` (with `--apply`; dry run computes but does not revert or save); (4) gather inputs, `buildCandidates`, `generateGrowthRecs`, `filterRepeatAsks`; (5) `buildGrowthItems` and write items (only with `--apply`); (6) append entries, `saveLedger` (only with `--apply`). A failure in any one step records its message in `report.growth.reason` and does not stop the others that do not depend on it.
- `real-deps.js` supplies: `mayEditLivePost`, `ctrProtectedHandles(ROOT)`, held clusters from `loadClusterHold`, `hasBuyBox` from local `content.html` (`includes('rsc-featured-product')`, null if no file), `hasLocalPost` via `resolveArticleHandle` + `shopify_article_id`, `liveTargets` from published collections/products (dynamic `lib/shopify.js` import), Shopify metafield read/write/delete, `gsc.getBlogPerformanceForRange` for control drift (returns `ctr`), `measurePage`.
- [ ] **Step 1: Write failing tests**: dry run writes no ledger and no queue file; apply run writes 1 item + ledger entry for 1 serp rec; past cutoff → reason `DEFERRED` and ledger untouched; a throwing `concludeDue` still lets recs generate and sets a reason.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test tests/agents/recap-reviewer*.test.js` → PASS.
- [ ] **Step 5: Commit** `feat(recap-reviewer): Unit D queues growth items and measures them`.

### Task 8: Email rendering (`agents/daily-summary`)

**Files:**
- Modify: `agents/daily-summary/index.js` (`renderReviewedRecap`, growth block ~line 1508)
- Test: `tests/agents/daily-summary-growth.test.js` (or extend the existing reviewed-recap test)

**Interfaces:**
- Consumes: `report.growth` shape from Task 7.
- Produces, exact copy:
  - Per page rec status line: `Queued, applies today` / `Held: <reason>` / `Not queued: <downgraded_reason>`; ask: `Needs you`, repeat ask: one line `Still open since <since>: <move>`.
  - New section after Recommendations, title `&#128200; What we did and what it earned`, rendered only if any of: appliedSinceLast, concludedToday, rollup.measuring > 0, expired events. Lines: `Applied: <handle> (<action label>)`; `Measuring: <N> changes, first verdict <date>`; per verdict `<handle>: clicks <b> to <c>, CTR <b%> to <c%>, revenue $<b> to $<c> (directional), <label>` with `reverted` reading `title reverted`; `Expired: <handle> after 14 days (<reason>)`; running total `Since the first change: <i> improved, <r> regressed, <u> not enough data, <rev> reverted. Net clicks <+n>, net revenue $<+n> (directional).`
  - Action labels: `serp-copy` → `search title and description`, `buy-box` → `buy box`, `internal-link` → `link to <target handle>`.
  - Fallback recap (no valid review) renders neither change.
- [ ] **Step 1: Write failing tests**: each line above from a fixture; the section is absent when the ledger block is empty; no em dash in rendered growth HTML.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(daily-summary): render queued growth items and their measured results`.

### Task 9: Guards, ignore, backup, docs

**Files:**
- Modify: `lib/fix-diff-rules.js` (`GUARD_FILES` += `lib/growth-ledger.js`, `lib/growth-candidates.js`, `lib/growth-actions.js`), `.gitignore` (`data/reports/growth-ledger/`), `scripts/backup-snapshots-offsite.sh` (`SERVER_STATE_PATHS` += `data/reports/growth-ledger`), `CLAUDE.md` (one paragraph under the recap reviewer section: "How to grow is closed-loop" stating actions, triggers, caps, expiry, ledger path, verdict rules, revert rule), `agents/recap-reviewer/README.md` (Unit D row).
- Test: extend the existing fix-diff-rules test to assert the three files are protected; add `tests/repo/growth-ledger-ignored.test.js` asserting `git check-ignore data/reports/growth-ledger/ledger.json` succeeds.

- [ ] **Step 1: Write failing tests.**
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** full suite `npm test 2>&1 | tail -15` and compare failing names against `origin/main` baseline: no new failures, cancelled 0.
- [ ] **Step 5: Commit** `chore(growth): guard files, gitignore, offsite backup, docs`.
