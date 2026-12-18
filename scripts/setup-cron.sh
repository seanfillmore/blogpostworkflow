#!/bin/bash
# setup-cron.sh — Install system cron jobs for the SEO pipeline
#
# Run once to register all recurring tasks:
#   chmod +x scripts/setup-cron.sh && ./scripts/setup-cron.sh
#
# ALL times are UTC. This host's cron (3.0pl1) supports neither CRON_TZ nor a TZ
# crontab variable, so a TZ= prefix cannot move a job — see the note above
# GIVEAWAY_CLOSE_ENTRY_PERIOD. Change the UTC fields, never add a TZ= prefix.
# The script strips ALL previous seo-claude entries (any path variant)
# before installing, so re-running is always safe and idempotent.

set -e

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(which node)"

mkdir -p "$PROJECT_DIR/data/reports"
mkdir -p "$PROJECT_DIR/data/reports/scheduler"
mkdir -p "$PROJECT_DIR/data/logs"

echo "Project: $PROJECT_DIR"
echo "Node:    $NODE"
echo ""

# ── Job definitions ──────────────────────────────────────────────────────────
# Data collectors (daily)
DAILY_SHOPIFY="5 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/shopify-collector/index.js >> data/reports/scheduler/shopify-collector.log 2>&1"
DAILY_GSC="15 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/gsc-collector/index.js >> data/reports/scheduler/gsc-collector.log 2>&1"
DAILY_GA4="20 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/ga4-collector/index.js >> data/reports/scheduler/ga4-collector.log 2>&1"
DAILY_GOOGLE_ADS="25 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/google-ads-collector/index.js >> data/reports/scheduler/google-ads-collector.log 2>&1"
DAILY_CLARITY="0 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/clarity-collector/index.js >> data/reports/scheduler/clarity-collector.log 2>&1"

# Index + map refreshes (daily)
DAILY_BLOG_INDEX="0 6 * * * cd \"$PROJECT_DIR\" && $NODE agents/blog-content/index.js list >> data/reports/scheduler/blog-index.log 2>&1"
DAILY_TOPICAL_MAP="5 6 * * * cd \"$PROJECT_DIR\" && $NODE agents/topical-mapper/index.js >> data/reports/scheduler/topical-map.log 2>&1"

# Rank tracking + alerts (daily — DataForSEO ~$0.02/run)
DAILY_RANK_TRACKER="0 7 * * * cd \"$PROJECT_DIR\" && $NODE agents/rank-tracker/index.js >> data/reports/scheduler/rank-tracker.log 2>&1"
DAILY_RANK_ALERTER="30 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/rank-alerter/index.js >> data/reports/scheduler/rank-alerter.log 2>&1"

# GSC opportunity report (daily — runs after gsc-collector at 13:15, before next
# day's performance-engine reads its latest.json). Re-lights the GSC half of the
# optimization loop: feeds the digest, performance-engine, and the ideas inbox.
DAILY_GSC_OPPORTUNITY="30 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/gsc-opportunity/index.js >> data/reports/scheduler/gsc-opportunity.log 2>&1"

# Post performance (daily — 30/60/90-day milestone review, after gsc-collector).
# Verified live on the server 2026-08-21; was missing from this script.
DAILY_POST_PERFORMANCE="30 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/post-performance/index.js >> data/reports/scheduler/post-performance.log 2>&1"

# Pipeline prioritizer (daily — runs after signal agents at 13:30–13:45 UTC and
# before calendar-runner at 10:00 UTC the next morning). Injects unmapped queries
# as just-in-time backlog ideas and ranks them against all other signals.
# Supersedes unmapped-query-promoter, and as of 2026-08-23 that cutover is DONE:
# the promoter's `45 13 * * *` entry was removed here and from the live crontab.
# Both had been running daily, 15 minutes apart, against the same content calendar
# since 2026-06. Evidence the prioritizer fully covers it: it reads the same
# gsc-opportunity `unmapped[]` feed at the same 500-impression floor
# (config/pipeline-priority.json signals.unmapped.minImpressions), and the
# promoter's own last runs qualified ZERO items — every candidate was either under
# the floor (18) or already covered by the prioritizer's backlog (5).
# The agent file is kept and is still runnable by hand; only the schedule is gone.
DAILY_PIPELINE_PRIORITIZER="0 14 * * * cd \"$PROJECT_DIR\" && $NODE agents/pipeline-prioritizer/index.js >> data/reports/scheduler/pipeline-prioritizer.log 2>&1"

# Content pipeline (daily)
#
# NOTE — `agents/pr-target-finder` has NO cron line here and never has: it is
# dispatched as step 8d INSIDE scheduler.js, which this entry runs. Its
# `--enrich` budget (how many ranked PR targets get their byline and article
# date fetched) is therefore changed in `scheduler.js` or in the agent's own
# default, and reaches production on a `git pull`, NOT by re-running this
# script. Do not add a second cron line for it — that would run it twice.
DAILY_SCHEDULER="0 15 * * * cd \"$PROJECT_DIR\" && $NODE scheduler.js >> data/reports/scheduler/scheduler.log 2>&1"
DAILY_PIPELINE_SCHEDULER="0 16 * * * cd \"$PROJECT_DIR\" && $NODE agents/pipeline-scheduler/index.js >> data/reports/scheduler/pipeline-scheduler.log 2>&1"
DAILY_CALENDAR_RUNNER="0 10 * * * cd \"$PROJECT_DIR\" && $NODE agents/calendar-runner/index.js --run --all >> data/logs/calendar-runner.log 2>&1"

# Indexing (daily)
DAILY_INDEXING_CHECKER="0 11 * * * cd \"$PROJECT_DIR\" && $NODE agents/indexing-checker/index.js >> data/reports/scheduler/indexing-checker.log 2>&1"
DAILY_INDEXING_FIXER="30 11 * * * cd \"$PROJECT_DIR\" && $NODE agents/indexing-fixer/index.js >> data/reports/scheduler/indexing-fixer.log 2>&1"

# Ads (daily)
DAILY_ADS_OPTIMIZER="45 6 * * * cd \"$PROJECT_DIR\" && $NODE agents/ads-optimizer/index.js >> data/reports/ads-optimizer.log 2>&1"
DAILY_CAMPAIGN_MONITOR="30 7 * * * cd \"$PROJECT_DIR\" && $NODE agents/campaign-monitor/index.js >> data/reports/campaign-monitor.log 2>&1"

# Campaign status + ad fixer (high frequency)
HOURLY_CAMPAIGN_STATUS="0 * * * * cd \"$PROJECT_DIR\" && $NODE agents/campaign-status-checker/index.js --scheduled >> data/logs/campaign-status-checker.log 2>&1"
FREQUENT_CAMPAIGN_AD_FIXER="5 * * * * cd \"$PROJECT_DIR\" && $NODE agents/campaign-ad-fixer/index.js --scheduled >> data/logs/campaign-ad-fixer.log 2>&1"

# Publish-drift detector (daily) — alerts when a post we consider published has
# reverted to a Shopify draft (or vanished). Auto-heals with --fix: republishes
# drafts (the safe root-cause fix — they were published before). Intentional
# unpublishes (cannibalization/kill) are excluded by the agent, and 'missing'/
# deleted posts are reported only, never auto-recreated — so it can't fight an
# intentional unpublish.
DAILY_PUBLISH_DRIFT="45 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/publish-drift/index.js --fix >> data/reports/scheduler/publish-drift.log 2>&1"

# Performance engine (daily)
DAILY_PERFORMANCE_ENGINE="30 7 * * * cd \"$PROJECT_DIR\" && $NODE agents/performance-engine/index.js >> data/logs/performance-engine.log 2>&1"

