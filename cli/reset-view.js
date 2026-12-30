#!/usr/bin/env node
/**
 * @layer 1 - Integration (CLI)
 *
 * Reset view: what `/reset-today` settles — the past 7 days through
 * yesterday (rolling, across week boundaries). Prints four numbered lists and
 * writes them to local/reset/<today>.json for the skill to answer.
 *
 *   1. Open tasks — 2026 Tasks rows due in the window, not Done (data/life.json)
 *   2. Planned blocks — `Planned:` events on the main personal calendar in the
 *      window, each with a verdict from data/calendar.json actuals:
 *        done → an actual exists that day (delete the placeholder)
 *        ask  → manual or unrecognized habit, nothing logged
 *        open → auto habit with no actual
 *   3. Events & trips — rows whose last day fell in the window but are still
 *      open (Scheduled, To Book, …) in data/plan.json
 *   4. Health gaps — days in the window a hand-tracked source was left dark:
 *      meds / supps (data/collected.json), sober / drinking and sleep nights
 *      (data/calendar.json). Same rules as retro-readiness — both read
 *      src/utils/health-gaps.js. Answers don't go through reset:apply: the
 *      skill writes them for push-health-ticks.js / push-personal-cal-events.js.
 *
 * Read-only against Notion and the calendar. Run after `yarn pull:linear &&
 * yarn pull --auto` so the tasks are current.
 *
 * Usage: yarn reset:view [--today=YYYY-MM-DD] [--from=YYYY-MM-DD]
 *   --from overrides the default 7-day window: from that day through yesterday.
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const GoogleCalendarService = require("../src/services/GoogleCalendarService");
const { readFileSyncRetry } = require("../src/utils/fs-retry");
const { isPlanned } = require("../src/utils/planned-events");
const { healthGaps, gapItems } = require("../src/utils/health-gaps");
const {
  todayString,
  resetWindow,
  openTasks,
  plannedBlocks,
  openEntries,
  numberItems,
} = require("../src/workflows/reset-today");

const yearData = require("../src/utils/year-data");
const DATA_DIR = yearData.dataDir();
const RESET_DIR = path.join(__dirname, "..", "local", "reset");
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function argValue(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=")[1] : undefined;
}

function readData(filename) {
  return JSON.parse(readFileSyncRetry(path.join(DATA_DIR, filename), "utf-8"));
}

function dayLabel(ymd) {
  const d = new Date(`${ymd}T12:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${ymd.slice(5)}`;
}

function timeLabel(start) {
  return String(start).includes("T") ? String(start).slice(11, 16) : "all day";
}

/** Every YYYY-MM-DD in the window, inclusive. */
function windowDays(window) {
  const out = [];
  const d = new Date(`${window.start}T12:00:00Z`);
  const stop = new Date(`${window.end}T12:00:00Z`);
  while (d <= stop) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

const VERDICT_LABEL = { done: "✓ done", ask: "? ask", open: "✗ not done" };

async function main() {
  const today = argValue("today") || todayString();
  const window = resetWindow(today, argValue("from"));

  // The window can cross Sun 2027-01-03: read every year it touches.
  const life = yearData.loadRange("life.json", window.start, window.end);
  const plan = yearData.loadRange("plan.json", window.start, window.end);
  const calendarData = readData("calendar.json");
  const collected = readData("collected.json");

  const mainCal = process.env.PERSONAL_MAIN_CALENDAR_ID;
  if (!mainCal) throw new Error("Missing env: PERSONAL_MAIN_CALENDAR_ID");
  const svc = new GoogleCalendarService("personal");
  const events = (
    await svc.listEvents(mainCal, new Date(`${window.start}T00:00:00`), new Date(`${window.end}T23:59:59`))
  ).filter((e) => isPlanned(e.summary));

  const { tasks, blocks, entries } = numberItems(
    openTasks(life.tasks, window),
    plannedBlocks(events, calendarData, window),
    openEntries(plan.events, plan.trips, window)
  );

  console.log(`\n🔄 Reset — ${dayLabel(window.start)} → ${dayLabel(window.end)} (today ${dayLabel(today)})`);
  for (const y of life._years) console.log(`   ${y} tasks pulled ${life._meta[y]?.pulledAt || "?"}`);

  console.log(`\nOPEN TASKS (${tasks.length})`);
  if (tasks.length === 0) console.log("  none");
  for (const t of tasks) {
    console.log(`  ${String(t.n).padStart(2)}. ${dayLabel(t.due)} · ${t.title} · ${t.source} · ${t.status || "no status"}`);
  }

  console.log(`\nPLANNED BLOCKS (${blocks.length})`);
  if (blocks.length === 0) console.log("  none");
  for (const b of blocks) {
    const proof = b.actual ? ` (${b.actual.summary} ${timeLabel(b.actual.start)})` : "";
    console.log(
      `  ${String(b.n).padStart(2)}. ${dayLabel(b.start.slice(0, 10))} ${timeLabel(b.start)} · ${b.summary} · ${VERDICT_LABEL[b.verdict]}${proof}`
    );
  }

  console.log(`\nEVENTS & TRIPS (${entries.length})`);
  if (entries.length === 0) console.log("  none");
  for (const e of entries) {
    const span = e.dateEnd ? ` → ${dayLabel(e.dateEnd)}` : "";
    console.log(`  ${String(e.n).padStart(2)}. ${dayLabel(e.date)}${span} · ${e.title} · ${e.kind} · ${e.status || "no status"}`);
  }

  const health = gapItems(healthGaps({ collected, calendar: calendarData }, windowDays(window))).map(
    (h, i) => ({ n: i + 1, ...h })
  );
  console.log(`\nHEALTH GAPS (${health.length})`);
  if (health.length === 0) console.log("  none");
  for (const h of health) {
    console.log(`  ${String(h.n).padStart(2)}. ${dayLabel(h.date)} · ${h.source} · ${h.gap}`);
  }

  fs.mkdirSync(RESET_DIR, { recursive: true });
  const outPath = path.join(RESET_DIR, `${today}.json`);
  fs.writeFileSync(
    outPath,
    JSON.stringify({ today, window, generatedAt: new Date().toISOString(), tasks, blocks, entries, health }, null, 2) + "\n"
  );
  console.log(`\n📝 ${path.relative(process.cwd(), outPath)}\n`);
}

main().catch((err) => {
  console.error("\n❌ reset:view failed:", err.message);
  process.exit(1);
});
