# Server deployment

Moved word for word from `CLAUDE.md` on 2026-12-27. `CLAUDE.md` keeps the short rules and points here.

## Server Deployment

**Node version:** pinned to **22 LTS** (`.nvmrc`, `engines` in `package.json`). The server runs 22.x and is the production truth; 25 is a non-LTS release and must not be what you validate against. Run `nvm use` in this repo before testing — a mismatch is not cosmetic. Node 25 locally vs 22 on the server hid a dead test for months: `AbortSignal.timeout()` uses an unref'd timer, so a stubbed-fetch test never settled on 22 and `node --test` reported it `cancelled`, which prints alongside `# fail 0` and reads like a pass. **When reading test output, check the cancelled count, not just fail.**

**Server:** `root@137.184.119.230` (DigitalOcean, Ubuntu)
**Project path:** `/root/seo-claude`
**Process manager:** PM2 — process name `seo-dashboard`
**Cron:** `crontab -l` on the server lists every job and is the production truth. As of 2026-08-21, `scripts/setup-cron.sh` is a **complete, verified mirror** of it — every job that runs live has a variable in the script (see the script's own job list, printed when it runs). `crontab -l` is still the thing to trust day-to-day; the script exists so a server rebuild or crontab restore can reproduce it exactly instead of silently dropping jobs no one remembered to write down. Main scheduler entry runs at 15 UTC (8 AM PT). Daily-summary email runs at 13 UTC (5 AM PT). All soap-giveaway jobs (`DAILY_GIVEAWAY_RECONCILE`, `DAILY_GIVEAWAY_REPORT`, `DAILY_GIVEAWAY_NUDGE`, `GIVEAWAY_CLOSE_ENTRY_PERIOD`) are version-controlled in the script — re-running it re-installs them from source instead of relying on a hand-edited live crontab.

**EVERY cron job on this box is scheduled in UTC. A `TZ=` prefix schedules nothing — it never has.** This paragraph used to say the opposite, and the error had teeth. Verified on the server 2026-08-23:

- `cron 3.0pl1` is what runs here, and `strings /usr/sbin/cron` contains **neither `CRON_TZ` nor a standalone `TZ`** — this cron has no timezone variable at all, so the UTC fields are the only thing that decides when a job fires.
- An inline `TZ=America/Los_Angeles cd "$DIR" && node …` is a *shell* assignment scoped to `cd`, not a cron directive. Run on the server, node saw `TZ` **unset**.

All five `TZ=America/Los_Angeles` prefixes were therefore inert twice over, and **were stripped from both `scripts/setup-cron.sh` and the live crontab on 2026-08-23** — removing them changed no behaviour (that is precisely the point) and stops the next reader believing a job is Pacific-scheduled when it is not. `grep -c 'TZ=America' <(crontab -l)` now returns **0**. The one that mattered: `GIVEAWAY_CLOSE_ENTRY_PERIOD` was `5 5 15 9 *`, believed fixed on 2026-08-20 by adding that prefix. It was **not** fixed — 05:05 UTC is 22:05 PT, still **1.92 hours before** entries close at `2026-09-14T23:59:59-07:00` (= 06:59:59 UTC), which is exactly the original bug: drafting the nurture flow while people are still entering and killing the `01-confirm` email's +2-entry rung for last-minute entrants. Rescheduled 2026-08-23 to **`5 8 15 9 *`** — 08:05 UTC = 01:05 PDT on Sep 15, about an hour after close — and the dead prefix removed. `config/giveaway.json`'s own `_datesNote` had already recorded the truth ("it is a UTC-clock cron and does NOT follow this field"); this file contradicted it.

**Do not add a `TZ=` prefix expecting it to move a job.** Change the UTC fields, and remember that any job whose correct hour is defined in Pacific has to be re-checked when DST flips.

**Verifying the mirror still matches** (run after any change to `scripts/setup-cron.sh`, without touching the live crontab — stops before the script's own `crontab -` install line, so it only ever reads):

```bash
ssh root@137.184.119.230 'crontab -l' | grep -vE '^\s*#|^\s*$' | sort > /tmp/live-jobs.txt

sed -n '1,737p' scripts/setup-cron.sh \
  | sed 's#PROJECT_DIR="\$(cd "\$(dirname "\$0")/\.\." \&\& pwd)"#PROJECT_DIR=/root/seo-claude#' \
  | sed 's#NODE="\$(which node)"#NODE=/usr/bin/node#' \
  | grep -v '^mkdir -p' > /tmp/generate-mirror.sh
source /tmp/generate-mirror.sh > /dev/null
echo "$NEW_CRONTAB" | grep -vE '^\s*#|^\s*$' | sort > /tmp/script-jobs.txt

diff /tmp/live-jobs.txt /tmp/script-jobs.txt   # empty output = exact mirror
```

As of **2026-08-24 (fourth check, after `WEEKLY_CTR_PROGRAM` was added to the script) the diff is ONE `>` line** — **49 live, 50 in the script**, the one line being `WEEKLY_CTR_PROGRAM` itself. Note the live count moved 48 → 49 between the third check and this one: `DAILY_CONTENT_MIRROR_GATE` was installed on the box in the interim, which is why its own `>` line has gone. That is the mirror working — re-measure the counts, never carry them forward from this paragraph. That is the correct, intended state for a job that is written down but not yet installed, exactly as `DAILY_POST_META_GATE` showed earlier the same day; running `setup-cron.sh` on the server closes it. A `<` would be the alarming direction: a live job nobody wrote down.

(It was **EMPTY at 48 job lines on both sides** immediately before that, after the nudge retirement.)

Two changes landed between the two checks that day, and the direction of the diff is what tracked them:

- **`DAILY_POST_META_GATE` was installed.** It had been added to the script and deliberately left uninstalled, showing as a single `>` line ("in the script, not yet live"). It is now live and the line is gone, which is exactly what a completed install looks like. A `<` would have meant a live job nobody wrote down — the condition this mirror exists to catch.
- **`DAILY_GIVEAWAY_NUDGE` was retired** from both sides (49 → 48). See the retirement note in `scripts/setup-cron.sh`: under `confirmMechanism: flow_link` it was a daily no-op, because re-subscribing a SINGLE opt-in list sends no email at all and `nudge-unconfirmed.mjs` refuses to run. Removing it from the script alone would have left a live job nobody wrote down; removing it live alone would have had the next `setup-cron.sh` run reinstall it. **Retiring a job means both sides, in the same change.** The script also carried **two identical `DAILY_GIVEAWAY_NUDGE` definitions** under different comment blocks, the second silently overriding the first — both went.

(The diff was also empty on 2026-08-23, and was previously non-empty on one cosmetic line — the live `prune-ad-studio` entry had been hand-added via `crontab -e` with different shell quoting and an absolute log path. Same schedule, same command, same effective log file, and it now matches.)

**Note the two `sed` line numbers above are positional and go stale** whenever `setup-cron.sh` grows. `1,737p` (re-derived 2026-11-11) must stop at the line *before* the script's own `echo "$NEW_CRONTAB" | crontab -` install line — re-derive it with `grep -n 'crontab -' scripts/setup-cron.sh` rather than trusting the number here. Cutting too early silently yields **zero** job lines and a diff that looks like catastrophic drift; that is a broken command, not a broken crontab.

The line count that matters is the number of job lines (**49 live / 50 in the script as of 2026-08-24**, verified read-only against the box: `DAILY_POST_META_GATE` was installed (+1), `DAILY_GIVEAWAY_NUDGE` was retired (−1), `DAILY_CONTENT_MIRROR_GATE` was added and then installed (+1 both sides), and `WEEKLY_CTR_PROGRAM` was added to the script without being installed (+1 script-side only); it was 48 on 2026-08-23, itself down from 49 when `unmapped-query-promoter` was retired), not the file's raw line count — the live crontab also carries several stale auto-generated header-comment blocks from past runs of this script that `grep -v '^\s*#'` strips out along with everything else commented.

### The post-meta drift gate — `DAILY_POST_META_GATE`, 12:40 UTC, DETECT ONLY

`scripts/reconcile-post-metas.mjs --ref origin/main` is the deploy gate documented below. `scripts/check-post-meta-drift.mjs` is the same question **on a timer**, and it exists because that gate is only ever consulted by whoever happens to be deploying: between deploys the box can grow a field nobody has classified, or a `meta.json` that no longer parses, and neither is visible until a deploy trips over it at 2 AM. A parse failure is the worse of the two — every reader in the fleet `catch {}`s one and carries on as though the file were empty.

**It can never fix anything.** The arguments it passes are a frozen constant (`GATE_ARGS = ['--ref', 'origin/main', '--no-run-record']`), `--apply` is refused with exit 64, and no branch of it writes a `meta.json`. A reconcile applying on a timer would resolve the CONTESTED fields — `title`, `meta_description`, `target_keyword` — unattended, where the losing value is somebody's compliance fix or somebody's A/B-tested title. `scripts/triage-orphan-briefs.mjs --drop-non-earning` is what a scheduled write looks like when it is wrong: it ran on a fresh-but-wrong report and permanently destroyed three paid-for briefs.

How each exit code is reported, all through one **deferred** `notify()` — never `immediate: true`, and the wrapper always exits 0 so cron has nothing to say that the digest does not:

| exit | digest `status` | why |
|---|---|---|
| 0 in sync | `success` | routine |
| 1 diverged | `success` | **also routine** — cron rewrites these files all day, so the box is *expected* to be ahead of git. Reported quietly on purpose; a daily failure row for the normal state is how a digest stops being read. |
| 2 unclassified field | `error` | the case a human genuinely needs. Some agent started writing a field `FIELD_OWNERS` has never heard of, and the next deploy cannot resolve it. Renders in the digest's **Failures** block. |
| 3 will not parse | `error` | conflict markers or a truncated write, already on the box, silent today. |

`status: 'error'` on this fleet changes **rendering only** — it has never escalated to an email — so it is the right way to put something in the block a human reads without paging anyone.

Two details that are decisions, not accidents. It runs `git fetch --quiet origin` first (remote-tracking refs only — never HEAD, never the working tree), because comparing against a stale `origin/main` silently under-reports; the fetch's outcome is stated in the digest body rather than assumed. And it passes **`--no-run-record`**, a flag added to `reconcile-post-metas.mjs` for this caller alone: a deploy runs that script a handful of times and its `run-<id>/` record is the audit trail, but a daily cron would leave one every morning forever, and this box has already lost four days of cron to a full disk. The detector writes no `meta.json`, so there is no decision to audit — its human report goes to the cron log on stdout. The flag is **ignored when `--apply` is set**: a run that wrote files always leaves the record naming every value that lost.

**12:40 UTC, and the hour is chosen against two UTC landmarks rather than a Pacific wall-clock time**, so DST cannot walk it out from between them: 20 minutes before the 13:00 UTC `daily-summary`, so the row lands in the **same** morning's digest instead of tomorrow's; and ~2h20m before the 15:00 UTC scheduler, so it reports a settled tree rather than one mid-pipeline. Per the UTC-only rule above it carries **no `TZ=` prefix** — one would schedule nothing — and `tests/scripts/post-meta-drift-gate.test.js` now pins that *no* line in `setup-cron.sh` carries one, so the five that were stripped on 2026-08-23 cannot creep back.

### The content-mirror drift gate — `DAILY_CONTENT_MIRROR_GATE`, 12:20 UTC, DETECT ONLY

`scripts/check-content-mirrors.mjs` is the read-only mirror check. `scripts/check-content-mirror-drift.mjs` is the same question **on a timer**, routed into the 5 AM digest, because a detector nobody runs is not a detector: the 27 different-article mirrors found on 2026-08-23 had been wrong since an April bulk import and nothing anywhere said so for four months.

**It may never resync, and that is a structural guarantee rather than a promise.** `scripts/reconcile-content-mirrors.mjs` exists and is `--apply`-gated, so this cron line is one careless edit away from a nightly overwrite of `content.html` — which would eventually fire inside the minutes when `agents/refresh-runner` legitimately has a paid LLM rewrite sitting in that file. So `GATE_ARGS` is frozen, `--apply` and `--snapshot-live` are refused with exit 64, and a test counts the child processes to pin that the one thing this file spawns is the read-only check. (The reconciler IS named in the digest body — a human reading the row needs to be told where to go — which is why the test counts spawns rather than scanning for the string.)

**`GATE_ARGS` is the empty list, and that is the `--no-run-record` decision.** `check-post-meta-drift.mjs` passes that flag so a daily cron does not leave a `run-<id>/` directory every morning forever on a box that has already lost four days of cron to a full disk. Here the check writes nothing at all *unless* given `--snapshot-live --apply`, which would drop ~80 full live article bodies into `data/reports/content-mirror/` daily. Adding a flag is the hazard; the frozen empty list is the fix. The human report still reaches the cron log on stdout.

| exit | digest `status` | why |
|---|---|---|
| 0 every mirror matches | `success` | routine |
| 1 deep divergence (0.25–0.75 band) | `success` | the operator's decision on 2026-08-24 was to leave that threshold **advisory** rather than promote it to a refusal. A daily failure row for a band we have deliberately chosen not to block on is how a digest stops being read; the posts are still named in the body. |
| 2 a different article | `error` | `agents/publisher` already refuses to republish it, so the live page is safe — what is broken is that the post can never be republished at all until somebody reconciles the mirror. Renders in the **Failures** block. |
| 3 a post could not be read | `error` | silent otherwise: every reader `catch {}`s a read failure and carries on as though the file were empty. |

One **deferred** `notify()`, never `immediate: true`, and the wrapper always exits 0 so cron has nothing to say the digest does not — the single exception is refusing a write flag, which is a usage error rather than a finding.

**12:20 UTC, expressed in UTC because a `TZ=` prefix schedules NOTHING on this host.** The hour sits between three UTC landmarks, none of them a Pacific wall-clock time, so DST cannot walk it out from between them: 40 minutes before the 13:00 UTC `daily-summary`, so the row lands in the **same** morning's digest; 20 minutes before the 12:40 UTC post-meta gate, so the two cheap detectors do not share a slot; and ~2h40m before the 15:00 UTC scheduler, **whose link-repair step is the very republish this drift endangers** — reporting before it runs is the point. Cost is one `getBlogs` + one `getArticles` per blog (~204 articles) and a local pass, all GETs.

Both inconsistencies found while building this mirror are now **resolved**, and both turned out to be a doc that was wrong rather than a schedule that was:

- **`unmapped-query-promoter` — cutover finished 2026-08-23.** Its header claimed `DEPRECATED (2026-06) … no longer scheduled` while the live crontab ran it daily at `45 13 * * *`, fifteen minutes before `pipeline-prioritizer`, both writing to the same content calendar. The header was corrected first, then the schedule was retired on evidence: the prioritizer reads the **same** `gsc-opportunity.unmapped[]` feed at the **same** 500-impression floor, and the promoter's final runs qualified **zero** items (18 under the floor, 5 already covered). Retiring it removed a daily no-op, not a capability. The agent file is kept and still runs by hand.
- **`competitor-watcher` — header corrected 2026-08-23.** It runs `0 2 * * 1` (02:00 UTC Monday) while its header claimed "weekly Sun 7:00 PM PT" — true only during PDT, silently 6 PM PT once PST resumes. **The tempting fix, a `TZ=` prefix, does not work on this host** (see the UTC-only note above), so the header now states the UTC contract and names the DST drift instead of pretending it away. A weekly competitor crawl does not care which hour it lands on.
### The rejected-keywords drift gate — `DAILY_REJECTED_KEYWORDS_GATE`, 12:30 UTC, DETECT ONLY

`data/rejected-keywords.json` is one of the two tracked files production writes on its own that REMAIN tracked (the other is `data/posts/*/meta.json`), and until 2026-09-01 it was the one with **no timer**. **That count was wrong until 2026-09-06 and the error had teeth** — see "Agent `latest.json` reports are untracked" below: thirteen `data/reports/*/latest.json` were also tracked and also production-written, and one of them served April data to seven agents for 145 days. They are gitignored now, so the count is honest again rather than merely smaller. `scripts/reconcile-rejected-keywords.mjs` has always existed; it is only ever run by whoever happens to be deploying, which is exactly how **37 entries came to exist nowhere but the production box for four months** (last commit 2026-04-08) with nothing anywhere saying so. `scripts/check-rejected-keywords-drift.mjs` is the same question on a timer, routed into the 5 AM digest.

**Losing an entry here does not fail loudly — it silently re-authorises spend.** Nine agents read this file and it is the last gate before `calendar-runner` commits a full paid research + writing pipeline to a topic Sean already rejected.

**It can never write.** `GATE_ARGS` is frozen at `['--ref', 'origin/main']`, `--apply` is refused with exit 64, and the file contains no write of any kind (pinned by a source scan). Unioning two sides of a file that records HUMAN decisions is not something to run unattended — `scripts/triage-orphan-briefs.mjs --drop-non-earning` is what a scheduled write looks like when it is wrong.

**THE SEVERITY SPLIT IS DELIBERATELY NOT THE POST-META GATE'S, and the reason is structural.** There, *any* divergence is routine, because the deploy runs a per-field 3-way merge that cannot lose a value. Here **there is no such merge** — the file's safety depends entirely on somebody running the reconcile — so the DIRECTION of drift is what carries the meaning:

| state | digest `status` | why |
|---|---|---|
| in sync | `success` | routine |
| **box ahead of git** | `success` | **also routine** — `content-strategist` appends from the 15:00 UTC cron and the dashboard writes from two routes, so the box growing entries is the normal state. Reported quietly, naming the count; a daily failure row for the normal state is how a digest stops being read. |
| **git ahead of box** | `error` | the case a human genuinely needs. Either a deploy already reverted box entries, or a commit has not reached the box — both end with a rejected keyword becoming writable again. Renders in the **Failures** block. |

One **deferred** `notify()`, never `immediate: true`, and the wrapper always exits 0 so cron has nothing to say the digest does not — the single exception is refusing a write flag, which is a usage error rather than a finding.

**12:25 UTC, in UTC because a `TZ=` prefix schedules NOTHING on this host** — and 25 rather than 30 because **12:30 is already taken by `check-bundle-value-stack-drift.mjs`**. **Count the detectors in this window against the LIVE crontab, never against this paragraph** — it said "FOUR" and was already **SEVEN** by 2026-09-05: 12:20 content-mirror, **12:25 here**, 12:30 value-stack, 12:35 copy-surface, 12:40 post-meta, 12:45 theme-claims, 12:50 scheduler-heartbeat. None share a minute, so a slow one cannot delay the next, and all sit ahead of the 13:00 `daily-summary` so every row lands in the SAME morning's digest. **Check `crontab -l` for a free minute before adding another**: this gate was first written at 12:30 and collided, which is only visible against the LIVE crontab, never against the script. **Every tracked file production writes now has a timer** — `data/posts/*/meta.json`, `data/rejected-keywords.json` and the content mirrors; before this one, rejections were the only gap. The thirteen `data/reports/*/latest.json` found on 2026-09-06 got no timer and need none: they were **gitignored** instead, which removes the hazard rather than watching it.

### The scheduler heartbeat — `DAILY_SCHEDULER_HEARTBEAT`, 12:50 UTC, DETECT ONLY

**A wedged `scheduler.js` is invisible to the 5 AM digest BY CONSTRUCTION, and that is why this exists.** The digest reports what agents `notify()`; a process that never exits never notifies. So a hung run is not a missing row — it is a row that *can never exist*. On **2026-09-01** the scheduler hung inside `agents/theme-seo-auditor`'s Lighthouse call and was **still running on 2026-09-05**: every monthly step after it silently never ran, no failure was ever recorded, and its orphaned Chrome tree held **~334 MB on a 961 MB box** until the OOM killer took `seo-dashboard` down **642 times** instead. It was found from a Cloudflare 502, four days later. PR #786 bounded a hung *step* (`STEP_TIMEOUT_MS`); this answers the different question — **did the RUN finish** — because a bounded hang is still a hang, and the next thing to hang will not be a Lighthouse call.

**It keys on log markers rather than a new heartbeat file, and that choice is what let it be validated.** `scheduler.js` already logs `Content Scheduler starting` and `Scheduler done.`, both unique to it, so the evidence exists for every run that has ever happened. Replayed over the **42 runs since 2026-07-26: 41 completed and exactly ONE did not — 2026-09-01, the incident.** One firing in six weeks, on the real event, zero false positives. A new heartbeat file would have had no history to check against. (Before 2026-07-26 the log carries many unmatched starts — that era spans the disk-full outage and the double-logging bug in `log()`, so it is not comparable and calibrates nothing.)

**THE `ps` CHECK IS LOAD-BEARING, NOT A GARNISH — log evidence alone goes silent after one day.** The Sep 2/3/4/5 runs each started and completed normally while the Sep 1 process was still alive, so "does the most recent start have a matching completion?" reads **perfectly healthy** on four of the five mornings. A stale scheduler process is therefore checked **before** completion is even consulted, and a healthy latest run can never mask an older one that never died. Pinned by a test built from that exact production shape.

**It may never kill the run it finds.** The obvious "improvement" is to have it reap a stuck scheduler; that is forbidden and a test enforces it (the only command it may spawn is `ps`). A scheduler mid-publish is holding live Shopify writes, and reaping it from a timer on a *duration heuristic* is how a half-published post happens unattended at 4 AM — the same class of mistake as `scripts/triage-orphan-briefs.mjs --drop-non-earning`, which ran on a fresh-but-wrong report and permanently destroyed three paid-for briefs. It reports; a human kills.

| exit | state | digest `status` | why |
|---|---|---|---|
| 0 | healthy | `success` | routine |
| 1 | in progress, inside budget | `success` | routine — should never be seen at 12:50 (the 15:00 run is ~21.8h finished), but this is also run by hand |
| 2 | **stuck** | `error` | the 2026-09-01 shape; names the pid and **the last step line it logged**, which points straight at the wedged agent |
| 3 | **died** | `error` | started, never completed, nothing alive — killed or crashed. On this box the OOM killer is the likeliest cause |
| 4 | **no run** | `error` | nothing within `NO_RUN_HOURS` — cron itself has stopped, the 2026-06 disk-full signature |
| 5 | **orphaned browser** | `error` | pipeline healthy but a puppeteer Chrome outlived it. The RESOURCE half of the incident, which outlives the run that spawned it |

One **deferred** `notify()`, never `immediate: true`, and it always exits 0 so cron has nothing to say the digest does not.

**Both constants are measured.** `MAX_RUN_MINUTES` is **480** — across the 41 completed runs since 2026-07-26 the median is 38.7 min, p90 150.1 min and the **longest 365.7 min (6.1h)**, because publishing days are genuinely long; 480 is 1.3× that, and a ceiling at or under it would call a normal heavy day "stuck" and train the reader to ignore the row. `NO_RUN_HOURS` is **26**: the run starts at 15:00 UTC and this fires at 12:50 UTC, so on a *healthy* box the last start is always ~21.8h old and any ceiling under that would fire every morning. Tests pin both floors against those measurements.

**Claude Code CLI on the server is a fleet-wide dependency — every LLM call runs through it.** The subscription transport spawns `~/.local/bin/claude` (a symlink into `~/.local/share/claude/versions/<v>`), and `childEnv` sets `DISABLE_AUTOUPDATER=1`, so it **never updates itself** and new models are refused (HTTP 400, "version X or newer is required") until someone updates it. **2.1.288 since 2026-10-03** (was 2.1.273; `claude-opus-5-5` needs ≥2.1.280). How to update safely, as done then: (1) canary first without touching the fleet: `npm install --prefix /tmp/ccNEW @anthropic-ai/claude-code@<v>` and run real `lib/anthropic.js` calls with `CLAUDE_BIN=/tmp/ccNEW/node_modules/.bin/claude` in that one process, checking every fleet model, a forced truncation (must still return `stop_reason: 'max_tokens'`, which every truncation guard depends on), a system prompt and an image call; (2) back up the current version dir (`cp -a ~/.local/share/claude/versions/<old> ~/claude-cli-<old>.bak`); (3) with no `claude -p` or `scheduler.js` running, `DISABLE_AUTOUPDATER= ~/.local/bin/claude install <v>`; (4) re-verify under `env -i HOME=/root PATH=/usr/bin:/bin`, the cron environment. **Rollback is one command:** `ln -sfn /root/claude-cli-2.1.273.bak /root/.local/bin/claude`. The installer's "~/.local/bin is not in your PATH" warning is harmless: the transport resolves that path itself.

**SSH:** Key-based auth — no password from this machine.

### Deploy

```bash
ssh root@137.184.119.230 'cd ~/seo-claude && git pull && pm2 restart seo-dashboard'
```

### Snapshot backups

`data/snapshots/` is the only copy of GSC/Clarity history past those APIs' retention windows (~16 months for GSC, shorter for Clarity) — it cannot be re-fetched once gone.

- **Offsite (authoritative):** `scripts/backup-snapshots-offsite.sh` runs on the **server**, Sundays 17:00 UTC via cron → DigitalOcean Spaces `rsc-backups/snapshots/`, keeps 12 weekly archives. **It archives TWO sets** through one shared upload/verify/prune path (a second copy of that logic is a second copy that drifts): `snapshots`, and `post-state` — `data/posts/*/state.json`, built from a FILE LIST rather than a directory so the content mirrors and every other per-post intermediate are not swept in. The empty-set rule differs by set on purpose: an empty snapshot tree is an emergency and aborts the run, while an empty `post-state` set is skipped with a notice, because failing there would take the snapshot backup down with it. Credentials are `SPACES_*` in `.env`; rclone is configured purely via `RCLONE_CONFIG_*` env vars, so there is no `rclone.conf` holding a second copy of the secret. Verifies the uploaded object's byte size against local before reporting success, then prunes.
- **Local working copy:** `npm run sync-snapshots` (rsync server→local, ~78 MB, ~3s). Direction is hardcoded and `--delete` is deliberately omitted — local accumulates as a superset so a server-side loss can't propagate. A launchd job runs it daily at 09:00.
- **Restore:** download the archive from Spaces and `tar xzf` it over `data/snapshots/`. Verified working 2026-07-26.

### Status check

```bash
ssh root@137.184.119.230 'pm2 status && pm2 logs seo-dashboard --lines 20 --nostream'
```

### Workflow

1. Merge PR to `main` on GitHub
2. Run the deploy command
3. Verify dashboard is `online` in PM2 output

### Deploy hygiene — backfills run AFTER `git pull`, never before

The `data/` tree contains tracked files (e.g. `data/posts/<slug>/meta.json`) that get modified in-place by backfill scripts. If you `git stash push` before pulling, those uncommitted updates land in stash and get forgotten. Run any data backfill **after** the pull — scripts are idempotent so re-running on top of fresh code is safe.

### The stash dance is RETIRED for cron-written tracked files — it produced invalid JSON on production twice in one day

This section used to say: if `git pull` fails on a dirty tree, `git stash push` → `git pull` → `git stash pop`, and resolve by hand if the pop conflicts. **On 2026-08-23 that procedure corrupted production data twice.**

- **Incident 1 (PR #629, `data/rejected-keywords.json`)** — the pop conflicted and left **20 conflict markers** inside a tracked JSON file that nine agents parse. Resolved by hand.
- **Incident 2 (PR #634, five `data/posts/*/meta.json`)** — `git pull` aborted, the five files were stashed, pulled, popped; **all five conflicted, all five were invalid JSON on the production box.** And "resolve by hand" could not mean taking a side: HEAD was missing `indexing_state`, `indexing_submissions`, `published_at` and `shopify_status: published` — **including a backfill that had run hours earlier** — because the committed copies are stale by construction. Taking git's side reverts production; taking the box's side reverts the compliance fix the deploy existed to ship. It had to be resolved field by field.

**Why it fails, plainly:** `git stash pop` runs a three-way **text** merge, and git's merge driver for `.json` is the line-based default. Two sides that edited nearby lines of the same pretty-printed object produce `<<<<<<<` markers *inside the JSON*. The file is then unparseable to every reader on the box — including the cron jobs that run before anyone notices, several of which `catch {}` a parse failure and carry on as though the data were empty. The stash is not the bug. **Running a text merge over a machine-written data file is the bug**, and no amount of care in resolving the conflict prevents it, because the corruption happens before you see it.

So: **never let git text-merge `data/posts/*/meta.json`.** Take the pull cleanly, then merge semantically.

```bash
# 0. GATE — before anything, does the box diverge from what is about to land?
ssh root@137.184.119.230 'cd ~/seo-claude && git fetch origin && node scripts/reconcile-post-metas.mjs --ref origin/main'
#    exit 0 = clean, just pull. exit 1 = divergence, use the sequence below.
#    exit 2 = a field changed on both sides with no owner — classify it first.
#    exit 3 = something on the box is already unparseable — fix that by hand first.

# 1-4. The safe deploy, when step 0 said 1. `SNAP` is resolved on the box, so the
#      snapshot path never has to be copied back and forth by hand.
ssh root@137.184.119.230 'cd ~/seo-claude \
  && SNAP=$(node scripts/reconcile-post-metas.mjs --snapshot | sed -n "s/.*→ //p") \
  && echo "snapshot: $SNAP" \
  && git checkout -- "data/posts/*/meta.json" \
  && git pull \
  && node scripts/reconcile-post-metas.mjs --against "$SNAP" --apply; \
  pm2 restart seo-dashboard'
```

**The quotes around the pathspec are load-bearing.** Unquoted, `data/posts/*/meta.json` is expanded by the SHELL against the filesystem, which includes the ~110 post directories whose `meta.json` is UNTRACKED — git then errors `pathspec ... did not match any file(s) known to git` on the first one, and because the chain is `&&`, **the pull never runs**. That failure is safe (nothing is modified) but silent-looking: it scrolls a hundred error lines and leaves the box on old code. Quoted, git does the matching itself against tracked files only. Verified 2026-08-24.

Two details in that chain are deliberate. The reconcile is joined with `;` rather than `&&`, because it exits **2** on an unclassified conflict *after* writing a correct merge — a condition that needs a human to classify a field, not a box left unrestarted on old code. And `git checkout --` names `data/posts/*/meta.json` specifically, not `data/posts`: `content.html`, `editor-report.md` and the rest of the per-post tree are not covered by this reconcile and must not be discarded by it. If the pull still aborts after step 2, something *other* than a meta.json is dirty — deal with that file on its own merits; do not widen the checkout to make the error go away.

`--snapshot` copies every working-tree `meta.json` plus a manifest recording the **pre-pull SHA**, which becomes the merge base. That base is what makes this a real 3-way merge: a field only one side moved simply takes that side, and ownership is consulted **only** where both sides genuinely moved. `git checkout --` is then safe *because the snapshot exists* — never run it without one.

`scripts/reconcile-post-metas.mjs` is dry by default, backs up every file before writing, validates the serialized JSON and re-reads it from disk before renaming into place, and **refuses rather than writing a broken file**. It is idempotent (a second run exits 0 and writes nothing) and safe both before and after a pull. Run record with every field-level decision — including the value that lost — lands in `data/reports/post-meta-reconcile/`, which is **gitignored on purpose**: a tracked run record written by the deploy would recreate this exact hazard.

**Who owns which field** is in `FIELD_OWNERS` in `lib/post-meta-reconcile.js`, derived from an inventory of all 27 writers of a meta.json field (2026-08-23), not from memory. The rule is not "who runs on the server" — the authoring pipeline runs there too:

- **Repo owns what a human authors and a deploy exists to ship**: `slug`, `title`, `meta_description`, `target_keyword`, `tags`, `post_type`.
- **Server owns what a machine observes or stamps**: Shopify identity and publish state, `indexing_*`, `legacy_*`, refresh/rebuild stamps, `needs_rebuild`, image-generation records, `word_count`/`generated_at`/`brief_path`/`tokens_used`. `brief_path` settles the principle — its real values are `/root/seo-claude/data/briefs/…` on the server and `/Users/seanfillmore/…` locally. It is a fact about the box, not content. **`republished_at` and `republish_reason` joined this list on 2026-08-23**, and how they got there is the useful part: they entered the corpus through commit `dddd0e74` (the `best-boka-alternatives-2025` silent-draft-drift remediation), and the dated one-off script in that commit calls `updateArticle` and **nothing else** — the meta.json stamp was hand-written in the same commit, so there is no code writer anywhere. That is why PR #646 could not find one, and it is **not** a reason to leave a field unclassified: `unpublished_at`/`unpublished_reason` have no writer either and were already server-owned. **What decides ownership is what the field records, not who writes it.** These record an observation about the live world (the article was found unpublished) and the action taken against it — machine state, never authored copy — so a deploy carrying an older `meta.json` must not delete an incident's audit trail while the incident itself stays fixed on Shopify.
- **`title`, `meta_description` and `target_keyword` are CONTESTED** and the table says so: they are authored in git *and* rewritten unattended by `agents/editor` (stale-year bump), `agents/meta-optimizer` (daily stale-year pass, weekly CTR rewrite) and `agents/cannibalization-resolver`. Repo still wins — that is how a compliance fix reaches the site, and the live value already sits on Shopify regardless — but the conflict is always printed with both values instead of resolving quietly.
- **A field in neither list is `unclassified`.** One-sided changes still merge normally. If both sides moved it, the merge keeps the live box's copy (the one a pull would destroy) and **exits 2** so somebody classifies it. Nothing resolves silently, and no field is ever dropped: every key either side held is in the merged file, and every value that lost an arbitration is in the run JSON. **You should not first learn about an unclassified field mid-deploy** — `DAILY_POST_META_GATE` runs this same check every morning at 12:40 UTC and puts exit 2 (and exit 3) in the digest's Failures block; see "The post-meta drift gate" above.

**These rules survive unchanged:** `git stash pop` is still non-negotiable *if* you stashed — never leave a stash dangling, `git stash list` should be empty after a deploy. **Never** `git stash --include-untracked` on the server — it destroys ALL untracked data files (queued performance items, draft posts, generated reports), not just conflicting ones; delete specific files instead. **Never** `git reset --hard` with a dirty tree.

**THE SPLIT IS DONE (2026-08-31), so the reconcile is now a safety net rather than the mechanism.** `data/posts/<slug>/meta.json` used to mix authored copy (6 fields) with machine state (51 measured on production), in one file both tracked in git and rewritten by cron; that is what made a text merge possible at all. Machine state now lives in **`data/posts/<slug>/state.json`**, gitignored and server-authoritative, so a `git pull` has nothing to collide with. Keep `reconcile-post-metas.mjs` and `DAILY_POST_META_GATE` — they still arbitrate the 6 authored fields and still catch an unclassified field or an unparseable file — but the two-incidents-in-a-day class is structurally gone, not merely guarded.

**How it was done, and the order is the load-bearing part.** Four stages, each shipped and deployed before the next, because the middle two are no-ops until the last one lands:

1. **Back up `state.json` offsite FIRST.** It is gitignored, so unlike every other tracked data file it has no redundancy in git at all — and it holds `shopify_article_id`, the only link between a local post directory and its live article. `scripts/backup-snapshots-offsite.sh` gained a second set (`post-state`) sharing one upload/verify/prune path with the snapshot tree. **Never gitignore that file without this running.**
2. **`lib/posts.js` became the chokepoint it never was.** `getPostMeta` now returns the two files MERGED, so all 31 reader files changed zero lines — that shim is what made a staged migration possible against a corpus cron is actively writing. `partitionMetaFields` routes by `FIELD_OWNERS` and nothing else. **State WINS on a field in both**, because during the migration `meta.json` still carries stale copies while every write goes to `state.json`.

   **THAT SHIM COVERED THE 31 FILES THAT CALL THE ACCESSOR AND NOTHING ELSE, WHICH WAS NOT ENOUGH — ~38 SITES ACROSS 25 FILES PARSED `meta.json` THEMSELVES** and saw only the authored half the moment the data migrated (fixed the same day, PR #739). It was found by VERIFYING after the migration rather than assuming: `check-content-mirrors` came back `identical 0 · cosmetic 0 · divergent 0 · DIFFERENT ARTICLE 0` — all zeros where it had compared 199 posts an hour earlier, because it reads `meta.json` raw for `shopify_article_id`, found none, and compared nothing. **A clean exit 0 and a report that looks like a healthy corpus.** Three were live hazards: `lib/post-lock.js` stopped seeing `legacy_locked` (the winner lock silently OFF — the exact failure that module exists to end), `agents/publisher` stopped seeing `shopify_article_id` (it would take the CREATE branch and publish a DUPLICATE live article), and `agents/blog-post-writer` would have composed a state-free object that `replacePostMeta` then wrote as an EMPTY `state.json` over a post's whole machine history. Nothing had fired — 207 posts, 205 with state, 0 fields lost, ~10 hours to the next scheduler run.

   **`requirePostMeta(slugOrMetaPath)` is the drop-in**: the merged view, THROWING when a post has no metadata, so the substitution preserved every call site's control flow exactly — each sat inside a try/catch or an early return that a silent `null` would have walked straight past. `lib/post-lock.js` is hand-written rather than substituted, because it must tell an ABSENT `state.json` (a post with only authored fields — legitimate, 2 of 207) from an UNREADABLE one, which still has to refuse a body rewrite.

   **`tests/lib/post-meta-readers-merged.test.js` is the durable half** — a source scan (importing an agent runs it) failing on any direct parse OR write of a post `meta.json` outside a four-entry allowlist, each entry carrying its reason: the accessor itself, `split-post-meta.mjs` (must see the file UNMERGED to tell "already split" from "not yet"), `reconcile-post-metas.mjs` (asks about the FILE, not the post), and `post-lock.js`. A third test asserts each allowlisted file still exists, so the list cannot rot into a rule nobody enforces. **The lesson generalises past this migration: a shim on an accessor protects its CALLERS, and "how many files call it" is not the same question as "how many files read this data".**

   **THAT SOURCE SCAN HAD ITS OWN HOLE, AND TWO WRITERS WENT THROUGH IT (found 2026-09-08).** It followed `getMetaPath()` into a `const`/`let`/`var` — the shape `indexing-checker` had — and **not into an object property**. `agents/post-performance` did `posts.push({ file: getMetaPath(slug), meta })` and later `writeFileSync(file, JSON.stringify(meta, null, 2))` after destructuring; `agents/calendar-runner` did the identical thing with `path`. Both wrote back the **merged** object `getPostMeta()` returns, so every server-owned field landed in the git-TRACKED `meta.json` — the deploy collision the split exists to end, rebuilt daily. It grew **1 post → 4 → 24 in two days** and was caught by `DAILY_POST_META_GATE`, not by this test. The scan now follows the value into a property binding too, and a fifth test pins that shape. **A property name is a binding exactly as much as a local is** — follow the VALUE, and when adding a rule here, check it against both spellings.

   Note which job each writer was doing, because the fix is not "stop writing": `post-performance` only ever needed to set `performance_review` and `calendar-runner` only `shopify_status` + `published_at`. Both now call `writePostMeta(slug, {…})` with just those fields, which MERGES and routes by `FIELD_OWNERS` — it cannot destroy a field the caller never knew about, which is why it is the right default over `replacePostMeta`.
3. **All 35 write sites across 20 files** moved off raw `writeFileSync`. There had been **no write chokepoint at all** — `lib/posts.js` exported a reader and a path builder, nothing more — which is precisely how `blog-post-writer` could destroy 23 fields per redraft.
4. **`scripts/split-post-meta.mjs`** moved the data (dry by default, `--apply`, `--slug`).

**Two functions, and they are not interchangeable.** `writePostMeta(slug, changes)` MERGES — prefer it in new code, because it cannot destroy a field the caller never knew about. `replacePostMeta(slug, full)` REPLACES, and is what the 35 migrated sites use, because every one of them already held the whole object and six of them clear `needs_rebuild` by **omission** (`const { needs_rebuild: _drop, ...rest } = meta`) — routing those through a merging write would silently resurrect the field they were dropping.

**An UNCLASSIFIED field goes to `state.json`, and that direction is the safe one.** The repo-owned set is a CLOSED list of six fields a human authors; anything new is written by code and is therefore machine state. A machine field wrongly in `state.json` is merely untracked (and backed up); an authored field wrongly there would vanish from PR review. The production census on 2026-08-31 — 207 posts, 59 distinct fields — found **three** the table had never classified (`legacy_lock_cleared_at`, `legacy_lock_cleared_reason`, `merge_hold_resolved`), all with no code writer, all hand-stamped by one-off scripts exactly like `republished_at`; all three are now `server`.

**The residual race is stated, not papered over.** A cron writer that updates a post between the migration's read and its write loses that one update. The window is milliseconds per post, every write is temp-file + rename (so no reader can see a half-written file — the hazard that matters, since every reader `catch {}`s a parse failure and reads it as "no metadata"), each post is verified after its write and **rolled back from a pre-write backup** if the merged view changed, and the daily gate re-checks the corpus every morning. Run it outside the 15:00 UTC scheduler window anyway.

### `data/rejected-keywords.json` — MERGE it, never pick a side

A tracked file production writes on its own — one of the two that remain tracked, the other being `data/posts/*/meta.json` (see the deploy-hygiene section above; that one needs a per-field merge, this one a list union). **Thirteen more were found on 2026-09-06 and gitignored rather than reconciled**, because unlike these two they are regenerable machine output — see "Agent `latest.json` reports are untracked" below. Audited 2026-08-23: **39 entries on the server, 2 committed** — last commit `6c89b2f7`, **2026-04-08**, so 37 entries existed nowhere but the production box. Four writers put them there: 18 from `agents/content-strategist`'s `appendRejection` (an off-scope proposal auto-rejects itself), 8 from `scripts/consolidate-tattoo-soap-calendar-2026-08-23.mjs`, 5 from `lib/post-kill.js`, 5 from the dashboard Ideas inbox, 1 from the dashboard DataForSEO route, 2 hand-authored.

**Nothing has been lost yet, and that is a verified fact rather than an assumption.** The 18 `content-strategist:product-scope` entries match the 18 `[SKIP] Off product scope` lines in `data/reports/scheduler/scheduler.log` one-for-one; the server's reflog (back to 2026-05-10) holds only fast-forward pulls and mixed resets, never `--hard`; and both committed keywords are still present. It survives only because **no commit has touched the file since April**, so `git pull` has never had to reconcile it — and because a broad `git add` left it (and 175 other paths) staged but uncommitted on the server. The hazard is live and un-fired, not absent.

The destructive outcome is a deploy reverting those 37 and the strategist re-proposing keywords Sean already rejected — each one a full paid research + writing pipeline. **`DAILY_REJECTED_KEYWORDS_GATE` (12:30 UTC) now watches for exactly that** — see the gate section under Server Deployment; it is detect-only, and it treats the box being AHEAD as routine while git being ahead needs a human. So the answer is **merge**, not gitignore (it records human decisions and cannot be regenerated) and not "commit it back sometimes" (that is what did not happen for four months):

```bash
# after `git pull`, never before — same rule as any other data backfill
node scripts/reconcile-rejected-keywords.mjs                 # report; exit 1 if the two sides diverge
node scripts/reconcile-rejected-keywords.mjs --apply         # write the UNION to the working tree
node scripts/reconcile-rejected-keywords.mjs --against <file> [--apply]   # merge a copy pulled from the server
```

It never drops an entry either side holds: `lib/rejected-keywords.js`'s `mergeRejections` is order-independent by construction (whichever side "wins" is the question that loses data), keeps the **earliest** `rejected_at` and the **broadest** `matchType` on a duplicate — widening blocks more, narrowing lets a keyword back through, and a reconcile must never be the thing that lets one through. The server's 37 were merged into git in this change, so the drift is currently zero.

**All four writers now go through `lib/rejected-keywords.js`'s `appendRejection`, which re-reads before writing.** Each used to do `readFileSync → push → writeFileSync` with no lock and no re-read, and two of them run concurrently on the same box — `content-strategist` from the 15:00 UTC cron while the long-lived PM2 `seo-dashboard` process writes from two routes — so whichever finished second silently erased the other's entry. The write is a temp file + `rename`, because a crash mid-write leaves a truncated array that every reader's `catch { return [] }` reads as "nothing is rejected". Two writer-specific bugs died with the consolidation: the Ideas route deduped **case-sensitively**, and the DataForSEO route had **no dedupe at all** and stamped `rejectedAt`, a camelCase spelling none of the nine readers consult.

**THE MATCHING IS UNIFIED TOO, as of 2026-09-01 — the module now governs the FILE *and* the rule.** Nine agents hand-rolled `isRejected` with three different meanings for `matchType: 'exact'` (raw string / slug-normalized / exact-only-ignoring-`matchType` in `lib/brief-triage.js`, whose caller flattened the entries to strings). All nine now delegate to `isRejected` in `lib/rejected-keywords.js`: **`exact` = equal as raw strings OR as slugs; anything else = substring**, which is what an entry with no `matchType` has always meant to `content-strategist`, the agent that writes most of them. A bare string is accepted as an entry, because `triage-orphan-briefs.mjs` passed the list that way for its whole life and a rule that rejected its input would just be a tenth dialect. A source scan fails on the tenth copy.

**It shipped only because a DATA fix rode along, and the divergence had been hiding the need for it.** `"sodium lauryl sulfate"` was rejected as a standalone ingredient-**explainer** topic (`reason: "no product mapping"`) with no `matchType` — so it matched as a SUBSTRING and blocked `"toothpaste without sodium lauryl sulfate"`, a phrase this site holds a **locked winner** for (`toothpaste-without-sls`, 102,816 impressions/90d, the biggest page on the blog). `content-strategist` had been refusing to propose it all along; `brief-triage` had not, purely because it ignored `matchType`. That entry is now `exact`.

**Measured with the real code against the real corpus before shipping** (161 briefs, 159 post keywords, 24 calendar items, 39 entries): **5 verdict changes, every one an UN-rejection, all three of them SLS-free toothpaste phrasings restored** — `best toothpaste without sodium lauryl sulfate`, `sodium lauryl sulfate toothpaste`, `toothpaste without sodium lauryl sulfate`. **Zero newly-rejected anywhere, and zero changes in either direction on `brief-triage`** — the destructive path that archives paid research. So the change cuts the OPPOSITE way from the one this note used to warn about: it un-fences three commercial keywords and makes nothing droppable. Those three are already covered by live posts, so `lib/calendar-coverage.js` still stops a duplicate being drafted; un-blocking restores the *option*, not a duplicate.

**Do not re-derive the blast radius from the entry counts alone.** 37 of the 39 live entries are `broad` or carry no `matchType`, so the arithmetic *looks* alarming — the whole risk turned on which consumers honoured them, and only measurement showed that.

### Agent `latest.json` reports are UNTRACKED — thirteen were not, and one served April data for 145 days

**A tracked file that cron rewrites can be REVERTED by a deploy, and every consumer reads the reverted value as current.** That is a different hazard from the text-merge corruption above — `-merge` in `.gitattributes` protects a file's *content* during a merge and does nothing about a deploy handing back last month's copy — and until 2026-09-06 this file claimed only two such files existed. There were **fifteen**: the two named above, plus **thirteen `data/reports/*/latest.json`**.

**What it cost, measured.** On 2026-09-06 a `git stash push` during a deploy was never popped — 172 files, 664,418 insertions of production data stranded in `stash@{0}`, including `data/topical-map.json` (595k lines), `data/sitemap-index.json`, `data/reports/meta-ab/meta-ab-tracker.json` (the A/B baselines, without which `meta-ab-checker` can never evaluate or revert a live title) and both reports below. The stash was found from the digest's own "1 leftover git stash" row, which is the check that worked.

- **`quick-wins/latest.json` was the expensive one.** Its committed value is `generated_at: 2026-04-14`, `candidate_count: 1`, and the server's copy was byte-identical to it for **145 days**. `agents/quick-win-targeter` ran cleanly every Monday and wrote a dated `.md` beside it the whole time, so nothing looked broken from any angle — the `.md` for 2026-08-31 records **5** candidates, led by the tattoo-soap winner at position 14 on **43,827 impressions and 0.5% CTR**, the site's single biggest CTR opportunity. **Seven agents read the JSON, not the `.md`**: `internal-linker`, `collection-linker`, `performance-engine`, `internal-link-auditor`, `refresh-runner`, the dashboard and `daily-summary`. All seven saw one April candidate.
- **`gsc-opportunity/latest.json` had the same disease and hid it better.** Its cron runs at **13:30 UTC** and rewrote the file every afternoon, so it only read as April between the revert and 13:30 — a window that contains `daily-summary` at **13:00**. The digest reported a 150-day-old report every morning while the file on disk that evening was correct. **A report that self-heals after the reader has read it is indistinguishable from a healthy one unless you check the clock.**

**The fix is to untrack, not to reconcile, and the distinction is what decides it.** These are *regenerable machine output*: the producing agent rewrites the whole file on its next run, so an untracked copy loses nothing. That is precisely what is NOT true of the two files that stay tracked — `data/rejected-keywords.json` records human decisions and cannot be regenerated, and `data/briefs/_dropped/` is an archive whose untracked-ness is what made the 2026-08-19 loss of three paid-for briefs unrecoverable. **Ask whether the producer can rebuild it, not whether cron writes it.** Their siblings (`health-claim-remediation`, `antiperspirant-remediation`, `pagespeed`, `cannibalization`, `theme-seo-audit`, `pipeline-prioritizer`) were already untracked; these thirteen were the anomaly, not the rule.

Untracked 2026-09-06: `bing-keyword-gap`, `claim-audit`, `competitor-watcher`, `device-weights`, `dropship-copy-remediation`, `gsc-opportunity`, `hero-product`, `indexing`, `post-performance`, `quick-wins`, `return-policy-statement`, `shopping-test-monitor`, `voice-of-customer`. `tests/repo/server-reports-untracked.test.js` pins all three halves — that no `data/reports/*/latest.json` is tracked, that each of the thirteen is genuinely *ignored* (untracking without a `.gitignore` entry just waits for someone's `git add .`), and that the two must-stay-tracked files are still tracked, so a future tidy-up sweep cannot take them with it.

**The same sweep was finished on 2026-11-01, and it was the SERVER tree, not a report, that forced it.** A monthly scheduler step was editing tracked skill files in place, which aborted a deploy pull and exposed how far the box had drifted: **177 tracked files modified or deleted and ~2,700 untracked files neither committed nor ignored.** The rule applied, path by path: **track** what a human decided or what is evidence of a live write (briefs and `_dropped/`, `calendar/_dropped/`, `posts/_orphaned/`, post intermediates, server-side remediation run records, `backups/posts/`); **ignore** what cron regenerates or holds as server-only state (36 tracked files untracked, including `data/blog-index.json`, `data/topical-map.json`, `data/calendar/calendar.json`, `meta-ab-tracker.json` and the agent-written `data/context/feedback*`/`writer-standing-rules*`); and **never commit customer data**, so `judgeme-*` and `giveaway-prune` run records are ignored because THIS REPO IS PUBLIC. The untracked state that git used to hold a copy of is now the offsite `server-state` set in `scripts/backup-snapshots-offsite.sh`. **Deploying an untracking commit needs a procedure:** a plain `git pull` either deletes the server's copy (clean file) or refuses (dirty file). Back up the affected files, `git checkout --` them, pull, then restore the backup.

**Two things the recovery had to get right, both of which a blanket restore would have got wrong.** Of the 172 stranded files, **78 had already been regenerated** since the stash and were NEWER than it — restoring those wholesale would have overwritten the day's real data with the morning's. Only the 94 still sitting at their committed value were restored. And **`git diff stash@{0} -- <path>` shows the stash on the `-` side**, not the working tree; reading that backwards is how a restore reverts the thing it meant to preserve. Verify a JSON file by parsing it after the restore, not by eyeballing the diff.
