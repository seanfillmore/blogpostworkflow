# HTML truncation checklist, product imagery, technical SEO, Ahrefs

Moved word for word from `CLAUDE.md` on 2026-12-27. `CLAUDE.md` keeps the short rules and points here.

## Code Review Checklist — any agent that writes LLM-generated post HTML

**These checks are `assertHtmlComplete` in `lib/html-output-guards.js`. Call it; do not hand-roll them.** They must throw (not warn) before the HTML is saved or pushed:

1. **`stop_reason === 'max_tokens'`** — output was cut at the token limit; the post is incomplete. **Throw, do not save.** The file will be truncated mid-tag and produce broken links when published.
2. **Unclosed `href` attribute** — regex `/href="[^"]*$/` on the HTML. Output truncated mid-link. **Throw, do not save.** Shopify auto-closes the broken tag into a malformed URL (e.g. `https://domain.com/blogs/news/best`) that 404s.
3. **Unclosed block tag** (`unclosedBlockTags`) — a `<p>`/`<li>`/`<h2>`… opened and never closed means the output was cut **mid-prose**, where checks 1 and 2 can both miss it: check 2 only fires when the cut lands inside an attribute, and check 1 only when the caller actually inspected `stop_reason`. This is the shape the tattoo-soap merge had. Validated against all 203 live articles — every one balanced, so a failure here is real.

All three must be fatal — truncated HTML on Shopify creates broken links that take a manual audit cycle to find, and a truncated *merge* silently overwrites a proven ranking page with a page that stops mid-sentence.

Current callers: `agents/blog-post-writer`, `agents/citation-finder`, `agents/content-remediator` (via `lib/content-revision.js`), `agents/cannibalization-resolver`, `agents/content-refresher`, `agents/technical-seo`, `agents/specificity-audit`, `agents/answer-first-rewriter`, `agents/collection-content-optimizer`. **An agent that generates article HTML and does not appear in that list is a gap, not an exemption.** Never substitute an LLM's own "the final section is complete" assertion for these — the editor made exactly that assertion about content cut off mid-word.

A 2026-08-22 audit of every local post intermediate and every Shopify article (269 files, 203 articles) found **3 truncated artifacts, none of them live**: the tattoo merge, a second merge from the same 2026-08-16 resolver run (`toothpaste-without-sls-…/content.html`), and a queued `content-refreshed.html` from 2026-07-06 — which is what put `content-refresher` on the list above; it ran at a flat `max_tokens: 8192` with no `stop_reason` check, the same defect. Live and draft Shopify articles were clean (0/203), so nothing truncated ever reached readers.

**The 2026-08-23 sweep of the remaining 13 HTML-generating agents settled which actually need this, and the answer was 4, not 13.** The distinction is *what the model returns*, not what the agent eventually writes:

- **Guarded** — the model's own output IS the HTML that ships: `technical-seo` (a collection-page rewrite that had **no truncation check of any kind**, not even `stop_reason` — the worst of the set, and collections are the pages that convert), `specificity-audit` (live product description), `answer-first-rewriter` (handed straight to cheerio's `replaceWith()` against a live article body), and `collection-content-optimizer` — where the guard is applied to the **`body_html` field**, not the raw response, because the response is a JSON envelope and a block-tag check against the envelope is meaningless.
- **Correctly NOT guarded** — the model returns something that is not HTML, and guarding it would throw falsely in production: `collection-creator`, `collection-linker`, `internal-linker`, `competitor-intelligence`, `product-optimizer` all return **JSON** (the `body_html` is assembled afterwards by deterministic code); `link-repair` returns **a URL**; `editor` returns **review prose**; and `faq-rewriter` returns **plain text** in a `QUESTION:/ANSWER:` envelope — the agent preserves the wrapping `<p>`/`<h2>` tags itself, so the model never emits a block tag.

The lesson worth keeping: "this agent writes `body_html`" is not the test. Read the call site and ask what the model returned.

Two of the JSON callers (`collection-linker`, `internal-linker`) silently `return []` when `JSON.parse` fails, so a truncated response there degrades to "no suggestions" rather than corrupt HTML — a real but different bug (silent degradation, not corruption), deliberately left alone.

