#!/usr/bin/env node
/**
 * Push CLI
 * Reads local JSON files and syncs changes back to Notion + Google Calendar
 *
 * Usage: yarn push
 *        yarn push --auto   # Non-interactive, pushes all sections
 *        yarn push --auto --only=tasks   # just these sections (comma-separated):
 *                           # plan, collected, summaries, calendar, nyc, retro,
 *                           # life, tasks (life.json's 2026 Tasks only),
 *                           # events / trips (plan.json's Events / Trips only)
 *        yarn push --year=2026   # push 2026's year files (default: the year of
 *                           # today's week). Plan, life, retro and summaries
 *                           # come from data/<year>/; collected, calendar and
 *                           # nyc are shared.
 * Input: data/<year>/*.json, data/*.json
 *
 * New rows (staged `_create`) belong to the year of their date's week. A row
 * in another year's folder stops the push before anything is written.
 */

require("dotenv").config();
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const inquirer = require("inquirer");
const config = require("../src/config");
const NotionDatabase = require("../src/databases/NotionDatabase");
const GoogleCalendarService = require("../src/services/GoogleCalendarService");
const { CALENDARS } = require("../src/config/unified-sources");
const { delay } = require("../src/utils/async");
const { createSpinner } = require("../src/utils/cli");
const { markdownToBlocks } = require("../src/utils/notion-content");
const tables = require("../src/config/tables");
const {
  CREATE_TARGETS,
  planCreates,
  databaseTitle,
  assertCreateYear,
  createYear,
  isStagedCreate,
} = require("../src/utils/push-creates");
const yearData = require("../src/utils/year-data");

const { readFileSyncRetry } = require("../src/utils/fs-retry");
const DATA_DIR = yearData.dataDir();
const db = new NotionDatabase();

const NYC_CONFIG_KEYS = {
  museums: "nycMuseums",
  restaurants: "nycRestaurants",
  tattoos: "nycTattoos",
  venues: "nycVenues",
};

const RETRO_CONFIG_KEYS = {
  personalWeekly: "personalRetro",
  workWeekly: "workRetro",
};

const LIFE_CONFIG_KEYS = {
  goals: "goals",
  highLevelGoals: "highLevelGoals",
  goalThemes: "goalThemes",
  relationships: "relationships",
  tasks: "tasks",
  habits: "personalHabits",
  personalMonthlyPlans: "personalMonthlyPlan",
  workMonthlyPlans: "workMonthlyPlan",
};

const dryRun = process.argv.includes("--dry-run");
// The year whose files are pushed (plan, life, retro, summaries).
const YEAR = yearData.yearArg(process.argv);
const autoMode = process.argv.includes("--auto");
const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const ONLY_SECTIONS = ["plan", "collected", "summaries", "calendar", "nyc", "retro", "life", "tasks", "events", "trips"];

// Config keys whose date properties push. Opt-in: elsewhere a changed record's
// unchanged dates would ride along, and date writes there aren't needed yet.
const DATE_PUSH_KEYS = new Set(["tasks", "events", "trips"]);

// --- Hashing (must match pull.js) ---

const META_KEYS = new Set(["_notionId", "_lastPulled", "_hash", "_titleKey", "_propertyTypes", "_calendarId", "_calendarName", "_contentHash", "_notionEditedTime"]);

/**
 * Recompute hash of a record's non-metadata fields.
 * If it matches _hash from pull, the record is unchanged.
 */
function computeHash(record) {
  const data = {};
  for (const [key, value] of Object.entries(record)) {
    if (META_KEYS.has(key)) continue;
    data[key] = value;
  }
  return crypto.createHash("md5").update(JSON.stringify(data)).digest("hex");
}

function isChanged(record) {
  if (!record._hash) return true; // No hash = always push
  return computeHash(record) !== record._hash;
}

/**
 * Read a JSON data file
 */