# Post-meta drift gate (daily, DETECT ONLY) — does data/posts/*/meta.json on
# this box diverge from origin/main in a way a deploy cannot resolve by itself?
#
# That file is tracked in git AND rewritten continuously by cron, and on
# 2026-08-23 the stash-pop deploy recovery turned five of them into invalid JSON
# on production. scripts/reconcile-post-metas.mjs is the semantic merge that
# replaced it; this wrapper runs its GATE mode and routes the verdict into the
# 5 AM digest, deferred, never immediate. It NEVER writes a meta.json — the
# arguments are a frozen constant and --apply is refused, because a reconcile
# applying on a timer would resolve contested fields nobody reviewed.
#
# Exit 2 (a field changed on both sides with no owner) and exit 3 (a file on the
# box already will not parse — silent today, since every reader catch{}es a
# parse failure) render as digest failures. Exit 1 is the ordinary state of a
# live box and is reported quietly so it does not cry wolf.
#
# 12:40 UTC, deliberately expressed in UTC — this host's cron (3.0pl1) supports
# neither CRON_TZ nor a TZ crontab variable, so a TZ= prefix schedules nothing;
# see the note above GIVEAWAY_CLOSE_ENTRY_PERIOD. The hour is chosen against two
# UTC landmarks, neither of which is a Pacific wall-clock time, so DST cannot
# move it out from between them: 20 minutes BEFORE the 13:00 UTC daily-summary,
# so the row lands in the SAME morning's digest rather than tomorrow's; and
# ~2h20m before the 15:00 UTC scheduler, so it reports a settled tree instead of
# one mid-pipeline. It is a cheap read (git fetch + one local pass over ~200
# JSON files) and shares the slot with nothing.
DAILY_POST_META_GATE="40 12 * * * cd \"$PROJECT_DIR\" && $NODE scripts/check-post-meta-drift.mjs >> data/reports/scheduler/post-meta-gate.log 2>&1"

# Theme-claim integrity gate (daily, DETECT ONLY) — does every landing page tell
# the truth about how long the product lasts, and does every templateSuffix
# actually resolve?
#
# lib/supply-duration.js guards BUNDLE copy; nothing guarded a theme template. An
# audit on 2026-09-05 found FOUR overstated supply claims live (cream and the
# sensitive-skin set at 2.80x, lotion 1.87x, toothpaste 1.24x), two pages claiming
# a duration for products with no measured rate, a per-day figure stale from an old
# price, and coconut-soap pointing at a templateSuffix whose asset was NOT on the
# theme — a 200 that silently served the default product template. Months live,
# because nobody runs an audit nobody scheduled.
#
# 12:45 UTC: after the four existing detectors (12:20 content-mirror, 12:25
# rejected-keywords, 12:30 value-stack, 12:40 post-meta) so none share a minute,
# and 15 minutes before the 13:00 daily-summary so the row lands in the SAME
# morning's digest. UTC because a TZ= prefix schedules nothing on this host.
#
# DETECT ONLY and it must stay that way: update-theme-asset.mjs can now CREATE an
# asset, so a write mode here would be a nightly unattended rewrite of live
# customer copy, where the right fix is a judgement about what the product does.
DAILY_THEME_CLAIMS_GATE="45 12 * * * cd \"$PROJECT_DIR\" && $NODE scripts/check-theme-claims-drift.mjs >> data/reports/scheduler/theme-claims-gate.log 2>&1"

# Scheduler heartbeat (daily, DETECT ONLY) — did the daily pipeline actually
# FINISH? This is the one thing the 5 AM digest structurally cannot tell you.
#
# The digest reports what agents notify(). A process that never exits never
# notifies, so a WEDGED run is invisible to it by construction — not a missing
# row, a row that can never exist. On 2026-09-01 scheduler.js hung inside
# theme-seo-auditor's Lighthouse call and was still running on 2026-09-05; every
# monthly step after it silently never ran, and its orphaned Chrome tree held
# ~334 MB on a 961 MB box until the OOM killer took seo-dashboard down 642 times.
# The operator found out from a Cloudflare 502, four days later.
#
# 12:50 UTC: after ALL SIX existing detectors (12:20 content-mirror, 12:25
# rejected-keywords, 12:30 value-stack, 12:35 copy-surface, 12:40 post-meta,
# 12:45 theme-claims) so none share a minute, and 10 minutes before the 13:00
# daily-summary so the row lands in the SAME morning's digest. UTC because a
# TZ= prefix schedules nothing on this host. (CLAUDE.md said "four detectors"
# in this window; it was already six when this was added — count against the
# LIVE crontab, never against that note.)
#
# DETECT ONLY and it must stay that way: it may never kill or restart a run. A
# scheduler mid-publish is holding live Shopify writes, and reaping it from a
# timer on a duration heuristic is how a half-published post happens at 4 AM.
# It reports; a human kills. A test pins that the only command it can spawn is
# `ps`.
DAILY_SCHEDULER_HEARTBEAT="50 12 * * * cd \"$PROJECT_DIR\" && $NODE scripts/check-scheduler-heartbeat.mjs >> data/reports/scheduler/scheduler-heartbeat.log 2>&1"

# Amazon Account Health (daily, read-only). Reads the seller performance report
# for every NA marketplace and puts open policy violations in the digest's
# "Needs your decision" section; an at-risk account emails immediately. Needs
# the SP-API "Selling Partner Insights" role; without it the digest row says the
# check is OFF. 12:05 UTC: the report takes minutes to build and must land
# before the 13:00 UTC daily-summary. No TZ= prefix: it schedules nothing here.
DAILY_AMAZON_ACCOUNT_HEALTH="5 12 * * * cd \"$PROJECT_DIR\" && $NODE agents/amazon-account-health/index.js >> data/reports/scheduler/amazon-account-health.log 2>&1"

# Amazon review requests (daily). Sends Amazon's standard "Request a Review" email
# for shipped orders aged 10-31 days that NOTHING ELSE has requested yet; the agency's
# follow-up tool covers most orders around day 5-8, so this fills its gaps. Amazon's
# eligibility check is re-read before every send, so it can never double-send.
# 10:20 UTC is a free minute, and the digest row lands at 13:00 the same morning.
# No TZ= prefix: it schedules nothing here.
DAILY_AMAZON_REVIEW_REQUESTS="20 10 * * * cd \"$PROJECT_DIR\" && $NODE agents/amazon-review-requests/index.js --apply >> data/reports/scheduler/amazon-review-requests.log 2>&1"
# Culina monthly report (agents/culina-report): the 10th, 14:35 UTC. Emails Travis the
# inventory projection and P&L for the month just closed. 14:30 is taken on Mondays by
# seo-impact, so it sits five minutes later. UTC only; a TZ= prefix schedules nothing here.
MONTHLY_CULINA_REPORT="35 14 10 * * cd \"$PROJECT_DIR\" && $NODE agents/culina-report/index.js --monthly --apply >> data/reports/scheduler/culina-report.log 2>&1"
# Culina stock alerts: WEEKLY, Mondays 14:40 UTC (Sean, 2026-11-12: weekly, not daily).
# Lists every product ASIN below 60 days of cover; on a 7-day cadence each one is always
# due for its reminder (state in data/reports/culina-report/alerts-state.json).
WEEKLY_CULINA_STOCK_ALERTS="40 14 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/culina-report/index.js --alerts --apply >> data/reports/scheduler/culina-report.log 2>&1"
# Culina inbound shipments (agents/amazon-inbound): every 15 minutes at :07/:22/:37/:52, so its
# IMAP login never shares a minute with creator-outreach (:00/:30) or press-outreach (:17/:47). Reads Travis's case-list
# emails (every Hushmail folder, read-only), books the FBA share at the lowest total cost and
# emails him the case labels in his thread, CC Sean; the AWD share goes to Sean for Seller
# Central. State in data/amazon-inbound/state.json. Off switch: config/amazon-inbound.json
# enabled: false. UTC only; a TZ= prefix schedules nothing here.
EVERY_15_AMAZON_INBOUND="7,22,37,52 * * * * cd \"$PROJECT_DIR\" && $NODE agents/amazon-inbound/index.js --apply >> data/reports/scheduler/amazon-inbound.log 2>&1"

