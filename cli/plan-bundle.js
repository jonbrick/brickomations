#!/usr/bin/env node
/**
 * @layer 1 - Integration (CLI)
 *
 * Plan bundle: emit one JSON object on stdout with all data /plan-week
 * needs for the given week. Read-only against data/*.json — safe on
 * either machine (no writes, no iCloud race).
 *
 * Span: the Notion week is Sun–Sat; day-grain reads (calendar, tasks,
 * events/trips, planned blocks) run to `week.planEnd` = next Sunday, so
 * each week's plan also places the Sunday the next one is made on.
 *
 * Mirrors cli/retro-bundle.js conventions (joinByWeek via the Weeks
 * relation, plumbing-key stripping, fail loud, --silent stdout JSON).
 *
 * Usage: yarn --silent plan:bundle <wk>
 */

const path = require("path");

const PLUMBING_KEYS = new Set([
  "_notionId",
  "_lastPulled",
  "_notionEditedTime",
  "_titleKey",
  "_propertyTypes",
  "_hash",
  "_content",
  "_contentHash",
]);

const { col } = require("../src/config/tables");
const { dataYear } = require("../src/utils/data-year");
const DATA_YEAR = dataYear();
const WEEKS_RELATION = col("⏰ Weeks", DATA_YEAR);
const MONTHS_RELATION = col("🗓️ Months", DATA_YEAR);

// Forward-lookahead window for events/trips past the plan span (3 weeks).
const LOOKAHEAD_DAYS = 21;

// The plan span runs one day past the Notion week: Sun → next Sun (8 days).
// Planning day is also day 1 of the week, so the Sunday the plan is made on
// is the one day no session covered — each week plans the next Sunday at day
// grain (calendar, tasks, habit cells). Week-level things (rocks, lanes, habit
// numbers, actuals) stay Sun–Sat; only the day-grain reads reach planEnd.
const PLAN_OVERHANG_DAYS = 1;