## Product Imagery — two rules that have already cost real work

**Deleting a Shopify product image destroys the CDN file.** `DELETE /products/{id}/images/{id}.json` removes the underlying file, not just the product association — even for a `/files/` path. On 2026-08-12 three bundle photos were deleted from the foaming soap PDP and are unrecoverable (absent from the Files library, 404 on the CDN, no Wayback capture). **Download full-resolution to `data/archive/` before any destructive image call, and grep the repo first** — product images turn out to be embedded in live blog posts, Klaviyo flow scripts, and `assets/digital/image-map.json`. Prefer reordering or reattaching, which are reversible. A detached image can still return 200 for a while with its original `?v=` param; that is CDN lag, not survival.

**The theme scopes gallery images to variants two mutually exclusive ways.** In `sections/main-product.liquid`:

1. **Variant attachment** — set `hide_variants: true` on the template's `main` section. Attached media renders only for the selected variant; unattached media renders for all (this is how shared marketing frames work).
2. **alt-text `#` "gang" scoping** — images whose `alt` contains `#<token>`. **This path only runs when `hide_variants` is false.**

Before flipping `hide_variants` on any template, check whether that product's images carry `#` in their alt text. If they do it is already gang-scoped and the flag will break it. `scoped-gallery` and `bundle-landing` templates use the gang mechanism; the `landing-page-*` templates use variant attachment.

## Code Review Checklist — Technical SEO Agent (`agents/technical-seo/index.js`)

**Cloudflare `cdn-cgi/l/email-protection` false positives.** The crawler flags `https://www.realskincare.com/cdn-cgi/l/email-protection` as a 404 on every page that has the site footer email. This is Cloudflare's email obfuscation — a raw-HTML crawl sees a 404. **It is not a real broken link.**

Rules:
- Filter `cdn-cgi/l/email-protection` from broken-link counts and listings.
- Filter from `fix-links` processing — the URL lives in the theme template, not `body_html`, so it cannot be fixed by editing article content.
- If the filter removes all broken links for a page, skip that page.
- Add a note in the audit report explaining how many pages were filtered and why.

### Technical SEO is closed-loop: `agents/tech-seo-steward` (2026-11-01)

**Operator instruction: "The technical SEO for the site should be managed automatically."** The Sunday DataForSEO crawl (`agents/site-crawler`) had been detecting the right problems and fixing almost none of them: uncertain redirects went to `redirect-proposals.json` and `fix-links-review-queue.json`, which nothing read (51 entries, including the exact redirect a human made by hand that day); `technical-seo fix-redirects` read a crawl field the crawler never writes and processed **0 pages every week** while 160 internal links passed through redirects; long titles and meta descriptions were counted and never fixed. The Sunday block now runs, after `site-crawler` and `create-redirects` (HIGH-confidence, unchanged):

1. **`tech-seo-steward --apply`** — every remaining 404 with inbound links gets a 301; the model picks BY NUMBER from a closed list of live pages and the target must answer 200. **Scheduled and draft articles are never redirected** (they 404 until their publish date; `chlorophyll-deodorant-…` was linked from 22 posts while scheduled). Scheme-less hrefs (`href="www.x.org"`, which resolves relative and 404s) are repaired in bodies, store policies and mirrors. Noindexed sitemap URLs, and `/pages/` orphans with zero GSC impressions in 90 days, get `seo.hidden` (still load; out of the sitemap). Over-long meta descriptions get a gated `description_tag`, 15 per run, skipping CTR-experiment pages (`lib/ctr-protected.js`) and the 28-day edit window.
2. **`scripts/fix-redirect-links.mjs --apply`** — repoints links that pass through any redirect, including the steward's new ones.
3. **`scripts/remediate-long-titles.mjs --mint --auto --apply`** — `--auto` skips CTR-experiment pages and has the model rewrite any trim that reads as a fragment; a rewrite must keep the ranking words and invent no count (`titleRewriteProblems`), else the page is skipped, never written as a fragment.

