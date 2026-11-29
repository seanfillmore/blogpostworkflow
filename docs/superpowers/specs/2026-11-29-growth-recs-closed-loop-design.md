# How-to-grow, closed loop: apply the recommendations and measure them

Date: 2026-11-29. Status: design, awaiting Sean's approval.

## Why

The "How to grow" section of the morning recap (`lib/growth-recs.js`, written by
`agents/recap-reviewer` Unit D at 11:05 UTC, rendered by `agents/daily-summary`
`renderReviewedRecap`) produces 3-5 recommendations a day and nothing acts on them.
Read from the server for 2026-11-12 to 2026-11-29:

- **The same ~5 recommendations repeat daily.** "Add a product block to
  toothpaste-without-sls" appeared on all 18 days; the dove-alternatives title rewrite
  and the non-toxic-body-lotion meta rewrite about 10 times each.
- **Nearly all are `needs-decision`**, including moves an existing agent already does
  (title/meta: `meta-optimizer`; buy box: `featured-product-injector`), because the
  generator does not know what the fleet can do.
- **Some are stale**: "pause Google Ads" kept appearing after every campaign was paused
  on 2026-11-20.

Sean's instruction (CLAUDE.md, recap reviewer): he should see what is working and how to
grow, not homework. This change makes page-level recommendations happen on their own and
reports, over time, whether each one earned anything.

## Goals

1. Page-level recommendations are applied automatically, through the existing
   Optimization Queue and its gates, with no human click.
2. Every applied recommendation is measured at 28 days against a baseline captured
   before the write, and the recap reports the outcome.
3. A running total across all applied recommendations, because single-page revenue at
   this store's volume (~0.5 orders/day) is noise and the aggregate is where a real
   dollar signal appears first.
4. The daily repeat stops: a page with an open recommendation, or inside its 28-day
   measurement window, is not recommended again.

## Non-goals

- Automating ad spend, pricing, offers or the homepage. Those stay as asks to Sean
  (operator decision, 2026-11-29).
- Creating new pages or collections. Not on the action list at all.
- Replacing `meta-optimizer`, the CTR program, or `performance-engine`. Growth items
  compete for the same queue and obey the same gates.
- Quoting a measured dollar figure as a forecast. Dollar ranges stay labelled directional.

## Anti-goals (would be a failure even if it works)

- Bypassing any existing gate: the health-claim gate, product-category gate, length
  gate, the post-edit gate (one material change per page, then 28 days), the CTR
  experiment protection (`lib/ctr-protected.js`), the content-mirror refusal, the winner
  lock, the $0-cluster hold.
- A page being rewritten twice inside 28 days because a recommendation and another agent
  both picked it.
- A verdict reading "no effect" or "$0 earned" when the truth is "too little data". An
  underpowered result must say so.
- Recommendations becoming another daily list of homework under a new heading.

## Constraints from the codebase

- `lib/growth-recs.js` and everything under `agents/recap-reviewer/` are guard files
  (`lib/fix-diff-rules.js`); the morning fix session may not edit them. New modules that
  decide or judge growth actions join that list.
- `decide()` in `lib/queue-autoapply.js` is pure and reads no files; item copy must be on
  the item (or behind `refreshed_html_path`) before the planner sees it. Every queue type
  except `seo-opportunity` carries its copy at creation time.
- `queue-autoapply` caps live applies at 5 a run, oldest first, at scheduler step 4d
  (15:00 UTC). Growth items share that cap.
- Recap-reviewer: no new work starts after 14:30 UTC; one LLM CLI process at a time.
- GA4 `conversions` changed meaning in August 2026; per-page revenue comes from Shopify
  orders (entry page), not GA4.

## Approaches considered

**A. Typed recommendations into the Optimization Queue (CHOSEN).** The generator emits a
typed action for page moves; each becomes a queue item with its copy already generated
and gated; `queue-autoapply` applies it with backup, revert plan, gates and the 5/day
cap; a ledger links item to recommendation and to a 28-day verdict. Reuses the safest
write path in the fleet. Changes land at 15:00 the same day.

**B. Recap-reviewer runs the agents directly at 11:05.** Faster to "done today", but adds
paid calls to a window with a 14:30 cutoff and bypasses the queue's backup/revert
machinery, which would have to be rebuilt. Rejected.

**C. Measure only, keep recommendations as advice.** Does not meet the request. Rejected.

## The design

### 1. Typed recommendations (`lib/growth-recs.js`)

Each recommendation gains an `action`:

| action | what it does | edit kind (post-edit gate) |
|---|---|---|
| `serp-copy` | new SEO title and/or meta description for one page (article, collection, product or page) | `serp` |
| `buy-box` | add the featured-product buy box to one article that lacks one | `enhance` |
| `internal-link` | add one link from article X to commercial page Y (collection or PDP) | `enhance` |
| `ask` | anything else (ads, pricing, offers, homepage, a new idea); shown to Sean, never applied | none |

The model chooses the page **by number from a closed candidate list** (same pattern as
the recap reviewer's removal target), never by free text. The candidate list is built in
code from the inputs already gathered and excludes:

- pages with an open growth-ledger entry (queued, applied and measuring),
- pages refused by `mayEditLivePost(handle, kind)` for that action's kind,
- `ctrProtectedHandles()` for `serp-copy`,
- held clusters (`lib/cluster-hold.js`),
- for `buy-box`: articles that already carry `class="rsc-featured-product"`,
- for `internal-link`: the target must be a live (200, published) collection or PDP.

If no candidate survives for an action, the model is told so and may only `ask`.
`status` (`agent-doing` / `needs-decision`) is derived from `action` in code, not chosen
by the model. Existing number and claim checks on `move`/`evidence` stay.

`ask` recommendations are deduplicated by a normalised key (action topic + named page or
campaign). A repeat ask is shown as "still open since <date>" in one line, not re-argued,
and at most once every 7 days after the first showing.

### 2. Building queue items (`lib/growth-actions.js`, new)

Runs inside Unit D after the recommendations pass their checks, at most **3 page items
per day**.

- **`serp-copy`** → queue trigger `growth-serp`. Copy is generated at creation through
  the same machinery `meta-optimizer` uses: `gateGeneratedCopy` with
  `SEO_COPY_COMPLIANCE_RULE` and `SEO_COPY_LENGTH_RULE`, the distinctness gate
  (`lib/ctr-copy-distinctness.js`) and `unsupportedNumbers`. Surface: editorial for
  articles, commercial (default) for everything else. One retry, then the item is not
  created and the recommendation is downgraded to an `ask` with the reason. Item carries
  `proposed_meta` {seo_title, seo_description, original_title_tag,
  original_description_tag}, `resource_type`, `resource_id`.
- **`buy-box`** → trigger `growth-buy-box`. The injector's card-building logic is run
  for the one handle against the **live** body (not the local mirror) and the result is
  written to a refreshed file referenced by `refreshed_html_path`, with the live body as
  `backup_html_path`. Extracting the card builder from
  `agents/featured-product-injector/index.js` into an importable module is part of the
  work (importing the agent runs it).
- **`internal-link`** → trigger `growth-link`. Built with `lib/internal-link-inject.js`'s
  guarded `injectLink` against the live body; if no safe prose occurrence of the anchor
  exists, no item is created (downgraded to `ask` with the reason).

Every item carries `growth_rec_id` and is written to `data/performance-queue/`.

### 3. Applying (`lib/queue-autoapply.js`, `lib/queue-apply.js`)

- Add the three triggers to `AUTO_APPLY_TRIGGERS`.
- `editKindForItem`: `growth-serp` → `serp`; `growth-buy-box` and `growth-link` →
  `enhance`.
- `growth-serp` applies through the existing metafield path (`publishPageMetaRewrite`,
  generalised from pages to all four resource types via `lib/serp-copy.js`), then calls
  `recordMaterialEdit(handle, 'serp', 'queue-apply')`. It is **not** registered in
  `meta-ab-tracker.json`: that tracker is keyed by search query and `meta-ab-checker`
  resolves blog articles only, so it could neither key nor revert a collection, product
  or page test. The ledger owns the growth title test instead (section 4), for all four
  resource types. Collision with `meta-optimizer` is prevented by the post-edit gate:
  `recordMaterialEdit(…, 'serp')` starts the 28-day window and `meta-optimizer` is a
  gated writer, so it cannot touch the page until the growth test concludes. Conversely
  `ctrProtectedHandles()` keeps growth off pages with an open `meta-optimizer` test.
- `growth-buy-box` / `growth-link` apply through `publishBlogRefresh` with the edit kind
  passed in (today it hardcodes `rewrite`), so the gate check and `recordMaterialEdit`
  use `enhance`. The content-mirror refusal and backup apply unchanged.
- Health-claim refusal, cooldown, `gate_attempts`, oldest-first and the 5/day cap are
  unchanged. A held or refused item stays pending and its ledger entry says why.
- **Holds expire.** A growth item still pending 14 days after creation is dismissed with
  its reason, its ledger entry becomes `expired`, and the page is eligible again. The
  email names each expiry once. (A hold with no expiry is how `PINNED_MIRROR_SLUGS` and
  the six-day held merge became outages.)
- **Articles must resolve locally.** `buy-box` and `internal-link` candidates are limited
  to articles that `resolveArticleHandle` maps to a local post carrying the article id,
  because `publishBlogRefresh` and the content-mirror refusal work from that post.
  Legacy articles without one are excluded from candidates and counted, never written
  around the mirror gate.

### 4. The ledger (`lib/growth-ledger.js`, new)

`data/reports/growth-ledger/ledger.json`, gitignored, server-only, added to the
`server-state` offsite backup set (it cannot be regenerated). An unreadable ledger
throws rather than being treated as empty (empty would re-recommend everything).

One entry per recommendation that became a queue item:

```
{ id, created_at, action, handle, url, move, dollars_low, dollars_high,
  queue_item, status: queued|applied|held|refused|reverted|concluded,
  status_reason, applied_at,
  baseline: { window, clicks, impressions, ctr, position, revenue, orders },
  verdict: { at, window, clicks, impressions, ctr, position, revenue, orders,
             label: improved|regressed|no_change|underpowered, deltas } }
```

- Status moves from queue state, read each morning by Unit D (the queue item's status,
  `applied_at`, `health_gate`, skip reasons, and meta-ab-tracker `outcome` for reverts).
- **Baseline** is captured at enqueue time: GSC page clicks/impressions/CTR/position over
  the 28 days before, from `data/snapshots/gsc` (page URL through `gscPageUrl`), and
  entry-page revenue and order count over the same 28 days from Shopify order
  attribution in `data/snapshots/shopify`.
- **Verdict** is computed when `applied_at + 28 days` has passed, same fields over the 28
  days after `applied_at`. Revenue is reported as a delta and never decides the label.
  - `serp-copy`: decided by `lib/meta-ab-decision.js`'s `decideOutcome` (the same pure
    rule `meta-ab-checker` uses: symmetric dead-band, control drift from
    `gsc.getBlogPerformanceForRange`, position tolerance → `confounded`, power floor →
    `underpowered`), so a growth title and a `meta-optimizer` title are judged by one
    rule. A `regressed`/revert outcome restores the stored `original_title_tag` /
    `original_description_tag` (or deletes a tag that did not exist) via
    `serpRevertOps`, for any of the four resource types, and the entry becomes
    `reverted`. `confounded` and `underpowered` neither conclude nor revert; the entry
    is re-checked weekly up to 56 days, then concluded with that label.
  - `buy-box` / `internal-link`: `lib/change-log/verdict.js` thresholds (±25% clicks,
    ±20% CTR) with its 64-click floor; below it the label is `underpowered`, never
    `no_change`. Never reverted (see my calls).