# Trybe creator review (daily). Screens each PENDING creator submission's
# transcript through the commercial claim gate and sends a revision request
# quoting any health claim; never approves or rejects. Also reports creator
# sales and commission. 12:55 UTC: the free minute after the 12:50 heartbeat
# (checked against the LIVE crontab 2026-09-22), 5 minutes before the 13:00
# daily-summary so the row lands in the SAME morning's digest. A handful of GETs.
# Creator outreach: emails Trybe creators from sean@realskincare.com (brief on ship,
# nudges after delivery, thanks on approval) and answers their replies. Every
# 30 minutes so a reply is answered quickly; scheduled mail only goes out
# 16:00-24:00 UTC (see lib/creator-outreach.js). Off switch: config/creator-outreach.json.
CREATOR_OUTREACH="*/30 * * * * cd \"$PROJECT_DIR\" && $NODE agents/creator-outreach/index.js --apply >> data/reports/scheduler/creator-outreach.log 2>&1"

# Press outreach: replies, follow-ups and Sean-approved pitches (agents/press-outreach).
# Offset to :17/:47: never shares an IMAP login minute with creator-outreach (:00/:30)
# and avoids the hourly job at :05 on this memory-tight box.
PRESS_OUTREACH="17,47 * * * * cd \"$PROJECT_DIR\" && $NODE agents/press-outreach/index.js --apply >> data/reports/scheduler/press-outreach.log 2>&1"

# Press outreach drafting: turns prospects (pr-target-finder's pitch_targets and
# the backlink gap) into pitch drafts that wait in the dashboard (#outreach) for
# Sean's approval; it never sends. 14:20 UTC: after the :17 run has released the
# shared lock, before the 16:00 send window, and clear of the 12:20-12:50 detectors.
PRESS_OUTREACH_DRAFT="20 14 * * * cd \"$PROJECT_DIR\" && $NODE agents/press-outreach/index.js --draft --apply >> data/reports/scheduler/press-outreach-draft.log 2>&1"

# Press outreach earned-link check: weekly, looks for our links and mentions on
# pages of engaged pitches and sends the funnel digest. Monday 14:25 UTC. The
# 14:20 drafting run usually still HOLDS the shared lock (it may run to its
# 15:30 cutoff), so the check fetches without the lock and then waits up to
# 80 minutes for it to write the contact book. If it never gets the lock the
# digest still goes out, marked "not written to the contact book this week".
PRESS_OUTREACH_LINKS="25 14 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/press-outreach/index.js --check-links --apply >> data/reports/scheduler/press-outreach-links.log 2>&1"

# Founder notes: Monday 15:35 UTC emails Sean 2-4 questions (Hushmail); the daily
# 16:12 UTC run reads his reply, redacts private names and files each answer as a
# note. UTC only, no TZ= prefix (it schedules nothing on this host).
WEEKLY_FOUNDER_NOTES_SEND="35 15 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/founder-notes/index.js --send --apply >> data/reports/scheduler/founder-notes.log 2>&1"
DAILY_FOUNDER_NOTES_INGEST="12 16 * * * cd \"$PROJECT_DIR\" && $NODE agents/founder-notes/index.js --ingest --apply >> data/reports/scheduler/founder-notes.log 2>&1"

# Inbox sorter: files new mail in sean@realskincare.com's Hushmail Inbox into the
# folders Sean already uses. Rules are learned from those folders; moves, never
# deletes. 13:40 UTC = 6:40am PDT, before the working day.
DAILY_INBOX_SORTER="40 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/inbox-sorter/index.js --apply >> data/reports/scheduler/inbox-sorter.log 2>&1"
# Ad test monitor: checks each test in config/ad-tests.json against its stop
# rules and reports in the digest; emails immediately the first time a rule is
# hit. Reports only, never pauses. 12:10 UTC, ahead of the 13:00 digest.
DAILY_AD_TEST_MONITOR="10 12 * * * cd \"$PROJECT_DIR\" && $NODE agents/ad-test-monitor/index.js --notify >> data/reports/scheduler/ad-test-monitor.log 2>&1"
# Cream Search test daily report (Sean, 2026-11-11: "Report on this campaign
# every day"). Emails yesterday + whole-test numbers for Google Ads campaign
# 24439008645, progress to the 150-click read, per-keyword bids vs Google's
# top-of-page estimates, and Shopify orders from the campaign link. Report
# only. Goes quiet by itself once the campaign is paused with no spend; delete
# this line when the test is over. 14:15 UTC = 6:15 AM PST, so "yesterday" is a
# complete PT day; minute checked free against the live crontab.
DAILY_CREAM_SEARCH_REPORT="15 14 * * * cd \"$PROJECT_DIR\" && $NODE scripts/cream-search-daily-report.mjs --send >> data/reports/scheduler/cream-search-report.log 2>&1"
# Pack listings: Shopify's Google channel refuses componentized bundles, so packs
# (config/pack-listings.json) are written to our own Merchant Center data source.
# Daily so price and stock follow the store. 11:50 UTC, ahead of the 13:00 digest.
DAILY_PACK_LISTINGS="50 11 * * * cd \"$PROJECT_DIR\" && $NODE scripts/sync-pack-listings.mjs --apply >> data/reports/scheduler/pack-listings.log 2>&1"
DAILY_TRYBE_REVIEW="55 12 * * * cd \"$PROJECT_DIR\" && $NODE agents/trybe-review/index.js --apply >> data/reports/scheduler/trybe-review.log 2>&1"
# Creator review ask (one-off, EXPIRES 2026-11-15): sends the approved honest-review
# email to the 4 creators whose samples were still in transit on 2026-10-24, each
# 5 days after delivery. Messages live server-side in the gitignored
# data/creator-outreach/pending/. After the expiry it sends nothing; remove the line.
DAILY_CREATOR_REVIEW_ASK="15 17 * * * cd \"$PROJECT_DIR\" && $NODE scripts/creator-outreach-broadcast.mjs --id review-ask-2026-10 --messages data/creator-outreach/pending/review-ask-2026-10.json --only-delivered --delivered-days 5 --expires 2026-11-15 --apply >> data/reports/scheduler/creator-review-ask.log 2>&1"

# Instagram Reels from approved Trybe creator videos (agents/ugc-reels). ONE
# post a day at 20:20 UTC (1:20 PM Pacific during PDT; an hour earlier in PST)
# since 2026-11-03. It was three a day (16:20, 20:20, 01:20) and engagement fell
# post by post; 20:20 had the best median views (120 vs 77-84). Each run also
# refreshes insights for earlier posts. The Monday report puts the per-caption-
# style results in the 13:00 UTC digest.
DAILY_UGC_REELS="20 20 * * * cd \"$PROJECT_DIR\" && $NODE agents/ugc-reels/index.js --apply >> data/reports/scheduler/ugc-reels.log 2>&1"
WEEKLY_UGC_REELS_REPORT="2 12 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/ugc-reels/index.js --report --notify >> data/reports/scheduler/ugc-reels.log 2>&1"

# Social queue (agents/social-poster): APPROVED ad images from the dashboard's
# Social tab, posted to Instagram AND the Facebook Page. THREE A WEEK since
# 2026-11-03 (Mon, Wed, Fri at 18:20 UTC; it was three a day from 2026-10-24 and
# reach per post fell from ~20 to ~6). posts_per_day 1 caps each run at one new
# item, and a headline already posted is not reposted for repeat_headline_days.
# A platform that failed is retried alone on the next run. Must match cron_utc in
# config/social-queue.json (pinned by tests/agents/social-poster.test.js).
# Replaced DAILY_IG_STATICS (agents/ig-statics) on 2026-10-24; that job is retired
# here AND live.
DAILY_SOCIAL_POSTER="20 18 * * 1,3,5 cd \"$PROJECT_DIR\" && $NODE agents/social-poster/index.js --apply >> data/reports/scheduler/social-poster.log 2>&1"

# Organic social drafts (agents/social-organic): carousels, review cards and
# relatable text posts, drafted PENDING into the Social tab for Sean to approve
# (Sean, 2026-11-04: statics for engagement, not ads). Saturdays 09:40 UTC: clear
# of the 15:00 scheduler (it launches one headless Chrome on a 961 MB box) and
# ahead of Monday's 18:20 posting slot, so there is a weekend to approve.
WEEKLY_SOCIAL_ORGANIC="40 9 * * 6 cd \"$PROJECT_DIR\" && $NODE agents/social-organic/index.js --apply >> data/reports/scheduler/social-organic.log 2>&1"

