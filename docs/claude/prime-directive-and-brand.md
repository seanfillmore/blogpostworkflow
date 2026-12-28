# Prime directive, brand context, development rules and project conventions (full text)

Moved word for word from `CLAUDE.md` on 2026-12-27. `CLAUDE.md` keeps the short rules and points here.

## Prime Directive — Revenue

**The purpose of this project is to generate revenue for Real Skin Care's Shopify store. SEO is the means, not the goal.** Every agent, report, and change exists to drive *traffic that converts to sales*. Traffic that doesn't convert, content with no purchase path, and rankings that don't produce revenue are not wins — they are unfinished work at best and wasted effort at worst. Before building or optimizing anything, answer: **how does this convert traffic to sales?** If it can't, it's a waste of time.

This reorders how every agent prioritizes:

- **Commercial pages first, but do not multiply them.** Collections and PDPs convert; informational blog posts mostly don't. **A collection exists only where a category holds 2 or more distinct products — single-product categories are PDP-only, and a collection is never created to chase a keyword.** Chasing rankings with new collections produced 62 live collections for 9 products, which split ranking signal and earned 51 clicks on 93,785 impressions in 90 days. Optimize the pages that exist before creating another.
- **Every page that earns traffic needs a conversion path** — a prominent above-the-fold link/CTA to the relevant collection or PDP, plus a working buy-box. A post with traffic and no buy path is a bug to fix, not a success.
- **Measure in dollars, not clicks — and be precise about WHICH dollars.** `agents/seo-impact` answers two different questions and one figure cannot mean both. **`clusters[].product_revenue_all_channels`** is what a CATEGORY SOLD, from raw order line items keyed on the product title; **`clusters[].entry_page_organic_revenue`** (alias `revenue`) is what a PAGE EARNED — organic-search-only, 28-day, entry-page-credited, bucketed by a word in the landing page's URL, reconciling only to `totals.organic_revenue`. Over 90 days **54% of the store's revenue ($1,152.50) lands on pages matching no cluster at all**, which the report shows as an explicit residual row instead of leaving invisible. Ask "is this category worth investing in" of the product figure and "which page earns" of the entry-page figure. **A cluster that sold $0 is put ON HOLD automatically** — see the cluster-hold section below; the verdict is made on the product figure over 90 days, because that is the question, and because a $0 over the report's own 28 days is noise (a genuinely-selling category records zero 37% of the time at 28 days and 4% at 90). Toothpaste is the case that taught this: entry-page attribution said $0 across 663 clicks and it was held for two days on that; its **products** sold **$71.50** over the trailing 90 days. Still the least efficient cluster in the catalogue — 59% of clustered organic clicks for 2.9% of revenue — but it is not a dud, and it is no longer held. **Update 2026-12-27: this is no longer true.** Over the 90 days to 2026-12-25 (73 all-channel orders) toothpaste sold **$355.50** on 105 of 698 clustered organic clicks (15.0% of clicks, 9.4% of revenue) and ranks **second of six** by cluster efficiency, behind lotion and ahead of soap. The least efficient cluster that still sells is now **deodorant** ($93.50, 25.6% of clicks, 2.5% of revenue). The figures before this note are the 2026-08-23 measurement and are kept as history; run `npm run cluster-holds` on the server for the current ranking. Inefficiency and $0 are different findings needing different mechanisms, and **both mechanisms now exist**: `lib/cluster-hold.js` EXCLUDES a $0 cluster, `lib/cluster-efficiency.js` ORDERS everything that survives. See the cluster-efficiency section below.
- **CTR and conversion are first-class.** Impressions without clicks (low CTR) and clicks without purchases (no conversion) are the two revenue leaks. Closing them beats chasing new keywords.

When an agent has the data to make a revenue-improving decision, it makes it and applies it (see Autonomy Principle below).

## Brand Context

| Brand | Products | Status |
|---|---|---|
| Real Skin Care | Coconut-oil deodorants, lotions, body cream, toothpaste, lip balm, hand soap | Brand Registered on Amazon |
| Culina | Cast iron / Blackstone griddle cleaning soap, restoring scrub, conditioning oil, kits | Acquired separately. Brand Registered (active since 2026-10-08). Previous owner is liquidating remaining FBA stock through ~early-May 2026 — buy-box anomalies on Culina ASINs are transitional, not a problem to fix. |

**BRAND FACT — RSC sells a DEODORANT, never an ANTIPERSPIRANT.** Sean, verbatim (2026-08-24): *"We should never use the term antiperspirant to describe our product because it is not accurate."* An **antiperspirant is an FDA-regulated OTC drug** — it reduces sweating through an aluminum-salt active ingredient under the monograph at 21 CFR Part 350, and carries a Drug Facts panel. RSC sells an **aluminum-free coconut-oil deodorant**, a cosmetic that addresses odor. The word is wrong twice: **factually** (deodorant addresses odor, antiperspirant addresses wetness) and **as a regulatory claim** — describing a cosmetic with a drug CATEGORY name is the same intended-use failure PRs #634/#645/#648 cleaned up, except that here the category name *is* the claim rather than smuggling one in through a verb. Same class of rule as "made in the USA, never Blum".

