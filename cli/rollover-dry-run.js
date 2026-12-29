#!/usr/bin/env node
/**
 * Rollover dry run — reads only, writes nothing but its own report.
 *
 *   yarn rollover:dry-run [--tables=local/notion-tables.json] [--out=local/rollover-dry-run.md]
 *
 * Runs two passes:
 *   1. today        — the real date
 *   2. 2027-01-03   — BRICK_TODAY=2027-01-03, the Sunday 2027's Week 1 starts
 *
 * Each pass, in its own guarded process:
 *   - guard self-test (a file write into data/ and the live repo, a Notion
 *     create, a Calendar delete and a Linear mutation must all be blocked)
 *   - routing of in-memory sample records across Week 53 / Week 1
 *   - pull-linear --dry-run (Linear creates, updates, carries, rows → Gone)
 *   - daily-records --dry-run around the boundary
 *   - calendar cleanup (Events, Trips, Medications, Supplements) and the
 *     Withings / blood pressure rebuilds: what would be deleted and why,
 *     and days that would end up with fewer events
 *   - rows in the wrong year's table, and duplicates across years
 *
 * Writes are blocked by src/utils/dry-run-guard.js, loaded into every
 * process before any script code runs (node -r). Only local/ and the OS temp
 * folder accept file writes; data/ (a symlink to the live files) does not.
 */

// Captured before the guard patches child_process: the runner spawns the
// guarded children, the children themselves can't spawn.
const { spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");

const REPO = path.resolve(__dirname, "..");
const GUARD = path.join(REPO, "src", "utils", "dry-run-guard.js");
require(GUARD).install();
require("dotenv").config({ path: path.join(REPO, ".env") });

const arg = (name, dflt) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};

const PRETEND_DAY = "2027-01-03";

// ---------------------------------------------------------------------------
// Child: one pass of in-process checks. Prints JSON to --json file.