# Instagram DMs (agents/instagram-dm): every 10 minutes, answer the bio's "DM
# 'Natural'" offer with a unique single-use $10 code (Instagram allows a reply only
# within 24 h of the customer's message, so this has to run often), and at 12:58
# UTC put the DMs waiting on Sean into the 13:00 digest.
DAILY_INSTAGRAM_DM="3,13,23,33,43,53 * * * * cd \"$PROJECT_DIR\" && $NODE agents/instagram-dm/index.js --apply >> data/reports/scheduler/instagram-dm.log 2>&1"
DAILY_INSTAGRAM_DM_DIGEST="58 12 * * * cd \"$PROJECT_DIR\" && $NODE agents/instagram-dm/index.js --digest >> data/reports/scheduler/instagram-dm.log 2>&1"
# Support inbox (agents/support-inbox): hourly at :21 UTC. Reale Actives customers get
# their support links, simple order-status questions get tracking from Shopify, and
# everything else a person wrote is forwarded to sean@ with context. UTC, no TZ=.
HOURLY_SUPPORT_INBOX="21 * * * * cd \"$PROJECT_DIR\" && $NODE agents/support-inbox/index.js --apply >> data/reports/scheduler/support-inbox.log 2>&1"

# Content-mirror drift gate (daily, DETECT ONLY) — does every local
# data/posts/*/content.html still hold the article that is actually LIVE?
#
# agents/publisher replaces body_html from that file, so a drifted mirror is a
# queued overwrite of a live page. Measured 2026-08-23: 27 of 89 mirrors held a
# DIFFERENT ARTICLE, and they had been wrong since an April bulk import with
# nothing anywhere saying so. The publisher now refuses that republish, but a
# refusal is a guard rather than a fix, and drift can reappear at any time.
#
# It NEVER resyncs. GATE_ARGS is a frozen EMPTY list and --apply /
# --snapshot-live are refused: scripts/reconcile-content-mirrors.mjs exists and
# is --apply-gated, so "detector on cron" is one careless edit away from
# "resync on cron" — which would eventually fire inside the minutes when
# refresh-runner legitimately has a paid LLM rewrite sitting in content.html.
# The empty argument list is also the --no-run-record decision: the check writes
# nothing at all unless given --snapshot-live --apply, which would drop ~80 full
# live article bodies into data/reports/content-mirror/ every morning forever on
# a box that has already lost four days of cron to a full disk.
#
# Exit 2 (a local file is a different article) and exit 3 (a post could not be
# read) render as digest failures. Exit 1 is the 0.25-0.75 warn band, reported
# quietly on purpose — that threshold is deliberately ADVISORY and blocks
# nothing, so a daily failure row for it would be crying wolf about a decision
# we made.
#
# 12:20 UTC, expressed in UTC because a TZ= prefix schedules NOTHING on this
# host (cron 3.0pl1 supports neither CRON_TZ nor a TZ crontab variable; see the
# note above GIVEAWAY_CLOSE_ENTRY_PERIOD). The hour sits between three UTC
# landmarks, none of them a Pacific wall-clock time, so DST cannot walk it out
# from between them: 40 minutes BEFORE the 13:00 UTC daily-summary, so the row
# lands in the SAME morning's digest; 20 minutes before the 12:40 UTC post-meta
# gate, so the two cheap detectors do not share a slot; and ~2h40m before the
# 15:00 UTC scheduler, whose link-repair step is the very republish this drift
# endangers — reporting before it runs is the whole point.
# Content-mirror RECONCILE — APPLIES, 11:45 UTC. The one scheduled writer here.
#
# The different-article tier is an OUTAGE, not a tidiness problem: agents/publisher
# refuses to republish such a mirror, so every refresh, link repair, buy-box rebuild
# and schema injection aimed at that post is silently refused. It regrows on its own
# (0 on 2026-08-24 -> 28 by 2026-09-08, every one "both-moved"), so it is maintenance
# on a timer rather than an investigation somebody remembers to open.
#
# It is scoped to that tier ALONE (--only-different-article, frozen in SCOPE_ARGS and
# refused in combination with --all/--slug). The 0.25-0.75 warn band is deliberately
# excluded: that is where an in-flight refresh-runner rewrite can live, and
# overwriting one destroys a paid LLM call. The deepest real refresh measured 0.775;
# the different-article ceiling is 0.25, a 3x margin, which is why this scope and only
# this scope is safe unattended.
#
# 11:45 is 3h15m before the 15:00 scheduler (so refresh-runner is nowhere near) and
# 35 min before the 12:20 detector (so the detector grades what this left behind).
# UTC, like every job here — a TZ= prefix schedules nothing on this host.
DAILY_CONTENT_MIRROR_RECONCILE="45 11 * * * cd \"$PROJECT_DIR\" && $NODE scripts/reconcile-content-mirrors-nightly.mjs >> data/reports/scheduler/content-mirror-reconcile.log 2>&1"

DAILY_CONTENT_MIRROR_GATE="20 12 * * * cd \"$PROJECT_DIR\" && $NODE scripts/check-content-mirror-drift.mjs >> data/reports/scheduler/content-mirror-gate.log 2>&1"

# Rejected-keywords drift — DETECT ONLY, 12:30 UTC.
#
# data/rejected-keywords.json is the SECOND of the two tracked files production
# writes on its own, and it was the one with no timer. Nine agents read it and it
# is the last gate before calendar-runner spends a full paid research + writing
# pipeline, so a lost entry does not fail loudly — it silently re-authorises spend
# on a topic Sean already rejected. 37 entries once existed nowhere but this box
# for four months (last commit 2026-04-08) because the reconcile is only ever run
# by whoever happens to be deploying.
#
# It can never write: --apply is refused with exit 64 and the script contains no
# write at all. Unioning two sides of a file that records HUMAN decisions is not
# something to run unattended.
#
# The severity split differs from the post-meta gate on purpose. There, drift is
# always routine because the deploy runs a per-field 3-way merge that cannot lose
# a value. Here there is no such merge, so DIRECTION matters: the BOX being ahead
# is routine (content-strategist appends from the 15:00 cron), while GIT holding
# an entry the box lacks needs a human — that is the shape a revert leaves.
#
# 12:25 UTC, in UTC because a TZ= prefix schedules NOTHING on this host, and 25
# rather than 30 because 12:30 is ALREADY TAKEN by check-bundle-value-stack-drift.
# COUNT THE DETECTORS AGAINST THE LIVE CRONTAB, NEVER AGAINST THIS COMMENT — it
# said FOUR and was already EIGHT by 2026-09-06: 12:15 pdp-template, 12:20
# content-mirror, 12:25 here, 12:30 value-stack, 12:35 copy-surface, 12:40
# post-meta, 12:45 theme-claims, 12:50 scheduler-heartbeat. None share a slot,
# so a slow one cannot delay the next, and all sit ahead of the 13:00
# daily-summary so every row lands in the SAME morning's digest. Check
# `crontab -l` for a free minute before adding another; this one was written at
# 12:30 and collided, which is only visible against the LIVE crontab.
DAILY_REJECTED_KEYWORDS_GATE="25 12 * * * cd \"$PROJECT_DIR\" && $NODE scripts/check-rejected-keywords-drift.mjs >> data/reports/scheduler/rejected-keywords-gate.log 2>&1"