**BRAND FACT: NO WHITENING CLAIMS.** Sean, verbatim (2026-10-10): *"We have no basis to make any whitening claims."* Our toothpaste is never described as whitening, and no Amazon backend term, listing line, buy box or SEO field may target whitening or stain removal for it. Explaining how whitening toothpastes work as a CATEGORY is information; saying ours whitens is the claim. `config/amazon-keyword-exclusions.json` carries the rule for Amazon.

**But the line is narrow, and over-correcting is the expensive mistake. RANKING FOR THE QUERY IS FINE; DESCRIBING THE PRODUCT WITH THE WORD IS NOT.** Measured read-only on 2026-08-24 across 204 live articles, 19 products, 89 collections and 42 pages, the word appears **539 times in rendered prose on 58 pages** (687 counting `href`/`title` attributes) — and essentially all of it is legitimate category reference: the FDA monograph, aluminum chemistry, deodorant-vs-antiperspirant comparisons, the two-to-four-week transition, "when was antiperspirant invented". **Exactly TWO of those 539 described an RSC product**, both buy-box headlines (see the product-category gate below). Five article titles and five URL handles are built on the word; **do not rename a slug** — a handle is a URL, not a description of the product, and renaming one breaks a ranking page for no accuracy gain. Posts may discuss antiperspirants as a category freely. What must never appear is *our* product being one: no "our antiperspirant", no "Real Skin Care's natural antiperspirant", no product name, formula description, CTA or buy-box copy using the word for the product.

Both brands ship from the same Amazon seller account. Culina Brand Registry went active on 2026-10-08; before that, Brand Analytics returned blended data and SQP returned zero rows for Culina, so any Culina BA/SQP history from before that date is unreliable (re-verify SQP with `scripts/amazon/explore-search-query-performance-culina.mjs` before relying on it). Seller-level data stays blended because the account is shared, so classify ASINs by keyword in the product title:

- contains `culina` or `cast iron` → **Culina**
- everything else (including `REAL` sub-brand) → **RSC**

## Development Rules (non-negotiable)

1. **Always work on a branch** — never commit directly to `main`. Use `feature/<name>` or `fix/<name>`.
2. **Always merge via pull request.** Open with `gh pr create`. No fast-forward, no squash-merge locally, no pushing to `main` from the feature branch.
3. **Test locally before pushing to the server.**
4. **Test a fix on one post before bulk-applying.** End-to-end (edit → upload → check live site) before writing batch scripts.
5. **These rules apply even for one-line fixes.**
6. **Never work in the main checkout — take a worktree.** Multiple sessions run against this repo at once, and two sessions sharing `/Users/seanfillmore/Code/Claude` fight over HEAD. This has cost real work twice: 2026-07-24 a session switched the shared working dir onto its branch mid-task and a commit landed on the wrong branch; 2026-07-27 two sessions committed to `feature/marketing-tactic-lifecycle` within the same hour, one of them opening a PR whose body was stale inside the hour.

```bash
scripts/new-worktree.sh <name> [branch-name]     # branches from origin/main, symlinks .env + node_modules
cd .claude/worktrees/<name>                       # commit and open the PR from here
git worktree remove .claude/worktrees/<name>      # after the PR merges
```

Branch from `origin/main`, never from wherever the main checkout is sitting — it is 40+ commits stale as often as not. Before committing anywhere, re-check `git branch --show-current`; never assume the branch you left is the branch you are on.

## Autonomy Principle

Agents that have the data to make a decision should make it and apply the change. Surface cases to the user only when genuinely ambiguous (cannibalization-resolver auto-applies HIGH confidence, queues MEDIUM/LOW for review; meta-ab-tracker auto-reverts losing variants). When designing a new agent, default to apply-not-dry-run for production behavior. See `~/.claude/projects/-Users-seanfillmore-Code-Claude/memory/feedback_autonomous_by_default.md` for the full rule.


## Project Conventions

- All agents operate on a single configured Shopify site (config in `config/site.json`).
- When writing content, incorporate internal links informed by `data/sitemap-index.json`, `data/blog-index.json`, and `data/topical-map.json`.
- Keyword/SERP/metrics/backlink data comes live from DataForSEO via `lib/dataforseo.js` (CPC and other monetary values are in USD dollars).
- Amazon: separate apps in Solution Provider Portal for RSC sandbox, RSC production, Culina pending. SP-API requires Brand Registry for SQP/BA reports.
- Agents are composable — outputs of upstream agents (sitemap-index, blog-index, topical-map, keyword-index) are inputs to downstream agents.