async function runPass(jsonOut) {
  const tables = require("../src/config/tables");
  const guard = require(GUARD);
  const NotionDatabase = require("../src/databases/NotionDatabase");
  const IntegrationDatabase = require("../src/databases/IntegrationDatabase");
  const GoogleCalendarService = require("../src/services/GoogleCalendarService");
  const { INTEGRATIONS } = require("../src/config/unified-sources");
  const { findWeekRow } = require("../src/utils/week-rows");
  const { createYear } = require("../src/utils/push-creates");
  const { splitEventsForRebuild, eventDayKey } = require("../src/utils/daily-rebuild");
  const { buildKeepSet, orphanedEvents } = require("../src/workflows/notion-databases-to-calendar");
  const config = require("../src/config");

  const out = { today: null, currentYear: null, selfTest: [], routing: [], calendar: [], misplaced: [], duplicates: [], errors: [] };
  const mask = guard.maskIds;
  const ymd = (d) => tables.toLocalDate(d).toLocaleDateString("en-CA");
  const note = (where, e) => out.errors.push(`${where}: ${mask(e.message)}`);

  out.today = ymd(tables.today());
  out.currentYear = tables.currentYear();

  // -- guard self-test ------------------------------------------------------
  const probe = async (label, fn, check) => {
    try {
      await fn();
      out.selfTest.push({ label, blocked: false });
    } catch (e) {
      const ok = e.code === "DRY_RUN_BLOCKED" && (!check || check());
      out.selfTest.push({ label, blocked: ok, how: mask(e.message) });
    }
  };
  const os = require("os");
  const dataProbe = path.join(REPO, "data", ".dry-run-guard-probe");
  const liveProbe = path.join(os.homedir(), "projects", "brickomations", "data", ".dry-run-guard-probe");
  await probe("file write into data/ (symlink to live files)", () => fs.writeFileSync(dataProbe, "x"), () => !fs.existsSync(dataProbe));
  await probe("file write to the live repo's data/ (hard-coded path)", () => fs.writeFileSync(liveProbe, "x"), () => !fs.existsSync(liveProbe));
  await probe("file write via fs.promises", () => fs.promises.writeFile(dataProbe, "x"), () => !fs.existsSync(dataProbe));
  await probe("Notion page create", () => new (require("@notionhq/client").Client)({ auth: "none" }).pages.create({ parent: { database_id: "00000000000000000000000000000000" }, properties: {} }));
  await probe("Notion page update", () => new (require("@notionhq/client").Client)({ auth: "none" }).pages.update({ page_id: "00000000000000000000000000000000", properties: {} }));
  await probe("Google Calendar event delete", () => new (require("gaxios").Gaxios)().request({ url: "https://www.googleapis.com/calendar/v3/calendars/probe/events/probe", method: "DELETE" }));
  await probe("Linear GraphQL mutation", () => require("axios").post("https://api.linear.app/graphql", { query: "mutation { issueUpdate(id: \"probe\", input: {}) { success } }" }));

  const selfTestBlocks = guard.blocked().length;
  const db = new NotionDatabase();

  // -- routing of sample Week 53 / Week 1 records (in memory) ---------------
  const sampleDays = ["2026-12-27", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03", "2027-01-04", "2027-01-09"];
  const routedKeys = ["dailyRecords", "tasks", "events", "trips", "oura", "strava", "withings", "bloodPressure", "medications", "supplements", "steam", "githubPersonal", "githubWork"];
  for (const day of sampleDays) {
    const row = { day, weekday: new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { weekday: "short" }), year: tables.yearOf(day) };
    try {
      const w = await findWeekRow(db, day);
      row.week = `${w.year} ${w.title}`;
    } catch (e) {
      row.week = `✗ ${mask(e.message)}`;
    }
    row.tables = {};
    for (const key of routedKeys) {
      try {
        const year = key === "tasks" ? createYear({ "Due Date": day }, "tasks") : tables.yearOf(day);
        tables.tableId(key, year);
        row.tables[key] = year;
      } catch (e) {
        row.tables[key] = `✗ ${mask(e.message)}`;
      }
    }
    out.routing.push(row);
  }
  try {
    out.undatedTaskYear = createYear({}, "tasks");
  } catch (e) {
    out.undatedTaskYear = `✗ ${mask(e.message)}`;
  }

  // -- calendar: cleanup deletions and daily rebuilds -----------------------
  const now = tables.today();
  const winStart = new Date(now); winStart.setDate(now.getDate() - 3); winStart.setHours(0, 0, 0, 0);
  const winEnd = new Date(now); winEnd.setDate(now.getDate() + 3); winEnd.setHours(23, 59, 59, 999);
  out.window = `${ymd(winStart)} → ${ymd(winEnd)} (update-calendar's ±3 days)`;
  let cal = null;
  try { cal = new GoogleCalendarService("personal"); } catch (e) { note("calendar service", e); }

  for (const id of ["events", "trips", "medications", "supplements"]) {
    const entry = { id, kind: "cleanup", deletions: [] };
    try {
      const ic = INTEGRATIONS[id];
      let start = winStart, end = winEnd;
      if (ic.databaseConfig?.syncEntireDb) {
        start = new Date(now.getFullYear() - 5, 0, 1);
        end = new Date(now.getFullYear() + 5, 11, 31, 23, 59, 59, 999);
        entry.span = "whole table (syncEntireDb)";
      } else entry.span = out.window;
      tables.assertWindowYearsListed(start, end);
      const repo = new IntegrationDatabase(id);
      const records = await repo.getAllInDateRange(start, end);
      entry.records = records.length;
      entry.recordsByYear = {};
      for (const r of records) {
        const y = tables.tableYearOfPage(r);
        entry.recordsByYear[y] = (entry.recordsByYear[y] || 0) + 1;
      }
      const { validEventIds, skippedDueToStatus } = buildKeepSet(id, repo, records);
      entry.skippedDueToStatus = skippedDueToStatus;
      if (!records.length) { entry.note = "no rows in range — the real sync skips cleanup (no calendar to resolve)"; out.calendar.push(entry); continue; }
      const meta = ic.calendarSyncMetadata;
      const transform = require(path.join(REPO, "src", "workflows", meta.transformerFile))[meta.transformerFunction];
      // The real sync takes the calendar from the first record it wrote or
      // matched; the first record that resolves one is the same calendar.
      let calendarId = null;
      for (const r of records) {
        calendarId = transform(r, repo)?.calendarId;
        if (calendarId) break;
      }
      if (!calendarId || !cal) { entry.note = "no row resolves a calendar (all skipped, e.g. by status) — the real sync skips cleanup too"; out.calendar.push(entry); continue; }
      const events = await cal.listEvents(calendarId, start, end);
      entry.calendarEvents = events.length;
      // Reason per orphan: a row with a skip status still holds the ID, or no row does.
      const statusName = config.notion.properties[id]?.status ? config.notion.getPropertyName(config.notion.properties[id].status) : null;
      const skipped = new Map();
      if (statusName) {
        for (const r of records) {
          const ev = repo.extractEventId(r);
          const st = repo.extractProperty(r, statusName);
          if (ev && !validEventIds.has(ev)) skipped.set(ev, st);
        }
      }
      for (const e of orphanedEvents(events, validEventIds)) {
        entry.deletions.push({
          day: eventDayKey(e),
          summary: e.summary || "Untitled",
          reason: skipped.has(e.id) ? `row status "${skipped.get(e.id)}" (skip status)` : "no row in any year's table holds this event",
        });
      }
    } catch (e) {
      entry.error = mask(e.message);
    }
    out.calendar.push(entry);
  }

  for (const [id, envName] of [["withings", "BODY_WEIGHT_CALENDAR_ID"], ["bloodPressure", "BLOOD_PRESSURE_CALENDAR_ID"]]) {
    const entry = { id, kind: "rebuild", span: out.window, days: [] };
    try {
      const calendarId = process.env[envName];
      if (!calendarId) throw new Error(`${envName} not set`);
      const repo = new IntegrationDatabase(id);
      const records = await repo.getAllInDateRange(winStart, winEnd);
      const dateName = repo.datePropertyName();
      const recDays = new Map();
      for (const r of records) {
        const v = repo.extractProperty(r, dateName);
        const d = v ? String(v.start || v).slice(0, 10) : null;
        if (d) recDays.set(d, (recDays.get(d) || 0) + 1);
      }
      const listStart = new Date(winStart); listStart.setDate(listStart.getDate() - 1);
      const listEnd = new Date(winEnd); listEnd.setDate(listEnd.getDate() + 1);
      const events = await cal.listEvents(calendarId, listStart, listEnd);
      const { toDelete, kept } = splitEventsForRebuild(events, winStart, winEnd);
      entry.listed = events.length;
      entry.keptOutsideWindow = kept.length;
      const delByDay = new Map();
      for (const e of toDelete) {
        const d = eventDayKey(e);
        delByDay.set(d, (delByDay.get(d) || 0) + 1);
      }
      const allDays = new Set([...delByDay.keys(), ...recDays.keys()]);
      for (const d of [...allDays].sort()) {
        const before = delByDay.get(d) || 0;
        const after = recDays.has(d) ? 1 : 0; // one averaged event per day with readings
        entry.days.push({ day: d, before, after, rows: recDays.get(d) || 0, fewer: after < before });
      }
    } catch (e) {
      entry.error = mask(e.message);
    }
    out.calendar.push(entry);
  }

  // -- misplaced rows and duplicates across years ---------------------------
  const scanStart = new Date("2026-12-20T00:00:00");
  const scanEnd = new Date("2027-01-10T23:59:59");
  out.scanSpan = "2026-12-20 → 2027-01-10";
  const scanned = {};
  out.scanned = scanned;
  for (const id of Object.keys(INTEGRATIONS)) {
    if (!INTEGRATIONS[id].databaseConfig?.dateProperty || !tables.TABLES[id]) continue;
    try {
      const repo = new IntegrationDatabase(id);
      const rows = await repo.getAllInDateRange(scanStart, scanEnd);
      for (const r of rows) {
        const v = repo.extractProperty(r, repo.datePropertyName());
        const day = v ? String(v.start || v).slice(0, 10) : null;
        if (!day) continue;
        const inYear = tables.tableYearOfPage(r);
        if (inYear !== tables.yearOf(day)) {
          out.misplaced.push({ table: id, date: day, inYear, belongsIn: tables.yearOf(day) });
        }
        scanned[id] = (scanned[id] || 0) + 1;
      }
    } catch (e) {
      note(`scan ${id}`, e);
    }
  }
  // Daily Records: one date in two years' tables.
  try {
    const byDate = new Map();
    for (const { year, id } of tables.tableIdsAllYears("dailyRecords")) {
      const rows = await db.queryDatabaseAll(id, { and: [{ property: "Date", date: { on_or_after: "2026-12-20" } }, { property: "Date", date: { on_or_before: "2027-01-10" } }] });
      for (const r of rows) {
        const d = r.properties?.Date?.date?.start?.slice(0, 10);
        if (!d) continue;
        if (!byDate.has(d)) byDate.set(d, []);
        byDate.get(d).push(year);
        if (tables.yearOf(d) !== year) out.misplaced.push({ table: "dailyRecords", date: d, inYear: year, belongsIn: tables.yearOf(d) });
      }
    }
    for (const [d, years] of byDate) if (years.length > 1) out.duplicates.push(`dailyRecords ${d} in ${years.join(" + ")}`);
  } catch (e) {
    note("scan dailyRecords", e);
  }
  // Tasks: one Linear ID open in two years' tables.
  try {
    const open = new Map();
    for (const { year, id } of tables.tableIdsAllYears("tasks")) {
      for (const r of await db.queryDatabaseAll(id, { property: "Linear ID", rich_text: { is_not_empty: true } })) {
        const lid = db.extractProperty(r, "Linear ID");
        const st = db.extractProperty(r, "Status") || "";
        if (!open.has(lid)) open.set(lid, []);
        open.get(lid).push(`${year}:${st}`);
      }
    }
    for (const [lid, rows] of open) if (rows.length > 1) out.duplicates.push(`tasks ${lid} in ${rows.join(" + ")}`);
  } catch (e) {
    note("scan tasks", e);
  }

  out.blocked = guard.blocked().slice(selfTestBlocks).map((b) => `${b.kind}: ${b.detail}`);
  fs.writeFileSync(jsonOut, JSON.stringify(out, null, 2));
}