# PDP TEMPLATE DRIFT GATE — 12:15 UTC, DETECT ONLY.
#
# scripts/build-product-templates.mjs is run by whoever happens to be changing a
# template. Between those runs the CATALOGUE moves underneath it, and twice in
# one week that silently invalidated a decision the manifest had recorded
# correctly: PR #805's hand-soap ladder made that page's complete-the-routine
# card redundant the moment it shipped, and Recurpay plan 11152263 turned
# `subscribable: false` on the liquid-soap template into a WITHHELD true claim
# within 24 hours. Neither shows in a diff, because no repo file changed.
#
# It can never fix anything: BUILDER_ARGS is a frozen empty list, --apply is
# refused with exit 64, and the only thing it spawns is the builder's DRY run
# (a test counts the invocations). The builder writes to the LIVE theme.
#
# 12:15 UTC because the six detectors after it are full — 12:20 content-mirror,
# 12:25 rejected-keywords, 12:30 value-stack, 12:35 copy-surface, 12:40
# post-meta, 12:45 theme-claims, 12:50 scheduler-heartbeat — and everything in
# this window must land before the 13:00 daily-summary so its row reaches the
# SAME morning's digest. Check `crontab -l` for a free minute before adding
# another; the rejected-keywords gate was written at 12:30 and collided.
DAILY_PDP_TEMPLATE_GATE="15 12 * * * cd \"$PROJECT_DIR\" && $NODE scripts/check-pdp-template-drift.mjs >> data/reports/scheduler/pdp-template-gate.log 2>&1"

# Claims gate over the two surfaces no writer-side gate can reach: theme template
# copy and product image alt text. Both are edited by a human in the Shopify admin,
# so lib/seo-copy-health-gate.js never sees them — and on 2026-09-03 both carried
# live blocking-tier disease/drug claims on pages with an Add-to-Cart button.
# DETECT ONLY; --apply is refused with exit 64. 12:35 UTC because 12:20/12:25/12:30
# and 12:40 are already taken (content-mirror, rejected-keywords, value-stack,
# post-meta) and all four sit ahead of the 13:00 daily-summary so every row lands
# in the SAME morning's digest. Check `crontab -l` for a free minute before adding
# a sixth: this window is nearly full.
DAILY_COPY_SURFACE_CLAIMS_GATE="35 12 * * * cd \"$PROJECT_DIR\" && $NODE scripts/check-copy-surface-claims.mjs >> data/reports/scheduler/copy-surface-claims-gate.log 2>&1"

# Bundle value-stack gate — DETECT ONLY, 12:30 UTC.
# Asks whether every bundle's value_stack metafield totals its own Shopify
# compare-at price. Built after the Coconut Reset lander was found stating
# "$180 of value / $59 savings" in three places and "$174 / $53" in a fourth,
# with the buy box striking through $174 — two Liquid blocks summing one
# metafield under two rules, the whole difference being a `Free shipping $6`
# row. It had been live for months with nothing reporting it, and the first
# run of the checker found the SAME row on clean-swap and gift-box.
# It can never fix anything: resolving a divergence is a judgement about what
# counts as customer value, not a number to recompute.
# 12:30 sits between the two sibling detectors (12:20, 12:40) and before the
# 13:00 digest, so all three land in the same morning's email. UTC, no TZ=.
DAILY_VALUE_STACK_GATE="30 12 * * * cd \"$PROJECT_DIR\" && $NODE scripts/check-bundle-value-stack-drift.mjs >> data/reports/scheduler/value-stack-gate.log 2>&1"

# Recap reviewer: works every failure/decision/flop the day's rows left open,
# ships at most one code fix (as the unprivileged `recapfix` user), removes
# low-demand posts behind a 301, and writes the report the 13:00 digest reads.
# 11:05 UTC: free minute (11:00 indexing-checker, 11:30 indexing-fixer, 11:45
# mirror reconcile); no merge after 13:45, nothing starts after 14:30. UTC, no TZ=.
DAILY_RECAP_REVIEWER="5 11 * * * cd \"$PROJECT_DIR\" && $NODE agents/recap-reviewer/index.js --apply >> data/reports/scheduler/recap-reviewer.log 2>&1"

# Daily digest (runs last — collects everything from the day)
DAILY_SUMMARY="0 13 * * * cd \"$PROJECT_DIR\" && $NODE agents/daily-summary/index.js >> data/logs/daily-summary.log 2>&1"

# Weekly (Monday)
WEEKLY_INSIGHTS="30 7 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/insight-aggregator/index.js >> data/reports/scheduler/insights.log 2>&1"
WEEKLY_CRO_ANALYZER="45 14 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/cro-analyzer/index.js >> data/reports/scheduler/cro-analyzer.log 2>&1"
# Meta A/B loop (Mondays, after gsc-opportunity 13:30 + cro-analyzer 14:45):
#   1. meta-ab-checker concludes due tests and auto-reverts measured losers;
#   2. meta-optimizer rewrites low-CTR titles/metas, starting fresh A/B tests.
# (Supersedes the legacy meta-ab-tracker, which read an empty data/meta-tests/.)
WEEKLY_META_AB_CHECKER="50 14 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/meta-ab-checker/index.js >> data/reports/scheduler/meta-ab-checker.log 2>&1"
# ctr-program plans the wave BEFORE meta-optimizer picks candidates, at 14:55 —
# between the checker (14:50) and the optimizer (15:00). Order is load-bearing in
# one direction only: meta-optimizer reads wave.json as its DO-NOT-TOUCH list, so
# a stale or absent wave means the holdout is unprotected and that week's cohort
# stops being measurable. It fails open by design (no wave → nothing withheld),
# which is right for "the planner has not run yet" and wrong to rely on.
# It writes no Shopify changes and makes no paid call — it reads GSC snapshots.
WEEKLY_CTR_PROGRAM="55 14 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/ctr-program/index.js >> data/reports/scheduler/ctr-program.log 2>&1"
# --limit 5: cap to 5 fresh meta tests/week. KEPT AT 5 ON EVIDENCE, 2026-08-24,
# not left alone by default — see the CTR-program section of CLAUDE.md. Only 20
# non-toothpaste pages carry 4,000+ impressions/90d, so the whole population
# worth touching is four weeks at this cap; raising it exhausts the pool in two
# and then spends the budget where nothing is measurable.
WEEKLY_META_OPTIMIZER="0 15 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/meta-optimizer/index.js --apply --limit 5 >> data/reports/scheduler/meta-optimizer.log 2>&1"
WEEKLY_QUICK_WIN="0 15 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/quick-win-targeter/index.js >> data/reports/scheduler/quick-win-targeter.log 2>&1"
WEEKLY_KEYWORD_RESEARCH="0 8 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/keyword-research/index.js >> data/reports/scheduler/keyword-research.log 2>&1"
# SEO opportunity analyzer (Mon 14:10, after GSC collectors): clusters the
# queries we already rank for, prices them via DataForSEO (cached 30d), and
# surfaces a ranked opportunity report. meta_rewrite items are auto-handled by
# meta-optimizer (15:00); rank_push/refresh items are staged in the dashboard
# queue for approval.
WEEKLY_SEO_OPPORTUNITY="10 14 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/seo-opportunity-analyzer/index.js >> data/reports/scheduler/seo-opportunity-analyzer.log 2>&1"
# SEO impact / "what's working" — weekly Mon 14:30 UTC (after GA4/GSC/Shopify
# collectors at 13:xx). Organic revenue by page/cluster; the feedback loop.
WEEKLY_SEO_IMPACT="30 14 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/seo-impact/index.js >> data/reports/scheduler/seo-impact.log 2>&1"
# Meta Ad Library — Mon 03:00/03:10 UTC, an empty slot. Moved from 10:00/10:10 on
# 2026-10-05: the collector had never worked (wrong token) so the analyzer never
# ran; with data it makes up to MAX_PASS1_BRANDS LLM calls, and 10:10 overlapped
# calendar-runner (10:00 daily). Two CLI processes at once is the OOM pattern.
WEEKLY_META_ADS_COLLECTOR="0 3 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/meta-ads-collector/index.js >> data/logs/meta-ads-collector.log 2>&1"
WEEKLY_META_ADS_ANALYZER="10 3 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/meta-ads-analyzer/index.js >> data/logs/meta-ads-analyzer.log 2>&1"
# Competitor watcher (Monday 02:00 UTC — no TZ prefix on the live line, so this
# is a fixed UTC time, not a fixed Pacific time. The agent's own header docstring
# calls it "weekly Sun 7:00 PM PT", which is 02:00 UTC Monday only while PT is on
# PDT (UTC-7); it will read as 6 PM PT once PST (UTC-8) resumes. Not fixed here —
# adding TZ= would change live behavior; flagged in cron-mirror-report.md.
# Fires at 02:00 UTC Monday = Sunday 19:00 PDT / 18:00 PST. The hour MOVES across
# DST and that cannot be fixed with a TZ= prefix on this box: `cron 3.0pl1` here
# supports neither CRON_TZ nor a TZ crontab variable (verified 2026-08-23 against
# the binary), and an inline `TZ=... cd ... && node` assignment applies only to
# `cd` — node sees TZ unset. Every job on this server is scheduled in UTC, full
# stop. The agent's header now states the UTC truth instead of claiming a fixed
# PT hour. A weekly competitor crawl does not care which hour it lands on.
WEEKLY_COMPETITOR_WATCHER="0 2 * * 1 cd \"$PROJECT_DIR\" && $NODE agents/competitor-watcher/index.js >> data/reports/scheduler/competitor-watcher.log 2>&1"

