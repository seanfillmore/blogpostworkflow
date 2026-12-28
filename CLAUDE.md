# SEO Claude Team

A fleet of AI agents that grow **Shopify revenue** for **Real Skin Care** (natural deodorants, body care, oral care, lip balm) on `realskincare.com`, using SEO as the means. RSC also sells on Amazon, sharing a seller account with a sister brand, **Culina** (cast iron / griddle care). This codebase's Shopify, content and SEO pipelines are RSC-only. The standing Culina exceptions are Amazon PPC auditing, the monthly report and stock alerts, inbound shipments, and the weekly Brand Analytics split (this server downloads the shared-account report once and writes a Culina file that the Culina fleet fetches).

**This file holds the rules most tasks need. The history, measurements and per-agent detail live in `docs/claude/` (index at the bottom). Before changing an area, read its file.**

## Prime Directive: revenue

The purpose of this project is to generate revenue for the Shopify store. SEO is the means. Before building or optimizing anything, answer: **how does this convert traffic to sales?**

- **Commercial pages first, but do not multiply them.** A collection exists only where a category holds 2 or more distinct products. Single-product categories are PDP-only. Never create a collection to chase a keyword.
- **Every page that earns traffic needs a conversion path**: an above-the-fold link to the relevant collection or PDP, plus a working buy box.
- **Measure in dollars, and say which dollars.** In `data/reports/seo-impact/latest.json`, `product_revenue_all_channels` is what a CATEGORY SOLD (order line items); `entry_page_organic_revenue` is what a PAGE EARNED (organic, entry-page credited). Never use one for the other's question.
- **CTR and conversion are first-class.** Closing those two leaks beats chasing new keywords.

## Brand facts (never drift)

| Brand | Products | Notes |
|---|---|---|
| Real Skin Care | Coconut-oil deodorants, lotions, body cream, toothpaste, lip balm, hand soap | Brand Registered on Amazon |
| Culina | Cast iron / Blackstone griddle soap, scrub, oil, kits | Brand Registry active since 2026-10-08; earlier BA/SQP data is unreliable |

- **RSC sells a DEODORANT, never an ANTIPERSPIRANT** (an antiperspirant is an FDA OTC drug). Ranking for the query and discussing the category is fine; describing OUR product with the word is not. Do not rename a slug that contains it.
- **No whitening claims** for the toothpaste, on any surface.
- **"Safe for kids" is a brand fact.** Never gate, soften or remove it.
- **Naming a condition is not claiming to fix it.** An article may be about eczema or cavities; no copy may say our product heals, cures, treats or prevents anything. Commercial surfaces (product, collection, ad, buy box) are stricter than editorial ones.
- **Commercial copy may name only ingredients in `config/ingredients.json`.**
- Classify shared-account ASINs by title: contains `culina` or `cast iron` → Culina; everything else → RSC.

## Development rules (non-negotiable)

1. **Always work on a branch**, `feature/<name>` or `fix/<name>`. Never commit to `main`.
2. **Always merge via pull request** (`gh pr create`). No local fast-forward or squash, no pushing to `main`.
3. **Test locally before pushing to the server.** Node is pinned to **22 LTS** (`nvm use`). In test output check the **cancelled** count, not only fail.
4. **Test a fix on one post before bulk-applying**, end to end (edit → upload → check live).
5. **These rules apply even for one-line fixes.**
6. **Never work in the main checkout. Take a worktree**, branched from `origin/main`:

```bash
scripts/new-worktree.sh <name> [branch-name]     # symlinks .env + node_modules
cd .claude/worktrees/<name>                       # commit and open the PR from here
git worktree remove .claude/worktrees/<name>      # after the PR merges
```

Before committing, re-check `git branch --show-current`. Run output a worktree produced locally must be archived out of it first (`lib/archive-run-output.js`).

**THIS REPOSITORY IS PUBLIC.** Never commit contact data, customer data or credentials (`data/press/`, `data/founder-notes/`, `.env`).

## Autonomy

Agents that have the data to make a decision make it and apply it. Surface a case only when it is genuinely ambiguous. New agents default to apply on the scheduled path and dry-run on the CLI. Do not add review queues; anything unresolved is named in the digest.

## How the fleet works

- **`scheduler.js`** runs daily at 15:00 UTC on the server, with weekly jobs on Sundays and monthly on the 1st. Everything else is in `crontab -l`, mirrored by `scripts/setup-cron.sh`. **Every cron job is in UTC; a `TZ=` prefix does nothing.** Retire or add a job on both sides in the same change.
- **LLM calls go through `lib/anthropic.js`** (the Claude subscription via `claude -p`). Never import `@anthropic-ai/sdk`. **Model IDs live only in `config/llm-models.js`** as `flagship` / `standard` / `fast`.
- **`notify()` always defers to the 5 AM PT digest**; only `immediate: true` emails. **`status: 'error'` means the AGENT BROKE**, never "the agent found something". A finding, a hold or a gate refusing something is `info` or `success`.
- **Content pipeline:** `content-strategist` → `content-researcher` → `blog-post-writer` → `image-generator` → `answer-first-rewriter` → `featured-product-injector` → `schema-injector` → `editor` → `publisher`, orchestrated by `calendar-runner`.
- **One agent per `agents/<name>/index.js`**, shared code in `lib/`. Entry points use `isDirectRun(import.meta.url)`; importing an agent must not run it.
- Agents are composable: `data/sitemap-index.json`, `data/blog-index.json`, `data/topical-map.json` and `data/keyword-index.json` feed downstream agents. Keyword and SERP data comes from DataForSEO (`lib/dataforseo.js`).

## Rules for touching live content