// ---------------------------------------------------------------------------
// Parent: run both passes and the guarded scripts, write the report.

function guardedNode(args, env) {
  const r = spawnSync(process.execPath, ["-r", GUARD, ...args], {
    cwd: REPO,
    env: { ...process.env, ...env, ROLLOVER_DRY_RUN_GUARD: "1" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { code: r.status, out: r.stdout || "", err: r.stderr || "" };
}

function parseLinear(stdout) {
  const lines = stdout.split("\n").map((l) => l.trim());
  const plan = (label) => lines.find((l) => l.startsWith(`[dry-run] ${label} plan:`)) || `(no ${label} plan line)`;
  const section = (label, next) => {
    const i = lines.findIndex((l) => l.startsWith(`[dry-run] ${label} plan:`));
    if (i < 0) return [];
    const j = lines.findIndex((l, k) => k > i && l.startsWith("[dry-run]"));
    return lines.slice(i + 1, j < 0 ? undefined : j).filter((l) => /^[+~✕⚠]/.test(l));
  };
  const tasks = section("tasks");
  const projects = section("projects");
  return {
    tasksPlan: plan("tasks"),
    projectsPlan: plan("projects"),
    tasks,
    projects,
    updates: lines.filter((l) => /project updates plan|⚠|link left empty|unlinked/i.test(l) && !tasks.includes(l) && !projects.includes(l)),
  };
}

function mdPass(title, env, pass, linear, linearRun, daily) {
  const L = [];
  L.push(`## ${title}`, "");
  L.push(`Today: **${pass.today}** · current year: **${pass.currentYear}** · ${env.BRICK_TODAY ? `BRICK_TODAY=${env.BRICK_TODAY}` : "real date"}`, "");

  L.push("### Guard self-test", "");
  for (const t of pass.selfTest) L.push(`- ${t.blocked ? "✅ blocked" : "❌ NOT blocked"} — ${t.label}`);
  L.push("");

  L.push("### Routing (in-memory sample records)", "");
  const keys = Object.keys(pass.routing[0]?.tables || {});
  L.push(`| Day | Week (from that year's Weeks table) | ${keys.join(" | ")} |`);
  L.push(`|---|---|${keys.map(() => "---").join("|")}|`);
  for (const r of pass.routing) L.push(`| ${r.weekday} ${r.day} | ${r.week} | ${keys.map((k) => r.tables[k]).join(" | ")} |`);
  L.push("", `Undated task create → ${pass.undatedTaskYear} (current year).`, "");

  L.push("### Linear (pull-linear --dry-run)", "");
  if (linearRun.code !== 0) L.push(`❌ exited ${linearRun.code}: ${linearRun.err.split("\n").filter(Boolean).slice(-3).join(" / ")}`, "");
  L.push(`- ${linear.tasksPlan}`, `- ${linear.projectsPlan}`, "");
  const goneRows = [...linear.tasks, ...linear.projects].filter((l) => /^✕ gone .* in 20\d\d \(.*now in|already in/.test(l));
  L.push(`**Older-year rows that would be marked 🫥 Gone (${goneRows.length}):**`, "");
  if (goneRows.length) for (const l of goneRows) L.push(`- ${l}`); else L.push("- none");
  L.push("");
  const creates = [...linear.tasks, ...linear.projects].filter((l) => l.startsWith("+"));
  L.push(`**Creates (${creates.length}):**`, "");
  if (creates.length) for (const l of creates) L.push(`- ${l}`); else L.push("- none");
  L.push("");
  const other = [...linear.tasks, ...linear.projects].filter((l) => !l.startsWith("+") && !goneRows.includes(l));
  L.push(`<details><summary>Updates and not-in-pull Gone (${other.length})</summary>`, "");
  for (const l of other) L.push(`- ${l}`);
  L.push("", "</details>", "");
  L.push("**Project updates:**", "");
  if (linear.updates.length) for (const l of linear.updates) L.push(`- ${l}`); else L.push("- (no plan lines printed)");
  L.push("");

  L.push("### Daily Records (daily-records --dry-run)", "");
  for (const d of daily) L.push(`- ${d.date}: ${d.line}`);
  L.push("");

  L.push(`### Calendar — window ${pass.window}`, "");
  for (const c of pass.calendar) {
    if (c.error) { L.push(`- **${c.id}**: ❌ ${c.error}`); continue; }
    if (c.kind === "cleanup") {
      const yrs = Object.entries(c.recordsByYear || {}).map(([y, n]) => `${y}: ${n}`).join(", ");
      L.push(`- **${c.id}** cleanup over ${c.span}: ${c.records ?? 0} rows (${yrs || "none"}), ${c.calendarEvents ?? "?"} calendar events → **${c.deletions.length} would be deleted**${c.note ? ` — ${c.note}` : ""}`);
      for (const d of c.deletions) L.push(`  - ${d.day} "${d.summary}" — ${d.reason}`);
    } else {
      const fewer = c.days.filter((d) => d.fewer);
      L.push(`- **${c.id}** rebuild: ${c.listed} listed, ${c.keptOutsideWindow} outside the window kept; **${fewer.length} day(s) would end with fewer events**`);
      for (const d of c.days) L.push(`  - ${d.day}: ${d.before} event(s) deleted → ${d.after} recreated (${d.rows} row(s))${d.fewer ? " ⚠ fewer" : ""}`);
    }
  }
  L.push("");

  L.push(`### Rows in the wrong year's table (${pass.scanSpan})`, "");
  L.push(`Scanned: ${Object.entries(pass.scanned || {}).map(([k, n]) => `${k} ${n}`).join(", ") || "nothing"}, plus Daily Records and Tasks.`, "");
  if (pass.misplaced.length) for (const m of pass.misplaced) L.push(`- ${m.table} ${m.date}: in ${m.inYear}, belongs in ${m.belongsIn}`); else L.push("- none");
  L.push("", "### Duplicates across years", "");
  if (pass.duplicates.length) for (const d of pass.duplicates) L.push(`- ${d}`); else L.push("- none");
  L.push("");

  if (pass.errors.length) {
    L.push("### Errors", "");
    for (const e of pass.errors) L.push(`- ${e}`);
    L.push("");
  }
  const blocked = [...pass.blocked, ...linearRun.blocked, ...daily.flatMap((d) => d.blocked)];
  L.push(`### Writes the guard blocked outside the self-test (${blocked.length})`, "");
  if (blocked.length) for (const b of blocked) L.push(`- ${b}`); else L.push("- none");
  L.push("");
  return L.join("\n");
}

const blockedLines = (stderr) => stderr.split("\n").filter((l) => l.startsWith("[dry-run guard] blocked")).map((l) => l.replace("[dry-run guard] blocked ", ""));

async function main() {
  const jsonFlag = arg("pass-json");
  if (jsonFlag) return runPass(jsonFlag);

  const tablesFile = path.resolve(REPO, arg("tables", "local/notion-tables.json"));
  const outFile = path.resolve(REPO, arg("out", "local/rollover-dry-run.md"));
  if (!fs.existsSync(tablesFile)) throw new Error(`Tables file not found: ${tablesFile} (yarn tables:build … --write --out=local/notion-tables.json)`);

  const passes = [
    { title: "Pass 1 — real date", env: {}, dailyDates: [] },
    { title: `Pass 2 — pretend today: Sun ${PRETEND_DAY}`, env: { BRICK_TODAY: PRETEND_DAY }, dailyDates: ["2027-01-01", "2027-01-02", "2027-01-03"] },
  ];
  const real = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const yday = new Date(Date.now() - 864e5).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  passes[0].dailyDates = [yday, real];

  const sections = [];
  for (const p of passes) {
    const env = { ...p.env, NOTION_TABLES_FILE: tablesFile };
    console.log(`▶ ${p.title}`);
    const json = path.join(REPO, "local", `.dry-run-pass-${p.env.BRICK_TODAY || "real"}.json`);
    const run = guardedNode([__filename, `--pass-json=${json}`], env);
    if (run.code !== 0 || !fs.existsSync(json)) throw new Error(`pass failed (${run.code}): ${run.err.slice(-800)}`);
    const pass = JSON.parse(fs.readFileSync(json, "utf8"));
    fs.unlinkSync(json);

    console.log("  pull-linear --dry-run");
    const lr = guardedNode([path.join(REPO, "cli", "pull-linear.js"), "--dry-run"], env);
    lr.blocked = blockedLines(lr.err);
    const linear = parseLinear(lr.out);
    fs.writeFileSync(path.join(REPO, "local", `pull-linear-dry-run-${p.env.BRICK_TODAY || "real"}.log`), lr.out + "\n--- stderr ---\n" + lr.err);

    const daily = [];
    for (const date of p.dailyDates) {
      const dr = guardedNode([path.join(REPO, "cli", "daily-records.js"), "--dry-run", `--date=${date}`], env);
      const noNote = /No daily note found/.test(dr.out + dr.err);
      const line = noNote ? "no daily note for this date yet — nothing to mirror (the routing table above shows its table and week)" : (dr.out + dr.err).split("\n").filter((l) => l.includes(`[daily-records] ${date}`) || /error|✗|❌/i.test(l)).map((l) => l.replace(/^\[daily-records\] \S+: /, "")).join(" / ") || `exit ${dr.code}`;
      daily.push({ date, line, blocked: blockedLines(dr.err) });
    }
    sections.push(mdPass(p.title, p.env, pass, linear, lr, daily));
  }

  const header = [
    "# Rollover dry run",
    "",
    `Run ${new Date().toISOString()} · tables file: \`${path.relative(REPO, tablesFile)}\``,
    "",
    "## How writes were blocked",
    "",
    "Every step ran in a separate Node process started with `node -r src/utils/dry-run-guard.js`, so the guard loaded before any script code:",
    "",
    "- **Files:** every `fs` write (sync, callback, promise, write streams, write-mode opens) throws unless its real path, symlinks resolved, is under the worktree's `local/` or the OS temp folder. `data/` resolves to the live brickography folder and is blocked; so is the live repo path `render-evening-report.js` hard-codes.",
    "- **Notion:** `@notionhq/client`'s `Client.prototype.request` allows only GET, database queries and search. Creates, updates, archives and block edits throw before any request is sent.",
    "- **Google Calendar:** `gaxios` requests allow only GET and the OAuth token refresh.",
    "- **Linear / other HTTP:** `axios` and `fetch` allow GET, OAuth token calls and GraphQL queries; a GraphQL mutation or any other write throws.",
    "- **Child processes:** spawning throws inside a guarded process.",
    "",
    "Each pass starts with a self-test that tries these writes and checks they were blocked (and that no probe file appeared).",
    "",
  ].join("\n");
  fs.writeFileSync(outFile, `${header}\n${sections.join("\n")}`);
  console.log(`✓ Report: ${path.relative(REPO, outFile)}`);
}

main().catch((e) => {
  console.error(`❌ ${require(GUARD).maskIds(e.message)}`);
  process.exit(1);
});
