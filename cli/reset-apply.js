#!/usr/bin/env node
/**
 * @layer 1 - Integration (CLI)
 *
 * Reset apply: carry out the answers `/reset-today` wrote into
 * local/reset/<today>.json (produced by `yarn reset:view`).
 *
 *   Tasks  → data/life.json only (Due Date / Status on Notion-native rows).
 *            Notion is updated by the push that follows:
 *              yarn push --auto --only=tasks
 *            Linear-born rows are skipped and listed — they move in Linear.
 *   Creates → new 🟢 Done rows appended to data/life.json, marked `_create`;
 *            the same push creates them in Notion (things that happened
 *            with no task). A same-title row due that day is skipped.
 *   Blocks → the main personal calendar directly (delete / move to a habit
 *            calendar / reschedule), each re-checked as a live `Planned:`
 *            event first.
 *   Events & trips → data/plan.json only (Date / Status), then:
 *              yarn push --auto --only=events,trips
 *
 * Item answers:
 *   task:  { "action": "done" }  |  { "action": "date", "date": "YYYY-MM-DD" }
 *   create: { "action": "create", "title": "…", "date": "YYYY-MM-DD",
 *             "category": "🌱 Personal", "personalCategory"?: "…", "workCategory"?: "…" }
 *   block: { "action": "delete" }
 *          { "action": "move", "targetKey": "cooking", "newSummary": "Roast chicken" }
 *          { "action": "reschedule", "newStart": "<ISO>", "newEnd": "<ISO>" }
 *   entry: { "action": "done" }  |  { "action": "wontdo" }
 *          { "action": "date", "date": "YYYY-MM-DD" }  (time and range length kept)
 * Items without an action are left alone. Applied items are stamped
 * `applied`, so a re-run never repeats them.
 *
 * Usage: yarn reset:apply [--dry-run] [--today=YYYY-MM-DD]
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const GoogleCalendarService = require("../src/services/GoogleCalendarService");
const { readFileSyncRetry, writeFileSyncRetry } = require("../src/utils/fs-retry");
const { applyPlannedAction } = require("../src/workflows/planned-event-actions");
const { todayString, applyTaskAnswers, applyEntryAnswers, applyCreateAnswers } = require("../src/workflows/reset-today");

const LIFE_PATH = path.join(__dirname, "..", "data", "life.json");
const PLAN_PATH = path.join(__dirname, "..", "data", "plan.json");
const RESET_DIR = path.join(__dirname, "..", "local", "reset");
const dryRun = process.argv.includes("--dry-run");

function argValue(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split("=")[1] : undefined;
}

async function main() {
  const today = argValue("today") || todayString();
  const resetPath = path.join(RESET_DIR, `${today}.json`);
  if (!fs.existsSync(resetPath)) throw new Error(`${resetPath} not found — run yarn reset:view first`);
  const reset = JSON.parse(fs.readFileSync(resetPath, "utf-8"));
  const stamp = new Date().toISOString();

  console.log(`\n🔄 Reset apply — ${today}${dryRun ? " (dry run, nothing written)" : ""}`);

  // Tasks → data/life.json
  const life = JSON.parse(readFileSyncRetry(LIFE_PATH, "utf-8"));
  const { changes, skipped } = applyTaskAnswers(life.tasks, reset.tasks);

  console.log(`\nTASKS → data/life.json (${changes.length})`);
  for (const c of changes) console.log(`  ${String(c.n).padStart(2)}. ${c.title} · ${c.field} ${c.from} → ${c.to}`);
  for (const s of skipped) console.log(`  ${String(s.n).padStart(2)}. ⏭️  ${s.title} — ${s.reason}`);

  // New done tasks → data/life.json, created in Notion by the push
  const createResult = applyCreateAnswers(life.tasks, reset.creates);

  console.log(`\nNEW TASKS → data/life.json (${createResult.changes.length})`);
  for (const c of createResult.changes) console.log(`  ${String(c.n).padStart(2)}. + ${c.title} · ${c.date} · ${c.category} · 🟢 Done`);
  for (const s of createResult.skipped) console.log(`  ${String(s.n).padStart(2)}. ⏭️  ${s.title} — ${s.reason}`);

  if (!dryRun && changes.length + createResult.changes.length > 0) {
    writeFileSyncRetry(LIFE_PATH, JSON.stringify(life, null, 2));
    const done = new Set(changes.map((c) => c.n));
    for (const t of reset.tasks) if (done.has(t.n)) t.applied = stamp;
    const created = new Set(createResult.changes.map((c) => c.n));
    for (const c of reset.creates || []) if (created.has(c.n)) c.applied = stamp;
  }

  // Events & trips → data/plan.json
  const plan = JSON.parse(readFileSyncRetry(PLAN_PATH, "utf-8"));
  const entryResult = applyEntryAnswers(plan.events, plan.trips, reset.entries);

  console.log(`\nEVENTS & TRIPS → data/plan.json (${entryResult.changes.length})`);
  for (const c of entryResult.changes) console.log(`  ${String(c.n).padStart(2)}. ${c.title} · ${c.field} ${c.from} → ${c.to}`);
  for (const s of entryResult.skipped) console.log(`  ${String(s.n).padStart(2)}. ⏭️  ${s.title} — ${s.reason}`);

  if (!dryRun && entryResult.changes.length > 0) {
    writeFileSyncRetry(PLAN_PATH, JSON.stringify(plan, null, 2));
    const done = new Set(entryResult.changes.map((c) => c.n));
    for (const e of reset.entries || []) if (done.has(e.n)) e.applied = stamp;
  }

  // Blocks → main personal calendar
  const answered = (reset.blocks || []).filter((b) => b.action && !b.applied);
  console.log(`\nPLANNED BLOCKS → calendar (${answered.length})`);
  if (answered.length > 0) {
    const mainCal = process.env.PERSONAL_MAIN_CALENDAR_ID;
    if (!mainCal) throw new Error("Missing env: PERSONAL_MAIN_CALENDAR_ID");
    const svc = new GoogleCalendarService("personal");
    for (const b of answered) {
      const { result, message } = await applyPlannedAction(svc, mainCal, b, { dryRun });
      console.log(`  ${String(b.n).padStart(2)}. ${result === "skipped" ? "⏭️  SKIP " : ""}${message}`);
      if (!dryRun && result !== "skipped") b.applied = stamp;
    }
  }

  if (!dryRun) fs.writeFileSync(resetPath, JSON.stringify(reset, null, 2) + "\n");

  console.log("");
}

main().catch((err) => {
  console.error("\n❌ reset:apply failed:", err.message);
  process.exit(1);
});