function readDataFile(filename) {
  // Year files come from data/<YEAR>/ — a missing one stops the push; it
  // never reads another year instead.
  if (yearData.YEAR_FILES.includes(filename)) return yearData.load(filename, { year: YEAR });
  const filepath = path.join(DATA_DIR, filename);
  if (!fs.existsSync(filepath)) {
    console.log(`  ✗ ${filename} not found (run yarn pull first)`);
    return null;
  }
  return JSON.parse(readFileSyncRetry(filepath, "utf-8"));
}

// Notion property types that are safe to push back
const PUSHABLE_TYPES = new Set([
  "title", "rich_text", "number", "select", "multi_select", "status",
  "checkbox", "url", "email", "phone_number",
]);

/**
 * Build Notion properties from a local record's flat key-value pairs.
 * Uses _propertyTypes from pull to know exactly which fields are pushable.
 * Skips relations, rollups, formulas, dates, and synthetic fields.
 */
function buildPropertiesFromRecord(record, { pushDates = false } = {}) {
  const properties = {};
  const types = record._propertyTypes || {};

  for (const [key, value] of Object.entries(record)) {
    // Skip internal/meta fields
    if (key.startsWith("_")) continue;

    // Skip synthetic " End" fields created by pull for date ranges
    if (key.endsWith(" End")) continue;

    // Skip null/undefined
    if (value === null || value === undefined) continue;

    const type = types[key];

    // Dates push only where opted in — a range carries its synthetic " End".
    if (type === "date") {
      if (pushDates && typeof value === "string" && value) {
        properties[key] = { date: { start: value, end: record[`${key} End`] || null } };
      }
      continue;
    }

    // If we have type info, only include pushable types
    if (type && !PUSHABLE_TYPES.has(type)) continue;

    // If no type info (legacy data), skip arrays (likely relations)
    if (!type && Array.isArray(value)) continue;

    // Pre-format status types so _formatProperties doesn't treat them as rich_text
    if (type === "status") {
      properties[key] = { status: { name: value } };
      continue;
    }

    // Pre-format title types — needed for DBs without static config (e.g. retros).
    // _formatProperties falls back to rich_text when the static config doesn't
    // declare the title property, which Notion rejects with "X is expected to be title."
    if (type === "title") {
      properties[key] = { title: [{ text: { content: String(value) } }] };
      continue;
    }

    // Pre-format select types — needed for DBs without static config (e.g. personalProjects).
    // _formatProperties' cross-DB fallback only finds properties declared in config;
    // undeclared select props fall through to rich_text and Notion rejects with
    // "X is expected to be select."
    if (type === "select") {
      properties[key] = { select: { name: String(value) } };
      continue;
    }

    // Pre-format url types — the life-data config keys (e.g. "tasks") don't all
    // map to a static config, so _formatProperties can't detect url props and
    // falls back to rich_text, which Notion rejects with "X is expected to be url."
    if (type === "url") {
      properties[key] = { url: value || null };
      continue;
    }

    properties[key] = value;
  }

  return properties;
}

// --- Creates ---

const createTargets = new Map();

/**
 * The database a staged create goes to: its section's table for the year of
 * the row's date (current year when undated). Events and Trips also pass the
 * year guard: the database title is read once and must name that year.
 * Read-only, so it runs in --dry-run too. Cached per section and year,
 * failures included.
 */
async function resolveCreateTarget(configKey, label, record) {
  const target = CREATE_TARGETS[configKey];
  if (!target) throw new Error(`creates not supported for ${label}`);
  const year = createYear(record, configKey);
  const cacheKey = `${configKey}:${year}`;
  if (!createTargets.has(cacheKey)) {
    createTargets.set(
      cacheKey,
      (async () => {
        const databaseId = tables.tableId(target.tableKey, year);
        if (!target.yearGuard) return { databaseId, title: `${year} ${label}` };
        const database = await db.client.databases.retrieve({ database_id: databaseId });
        const title = databaseTitle(database);
        assertCreateYear(title, label, year);
        return { databaseId, title };
      })()
    );
  }
  return createTargets.get(cacheKey);
}