- **One material change per live page, then 28 days of measurement.** Every writer of a live article asks `mayEditLivePost(handle, kind)` in `lib/post-edit-gate.js` and records the edit it actually made.
- **Winner lock:** read it only through `lib/post-lock.js`. A locked winner's body is never LLM-rewritten; metadata tests are allowed. Claims on a winner are fixed by a hand-reviewed `scripts/remediate-*` plan.
- **`data/posts/<slug>/content.html` is a mirror the publisher republishes from.** The publisher refuses a mirror that is a different article. Reconcile with `scripts/reconcile-content-mirrors.mjs`, never by hand.
- **Post metadata:** read with `getPostMeta` / `requirePostMeta`, write with `writePostMeta` (merges). Never parse or write `meta.json` or `state.json` directly.
- **Is a post live?** Ask `lib/post-publish-state.js`. A missing `shopify_status` is not "unpublished". Check `published_at` against Shopify, not against a comment.
- **Copy gates are shared, never re-declared:** `lib/seo-copy-health-gate.js` (+ `lib/seo-copy-gate-loop.js` for the one retry), `lib/product-category-terms.js`, `lib/seo-copy-length.js`, `lib/ingredient-grounding.js`. A gate may refuse copy; it never dismisses or deletes the work.
- **LLM-generated post HTML** must pass `assertHtmlComplete` (`lib/html-output-guards.js`) before it is saved or pushed.
- **Splicing into `body_html`** goes through `lib/html-prose.js`.
- **$0 clusters and ranking:** only through `lib/cluster-hold.js` and `lib/cluster-efficiency.js`, applied BEFORE any per-run cap. A hold pauses spend; it never unpublishes, deletes or redirects.
- **Move, never delete:** briefs go to `data/briefs/_dropped/`, post dirs to `data/posts/_orphaned/`.
- **Redirect before delete.** `killPost` creates no redirect. A redirect on a path a live resource occupies never fires.
- **Deleting a Shopify product image destroys the CDN file.** Archive to `data/archive/` and grep the repo first.
- **"Unreadable" is never "absent" and zero rows is never "clean".** A gate that is off says so (`hold.disarmed`); measure one known-good case before trusting a batch of zeros.
- **Bulk checks of the live site** run from the server or at about 1 request per second (Cloudflare 429s).

## Server and deploy

- **Server:** `root@137.184.119.230`, project `/root/seo-claude`, PM2 process `seo-dashboard` (port 4242), key-based SSH.
- **Deploy** after the PR merges, then confirm `online`:

```bash
ssh root@137.184.119.230 'cd ~/seo-claude && git pull && pm2 restart seo-dashboard'
```

- If the pull is refused on `data/posts/*/meta.json`, use the snapshot → checkout → pull → reconcile sequence in `docs/claude/server-deployment.md`. **Never let git text-merge a data file.**
- **Never** `git stash --include-untracked` on the server, **never** `git reset --hard` on a dirty tree, never leave a stash behind. Run backfills AFTER the pull.
- `data/snapshots/`, `data/keyword-index.json`, `data/reports/*/latest.json` and `state.json` are **gitignored and written on the server**. An empty or stale local copy is normal; check the server.
- `data/rejected-keywords.json` is tracked AND written by production: merge it with `scripts/reconcile-rejected-keywords.mjs`, never pick a side.
- `git pull` does not deploy `theme/`.

## Subagent models

Set `model` on every subagent spawn; an omitted one inherits the session's most expensive model.

- `haiku`: file copying, moving, renaming, fetching a page, any task with no judgement in it.
- `sonnet`: implementing a task that has a complete spec, and per-task reviews.
- `opus`: only the final whole-branch review, design or architecture work, and a fix loop that has already failed twice on `sonnet`.

## Where the detail lives (`docs/claude/`)

| Before you touch… | Read |
|---|---|
| The full reasoning behind the prime directive, brand facts and development rules; Amazon app setup | `prime-directive-and-brand.md` |
| Scheduler, LLM transport, model tiers, digest window, feedback loop | `fleet-core.md` |
| Recap reviewer, fix session, growth recommendations | `recap-reviewer.md` |
| JSON-LD, schema-injector, retired schema types, link injection | `structured-data.md` |
| Cannibalization resolver, queue auto-apply | `queue-and-cannibalization.md` |
| $0-cluster hold, efficiency ranking, seo-impact freshness, product attribution, brief archive | `cluster-hold-and-efficiency.md` |
| Calendar re-plans, coverage, ranked-coverage tiers | `calendar-coverage.md` |
| Zigpoll, Trybe, Culina report, Amazon keyword coverage and inbound, creator and press outreach, Reels, social queue, support inbox, Instagram DMs, founder notes | `channel-agents.md` |
| Demand miner, AI-citation tracker, PR target finder | `research-agents.md` |
| Publish state, content mirrors, edit gate, winner lock, blocked posts, post-performance verdicts | `post-state-mirrors-locks.md` |
| CTR program, meta-optimizer, A/B checker, SERP metafields | `ctr-program.md` |
| Soap giveaway and Klaviyo behaviour | `giveaway.md` |
| Dashboard route contract, dish contest, Shopify API version | `dashboard-and-shopify-api.md` |
| ad-studio, ad-batch, ad-concepts, golden-thread gate, creatives disk budget | `ad-creative.md` |
| Health-claim, product-category, length and ingredient gates, and the remediation scripts | `copy-gates.md` |
| What each `data/`, `lib/` and `config/` path is and who owns it | `data-layout.md` |
| HTML truncation checklist, product imagery, technical SEO steward, Ahrefs false positives | `html-imagery-techseo.md` |
| Cron mirror, the four drift gates, heartbeat, CLI updates, backups, safe deploy, rejected keywords, untracked reports | `server-deployment.md` |