# Weekly (Sunday)
WEEKLY_ADS_RECAP="0 7 * * 0 cd \"$PROJECT_DIR\" && $NODE scripts/ads-weekly-recap.js >> data/reports/ads-weekly-recap.log 2>&1"
WEEKLY_CAMPAIGN_ANALYZER="0 6 * * 0 cd \"$PROJECT_DIR\" && $NODE agents/campaign-analyzer/index.js >> data/reports/campaign-analyzer.log 2>&1"

# Offsite snapshot backup (Sundays 17:00 UTC, after the Sunday jobs above) — see
# CLAUDE.md's "Snapshot backups" section. data/snapshots/ is the only copy of
# GSC/Clarity history past those APIs' retention windows; this is the sole
# offsite copy, so its absence from this script was the exact risk this task
# exists to close.
WEEKLY_OFFSITE_BACKUP="0 17 * * 0 cd \"$PROJECT_DIR\" && /bin/bash scripts/backup-snapshots-offsite.sh >> data/reports/scheduler/offsite-backup.log 2>&1"

# Ad Studio / creatives disk hygiene (Sundays). Two complementary sweeps:
# prune-ad-studio does deep age-only pruning past 90 days; creatives-budget
# enforces the hard CREATIVES_BUDGET_BYTES ceiling (4 GiB on this box) tier by
# tier. See CLAUDE.md's "`--formats` is required" section.
WEEKLY_PRUNE_AD_STUDIO="30 17 * * 0 cd \"$PROJECT_DIR\" && $NODE scripts/prune-ad-studio.mjs --apply >> data/reports/prune-ad-studio.log 2>&1"
WEEKLY_CREATIVES_BUDGET="0 18 * * 0 cd \"$PROJECT_DIR\" && $NODE scripts/creatives-budget.mjs --apply >> data/reports/scheduler/creatives-budget.log 2>&1"

# Biweekly (every other Sunday)
BIWEEKLY_STRATEGIST="0 12 * * 0 [ \$(( \$(date +%W) % 2 )) -eq 0 ] && cd \"$PROJECT_DIR\" && $NODE agents/content-strategist/index.js >> data/reports/scheduler/content-strategist.log 2>&1"

# Monthly (1st of each month — content gap analysis)
MONTHLY_CONTENT_GAP="0 8 1 * * cd \"$PROJECT_DIR\" && $NODE agents/content-gap/index.js >> data/reports/scheduler/content-gap.log 2>&1"

# Monthly (1st of each month — closed-loop weight tuner; runs after daily signal
# agents at 13:xx, after pipeline-prioritizer at 14:00, and after seo-impact
# which runs weekly but is guaranteed available by the 1st).
MONTHLY_PRIORITY_TUNER="0 16 1 * * cd \"$PROJECT_DIR\" && $NODE agents/priority-tuner/index.js >> data/reports/scheduler/priority-tuner.log 2>&1"

# ── Soap giveaway (daily, UTC) — installed on the server 2026-08-12 ──────────
# These three jobs run the live soap-giveaway campaign. They are recorded here
# for the first time on 2026-08-21 — until now the server crontab was the only
# copy, and a server rebuild or crontab restore would have silently reverted
# the TZ fix below. Verify against `ssh root@137.184.119.230 'crontab -l'`
# before assuming this block is still current; it is not auto-synced.
#
# Credits the confirmation (+2) and referral (+5) rungs. These rungs are written
# ONLY here; without this line the entry ladder silently never advances.
# Idempotent — safe to re-run and safe to leave running before launch (no-op at
# 0 entrants). Must run BEFORE the 13:00 UTC digest.
DAILY_GIVEAWAY_RECONCILE="30 8 * * * cd \"$PROJECT_DIR\" && $NODE scripts/giveaway/reconcile-referrals.mjs --apply >> data/reports/scheduler/giveaway-reconcile.log 2>&1"

# Classify every referral pair by WHY it is not paying, mail the reachable half
# of each broken one, and report the rest for a human decision. Runs BETWEEN the
# reconciler and the report: after 08:30 so pairs the reconciler just credited
# are not mailed about, before 08:45 so the report's numbers and this audit
# describe the same moment.
#
# It never writes gv_referred_by. Official Rules §5 identifies a referral "solely
# by the referrer's email address entered in that field" and §6 awards a second
# prize to the referrer "named at the time of entry", so a mistyped address is
# reported, never repaired — prevention lives in the entry form instead. See the
# header of scripts/giveaway/audit-referrals.mjs.
#
# Sends via the metric-triggered flow built by build-referral-audit-flow.mjs. If
# that flow is deleted or set to draft, this job still runs and still reports,
# but the emails silently stop — the events fire into nothing.
DAILY_GIVEAWAY_REFERRAL_AUDIT="40 8 * * * cd \"$PROJECT_DIR\" && $NODE scripts/giveaway/audit-referrals.mjs --apply >> data/reports/scheduler/giveaway-referral-audit.log 2>&1"

# Daily giveaway report + day-5/day-10 spend gates. NOTIFY_DEFERRED=1 appends to
# the daily-summary JSONL so the gates land in the 13:00 UTC digest. Runs AFTER
# the reconciler so the digest reads freshly credited numbers.
DAILY_GIVEAWAY_REPORT="45 8 * * * cd \"$PROJECT_DIR\" && NOTIFY_DEFERRED=1 $NODE scripts/giveaway/report.mjs >> data/reports/scheduler/giveaway-report.log 2>&1"

# DAILY_GIVEAWAY_NUDGE — RETIRED 2026-08-24, and it must not come back.
#
# It re-issued the Klaviyo subscribe so Klaviyo would re-send its double-opt-in
# email. Under `confirmMechanism: flow_link` (the cutover, 2026-08-24) the list is
# SINGLE opt-in, and re-subscribing a single-opt-in list sends NO EMAIL AT ALL —
# so the job would report "nudged 40" while sending zero and burning each
# profile's 3-per-address nudge cap. `nudge-unconfirmed.mjs` refuses to run under
# flow_link for exactly that reason, which made this line a daily no-op.
#
# What replaced it: confirm flow `VyjCRz` reaches every entrant automatically
# (it triggers on list-add, so even the 2026-08-24 backfill of 510 previously
# unreachable entrants was mailed by it), and the follow-up is a human-scheduled
# campaign to segment `X7atwC` "Entered, not confirmed" — see
# `config/giveaway.json`'s confirmReminderCampaign and
# docs/giveaway-confirm-cutover.md.
#
# The script is deliberately KEPT: it is still correct under double_opt_in, which
# is the documented rollback path. Re-add this line ONLY as part of that rollback.