// Day math on YYYY-MM-DD strings (UTC — no timezone drift).
function addDays(ymd, n) {
  const [y, m, d] = String(ymd).slice(0, 10).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function strip(record) {
  if (!record || typeof record !== "object") return record;
  const out = {};
  for (const [k, v] of Object.entries(record)) {
    if (!PLUMBING_KEYS.has(k)) out[k] = v;
  }
  return out;
}

// Like strip(), but keeps _notionId — /plan-week and /update-week write back
// to these rows (task re-dates, status, habit numbers; rock edits / [DELETE]
// renames on a re-run) and build Notion URLs from it.
function stripKeepId(record) {
  if (!record || typeof record !== "object") return record;
  const out = strip(record);
  out._notionId = record._notionId;
  return out;
}

function joinByWeek(records, weekNotionId) {
  if (!Array.isArray(records)) return [];
  return records.filter(
    (r) =>
      Array.isArray(r[WEEKS_RELATION]) &&
      r[WEEKS_RELATION].includes(weekNotionId)
  );
}

// Date values may carry a time ("2026-10-18T13:00:00.000-04:00"); compare
// the day only, or a timed value on the span's last day falls out.
function inRange(dateStr, start, end) {
  if (typeof dateStr !== "string") return false;
  const day = dateStr.slice(0, 10);
  return day >= start && day <= end;
}

// Calendar event starts are ISO datetimes with TZ offset (timed) or
// date-only strings (all-day); the leading 10 chars are the local date.
function calEventInSpan(ev, start, end) {
  const day = String(ev.start || "").slice(0, 10);
  return day >= start && day <= end;
}

function calSlim(ev) {
  const description = String(ev.description || "");
  return {
    summary: ev.summary,
    start: ev.start,
    end: ev.end,
    location: ev.location || "",
    status: ev.status,
    description:
      description.length > 200 ? description.slice(0, 200) + "…" : description,
  };
}

// The 11 dedicated habit calendars, keyed by their 🌱 2026 Weeks Plan - Personal
// column name so the render — and the habit walk — line up 1:1 with the
// numbers written back. Streams live in calendar.json beside the main cals.
const HABIT_STREAMS = {
  "Workout Days": "workout",
  "Sober Days": "sober",
  "Drinking Days": "drinking",
  "Cooking Days": "cooking",
  "Early Wakeup Days": "normalWakeUp",
  "Meditation Days": "meditation",
  "Reading Days": "reading",
  "Coding Days": "coding",
  "Music Days": "music",
  "Art Days": "art",
  "Video Games Days": "videoGames",
};

// Per-habit actuals within a span → {label: [{date, summary}]}, keyed by
// 🌱 Weeks Plan - Personal column name. The habit calendars hold the PAST
// (actuals): future days
// come back empty by design — on a catch-up run the past is already filled
// in, so the walk proposes from real actuals instead of a blank plan row.
function habitActuals(calendar, start, end) {
  const out = {};
  for (const [label, key] of Object.entries(HABIT_STREAMS)) {
    out[label] = (calendar[key] || [])
      .filter((e) => calEventInSpan(e, start, end))
      .map((e) => ({
        date: String(e.start || "").slice(0, 10),
        summary: String(e.summary || "").trim(),
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }
  return out;
}

// Metric habits — sleep / weight / BP — live in collected.json (Oura, Withings),
// NOT on the 11 habit calendars, so habitActuals() never sees them. Surfaced so
// the current-week readout is as complete as the calendar streams already are
// (workouts come through because they're a calendar; sleep/weight/BP don't).
// Withings/BP can log multiple readings a day → keep the last one per day.
function metricActuals(collected, start, end) {
  const inSpan = (d) =>
    typeof d === "string" && d.slice(0, 10) >= start && d.slice(0, 10) <= end;

  const sleep = (collected.oura || [])
    .filter((o) => inSpan(o["Night of Date"]))
    .map((o) => ({
      date: String(o["Night of Date"]).slice(0, 10),
      hours: o["Sleep Duration"],
      efficiency: o["Efficiency"],
      readiness: o["Readiness Score"],
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const lastPerDay = (rows, pick) => {
    const byDay = new Map();
    for (const r of rows || []) {
      if (!inSpan(r["Date"])) continue;
      byDay.set(String(r["Date"]).slice(0, 10), pick(r)); // later row wins
    }
    return [...byDay.entries()]
      .map(([date, v]) => ({ date, ...v }))
      .sort((a, b) => a.date.localeCompare(b.date));
  };

  const weight = lastPerDay(collected.withings, (w) => ({ lbs: w["Weight"] }));
  const bloodPressure = lastPerDay(collected.bloodPressure, (b) => ({
    systolic: b["Systolic Pressure"],
    diastolic: b["Diastolic Pressure"],
    pulse: b["Pulse"],
  }));

  return { sleep, weight, bloodPressure };
}

// Forward lookahead — events/trips in the [weekEnd+1 .. weekEnd+days] window, so
// this week's plan can see what's coming (a trip next week, a concert in three).
// Separate from the target-week events/trips; chronological, plumbing stripped.
function upcomingEventsTrips(plan, weekEnd, days) {
  const from = addDays(weekEnd, 1);
  const to = addDays(weekEnd, days);
  const pickDate = (r, keys) => {
    for (const k of keys) {
      const v = r[k];
      if (typeof v === "string" && v.length >= 10) return v.slice(0, 10);
    }
    return null;
  };
  const within = (r, keys) => {
    const d = pickDate(r, keys);
    return d && d >= from && d <= to ? d : null;
  };
  const collect = (rows, keys) =>
    (rows || [])
      .map((r) => ({ d: within(r, keys), r }))
      .filter((x) => x.d)
      .sort((a, b) => a.d.localeCompare(b.d))
      .map((x) => strip(x.r));
  return {
    from,
    to,
    days,
    events: collect(plan.events, ["Date"]),
    trips: collect(plan.trips, ["Date", "Start", "Start Date"]),
  };
}

function loadJson(name) {
  return require(path.join(__dirname, "..", "data", name));
}

// Task statuses that mean "off the board" — settled in Notion or dropped from
// Linear. Anything else is open.
const SETTLED = new Set(["🟢 Done", "🛑 Canceled", "🫥 Gone"]);
// Goal statuses that mean "not this year's work" — achieved, pushed to next
// year, or cancelled. The 🌄 2026 Goals enum also carries Ice Box / Blocked /
// Considering / To Do / To Book / Scheduled / Doing, all of which stay live.
// Canon: notion-conventions § 2026 Goals.
const GOAL_CLOSED = new Set(["🟢 Done", "↗️ Next Year", "❌ Cancelled"]);
const PROJECTS_RELATION = col("💎 Projects", DATA_YEAR);

// Open-task count per project id, from the tasks' project relation. Notion's
// `Open Tasks` formula is a rendered string (and null on work rows), so the
// count is derived here instead of parsed.
function openTaskCounts(life) {
  const counts = new Map();
  for (const t of life.tasks || []) {
    if (SETTLED.has(t.Status)) continue;
    for (const id of t[PROJECTS_RELATION] || []) {
      counts.set(id, (counts.get(id) || 0) + 1);
    }
  }
  return counts;
}

// Personal tasks with no Due Date and not settled, grouped by project — the
// pool /plan-week Beat 1 pulls from. Work tickets ride `workTickets` instead.
function undatedBacklog(life) {
  const nameById = new Map(
    (life.personalProjects || []).map((p) => [p._notionId, p.Project])
  );
  const groups = new Map();
  for (const t of life.tasks || []) {
    if (t.Category === "💼 Work") continue;
    if (t["Due Date"]) continue;
    if (SETTLED.has(t.Status)) continue;
    const rel = Array.isArray(t[PROJECTS_RELATION]) ? t[PROJECTS_RELATION] : [];
    const project = rel.length
      ? nameById.get(rel[0]) || "(unknown project)"
      : "(no project)";
    if (!groups.has(project)) groups.set(project, []);
    groups.get(project).push(t.Task);
  }
  return [...groups.entries()]
    .map(([project, tasks]) => ({ project, count: tasks.length, tasks }))
    .sort((a, b) => b.count - a.count || a.project.localeCompare(b.project));
}

function buildBundle(wk) {
  const plan = loadJson("plan.json");
  const life = loadJson("life.json");
  const calendar = loadJson("calendar.json");
  const collected = loadJson("collected.json");
  const retro = loadJson("retro.json");

  // Work state derives from Notion: pull-linear upserts Linear projects +
  // issues into 2026 Projects / 2026 Tasks, and yarn pull lands both DBs
  // in life.json. Work rows carry Category "💼 Work"; personal rows don't.
  const workProjectRows = (life.personalProjects || []).filter(
    (p) => p.Category === "💼 Work"
  );
  const workTaskRows = (life.tasks || []).filter(
    (t) => t.Category === "💼 Work"
  );
  const openCounts = openTaskCounts(life);
  const withOpenCount = (p) => ({
    ...stripKeepId(p),
    openTaskCount: openCounts.get(p._notionId) || 0,
  });

  // plan.json week titles are zero-padded ("Week 08"); life.json task
  // "Week Number" values are not ("Week 8"). Different keys per file.
  const weekTitle = `Week ${String(wk).padStart(2, "0")}`;
  const taskWeekKey = `Week ${wk}`;
  const weekRecord = plan.weeks.find((w) => w.Week === weekTitle);
  if (!weekRecord) {
    throw new Error(`week not found in plan.json: "${weekTitle}"`);
  }
  const weekNotionId = weekRecord._notionId;
  const start = weekRecord["Date Range (SET)"];
  const end = weekRecord["Date Range (SET) End"];
  if (!start || !end) {
    throw new Error(
      `week "${weekTitle}" missing Date Range (SET) / Date Range (SET) End`
    );
  }
  const planEnd = addDays(end, PLAN_OVERHANG_DAYS);

  // --- Tasks: Week Number is the clean key (string "Week 28"); union with
  // Due Date range over the plan span (so next Sunday's tasks show and the
  // plan doesn't double-book them).
  const seenTasks = new Set();
  const weekTasks = (life.tasks || []).filter((t) => {
    const match =
      t["Week Number"] === taskWeekKey || inRange(t["Due Date"], start, planEnd);
    if (!match || seenTasks.has(t._notionId)) return false;
    seenTasks.add(t._notionId);
    return true;
  });
  const tasks = { personal: [], work: [], other: [] };
  for (const t of weekTasks) {
    if (t["WORK Category"]) tasks.work.push(stripKeepId(t));
    else if (t["PERSONAL Category"]) tasks.personal.push(stripKeepId(t));
    else tasks.other.push(stripKeepId(t));
  }

  // --- Calendar blocks, both sides (constraints are side-agnostic). Plan span.
  const calendarBlocks = {
    personal: (calendar.personalCalendar || [])
      .filter((e) => calEventInSpan(e, start, planEnd))
      .map(calSlim),
    work: (calendar.workCalendar || [])
      .filter((e) => calEventInSpan(e, start, planEnd))
      .map(calSlim),
  };

  // --- Events / trips: Weeks relation primary, Date-range fallback over the
  // plan span (a trip or event on next Sunday carries next week's relation).
  const eventsById = new Map();
  for (const e of joinByWeek(plan.events, weekNotionId)) {
    eventsById.set(e._notionId, e);
  }
  for (const e of plan.events || []) {
    if (inRange(e.Date, start, planEnd)) eventsById.set(e._notionId, e);
  }
  const events = [...eventsById.values()].map(strip);
  const tripsById = new Map();
  for (const t of joinByWeek(plan.trips, weekNotionId)) {
    tripsById.set(t._notionId, t);
  }
  for (const t of plan.trips || []) {
    const s = typeof t.Date === "string" ? t.Date.slice(0, 10) : null;
    const e = typeof t["Date End"] === "string" ? t["Date End"].slice(0, 10) : s;
    if (s && s <= planEnd && e >= start) tripsById.set(t._notionId, t);
  }
  const trips = [...tripsById.values()].map(strip);

  // --- Existing outcome state (plan tops up; it never double-books).
  const rocksForWeek = joinByWeek(plan.rocks, weekNotionId);
  const soberDrinking = ["sober", "drinking"]
    .flatMap((cal) => calendar[cal] || [])
    .filter((e) => calEventInSpan(e, start, planEnd))
    .map((e) => ({ summary: e.summary, start: e.start, end: e.end }));
  const plannedBlocks = (calendar.personalCalendar || [])
    .filter(
      (e) =>
        calEventInSpan(e, start, planEnd) &&
        String(e.summary || "").startsWith("Planned:")
    )
    .map(calSlim);
  // --- Inputs (read-only context; the "lens").
  const monthRecord = (plan.months || []).find(
    (m) =>
      Array.isArray(m[WEEKS_RELATION]) &&
      m[WEEKS_RELATION].includes(weekNotionId)
  );
  const monthNotionId = monthRecord ? monthRecord._notionId : null;
  const findMonthPlan = (plans) =>
    monthNotionId
      ? (plans || []).find(
          (p) =>
            Array.isArray(p[MONTHS_RELATION]) &&
            p[MONTHS_RELATION].includes(monthNotionId)
        ) || null
      : null;

  const priorWeekRecord = plan.weeks.find(
    (w) => w.Week === `Week ${String(wk - 1).padStart(2, "0")}`
  );
  const priorWeekNotionId = priorWeekRecord ? priorWeekRecord._notionId : null;
  const priorRetroStatus = (rows) => {
    const r = joinByWeek(rows, priorWeekNotionId)[0];
    return r ? r.Status || null : null;
  };
  // Last week's unsettled tasks, by side — the carry-overs if no retro ran.
  const priorStart = priorWeekRecord ? priorWeekRecord["Date Range (SET)"] : null;
  const priorEnd = priorWeekRecord ? priorWeekRecord["Date Range (SET) End"] : null;
  const priorOpen = priorWeekRecord
    ? (life.tasks || []).filter(
        (t) =>
          !SETTLED.has(t.Status) &&
          (t["Week Number"] === `Week ${wk - 1}` ||
            (priorStart && priorEnd && inRange(t["Due Date"], priorStart, priorEnd)))
      )
    : [];
  const priorOpenTasks = {
    personal: priorOpen.filter((t) => t.Category !== "💼 Work").map(stripKeepId),
    work: priorOpen.filter((t) => t.Category === "💼 Work").map(stripKeepId),
  };

  const bundle = {
    generatedAt: new Date().toISOString(),
    dataPulledAt:
      (life._meta && (life._meta.pulledAt || life._meta.pulled_at)) || null,
    week: {
      number: wk,
      title: weekTitle,
      notionId: weekNotionId,
      start,
      end,
      // Day-grain plan span runs to next Sunday; `end` stays the Notion week.
      planEnd,
    },
    tasks,
    calendarBlocks,
    events,
    trips,
    // Forward events/trips past the plan span — planning lookahead.
    upcoming: upcomingEventsTrips(plan, planEnd, LOOKAHEAD_DAYS),
    existingState: {
      rocks: {
        personal: rocksForWeek
          .filter((r) => r.Category !== "💼 Work")
          .map(stripKeepId),
        work: rocksForWeek
          .filter((r) => r.Category === "💼 Work")
          .map(stripKeepId),
      },
      soberDrinking,
      plannedBlocks,
      // What's already happened this week on the habit calendars — empty for
      // future days, filled for past ones (the catch-up-run signal).
      habitActuals: habitActuals(calendar, start, end),
      // Metric habits (sleep / weight / BP) from collected.json — the streams
      // that don't live on a habit calendar. Same current-week span.
      metrics: metricActuals(collected, start, end),
      // _notionId kept: /plan-week writes this week's numbers + Status to it.
      habitsPlan:
        joinByWeek(life.habitsPlan, weekNotionId).map(stripKeepId)[0] || null,
      // Work Week Plan row (lanes + Status). Null until WORK_WEEKS_PLAN_DATABASE_ID
      // is set and pulled; /plan-week + /retro-week fall back to an MCP lookup.
      workPlan: life.workWeeksPlan
        ? joinByWeek(life.workWeeksPlan, weekNotionId).map(stripKeepId)[0] || null
        : null,
    },
    inputs: {
      goals: (life.goals || [])
        .filter((g) => !GOAL_CLOSED.has(g.Status))
        .map(stripKeepId),
      personalProjects: (life.personalProjects || [])
        .filter((p) => p.Category !== "💼 Work" && p.Status !== "🟢 Done")
        .map(withOpenCount),
      // Undated, unsettled personal tasks grouped by project — Beat 1's pull
      // pool (a pulled item gets a Due Date and leaves this list).
      undatedBacklog: undatedBacklog(life),
      // Active work projects only — 🔵 Doing + 🔴 To Do, the Notion
      // equivalent of the started/planned states the old Linear cache held.
      workProjects: {
        pulledAt: life._meta ? life._meta.pulledAt : null,
        projects: workProjectRows
          .filter((p) => p.Status === "🔵 Doing" || p.Status === "🔴 To Do")
          .map(withOpenCount),
      },
      // The week's Linear tickets: due in span (done ones included, so the
      // plan doesn't double-book) plus undated ones still open — i.e. not
      // settled (🟢 Done / 🛑 Canceled) or dropped from Linear (🫥 Gone).
      workTickets: {
        pulledAt: life._meta ? life._meta.pulledAt : null,
        tickets: workTaskRows
          .filter(
            (t) =>
              inRange(t["Due Date"], start, planEnd) ||
              (!t["Due Date"] && !SETTLED.has(t.Status))
          )
          .map(stripKeepId),
      },
      monthPlans: {
        personal: strip(findMonthPlan(life.personalMonthlyPlans)),
        work: strip(findMonthPlan(life.workMonthlyPlans)),
      },
      priorWeek: priorWeekNotionId
        ? {
            number: wk - 1,
            start: priorWeekRecord["Date Range (SET)"] || null,
            end: priorWeekRecord["Date Range (SET) End"] || null,
            retros: {
              personal:
                strip(joinByWeek(retro.personalWeekly, priorWeekNotionId)[0]) ||
                null,
              work:
                strip(joinByWeek(retro.workWeekly, priorWeekNotionId)[0]) ||
                null,
            },
            rocks: joinByWeek(plan.rocks, priorWeekNotionId).map(strip),
            // Upstream state the audit beat reads: was last week retro'd, and
            // what's still open there. /retro-week is what re-dates or closes
            // last week's tasks — skip it and they'd otherwise vanish from
            // this week's bundle (tasks join by Week Number or due-in-span).
            retroStatus: {
              personal: priorRetroStatus(retro.personalWeekly),
              work: priorRetroStatus(retro.workWeekly),
            },
            openTasks: priorOpenTasks,
            // Prior week's numbers are the defaults for the habit walk.
            habitsPlan:
              strip(joinByWeek(life.habitsPlan, priorWeekNotionId)[0]) || null,
            // Prior week's real actuals from the dedicated habit calendars —
            // the better default when the 🌱 plan row is blank (unplanned week).
            habitActuals:
              priorWeekRecord["Date Range (SET)"] &&
              priorWeekRecord["Date Range (SET) End"]
                ? habitActuals(
                    calendar,
                    priorWeekRecord["Date Range (SET)"],
                    priorWeekRecord["Date Range (SET) End"]
                  )
                : null,
          }
        : null,
      highLevelGoals: (life.highLevelGoals || []).map(strip),
      goalThemes: (life.goalThemes || []).map(strip),
    },
  };

  return bundle;
}

function main() {
  const wkArg = process.argv[2];
  const wk = Number.parseInt(wkArg, 10);
  if (!Number.isInteger(wk) || wk < 1 || wk > 53) {
    process.stderr.write(
      `usage: yarn --silent plan:bundle <wk>  (wk must be an integer 1..53, got ${JSON.stringify(wkArg)})\n`
    );
    process.exit(1);
  }
  try {
    process.stdout.write(JSON.stringify(buildBundle(wk), null, 2) + "\n");
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

// Helpers are shared with month-bundle.js so the two bundles join and strip
// the same way.
module.exports = {
  buildBundle,
  strip,
  stripKeepId,
  joinByWeek,
  inRange,
  addDays,
  loadJson,
  upcomingEventsTrips,
  openTaskCounts,
  undatedBacklog,
  SETTLED,
  GOAL_CLOSED,
  PLAN_OVERHANG_DAYS,
  WEEKS_RELATION,
  MONTHS_RELATION,
};

if (require.main === module) {
  main();
}