/** " (2026-12-30 → 2027-01-02, 🌱 Personal)" for the dry-run line. */
function createDetail(record, configKey) {
  const target = CREATE_TARGETS[configKey];
  if (!target || !target.dateKey) return "";
  const start = record[target.dateKey];
  const end = record[`${target.dateKey} End`];
  const parts = [end ? `${start} → ${end}` : start, record.Category].filter(Boolean);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/**
 * Push an array of records to Notion
 * @param {Array} records - Records with _notionId (2026 Tasks, Events and
 *   Trips rows staged with `_create` and no id are created — see
 *   src/utils/push-creates.js; other id-less records are skipped)
 * @param {string} label - Display label for logging
 * @param {Object} spinner - CLI spinner
 * @param {string|null} configKey - Optional config key for property type detection
 * @returns {Object} { updated, skipped, created, errors }
 */
async function pushRecords(records, label, spinner, configKey = null) {
  const results = { updated: 0, skipped: 0, created: 0, errors: 0 };

  if (!records || records.length === 0) {
    console.log(`  → ${label}: no records`);
    return results;
  }

  // Sort staged creates (dedupe, required fields) before any write.
  const createPlan = planCreates(records, configKey);

  for (const record of records) {
    // Delta detection: skip records that haven't changed since pull
    if (!isChanged(record)) {
      results.skipped++;
      continue;
    }

    const notionId = record._notionId;
    const properties = buildPropertiesFromRecord(record, { pushDates: DATE_PUSH_KEYS.has(configKey) });

    // Skip if no meaningful properties to push
    if (Object.keys(properties).length === 0) {
      results.skipped++;
      continue;
    }

    if (!notionId) {
      // Creates are opt-in: only rows staged with `_create` (see
      // src/utils/push-creates.js). Anything else without an id is skipped.
      const name =
        (record._titleKey && record[record._titleKey]) ||
        Object.values(properties).find((v) => typeof v === "string") ||
        "(unnamed)";
      const refused = createPlan.skipped.find((s) => s.record === record);
      if (refused) {
        console.log(`  - Not creating: ${refused.name} (${refused.reason})`);
        results.skipped++;
        continue;
      }
      if (!createPlan.accepted.includes(record)) {
        if (dryRun) console.log(`  + Would create: ${name} (skipped — not staged with _create)`);
        results.skipped++;
        continue;
      }
      let target;
      try {
        target = await resolveCreateTarget(configKey, label, record);
      } catch (error) {
        results.errors++;
        console.log(`  ✗ Not creating ${name}: ${error.message}`);
        continue;
      }
      if (dryRun) {
        console.log(`  + Would create: ${name}${createDetail(record, configKey)} → ${target.title}`);
        results.created++;
        continue;
      }
      try {
        spinner.start(`Creating ${label}...`);
        // One attempt — writes never retry (a retried create can duplicate).
        const page = await db.createPage(target.databaseId, properties, [], configKey);
        record._notionId = page.id;
        delete record._create;
        record._hash = computeHash(record);
        results.created++;
        spinner.stop(`  + Created: ${name}`);
        await delay(config.sources.rateLimits.notion.backoffMs);
      } catch (error) {
        results.errors++;
        spinner.stop(`  ✗ Failed to create ${name}: ${error.message}`);
      }
      continue;
    }

    if (dryRun) {
      const name =
        (record._titleKey && record[record._titleKey]) ||
        Object.values(properties).find((v) => typeof v === "string" && v) ||
        notionId;
      console.log(`  ~ Would update: ${name}`);
      results.updated++;
      continue;
    }

    try {
      spinner.start(`Pushing ${label}...`);
      await db.updatePage(notionId, properties, configKey);
      results.updated++;
      await delay(config.sources.rateLimits.notion.backoffMs);
    } catch (error) {
      results.errors++;
      spinner.stop(`  ✗ Failed to update ${notionId}: ${error.message}`);
    }
  }

  spinner.stop();
  console.log(
    `  ✓ ${label}: ${results.updated} updated, ${results.created} created, ${results.skipped} skipped, ${results.errors} errors`
  );

  return results;
}

// --- Push functions ---

async function pushPlanData(spinner, { only = null } = {}) {
  const data = readDataFile("plan.json");
  if (!data) return;

  console.log(only ? `\nPushing ${only.join(" + ")}...` : "\nPushing plan data...");
  const want = (key) => !only || only.includes(key);

  let created = 0;
  const push = async (records, label, key) => {
    const results = await pushRecords(records, label, spinner, key);
    created += results.created;
  };

  if (want("weeks")) await push(data.weeks, "Weeks", "weeks");
  if (want("months")) await push(data.months, "Months", "months");
  if (want("rocks")) await push(data.rocks, "Rocks", "rocks");
  if (want("events")) await push(data.events, "Events", "events");
  if (want("trips")) await push(data.trips, "Trips", "trips");

  // Created rows now carry their Notion id — write it back so a re-run
  // updates them instead of creating them again.
  if (created > 0 && !dryRun) {
    yearData.save("plan.json", data, { year: YEAR });
  }
}

async function pushCollectedData(spinner) {
  const data = readDataFile("collected.json");
  if (!data) return;

  console.log("\nPushing collected data...");

  for (const [key, records] of Object.entries(data)) {
    if (key === "_meta") continue;
    if (!Array.isArray(records)) continue;
    await pushRecords(records, key, spinner, key);
  }
}

async function pushSummaries(spinner) {
  const data = readDataFile("summaries.json");
  if (!data) return;

  console.log("\nPushing summaries...");

  await pushRecords(data.personalWeekly, "Personal Weekly", spinner, "personalSummary");
  await pushRecords(data.workWeekly, "Work Weekly", spinner, "workSummary");
  await pushRecords(data.personalMonthlyRecap, "Personal Monthly Recap", spinner, "personalMonthlyRecap");
  await pushRecords(data.workMonthlyRecap, "Work Monthly Recap", spinner, "workMonthlyRecap");
}

async function pushCalendar(spinner) {
  const data = readDataFile("calendar.json");
  if (!data) return;

  console.log("\nPushing calendar events...");

  let personalService;
  try {
    personalService = new GoogleCalendarService("personal");
  } catch (error) {
    console.log("  ✗ Personal Google Calendar not configured");
  }

  let workService;
  try {
    workService = new GoogleCalendarService("work");
  } catch (error) {
    // Work calendar is optional
  }

  let totalUpdated = 0;
  let totalSkipped = 0;
  let totalErrors = 0;

  for (const [calId, events] of Object.entries(data)) {
    if (calId === "_meta") continue;
    if (!Array.isArray(events)) continue;

    const calConfig = CALENDARS[calId];
    if (!calConfig) continue;

    const calendarId = process.env[calConfig.envVar];
    if (!calendarId) continue;

    const isWorkCalendar = calId === "workCalendar" || calId === "workPRs";
    const service = isWorkCalendar ? workService : personalService;
    if (!service) continue;

    for (const event of events) {
      // Delta detection: skip unchanged calendar events
      if (!isChanged(event)) {
        totalSkipped++;
        continue;
      }

      if (!event._calendarId) {
        totalSkipped++;
        continue;
      }

      if (dryRun) {
        console.log(`  ~ Would update calendar event: ${event.summary}`);
        totalUpdated++;
        continue;
      }

      try {
        spinner.start(`Pushing ${calConfig.name}...`);
        const eventData = {
          summary: event.summary,
          description: event.description || "",
          location: event.location || "",
        };

        // Preserve start/end format
        if (event.start && event.start.includes("T")) {
          eventData.start = { dateTime: event.start };
          eventData.end = { dateTime: event.end };
        } else if (event.start) {
          eventData.start = { date: event.start };
          eventData.end = { date: event.end };
        }

        await service.updateEvent(calendarId, event._calendarId, eventData);
        totalUpdated++;
      } catch (error) {
        totalErrors++;
        spinner.stop(`  ✗ Failed to update event ${event.summary}: ${error.message}`);
      }
    }
  }

  spinner.stop();
  console.log(
    `  ✓ Calendar: ${totalUpdated} updated, ${totalSkipped} skipped, ${totalErrors} errors`
  );
}

async function pushNycData(spinner) {
  const data = readDataFile("nyc.json");
  if (!data) return;

  console.log("\nPushing NYC data...");

  for (const [key, records] of Object.entries(data)) {
    if (key === "_meta") continue;
    if (!Array.isArray(records)) continue;
    const configKey = NYC_CONFIG_KEYS[key] || null;
    await pushRecords(records, key, spinner, configKey);
  }
}

async function pushRetroData(spinner) {
  const data = readDataFile("retro.json");
  if (!data) return;

  console.log("\nPushing retro data...");

  for (const [key, records] of Object.entries(data)) {
    if (key === "_meta") continue;
    if (!Array.isArray(records)) continue;
    const configKey = RETRO_CONFIG_KEYS[key] || null;
    await pushRecords(records, key, spinner, configKey);
  }
}

/**
 * Check if a task's page content has changed since pull.
 * Compares current _content against stored _contentHash.
 */
function isContentChanged(record) {
  if (!record._contentHash) return !!record._content;
  const currentHash = crypto.createHash("md5").update(record._content || "").digest("hex");
  return currentHash !== record._contentHash;
}

async function pushLifeData(spinner, { tasksOnly = false } = {}) {
  const data = readDataFile("life.json");
  if (!data) return;

  console.log(tasksOnly ? "\nPushing tasks..." : "\nPushing life data...");
  let created = 0;

  for (const [key, records] of Object.entries(data)) {
    if (key === "_meta") continue;
    if (!Array.isArray(records)) continue;
    if (tasksOnly && key !== "tasks") continue;
    const configKey = LIFE_CONFIG_KEYS[key] || null;
    const results = await pushRecords(records, key, spinner, configKey);
    if (results.created > 0) created += results.created;
  }

  // Created rows now carry their Notion id — write it back so a re-run
  // updates them instead of creating them again.
  if (created > 0 && !dryRun) {
    yearData.save("life.json", data, { year: YEAR });
  }

  // Push task content changes
  if (data.tasks) {
    const contentChanges = data.tasks.filter(
      (t) => t._notionId && t._content !== undefined && isContentChanged(t)
    );

    if (contentChanges.length > 0) {
      console.log(`\n  Pushing task content (${contentChanges.length} changed)...`);
      let contentUpdated = 0;
      let contentErrors = 0;

      for (const task of contentChanges) {
        if (dryRun) {
          const name = task[task._titleKey] || task._notionId;
          console.log(`  ~ Would update content: ${name}`);
          contentUpdated++;
          continue;
        }

        try {
          spinner.start("Pushing task content...");
          const blocks = markdownToBlocks(task._content || "");
          await db.replacePageContent(task._notionId, blocks);
          contentUpdated++;
        } catch (error) {
          contentErrors++;
          spinner.stop(`  ✗ Content update failed for ${task._notionId}: ${error.message}`);
        }
      }

      spinner.stop();
      console.log(`  ✓ Task content: ${contentUpdated} updated, ${contentErrors} errors`);
    }
  }
}

/**
 * Staged creates in the year files these sections push, checked against
 * the folder year. Returns the problems (empty = fine).
 */
function createFolderProblems(sections) {
  const creates = [];
  const add = (records, configKey, section) => {
    for (const record of records || []) {
      if (!isStagedCreate(record)) continue;
      const target = CREATE_TARGETS[configKey] || {};
      creates.push({ record, configKey, section, dateKey: target.yearDateKey || target.dateKey });
    }
  };
  const planSections = sections.includes("plan") ? ["events", "trips"] : sections.filter((s) => s === "events" || s === "trips");
  if (planSections.length > 0 && yearData.exists("plan.json", YEAR)) {
    const plan = yearData.load("plan.json", { year: YEAR });
    for (const key of planSections) add(plan[key], key, `plan.json ${key}`);
  }
  if ((sections.includes("life") || sections.includes("tasks")) && yearData.exists("life.json", YEAR)) {
    const life = yearData.load("life.json", { year: YEAR });
    add(life.tasks, "tasks", "life.json tasks");
  }
  return yearData.createYearProblems(creates, YEAR, createYear);
}

// --- Main ---

async function main() {
  console.log("\n🤖 Brickomations - Push Data\n");
  console.log(`Year files: data/${YEAR}/\n`);

  if (dryRun) {
    console.log("ℹ️  Dry run mode: showing what would change, no writes (creates read the target table title)\n");
  }

  let sections;

  if (onlyArg) {
    sections = onlyArg.slice("--only=".length).split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = sections.filter((s) => !ONLY_SECTIONS.includes(s));
    if (sections.length === 0 || unknown.length > 0) {
      console.error(`❌ --only takes ${ONLY_SECTIONS.join(", ")} (got ${JSON.stringify(onlyArg)})`);
      process.exit(1);
    }
    if (!autoMode && !dryRun) {
      const { confirmed } = await inquirer.prompt([
        { type: "confirm", name: "confirmed", message: `Push ${sections.join(", ")} to Notion/Calendar?`, default: true },
      ]);
      if (!confirmed) {
        console.log("Cancelled.");
        return;
      }
    }
  } else if (autoMode) {
    // "nyc" removed for now — Museums DB not shared with the BrickBot integration (object_not_found)
    sections = ["plan", "collected", "summaries", "calendar", "retro", "life"];
  } else {
    const answer = await inquirer.prompt([
      {
        type: "checkbox",
        name: "sections",
        message: "What would you like to push?",
        choices: [
          { name: "Plan data", value: "plan", checked: true },
          { name: "Collected data", value: "collected", checked: true },
          { name: "Summaries & Recaps", value: "summaries", checked: true },
          { name: "Calendar events", value: "calendar", checked: true },
          { name: "NYC data", value: "nyc", checked: false },
          { name: "Retro data", value: "retro", checked: true },
          { name: "Life data", value: "life", checked: true },
        ],
        validate: (answer) => answer.length > 0 ? true : "Select at least one",
      },
    ]);
    sections = answer.sections;

    if (!dryRun) {
      const { confirmed } = await inquirer.prompt([
        {
          type: "confirm",
          name: "confirmed",
          message: `Push ${sections.join(", ")} to Notion/Calendar?`,
          default: true,
        },
      ]);
      if (!confirmed) {
        console.log("Cancelled.");
        return;
      }
    }
  }

  // New-rows rule: every staged create must sit in its own year's folder.
  // Checked for every section before anything is written.
  const problems = createFolderProblems(sections);
  if (problems.length > 0) {
    console.error(`\n❌ New rows in the wrong year's folder (data/${YEAR}/). Nothing pushed:`);
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }

  const spinner = createSpinner("Pushing...");

  try {
    if (sections.includes("plan")) await pushPlanData(spinner);
    else if (sections.includes("events") || sections.includes("trips")) {
      await pushPlanData(spinner, { only: sections.filter((s) => s === "events" || s === "trips") });
    }
    if (sections.includes("collected")) await pushCollectedData(spinner);
    if (sections.includes("summaries")) await pushSummaries(spinner);
    if (sections.includes("calendar")) await pushCalendar(spinner);
    if (sections.includes("nyc")) await pushNycData(spinner);
    if (sections.includes("retro")) await pushRetroData(spinner);
    if (sections.includes("life")) await pushLifeData(spinner);
    else if (sections.includes("tasks")) await pushLifeData(spinner, { tasksOnly: true });

    console.log("\n✅ Push complete.\n");
  } catch (error) {
    spinner.stop();
    console.error("\n❌ Error:", error.message);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