# Pre-close reconcile: one extra reconcile-referrals run BEFORE entries close.
#
# The draw snapshot counts a confirmation only if its gv_confirmed_at stamp is at
# or before entryClosesAt, and the reconciler stamps the time IT RUNS. The daily
# run is 08:30 UTC and the snapshot is 08:05 UTC on Sep 15, so without this every
# confirmation clicked after 01:30 PT on Sep 14 would enter the draw unconfirmed —
# 1 entry instead of 3+, referral credit zeroed. 19 entrants were in exactly that
# state at 19:44 PT on 2026-09-12. A run AFTER the close cannot fix it: it would
# stamp those confirmations with a post-close time.
#
# 06:55 UTC = 23:55 PDT Sep 14, five minutes before the close; a normal run takes
# about a minute. Clicks in the last five minutes are still missed, which is the
# stated residual. The missing year field means it fires again in 2027, where it
# is one more idempotent reconcile. No TZ= prefix — one schedules nothing here.
GIVEAWAY_PRE_CLOSE_RECONCILE="55 6 15 9 * cd \"$PROJECT_DIR\" && $NODE scripts/giveaway/reconcile-referrals.mjs --apply >> data/reports/scheduler/giveaway-reconcile.log 2>&1"

# Entry Period close: stop the nurture and confirm flows, then freeze the draw
# pool. Klaviyo has no flow end date, and PATCH /flows accepts only status, so
# the boundary is enforced from outside. Idempotent, refuses to run before the
# close, and never retakes an existing snapshot.
#
# TIMING, AND THE TRAP IT SPENT THREE DAYS IN:
# Entries close 2026-09-14T23:59:59-07:00 (config/giveaway.json entryClosesAt),
# which is 06:59:59 UTC on Sep 15. This fires at 08:05 UTC = 01:05 PDT Sep 15,
# about an hour AFTER close. It must never fire before.
#
# It previously read `5 5 15 9 * TZ=America/Los_Angeles ...` — 05:05 UTC =
# 22:05 PT, i.e. 1.92 hours BEFORE entries closed, drafting the nurture flow
# while people were still entering and killing the `01-confirm` email's
# +2-entry rung for last-minute entrants. Adding that TZ= prefix on 2026-08-20
# was believed to be the fix. It was not, and could not be:
#   * this box runs `cron 3.0pl1`, whose binary contains NEITHER `CRON_TZ` nor a
#     `TZ` crontab variable, so every job here is scheduled on the UTC clock; and
#   * an inline `TZ=x cd ... && node` is a SHELL assignment scoped to `cd` —
#     verified on the server, node saw TZ unset.
# The prefix was inert twice over. Only the UTC fields move a job on this host.
#
# Do NOT re-add a TZ= prefix and assume it schedules anything. If entryClosesAt
# ever changes, recompute the UTC fields by hand — nothing here follows it.
GIVEAWAY_CLOSE_ENTRY_PERIOD="5 8 15 9 * cd \"$PROJECT_DIR\" && $NODE scripts/giveaway/close-entry-period.mjs --apply >> data/reports/scheduler/giveaway-close.log 2>&1"

# Publish /pages/giveaway-offer on DRAW DAY, in the gap between the draw
# (2026-09-16 19:00 UTC) and the first consolation send (22:00 UTC). All three
# consolation emails link to that page; if it is still unpublished when the first
# one goes out, every link in the campaign's only revenue event is a 404 and
# nothing else in the system would notice.
#
# 19:30 UTC = 12:30 PT, half an hour after the draw and 2.5h of slack before the
# send. No TZ= prefix — one schedules nothing on this host.
#
# The script refuses to publish BEFORE the offer opens (the page says "We drew
# the winner. It wasn't you.", which is false during an open Entry Period) and
# refuses AFTER it closes — which is what makes this line's missing year field
# harmless: it fires again in 2027 and does nothing. Never add --force here.
GIVEAWAY_PUBLISH_OFFER_PAGE="30 19 16 9 * cd \"$PROJECT_DIR\" && $NODE scripts/giveaway/publish-offer-page.mjs --apply >> data/reports/scheduler/giveaway-offer-page.log 2>&1"

# Switch the announcement bar's soap line to the any-order offer at the moment that
# discount starts (2026-11-27T08:00Z = 00:00 PST). 08:10 UTC gives 10 minutes of margin.
# The script refuses BEFORE the switch instant and does nothing after 2026-12-31, which is
# what makes the missing year field harmless: it fires again in 2027 and exits.
DATED_SOAP_ANNOUNCEMENT="10 8 27 11 * cd \"$PROJECT_DIR\" && $NODE scripts/soap-announcement-switch.mjs --apply >> data/reports/scheduler/soap-announcement.log 2>&1"

# Free-soap offer end (Sean, 2026-12-05: run it until Jan 5). The discount, the homepage
# slide and the cart auto-add stop by date on their own; the announcement bar cannot, so
# this hides its soap line once at 08:15 UTC Jan 6 (00:15 PST, after the 23:59:59 PST end).
# Refuses before the end and does nothing after 2027-01-31, so the yearless line is harmless.
DATED_SOAP_OFFER_END="15 8 6 1 * cd \"$PROJECT_DIR\" && $NODE scripts/soap-offer-end.mjs --apply >> data/reports/scheduler/soap-offer-end.log 2>&1"

# (A SECOND DAILY_GIVEAWAY_NUDGE definition lived here, identical to the one
# above it and silently overriding it — two comment blocks, one job. Both were
# removed together on 2026-08-24; see the retirement note above.)

# ── Install ──────────────────────────────────────────────────────────────────
# Strip ALL previous seo-claude entries (covers ~/seo-claude, /root/seo-claude,
# and any other path variant) to prevent duplicates from accumulating.
EXISTING=$(crontab -l 2>/dev/null || true)
CLEANED=$(echo "$EXISTING" | grep -v "seo-claude" || true)

NEW_CRONTAB="$CLEANED
# SEO Pipeline — auto-generated by setup-cron.sh ($(date +%Y-%m-%d))
# ── Collectors (daily) ──
$DAILY_CLARITY
$DAILY_SHOPIFY
$DAILY_GSC
$DAILY_GA4
$DAILY_GOOGLE_ADS
# ── Index + map (daily) ──
$DAILY_BLOG_INDEX
$DAILY_TOPICAL_MAP
# ── Rank tracking (daily) ──
$DAILY_RANK_TRACKER
$DAILY_RANK_ALERTER
# ── GSC opportunity (daily) ──
$DAILY_GSC_OPPORTUNITY
# ── Post performance (daily) ──
$DAILY_POST_PERFORMANCE
# ── Pipeline prioritizer (daily — after signals, before calendar-runner) ──
$DAILY_PIPELINE_PRIORITIZER
# ── Content pipeline (daily) ──
$DAILY_SCHEDULER
$DAILY_PIPELINE_SCHEDULER
$DAILY_CALENDAR_RUNNER
# ── Indexing (daily) ──
$DAILY_INDEXING_CHECKER
$DAILY_INDEXING_FIXER
# ── Ads + campaigns (daily / high-frequency) ──
$DAILY_ADS_OPTIMIZER
$DAILY_CAMPAIGN_MONITOR
$HOURLY_CAMPAIGN_STATUS
$FREQUENT_CAMPAIGN_AD_FIXER
# ── Publish-drift detector (daily) ──
$DAILY_PUBLISH_DRIFT
# ── Performance engine (daily) ──
$DAILY_PERFORMANCE_ENGINE
# ── Drift detectors (daily, detect only — before the digest) ──
$DAILY_CONTENT_MIRROR_RECONCILE
$DAILY_CONTENT_MIRROR_GATE
$DAILY_PDP_TEMPLATE_GATE
$DAILY_REJECTED_KEYWORDS_GATE
$DAILY_COPY_SURFACE_CLAIMS_GATE
$DAILY_VALUE_STACK_GATE
$DAILY_POST_META_GATE
$DAILY_THEME_CLAIMS_GATE
$DAILY_SCHEDULER_HEARTBEAT
$DAILY_AMAZON_ACCOUNT_HEALTH
$DAILY_AMAZON_REVIEW_REQUESTS
$MONTHLY_CULINA_REPORT
$WEEKLY_CULINA_STOCK_ALERTS
$EVERY_15_AMAZON_INBOUND
# ── Creator program (daily, before the digest) ──
$DAILY_PACK_LISTINGS
$DAILY_TRYBE_REVIEW
$DAILY_CREATOR_REVIEW_ASK
$DAILY_UGC_REELS
$WEEKLY_UGC_REELS_REPORT
$DAILY_SOCIAL_POSTER
$WEEKLY_SOCIAL_ORGANIC
$DAILY_INSTAGRAM_DM
$DAILY_INSTAGRAM_DM_DIGEST
$HOURLY_SUPPORT_INBOX
$CREATOR_OUTREACH
$PRESS_OUTREACH
$PRESS_OUTREACH_DRAFT
$PRESS_OUTREACH_LINKS
$WEEKLY_FOUNDER_NOTES_SEND
$DAILY_FOUNDER_NOTES_INGEST
$DAILY_INBOX_SORTER
$DAILY_AD_TEST_MONITOR
$DAILY_CREAM_SEARCH_REPORT
# ── Daily digest ──
$DAILY_RECAP_REVIEWER
$DAILY_SUMMARY
# ── Weekly (Monday) ──
$WEEKLY_INSIGHTS
$WEEKLY_CRO_ANALYZER
$WEEKLY_META_AB_CHECKER
$WEEKLY_CTR_PROGRAM
$WEEKLY_META_OPTIMIZER
$WEEKLY_QUICK_WIN
$WEEKLY_SEO_OPPORTUNITY
$WEEKLY_KEYWORD_RESEARCH
$WEEKLY_META_ADS_COLLECTOR
$WEEKLY_META_ADS_ANALYZER
$WEEKLY_SEO_IMPACT
$WEEKLY_COMPETITOR_WATCHER
# ── Weekly (Sunday) ──
$WEEKLY_ADS_RECAP
$WEEKLY_CAMPAIGN_ANALYZER
$WEEKLY_OFFSITE_BACKUP
$WEEKLY_PRUNE_AD_STUDIO
$WEEKLY_CREATIVES_BUDGET
# ── Biweekly ──
$BIWEEKLY_STRATEGIST
# ── Monthly ──
$MONTHLY_CONTENT_GAP
$MONTHLY_PRIORITY_TUNER
# ── Soap giveaway (daily, UTC) ──
$DAILY_GIVEAWAY_RECONCILE
$DAILY_GIVEAWAY_REFERRAL_AUDIT
$DAILY_GIVEAWAY_REPORT
$GIVEAWAY_PRE_CLOSE_RECONCILE
$GIVEAWAY_CLOSE_ENTRY_PERIOD
$GIVEAWAY_PUBLISH_OFFER_PAGE
$DATED_SOAP_ANNOUNCEMENT
$DATED_SOAP_OFFER_END
"

