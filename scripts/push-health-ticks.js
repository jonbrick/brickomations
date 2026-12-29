#!/usr/bin/env node
/**
 * Tick the 💊 Medication / 🍬 Supplements day checkboxes from a JSON file.
 *
 * The write path for filling missed days from /reset-today and /retro-week —
 * same shape as push-personal-cal-events.js: a JSON file of answers in, a
 * --dry-run first, safe to re-run.
 *
 * JSON shape (array; one entry per tracker per day):
 *   [
 *     { "tracker": "meds",  "date": "2026-12-10", "am": "taken", "pm": "skipped" },
 *     { "tracker": "supps", "date": "2026-12-10", "am": "taken" },
 *     { "tracker": "supps", "date": "2026-12-11", "none": true }
 *   ]
 *   am / pm: "taken" | "skipped" — a batch left out keeps what the row has.
 *   none: true — the whole-day skip (No Meds / No Supps); clears the four
 *   batch boxes.
 *
 * Rules:
 *   - Only the five day checkboxes are written — never Status, the lists,
 *     relations, or the item-level Skipped multi-selects.
 *   - Never creates a row. Every day already has one; a date with no row, or
 *     with two, is named and skipped (that means something upstream broke).
 *   - The row is found by Date in Notion at run time, not from data/*.json.
 *   - Idempotent: boxes already matching are left alone; a day with nothing
 *     to change prints as "already".
 *   - Every entry is validated before any write — one bad entry fails the run.
 *
 * The 💊 / 🍬 calendar events follow on the next `yarn update` for that
 * source; data/collected.json on the next pull.
 *
 * Usage (Mac mini):
 *   cd ~/projects/brickomations && node scripts/push-health-ticks.js [path] [--dry-run]
 * Defaults to local/health/ticks.json.
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const tables = require("../src/config/tables");
const NotionDatabase = require("../src/databases/NotionDatabase");
const { todayString } = require("../src/workflows/reset-today");
const {
  TRACKERS,
  validateEntry,
  targetBoxes,
  diffBoxes,
  describeChanges,
} = require("../src/workflows/health-ticks");

const DRY_RUN = process.argv.includes("--dry-run");
const positional = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const jsonPath = path.resolve(positional[0] || "local/health/ticks.json");

function fail(msg) {
  console.error(`❌ ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(jsonPath)) fail(`JSON file not found: ${jsonPath}`);

let entries;
try {
  entries = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
} catch (err) {
  fail(`Failed to parse JSON: ${err.message}`);
}
if (!Array.isArray(entries)) fail("JSON must be an array of entries");

// Validate everything before touching Notion.
const today = todayString();
const errors = entries
  .map((e, i) => [i, validateEntry(e, today)])
  .filter(([, err]) => err)
  .map(([i, err]) => `  entry ${i + 1}: ${err} — ${JSON.stringify(entries[i])}`);
if (errors.length) fail(`invalid entries, nothing written:\n${errors.join("\n")}`);

// Each day's row lives in its own year's table (the year of its week: Fri
// 2027-01-01 is in 2026's table). Every entry's table is resolved before
// any write, so a year missing from the tables file fails the whole run.
for (const e of entries) {
  try {
    tables.tableId(TRACKERS[e.tracker].configKey, tables.yearOf(e.date));
  } catch (err) {
    fail(`${e.tracker} ${e.date}: ${err.message}`);
  }
}

/** The rows whose Date is exactly this day, from that day's year's table. */
async function rowsFor(db, tracker, date) {
  const t = TRACKERS[tracker];
  return db.queryDatabaseAll(tables.tableId(t.configKey, tables.yearOf(date)), {
    property: t.props.date.name,
    date: { equals: date },
  });
}

/** Current checkbox values for the five boxes. */
function currentBoxes(page, tracker) {
  const out = {};
  for (const name of Object.values(TRACKERS[tracker].boxes)) {
    out[name] = Boolean(page.properties?.[name]?.checkbox);
  }
  return out;
}

async function main() {
  console.log(`\n💊 Ticking ${entries.length} health entr${entries.length === 1 ? "y" : "ies"} from ${jsonPath}${DRY_RUN ? " (dry run)" : ""}\n`);

  const db = new NotionDatabase();
  const counts = { written: 0, already: 0, skipped: 0 };

  for (const entry of entries) {
    const label = `${entry.date} ${entry.tracker.padEnd(5)}`;
    const rows = await rowsFor(db, entry.tracker, entry.date);

    if (rows.length !== 1) {
      const why = rows.length === 0 ? "no row for this date" : `${rows.length} rows share this date`;
      console.log(`  ⚠️  ${label} — ${why}; skipped (rows are never created)`);
      counts.skipped++;
      continue;
    }

    const changes = diffBoxes(currentBoxes(rows[0], entry.tracker), targetBoxes(entry));
    if (Object.keys(changes).length === 0) {
      console.log(`  ⏭️  ${label} — already`);
      counts.already++;
      continue;
    }

    if (DRY_RUN) {
      console.log(`  🔸 WOULD SET ${label} → ${describeChanges(changes)}`);
    } else {
      await db.updatePage(rows[0].id, changes, TRACKERS[entry.tracker].configKey);
      console.log(`  ✅ SET ${label} → ${describeChanges(changes)}`);
    }
    counts.written++;
  }

  const verb = DRY_RUN ? "would write" : "written";
  console.log(`\n${counts.written} ${verb} · ${counts.already} already · ${counts.skipped} skipped\n`);
  if (counts.skipped) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`❌ ${err.message}`);
  process.exit(1);
});