- If Unit D is skipped or deferred (past the 14:30 cutoff), no items are created and no
  verdicts computed that day; the report says so and the next run catches up, since
  verdicts are keyed on dates, not on the run.
- **Running totals**: count by label, summed click delta and summed revenue delta across
  all concluded entries, plus the same for entries still measuring (clicks so far).

### 5. The email (`agents/daily-summary` `renderReviewedRecap`)

"How to grow" keeps its place. Each page recommendation now reads "Queued, applies
today" (or why it is held); `ask` items read "Needs you", with repeats as one "still open
since" line.

New block below it, **"What we did and what it earned"**:

- applied since the last email (page, what changed),
- measuring: N changes, earliest verdict date,
- verdicts landed since the last email: page, change, clicks and CTR before/after,
  revenue before/after (directional), label,
- running total since the first growth change: improved / regressed / underpowered
  counts, net clicks, net revenue (directional).

Rendered only when there is something to say; never an empty header. The fallback recap
(no valid review) omits the block.

## Decided by Sean

- Page-level moves are automated; ads, pricing, offers and homepage stay as asks.
- Approach A (Optimization Queue).

## My calls (correct any)

- Three page actions only: SERP copy, buy box, internal link. Body rewrites stay with
  `performance-engine` and `refresh-runner`.
- At most 3 growth items enqueued a day; they share the existing 5/day apply cap.
- A losing title is auto-reverted by the ledger, judged by the same rule as
  `meta-ab-checker`, on all four page types. A regressed buy box or link is reported, not
  reverted: both add a purchase path and a regression there is far more likely noise
  than harm.
- Growth title tests live in the ledger, not `meta-ab-tracker.json`.
- Pending growth items expire after 14 days; legacy articles with no local post are not
  candidates for buy box or links.
- Clicks and CTR decide the verdict; revenue is shown, directional, and summed.
- Per-page revenue from Shopify entry-page attribution, not GA4.

## Left to the builder

- Exact candidate-list size per action and how it is ranked before the model sees it.
- Ask dedupe key normalisation.
- File layout of the extracted buy-box builder.
- Test fixtures and the shape of the ledger rollup function.