echo "Installing cron jobs..."
echo "$NEW_CRONTAB" | crontab -

echo ""
echo "Installed:"
echo ""
echo "  HIGH FREQUENCY"
echo "  Hourly   — campaign-status-checker"
echo "  Hourly   — campaign-ad-fixer"
echo ""
echo "  DAILY"
echo "  06:00 UTC — blog-index refresh"
echo "  06:05 UTC — topical-map refresh"
echo "  06:45 PT  — ads-optimizer"
echo "  07:00 UTC — rank-tracker (DataForSEO)"
echo "  07:30 PT  — campaign-monitor"
echo "  07:30 UTC — performance-engine"
echo "  10:00 UTC — calendar-runner (--run --all)"
echo "  11:00 UTC — indexing-checker"
echo "  11:05 UTC — recap reviewer (fixes the digest's open problems, removes low-demand posts, writes the report the digest reads)"
echo "  11:30 UTC — indexing-fixer"
echo "  12:20 UTC — content-mirror drift gate (detect only, never resyncs)"
echo "  12:40 UTC — post-meta drift gate (detect only, never writes)"
echo "  12:50 UTC — scheduler heartbeat (detect only, never kills a run)"
echo "  12:55 UTC — trybe-review (creator claim screen; never approves or rejects)"
echo "  20:20 UTC — ugc-reels (one Trybe creator video to Instagram a day; Mon 12:02 report)"
echo "  18:20 UTC Mon/Wed/Fri — social-poster (one approved static to Instagram + Facebook)"
echo "  09:40 UTC Sat — social-organic (drafts organic posts into the Social tab as pending)"
echo "  hourly :21 UTC — support-inbox (Reale redirects, tracking replies, forwards to Sean)"
echo "  every 10 min — instagram-dm (auto-answers DM 'Natural' with a single-use code); 12:58 UTC digest of DMs waiting on Sean"
echo "  12:10 UTC — ad-test-monitor (paid test stop rules; reports, never pauses)"
echo "  13:40 UTC — inbox-sorter (files new Hushmail mail into learned folders; never deletes)"
echo "  every 30 min — creator-outreach (creator emails from Hushmail; replies anytime, scheduled 16-24 UTC)"
echo "  13:00 UTC — clarity, shopify, gsc, ga4, google-ads collectors"
echo "  13:00 UTC — daily summary digest"
echo "  13:30 UTC — gsc-opportunity report"
echo "  13:30 UTC — rank-alerter"
echo "  13:30 UTC — post-performance (30/60/90-day milestone review)"
echo "  13:45 UTC — publish-drift detector"
echo "  14:00 UTC — pipeline-prioritizer (rank backlog, inject unmapped queries)"
echo "  15:00 UTC — scheduler (publish-due + pipeline)"
echo "  16:00 UTC — pipeline-scheduler (brief drip)"
echo ""
echo "  WEEKLY (Monday)"
echo "  02:00 UTC Mon — competitor-watcher (UTC, like every job here; PT hour shifts with DST)"
echo "  03:00 UTC — meta-ads-collector"
echo "  03:10 UTC — meta-ads-analyzer"
echo "  07:30 UTC — insight-aggregator"
echo "  08:00 UTC — keyword-research (DataForSEO)"
echo "  14:45 UTC — cro-analyzer"
echo "  14:30 UTC — seo-impact (what's working / organic revenue)"
echo "  14:35 UTC on the 10th - culina-report (monthly inventory + P&L email to Travis)"
echo "  14:40 UTC Mon - culina stock alerts (weekly: every product below 60 days of cover)"
echo "  :07/:22/:37/:52 every hour - amazon-inbound (Travis case list email -> FBA booked, case labels back to him; AWD to Sean)"
echo "  14:10 UTC — seo-opportunity-analyzer (rank winnable opportunities, stage bigger moves)"
echo "  14:50 UTC — meta-ab-checker (conclude tests, auto-revert losers)"
echo "  14:55 UTC — ctr-program (plan the wave + holdout; read-only, no Shopify writes)"
echo "  15:00 UTC — meta-optimizer (rewrite low-CTR metas) + quick-win-targeter"
echo ""
echo "  WEEKLY (Sunday)"
echo "  06:00 PT  — campaign-analyzer"
echo "  07:00 PT  — ads-weekly-recap"
echo "  17:00 UTC — offsite snapshot backup (DigitalOcean Spaces, keeps 12 weekly)"
echo "  17:30 UTC — prune-ad-studio (deep age-only prune, past 90 days)"
echo "  18:00 UTC — creatives-budget (hard disk ceiling sweep)"
echo ""
echo "  BIWEEKLY (every other Sunday)"
echo "  12:00 UTC — content-strategist calendar refresh"
echo ""
echo "  MONTHLY (1st of each month)"
echo "  08:00 UTC — content-gap analysis (DataForSEO)"
echo "  16:00 UTC — priority-tuner (closed-loop weight tuner)"
echo ""
echo "  SOAP GIVEAWAY (daily, UTC — see comments in this script for the TZ trap)"
echo "  08:30 UTC — giveaway reconcile-referrals (confirmation/referral rungs)"
echo "  08:40 UTC — giveaway referral audit (why a referral isn't paying; reports near-misses)"
echo "  08:45 UTC — giveaway daily report (spend gates)"
echo "  06:55 UTC 2026-09-15 — giveaway pre-close reconcile (stamps confirmations inside the Entry Period)"
echo "  08:05 UTC 2026-09-15 — giveaway close-entry-period (~1h AFTER entries close; UTC clock, no TZ prefix)"
echo ""
echo "View with: crontab -l"
echo "Logs in:   $PROJECT_DIR/data/reports/scheduler/"
