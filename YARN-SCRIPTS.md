# Brickomations Yarn Scripts

The shortcuts, what they touch, and whether they prompt. Details live in
each cli/*.js header — this file is the map, not the manual.

Every command line is paste-safe from ANY directory: triple-click, paste,
enter — the cd is built in, and the shell ignores the # description.

ALL FLAGS ARE EQUALS-FORM ONLY: --date=YYYY-MM-DD, --from=YYYY-MM-DD
--to=YYYY-MM-DD, --days=8, --source=oura. Space-separated
(--from 2026-01-01) silently no-ops.

## The three I paste

```
cd ~/projects/brickomations && yarn morning
                            # token refresh, then external sources →
                            # Notion + their calendars. ±3 days. skips
                            # meds/supps/events/trips (the slow full-DB
                            # legs). legs run independently (;). no prompts

cd ~/projects/brickomations && yarn linear:week
                            # my open issues + anything settled in the
                            # last 8 days → Notion 2026 Tasks. skips
                            # projects sync, team cache, heartbeat — safe
                            # from the MacBook. no prompts

cd ~/projects/brickomations && yarn linear:range --from=2026-09-21 --to=2026-09-28
                            # same, settled window = that date range
                            # (--date=X for one day). bare = 21 days.
                            # no prompts
```

Faster still: the shell aliases `morning`, `linear` and
`linear-range` run these from any directory (defined in ~/.zshrc, per
machine).

## Daily — small stuff (health, hobbies, calendars)

```
cd ~/projects/brickomations && yarn collect --auto
                            # Oura, Strava, Withings, blood pressure,
                            # Steam, WoW, GitHub → Notion. ±3 days around
                            # today. no prompts

cd ~/projects/brickomations && yarn update --auto
                            # Notion records (sleep, workouts, weight, BP,
                            # gaming, meds, supps, events, trips) → their
                            # Google Calendars. no prompts

cd ~/projects/brickomations && yarn update --auto --external-only
                            # same, minus the Notion-native four (meds,
                            # supps, events, trips). half of yarn morning.
                            # no prompts

cd ~/projects/brickomations && yarn collect --auto --source=… --from=… --to=…
                            # one source, unattended (ids below). same
                            # shape on yarn update. bad --source errors
                            # with the valid list. no prompts

cd ~/projects/brickomations && yarn collect
                            # interactive pickers (same on yarn update);
                            # --source= / date flags skip their prompt.
                            # PROMPTS

wow                         # Mac mini only (the WoW tracker lives there).
                            # collect --source=wow, then update
                            # --source=steam. takes --from= / --to=.
                            # shell function in ~/.zshrc. no prompts

cd ~/projects/brickomations && yarn journal:import
                            # 5MJ export in _journal-inbox/ →
                            # data/journal.json. empty inbox is a safe
                            # no-op. no prompts
```

--source ids: oura strava withings bloodPressure steam wow githubPersonal
githubWork (+ medications supplements events trips on update only).
wow is collect only: WoW sessions land in the shared video games DB, so
their calendar events come from `yarn update --source=steam`.

No meditation collector exists — that calendar is hand-filled.

## Weekly — planning & work state

```
cd ~/projects/brickomations && yarn pull --auto
                            # Notion → local data/<year>/*.json (tasks,
                            # rocks, plans, retros, goals, projects). Years:
                            # every year in last/this/next week, plus the
                            # previous year through Week 4 of the new one
                            # (2026 until Sat 2027-01-30) — only years in
                            # the Notion tables file. --year=YYYY pulls one
                            # year. MINI ONLY — racing iCloud from the
                            # MacBook corrupts data/. no prompts. --auto and
                            # --year= are its only flags — anything else
                            # (e.g. --only=) exits 1 before pulling

cd ~/projects/brickomations && yarn pull:linear
                            # Linear → Notion (assigned issues → 2026
                            # Tasks, scoped to the configured teams;
                            # every PD-only project + DE projects I lead
                            # → 2026 Projects; every author's project-
                            # update posts on those projects → 📣 2026
                            # Project Updates, last 14 days)
                            # AND → local data/linearTeam.json (design-team
                            # roster issues, my recent comments, project-
                            # update posts on the configured teams'
                            # projects — 90 days, every author).
                            # --dry-run previews; --tasks-only is the
                            # issues-only leg behind linear:week /
                            # linear:range; --days= / --from= --to= set
                            # the settled window (default 21 days).
                            # --updates-only is the project-updates leg
                            # alone (no tasks/projects sync, no team
                            # cache, no heartbeat); --updates-since=
                            # YYYY-MM-DD widens its window (backfill).
                            # on schedule it runs inside yarn sync: the
                            # full pull in the morning/evening tiers, the
                            # tasks-only leg every 2 hours (see Heavy).
                            # no prompts

cd ~/projects/brickomations && yarn push --auto [--year=YYYY]
                            # local retro/plan edits → Notion, from
                            # data/<year>/ (default: the year of today's
                            # week; Week 53 / December 2026 after
                            # Sun 2027-01-03 need --year=2026). manual +
                            # skill-invoked only, never scheduled.
                            # no prompts

cd ~/projects/brickomations && yarn push --auto --only=tasks
                            # just the named sections (comma-separated:
                            # plan, collected, summaries, calendar,
                            # retro, life, tasks, events, trips). tasks =
                            # life.json's Tasks only; events / trips =
                            # plan.json's Events / Trips only; dates
                            # included — what /reset-today pushes. Creates
                            # rows staged with _create and no _notionId:
                            # Tasks (from reset:apply), and Events /
                            # Trips in plan.json (deduped on name + Date,
                            # into the table of the year of the row's
                            # week — the target's title is checked first;
                            # a row in another year's folder stops the
                            # push before anything is sent). Writes the new id
                            # back; other rows without an id are skipped.
                            # --dry-run previews.
                            # no prompts

cd ~/projects/brickomations && yarn vault-sync
                            # Notion → markdown mirrors, one folder per year
                            # in data/: retros/goals/high-level-goals/goal-themes
                            # into the vault's personal/<type>/<year>/;
                            # personal projects (frontmatter + page body)
                            # into brickography/projects/<year>/<todo|doing|done>/.
                            # --prune works one year at a time and skips a
                            # year whose files are missing or empty.
                            # Read-only copies — edit in Notion. no prompts
```

## Bundles — session inputs for skills

```
cd ~/projects/brickomations && yarn retro:bundle <N> [--year=YYYY]
                            # week N retro bundle (use --silent; pair with
                            # node scripts/retro-readiness.js <N> <N>).
                            # Every bundle, view and helper script below
                            # takes --year=YYYY; the default is the year of
                            # today's week. Week 53 is 2026 only.

cd ~/projects/brickomations && yarn --silent retro:bundle --month <MM>
                            # month MM recap bundle for /recap-month (weekly
                            # retros + summaries, plans, rocks, events,
                            # journal, recap record, prior AI Recaps); stages
                            # local/retro/month-bundle-<MM>.json

cd ~/projects/brickomations && yarn plan:bundle <N>
                            # week N planning bundle

cd ~/projects/brickomations && yarn --silent plan:view <N>
                            # week N planning render (PORTFOLIO first, then
                            # day-by-day Sun → next Sun — 8 days, the extra
                            # Sunday tagged NEXT WEEK); stages
                            # local/plan/bundle-<N>.json

cd ~/projects/brickomations && yarn reset:view
                            # /reset-today's read: the past 7 days through
                            # yesterday — open tasks (data/<year>/life.json) and
                            # Planned: blocks (main personal calendar,
                            # verdict from data/calendar.json actuals), and
                            # events / trips past their last day but still
                            # open (data/<year>/plan.json), all numbered; stages
                            # local/reset/<today>.json.
                            # read-only. no prompts

cd ~/projects/brickomations && yarn reset:apply [--dry-run]
                            # carries out the answers in
                            # local/reset/<today>.json: tasks → data/<year>/life.json,
                            # new done tasks ("creates") → new life.json rows
                            # marked _create (same-title row that day skipped),
                            # events / trips → data/<year>/plan.json, each row
                            # in its own year's file (then one yarn push
                            # --auto --only=tasks,events,trips --year=<year>
                            # per year written — it prints them), blocks →
                            # the calendar directly. Linear-born rows are
                            # skipped (they move in Linear). Mac mini.
                            # no prompts

cd ~/projects/brickomations && yarn --silent month:view <MM>
                            # month MM planning render (prior month plan vs
                            # recap, PORTFOLIO, weeks, events/trips); stages
                            # local/plan/month-bundle-<MM>.json. month:bundle
                            # <MM> emits the JSON alone

cd ~/projects/brickomations && yarn --silent goals:view
                            # every goal of the year by high level goal — status, date,
                            # statement, linked projects/tasks/events, and
                            # the number the data holds (weight, BP, reading,
                            # cooking); stages local/plan/goals-bundle.json

cd ~/projects/brickomations && node scripts/retro-weeks.js personal
                            # which weeks still need retro work (arg:
                            # personal or work)

cd ~/projects/brickomations && node scripts/reconcile-planned-events.js --pull <N>
                            # audit Planned: calendar events for week N
```

## One-time — move into year folders (Rollover 2027)

```
cd ~/projects/brickomations && yarn migrate:years --year=2026 --dry-run
                            # moves data/{plan,life,retro,summaries}.json →
                            # data/2026/, the vault mirrors → personal/<type>/2026/,
                            # projects/<bucket>/ → projects/2026/<bucket>/.
                            # Checks Week 01 and Week 53 have 2026's dates
                            # first. Moves only (no copies, no deletes).
                            # Real run: --log=<backup>/move-log.json.
                            # --undo --log=… puts every file back and sends
                            # the 2027 folders to the Trash
```

## Heavy — the full pipeline

```
cd ~/projects/brickomations && yarn sync
                            # tokens → collect → update → summarize →
                            # aggregate → linear → pull → vault-sync →
                            # granola-logs → meeting-links, Linear
                            # tasks-only. manual runs + backfills
                            # (yarn sync --from=… --to=…)

cd ~/projects/brickomations && yarn sync:morning
                            # heavy tier, 5:20 AM on the mini: every step,
                            # full Linear pull. sync:evening = the same at
                            # 9 PM. add --auto for the scheduled shape

cd ~/projects/brickomations && yarn sync:hourly
                            # light tier, every 2 h 7 AM–11 PM (not 9 PM):
                            # tokens → collect → update → linear
                            # tasks-only → pull → granola-logs →
                            # meeting-links

                            # every tier: a Linear failure is logged, never
                            # fails the run. --dry-run lists a tier's steps
                            # and flags, runs none:
                            # yarn sync --auto --tier=hourly --dry-run

cd ~/projects/brickomations && yarn summarize
                            # week rollups alone (month: yarn aggregate).
                            # both PROMPT without --auto

cd ~/projects/brickomations && yarn tokens:check
                            # OAuth token health (refresh:
                            # yarn tokens:refresh)
```

## Dev

```
cd ~/projects/brickomations && yarn test
                            # unit tests — test/*.test.js, no framework,
                            # sync or async cases. yarn test retry = only
                            # cases whose name contains "retry". no prompts
```

## Local data map (data/ = iCloud Brickography)

```
<year>/life.json            # tasks / plans / projects (2026/, 2027/)
<year>/plan.json            # weeks / rocks / events
<year>/retro.json           # retros
<year>/summaries.json       # week + month rollups
calendar.json               # habit calendars
collected.json              # raw sources
journal.json                # 5MJ
linearTeam.json             # design-team Linear view (roster issues, my
                            # comments, project updates — week-numbered)
../projects/                # personal project mirrors (Notion → markdown,
                            # read-only; written by vault-sync)
```
