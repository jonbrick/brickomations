# CLAUDE.md

Brickomations is a personal data pipeline: external APIs (GitHub, Oura, Strava, Steam, Withings) plus a local World of Warcraft process tracker → Notion → Google Calendar → weekly/monthly summaries. Plain Node.js (CommonJS), no TypeScript. Tests: `yarn test` — a dependency-free runner (`test/run.js`) over `test/*.test.js`; cases may be sync or async.

**Script quick reference: `YARN-SCRIPTS.md` (repo root).** Read it before exploring `cli/` or `package.json` — it maps every yarn shortcut, what it touches, and which ones prompt.

## Two repos

Brickomations is one half of the Brickosystem; the other is the Brickocampus vault at `~/projects/brickocampus/` (Obsidian, in Obsidian's iCloud container). They're separate because brickomations has node_modules and a git history that iCloud would corrupt. `data/` is a symlink to `~/Documents/brickosystem/brickography/data/` (iCloud Drive, outside the vault — the local copy of Brickography) — the Mac mini's scheduled jobs write it; `yarn pull` / `yarn push` are safe to run by hand from either machine. Warning, not a rule: from the MacBook, a write to `data/` can collide with a Mac mini scheduled pull writing the same files through iCloud (conflict copies, or one side's changes lost). Never a reason to send Jon to the mini.

Reflection/planning skills (`/retro-week`, `/plan-*`, `/recap-month`) live in `~/Documents/brickosystem/.claude/skills/`, not here. Launch Claude Code from the brickosystem folder to use them.

## Gotchas

- **`NOTION_*_DATABASE_ID` env vars hold database UUIDs, not data source UUIDs.** Use the 32-char ID from the `notion.so/<id>` URL — never the `collection://<id>` data source ID some tooling surfaces.
- **Brickomations improvements / bugs aren't tracked here.** They live as personal projects in Notion (`2026 Projects` DB), mirrored read-only to `~/Documents/brickosystem/brickography/projects/<todo|doing|done>/` by `yarn vault-sync` (frontmatter + page body; edit in Notion). Don't add project or bug lists to this file — they churn the repo.
- **Personal Google Calendars aren't on Claude's GCal MCP.** Claude's MCP runs as `jon.brick@cortex.io` (work) — it can read/write work calendars but returns `PrincipalImpl has no access to LazyEmailPrincipal` on any personal calendar (Sleep In, Normal Wake Up, Naps, Sober, Drinking, Workout, Reading, Meditation, Cooking, Art, Coding, Music, Video Games, Body Weight, Blood Pressure, Personal PRs, personalCalendar). **Escape hatch:** brickomations's `.env` has `PERSONAL_GOOGLE_REFRESH_TOKEN` on both machines; a local node script using `src/services/GoogleCalendarService.js` with `accountType = "personal"` can list/create/delete on any personal cal. Patterns:
  - **Ad-hoc event batches (JSON-driven, reusable):** write events to `local/calendar/personal-events.json` (array of `{summary, start, end, calendar, description?, location?, action?}`; `calendar` takes an ID, an email, or the alias `sober` / `drinking` resolved from `.env`; `action: "delete"` moves the matching event to GCal trash), then `node scripts/push-personal-cal-events.js [--dry-run]`. Idempotent both ways (60-sec match window; deletes also match summary). Default route when Claude needs to drop or retire time-blocked events on a personal cal.
  - **One-off cleanups (hardcoded data):** write a throwaway under `local/` (gitignored) using `src/services/GoogleCalendarService.js` with `accountType = "personal"`. One-offs don't get committed.

  Don't waste MCP calls trying to reach personal cals — go straight to a brickomations-local script.

## Development principles

- **Config-driven first.** If a feature can be added via `src/config/unified-sources.js`, it should be.
- **Three-layer naming is strict.** Layer 1 = integration names (`oura`, `strava`), Layer 2 = domain names (`sleep`, `workouts`), Layer 3 = summary-group names (`personalRecap`). Never mix.
- **Output at the edges.** Only files in `cli/` print to console. Workflows, databases, transformers, services return structured data.
- **Collectors never touch sync state fields.** Separation of concerns is strict.
- **Batch operations must be idempotent** and safe for multi-week runs.
- **Pre-stage data for LLMs.** Agents reading flat JSON/markdown don't burn API tokens; the script pays for itself the first time it runs.
- **Fail loud, never partial success.** When a sync stage errors, the whole pipeline bails. Don't propose "exit 0 if at least one succeeded" or "log + skip the broken source" — stale data is harder to notice than a missing run.
- **Reads retry, writes never.** Notion reads (`databases.query`, `pages.retrieve`, `blocks.children.list`) go through `NotionDatabase._withRetry` → `src/utils/retry.js`: up to 3 retries on 5xx / 429 / request timeout, 1 s → 2 s → 4 s backoff from `config.sources.retryConfig`, `Retry-After` honored. Creates / updates / deletes / appends make exactly one attempt — a 502 after a create may have landed server-side, and a retry would duplicate it. Retries exhausted → same error, same exit 1 (fail loud still holds). PR #234, Mon 2026-11-02.
- **Bounded runtime.** Every scheduled job has a hard wall-clock timeout. On timeout: SIGTERM → grace → SIGKILL.

## Conventions

- **`@layer` JSDoc annotation** on every source file: `@layer 1 - Integration (API-Specific)`, `@layer 2`, or `@layer 3`.
- **Property/column lookups go through `pick()`** from `src/utils/property-lookup.js` (case-insensitive). Used by `NotionDatabase.extractProperty` so capitalization changes in Notion property names don't break the pipeline.
- **PRs only, never direct to main.** Branch off main, push, open with `gh pr create`, wait for merge. The vault is the only exception (not a git repo).