`fix-links` and `fix-redirects` were removed from the schedule. The crawler drops `cdn-cgi/l/email-protection` at source. One deferred digest row per step lists every decision. **Do not reintroduce a review queue** for these decisions; if the steward cannot resolve something it is named in the digest as unresolved.

### Ahrefs Site Audit — a third-party crawl nothing in this repo reads, and its two standing FALSE POSITIVES

**Ahrefs Site Audit crawls `realskincare.com` weekly and emails the diff to the operator (project 6404711). No agent ingests it.** It is the only independent crawl of the site, and it measures defect classes the fleet's own tools do not — which is genuinely useful, and is how the meta-description length gate was found. But **two of its headline numbers are artifacts, and both were re-investigated from scratch on 2026-09-06 because nothing recorded that they had been settled.** Do not repeat that investigation.

**`Page has links to broken page` — 198 URLs, growing ~+5/week — IS `cdn-cgi/l/email-protection`, the same false positive documented directly above.** The tell is the ratio: Ahrefs reports only **5 broken pages** but **198 pages linking to them**, which is the signature of one link in a shared template, not 198 mistakes. Measured over 39 sitemap-sampled pages on 2026-09-06, the Cloudflare anchor is present in **rendered** markup on **33/39 (85%)**, projecting to **~201 pages against the 198 reported** — a tight match. **The growth is the publishing cadence**, not a regression: each new article carries the same footer email, so ~5-7 posts a week add ~5-7 pages.

**It is NOT the navigation, measured.** Every rendered nav and footer link was pulled from the homepage with `<script>` blocks stripped and tested: **18 of 18 return 200**. A nav restructure was the natural suspicion and it is wrong.

**The near-miss worth knowing: `${recurpay_domain}`.** Recurpay's app embed ships an **uninterpolated JavaScript template literal** — the string `<a href='${recurpay_domain}'>` sits in the page source of **38/39 (97%)** of pages, inside a `<script>`, in a preview banner that only fires under `?template=premium|seasonal|ai_generated`. A crawler that extracted hrefs from raw HTML without stripping scripts would count it, and **that is how this was first misdiagnosed.** It is ruled out by arithmetic: it would project to **~231** pages, not 198, so Ahrefs is correctly ignoring script contents — as does Google. It is also **not in `theme/`**; it comes from `shopify://apps/recurpay-subscriptions-app/…` and cannot be fixed here.

**The jump that started it was probably not the site.** Errors went **16 → 195 in the week of 2026-07-19 → 07-26** — but the crawl size **halved in the same week, 967 → 521 URLs**. A site change does not do both at once; that is the shape of an Ahrefs crawl-configuration change. Unconfirmed: the Ahrefs connector needs an OAuth flow, so its own list of the 5 broken targets could not be read.

**What in that feed IS real:** `Meta description too long` (173 URLs — now gated for newly generated copy by `lib/seo-copy-length.js`) and `Title too long` (66 URLs — the theme's conditional ` – Real Skin Care` suffix; see the SEO-copy length gate section above).

**A THIRD standing false positive, settled 2026-09-20: `Indexable page blocked from some AI search bots` (258 URLs).** That is **our own `robots.txt` policy**, not a defect. Only AI **training** crawlers are blocked — `GPTBot`, `CCBot`, `Bytespider`, `Amazonbot`, `Applebot-Extended`, `meta-externalagent` — while every **search-time** bot that can cite the brand is explicitly allowed: `Google-Extended`, `ClaudeBot`, `PerplexityBot`, `OAI-SearchBot`, `ChatGPT-User`. Ahrefs counts `GPTBot` as an "AI search bot"; OpenAI's own split is that `GPTBot` trains and `OAI-SearchBot` serves ChatGPT Search, so the bot behind the one measured AI-assistant sale (a ChatGPT product card) is open. **No action, and do not "fix" this by unblocking the training crawlers.** The robots.txt carries the reasoning in a comment above the block.

**`Slow server response for AI crawlers` (1 URL) and `Open Graph tags incomplete` (46 URLs) both appeared as `New` in the 2026-09-20 crawl. Neither is a regression — they are new Ahrefs CHECKS.** Read a `New` badge as "Ahrefs started counting this", then verify, before treating it as something that broke this week; the OG item looked exactly like fallout from the 2026-09-13 theme update and was not.

**The OG one was real and is now FIXED — the theme never had a share-image setting at all.** `snippets/meta-tags.liquid` gated its whole `og:image` block on `page_image`, which Shopify populates only for a product, an article, or a collection that has an image. On the homepage, `/pages/*`, the blog index and any imageless collection it is nil, so **no `og:image` was emitted and a shared link rendered with no preview** — including `/pages/giveaway-offer`. `config/settings_schema.json` had no `share_image` id and `config/settings_data.json` had no such key, so this had been true since the theme was installed. Fixed 2026-09-20 by adding a `share_image` image_picker to the schema's `social-media` section, pointing it at the branded product-lineup image (`Real-Homepage-Sliders-1_7baeb855…jpg`, 1200×660), and giving the snippet an `unless og_image / assign og_image = settings.share_image` fallback. `twitter:image` was added in the same block: the theme declares `twitter:card: summary_large_image` and **never emitted an image on any page**, products and articles included, which renders a blank card.

**All three of those are STOCK theme files, so the next theme update will drop the change.** That is the documented Be Yours updater behaviour (see the theme-update memory), not a risk specific to this edit. `theme/snippets/meta-tags.liquid` in this repo is the copy to re-apply from; the two `config/` edits are a six-line schema block and a one-key value, both restated in the PR that shipped them. **After any theme update, re-check a non-product page for `og:image` before assuming it survived.**

**`Title too long` is now the number to watch, not 66.** The 2026-09-06 sweep took it to **zero**; the 2026-09-20 crawl reported **2** and our own stricter rendered-title measure found **5** (Ahrefs counts only what its 387-URL crawl reached, and measures the authored tag on some surfaces). All five were articles with no `title_tag` at all, i.e. `--mint` candidates, and all five were minted that day. Expect a slow trickle back at roughly the publishing cadence — this is maintenance with a known command (`node scripts/remediate-long-titles.mjs --mint`), not an investigation.

**Two defects were found while acting on that crawl, and both are the "unreadable is not absent" shape this file keeps returning to.**

1. **`scripts/remediate-long-titles.mjs`'s `seoTitleTag` caught a failed metafield read into `null`** — and `null` means "this surface has no `title_tag`", which routes it to the MINT path, where `upsertMetafield` **overwrites**. So one transient 429 replaced a good live SERP title with a mechanical trim of the resource's own title. It was caught because two dry runs four minutes apart disagreed about `best-soap-for-new-tattoo`, which carries the perfectly good tag `Best Soap for New Tattoo` on every read. There is now an `UNREADABLE` sentinel; such a surface is **excluded before measurement and counted in the console and in `excluded_unreadable`**, never folded in as "has none". Same rule as `lib/post-lock.js`'s four lock states.
2. **`scripts/fix-redirect-links.mjs` cannot see a single local mirror when run outside the production server, and says so only as a quiet `(no local mirror)` per page.** Its `buildMirrorIndex` keys on `meta.shopify_article_id`, which moved into the **gitignored `state.json`** in the 2026-08-31 meta/state split — so a fresh worktree and the main checkout both hold **zero**. Its own header explains why writing live while leaving the mirror stale is the `mirror_warning` failure: `scheduler.js`'s daily link-repair step republishes `content.html` with `--force`, so a local `--apply` is undone within a day. **Run that script's `--apply` on the server.** A local dry run is still a valid read of WHICH links are stale, because that half comes from live Shopify.

**A trap for anyone auditing the live site by hand: Cloudflare rate-limits hard.** A crawl at ~6 concurrent requests earned a `429` on every subsequent request from that IP, and it persisted past a two-minute cooldown. Nine live articles were briefly recorded as broken purely because of it. **Run bulk live-site checks from the production server, or pace them to ~1 request/second, and verify any 4xx from a second IP before believing it.**
