#!/usr/bin/env node
/**
 * Pull CLI
 * Fetches data from Notion and Google Calendar, writes to local JSON files
 *
 * Usage: yarn pull
 *        yarn pull --auto               # every section, years from the pull-years rule
 *        yarn pull --auto --year=2026   # plan / summaries / retro / life for 2026 only
 * Output: data/<year>/{plan,life,retro,summaries}.json (one folder per year),
 *         data/{collected,calendar,nyc}.json (shared)
 */

require("dotenv").config();
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const inquirer = require("inquirer");
const config = require("../src/config");
const NotionDatabase = require("../src/databases/NotionDatabase");
const IntegrationDatabase = require("../src/databases/IntegrationDatabase");
const SummaryDatabase = require("../src/databases/SummaryDatabase");
const GoogleCalendarService = require("../src/services/GoogleCalendarService");
const { INTEGRATIONS, CALENDARS } = require("../src/config/unified-sources");
const { delay } = require("../src/utils/async");
const { createSpinner } = require("../src/utils/cli");
const { blocksToMarkdown } = require("../src/utils/notion-content");
const tables = require("../src/config/tables");

const { readFileSyncRetry, writeFileSyncRetry } = require("../src/utils/fs-retry");
const DATA_DIR = require("../src/utils/year-data").dataDir();
const LOCAL_DIR = path.join(__dirname, "..", "local");
const { findUnknownArgs } = require("../src/utils/cli-flags");
const yearData = require("../src/utils/year-data");

const ALLOWED_FLAGS = ["--auto", "--year"];
const unknownArgs = findUnknownArgs(process.argv.slice(2), ALLOWED_FLAGS);
if (unknownArgs.length > 0) {
  console.error(
    `❌ yarn pull doesn't take ${unknownArgs.join(" ")} — it accepts only ${ALLOWED_FLAGS.join(", ")}. Nothing was pulled.`
  );
  process.exit(1);
}
const autoMode = process.argv.includes("--auto");

// Tables come from the tables file (src/config/tables.js). The NYC tables
// are shared across years. Plan, retro, life and summaries are pulled one
// year at a time, each into its own folder (data/<year>/, src/utils/year-data.js):
// --year=YYYY pulls that year; otherwise the pull-years rule picks them (the
// sync window's years, plus last year through Week 4 of the new year). The
// collected (integration) data reads every year.
const NYC_DATABASES = {
  museums: { sharedKey: "nycMuseums", label: "Museums" },
  restaurants: { sharedKey: "nycRestaurants", label: "Restaurants" },
  tattoos: { sharedKey: "nycTattoos", label: "Tattoos" },
  venues: { sharedKey: "nycVenues", label: "Venues" },
};

const RETRO_DATABASES = {
  personalWeekly: { tableKey: "personalRetro", label: "Personal Week Retros" },
  workWeekly: { tableKey: "workRetro", label: "Work Week Retros" },
};

const LIFE_DATABASES = {
  goals: { tableKey: "goals", label: "Goals" },
  highLevelGoals: { tableKey: "highLevelGoals", label: "High Level Goals" },
  goalThemes: { tableKey: "goalThemes", label: "Goal Themes" },
  relationships: { tableKey: "relationships", label: "Relationships" },
  tasks: { tableKey: "tasks", label: "Tasks" },
  habits: { tableKey: "personalHabits", label: "Habits" },
  habitsPlan: { tableKey: "personalWeeksPlan", label: "Personal Weeks Plan" },
  workWeeksPlan: { tableKey: "workWeeksPlan", label: "Work Weeks Plan" },
  personalMonthlyPlans: { tableKey: "personalMonthlyPlan", label: "Personal Monthly Plans" },
  workMonthlyPlans: { tableKey: "workMonthlyPlan", label: "Work Monthly Plans" },
  personalProjects: { tableKey: "projects", label: "Personal Projects" },
  projectUpdates: { tableKey: "projectUpdates", label: "Project Updates" },
};

/** The current year's table for a key (throws when not listed; rocks → null). */
const yearTable = (key, year) => tables.tableId(key, year);

// Ensure directories exist
function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

// --- Hashing ---

const META_KEYS = new Set(["_notionId", "_lastPulled", "_hash", "_titleKey", "_propertyTypes", "_calendarId", "_calendarName", "_contentHash", "_notionEditedTime"]);

/**
 * Compute a hash of a record's non-metadata fields.
 * Used by yarn push to detect which records were actually edited.
 */
function computeHash(record) {
  const data = {};
  for (const [key, value] of Object.entries(record)) {
    if (META_KEYS.has(key)) continue;
    data[key] = value;
  }
  return crypto.createHash("md5").update(JSON.stringify(data)).digest("hex");
}

/**
 * Add _hash to a record (mutates in place, returns record)
 */
function stampHash(record) {
  record._hash = computeHash(record);
  return record;
}

// --- Notion property extraction helpers ---

const db = new NotionDatabase();

/**
 * Extract all properties from a Notion page into a flat object
 * Uses human-readable property names as keys
 */
function extractAllProperties(page) {
  const result = {
    _notionId: page.id,
    _lastPulled: new Date().toISOString(),
    _notionEditedTime: page.last_edited_time || null,
  };

  const propertyTypes = {};

  for (const [propName, prop] of Object.entries(page.properties)) {
    result[propName] = db.extractProperty(page, propName);
    propertyTypes[propName] = prop.type;

    // Tag the title field so push knows to skip it
    if (prop.type === "title") {
      result._titleKey = propName;
    }

    // For date properties, also extract the end date if it's a range
    if (prop.type === "date" && prop.date?.end) {
      const dateRange = db.extractDateRange(page, propName);
      if (dateRange) {
        result[propName] = dateRange.start;
        result[`${propName} End`] = dateRange.end;
      }
    }

    // For relation properties, extract the IDs
    if (prop.type === "relation") {
      result[propName] = prop.relation.map((r) => r.id);
    }
  }

  result._propertyTypes = propertyTypes;

  return stampHash(result);
}

// --- Pull functions ---

async function pullPlanData(spinner, year) {
  const now = new Date().toISOString();
  const plan = {
    _meta: { pulledAt: now, year },
    weeks: [],
    months: [],
    rocks: [],
    events: [],
    trips: [],
  };

  // Pull Weeks
  const weeksDbId = yearTable("weeks", year);
  {
    spinner.start("Pulling weeks...");
    const pages = await db.queryDatabaseAll(weeksDbId);
    plan.weeks = pages.map((page) => {
      const data = extractAllProperties(page);
      return data;
    });
    spinner.stop(`  ✓ ${plan.weeks.length} weeks`);
    await delay(config.sources.rateLimits.notion.backoffMs);
  }

  // Pull Months
  const monthsDbId = yearTable("months", year);
  {
    spinner.start("Pulling months...");
    const pages = await db.queryDatabaseAll(monthsDbId);
    plan.months = pages.map(extractAllProperties);
    spinner.stop(`  ✓ ${plan.months.length} months`);
    await delay(config.sources.rateLimits.notion.backoffMs);
  }

  // Pull Rocks
  // Optional: 2027 has no Big Rocks table. Said out loud, not skipped silently.
  const rocksDbId = yearTable("rocks", year);
  if (!rocksDbId) {
    console.log(`  ⊘ rocks: the ${year} tables list no Big Rocks table`);
  } else {
    spinner.start("Pulling rocks...");
    const pages = await db.queryDatabaseAll(rocksDbId);
    plan.rocks = pages.map(extractAllProperties);
    spinner.stop(`  ✓ ${plan.rocks.length} rocks`);
    await delay(config.sources.rateLimits.notion.backoffMs);
  }

  // Pull Events
  const eventsDbId = yearTable("events", year);
  {
    spinner.start("Pulling events...");
    const pages = await db.queryDatabaseAll(eventsDbId);
    plan.events = pages.map(extractAllProperties);
    spinner.stop(`  ✓ ${plan.events.length} events`);
    await delay(config.sources.rateLimits.notion.backoffMs);
  }

  // Pull Trips
  const tripsDbId = yearTable("trips", year);
  {
    spinner.start("Pulling trips...");
    const pages = await db.queryDatabaseAll(tripsDbId);
    plan.trips = pages.map(extractAllProperties);
    spinner.stop(`  ✓ ${plan.trips.length} trips`);
    await delay(config.sources.rateLimits.notion.backoffMs);
  }

  yearData.save("plan.json", plan, { year });
  console.log(`✅ data/${year}/plan.json written`);

  return plan;
}

async function pullNycData(spinner) {
  const now = new Date().toISOString();
  const nyc = { _meta: { pulledAt: now } };

  for (const [key, dbConfig] of Object.entries(NYC_DATABASES)) {
    try {
      const dbId = tables.sharedTableId(dbConfig.sharedKey);
      spinner.start(`Pulling ${dbConfig.label}...`);
      const pages = await db.queryDatabaseAll(dbId);
      nyc[key] = pages.map(extractAllProperties);
      spinner.stop(`  ✓ ${nyc[key].length} ${dbConfig.label}`);
      await delay(config.sources.rateLimits.notion.backoffMs);
    } catch (error) {
      spinner.stop(`  ✗ ${dbConfig.label}: ${error.message}`);
      nyc[key] = [];
    }
  }

  ensureDir(DATA_DIR);
  writeFileSyncRetry(
    path.join(DATA_DIR, "nyc.json"),
    JSON.stringify(nyc, null, 2)
  );
  console.log("✅ data/nyc.json written");

  return nyc;
}

async function pullRetroData(spinner, year) {
  const now = new Date().toISOString();
  const retro = { _meta: { pulledAt: now, year } };

  for (const [key, dbConfig] of Object.entries(RETRO_DATABASES)) {
    try {
      const dbId = yearTable(dbConfig.tableKey, year);
      spinner.start(`Pulling ${dbConfig.label}...`);
      const pages = await db.queryDatabaseAll(dbId);
      retro[key] = pages.map(extractAllProperties);
      spinner.stop(`  ✓ ${retro[key].length} ${dbConfig.label}`);
      await delay(config.sources.rateLimits.notion.backoffMs);
    } catch (error) {
      spinner.stop(`  ✗ ${dbConfig.label}: ${error.message}`);
      retro[key] = [];
    }
  }

  yearData.save("retro.json", retro, { year });
  console.log(`✅ data/${year}/retro.json written`);

  return retro;
}

async function pullLifeData(spinner, year) {
  const now = new Date().toISOString();
  const life = { _meta: { pulledAt: now, year } };

  // Load existing life.json up front so a failed sub-query can preserve prior
  // data rather than wiping it — mirrors pullCollectedData / pullCalendar. This
  // matters most for tasks: an empty tasks array poisons the task-content delta
  // cache below, forcing a full body re-fetch of every task on the next run,
  // which blows the pull step's wall-clock timeout. A transient Notion query
  // failure must not clobber good data. Also reused as the delta baseline.
  // The baseline is this year's own file (data/<year>/life.json), never another year's.
  let existingLife = null;
  try {
    if (yearData.exists("life.json", year)) {
      existingLife = yearData.load("life.json", { year });
    }
  } catch {
    existingLife = null;
  }

  for (const [key, dbConfig] of Object.entries(LIFE_DATABASES)) {
    // A table missing from the tables file throws inside the try: the error
    // path below keeps the existing bucket and says so (never a silent skip).
    try {
      const dbId = yearTable(dbConfig.tableKey, year);
      spinner.start(`Pulling ${dbConfig.label}...`);
      const pages = await db.queryDatabaseAll(dbId);
      life[key] = pages.map(extractAllProperties);
      spinner.stop(`  ✓ ${life[key].length} ${dbConfig.label}`);
      await delay(config.sources.rateLimits.notion.backoffMs);
    } catch (error) {
      // On error preserve the existing bucket rather than wiping it — a
      // transient API failure shouldn't drop historical data (and must not
      // reset the task-content cache to empty).
      const preserved = Array.isArray(existingLife?.[key]) ? existingLife[key] : [];
      life[key] = preserved;
      spinner.stop(`  ✗ ${dbConfig.label}: ${error.message} (kept ${preserved.length} existing)`);
    }
  }

  // Fetch page content for tasks (delta: only re-fetch changed tasks)
  if (life.tasks && life.tasks.length > 0) {
    // Build lookup from the existing life.json snapshot for delta detection
    const previousTasks = {};
    if (Array.isArray(existingLife?.tasks)) {
      for (const t of existingLife.tasks) {
        if (t._notionId) previousTasks[t._notionId] = t;
      }
    }

    spinner.start("Pulling task content...");
    let fetched = 0;
    let skipped = 0;
    let withContent = 0;
    for (const task of life.tasks) {
      const prev = previousTasks[task._notionId];

      // Delta: skip content fetch if task hasn't been edited since last pull
      if (prev && prev._notionEditedTime && task._notionEditedTime === prev._notionEditedTime) {
        task._content = prev._content || "";
        task._contentHash = prev._contentHash || crypto.createHash("md5").update("").digest("hex");
        task._hash = computeHash(task);
        skipped++;
        if (task._content) withContent++;
        continue;
      }

      try {
        const blocks = await db.getPageBlocks(task._notionId);
        const markdown = blocksToMarkdown(blocks);
        task._content = markdown || "";
        task._contentHash = crypto.createHash("md5").update(task._content).digest("hex");
        task._hash = computeHash(task);
        fetched++;
        if (markdown) withContent++;
        await delay(config.sources.rateLimits.notion.backoffMs);
      } catch (error) {
        if (prev) {
          task._content = prev._content || "";
          task._contentHash = prev._contentHash || crypto.createHash("md5").update("").digest("hex");
        } else {
          task._content = "";
          task._contentHash = crypto.createHash("md5").update("").digest("hex");
        }
        task._hash = computeHash(task);
        if (process.env.DEBUG) {
          console.error(`  ⚠ Failed to fetch content for ${task._notionId}: ${error.message}`);
        }
      }
    }
    spinner.stop(`  ✓ Task content: ${fetched} fetched, ${skipped} unchanged, ${withContent} with content`);
  }

  // Fetch page bodies for personal projects (same delta rule as tasks) so
  // vault-sync can mirror the whole brief — properties + body — to
  // brickography without a Notion call of its own. Work rows are skipped:
  // their bodies belong to the Linear → Notion sync.
  await attachBodies(spinner, life, existingLife, "personalProjects", "Personal project bodies", (p) =>
    (p.Category || "") === "🌱 Personal"
  );

  // Project-update bodies are the post itself — the point of the row.
  await attachBodies(spinner, life, existingLife, "projectUpdates", "Project update bodies");

  yearData.save("life.json", life, { year });
  console.log(`✅ data/${year}/life.json written`);

  return life;
}

/**
 * Resolve an IntegrationDatabase instance's date property to the actual Notion
 * property name used in extractAllProperties output. Mirrors the resolution
 * logic in IntegrationDatabase.getAllInDateRange so the same key works on both
 * sides.
 */
/**
 * Attach `_content` (page body as markdown) to the life.json records in
 * `life[key]`, re-fetching only rows edited since the last pull (same
 * delta rule as tasks). A failed fetch keeps the previous body. `include`
 * limits which rows get a body; the rest are left as they are.
 */
async function attachBodies(spinner, life, existingLife, key, label, include = () => true) {
  const records = life[key];
  if (!Array.isArray(records) || records.length === 0) return;

  const previous = {};
  if (Array.isArray(existingLife?.[key])) {
    for (const r of existingLife[key]) {
      if (r._notionId) previous[r._notionId] = r;
    }
  }
  const emptyHash = crypto.createHash("md5").update("").digest("hex");

  spinner.start(`Pulling ${label}...`);
  let fetched = 0;
  let skipped = 0;
  for (const record of records) {
    if (!include(record)) continue;
    const prev = previous[record._notionId];

    if (
      prev &&
      prev._notionEditedTime &&
      record._notionEditedTime === prev._notionEditedTime &&
      typeof prev._content === "string"
    ) {
      record._content = prev._content;
      record._contentHash = prev._contentHash || emptyHash;
      record._hash = computeHash(record);
      skipped++;
      continue;
    }

    try {
      const blocks = await db.getPageBlocks(record._notionId);
      record._content = blocksToMarkdown(blocks) || "";
      record._contentHash = crypto.createHash("md5").update(record._content).digest("hex");
      record._hash = computeHash(record);
      fetched++;
      await delay(config.sources.rateLimits.notion.backoffMs);
    } catch (error) {
      record._content = prev?._content || "";
      record._contentHash = prev?._contentHash || emptyHash;
      record._hash = computeHash(record);
      if (process.env.DEBUG) {
        console.error(`  ⚠ Failed to fetch body for ${key} ${record._notionId}: ${error.message}`);
      }
    }
  }
  spinner.stop(`  ✓ ${label}: ${fetched} fetched, ${skipped} unchanged`);
}

function resolveDatePropertyName(integrationDb) {
  const key = integrationDb.databaseConfig?.dateProperty;
  if (!key) return null;
  if (integrationDb.props?.[key]) {
    return config.notion.getPropertyName(integrationDb.props[key]);
  }
  return key;
}

/**
 * Merge a freshly-pulled integration bucket against the existing bucket. Same
 * five rules as mergeCalendarBucket, keyed by _notionId. Window membership is
 * the record's date in the integration-specific date property, compared as a
 * YYYY-MM-DD prefix.
 */
function mergeCollectedBucket(existingRecords, pulledRecords, datePropertyName, windowStartDay, windowEndDay) {
  const existingById = new Map();
  for (const r of existingRecords) {
    if (r._notionId) existingById.set(r._notionId, r);
  }
  const pulledIds = new Set(pulledRecords.map((r) => r._notionId));

  const result = [];

  for (const newRec of pulledRecords) {
    const prev = existingById.get(newRec._notionId);
    if (prev && prev._hash === newRec._hash) {
      result.push(prev);
    } else {
      result.push(newRec);
    }
  }

  for (const rec of existingRecords) {
    if (pulledIds.has(rec._notionId)) continue;
    const raw = datePropertyName ? rec[datePropertyName] : null;
    const day = typeof raw === "string" ? raw.slice(0, 10) : null;
    if (day && day >= windowStartDay && day <= windowEndDay) continue;
    result.push(rec);
  }

  if (datePropertyName) {
    result.sort((a, b) => {
      const av = typeof a[datePropertyName] === "string" ? a[datePropertyName] : "";
      const bv = typeof b[datePropertyName] === "string" ? b[datePropertyName] : "";
      return av.localeCompare(bv);
    });
  }

  return result;
}

async function pullCollectedData(spinner, startDate, endDate) {
  const now = new Date().toISOString();
  const windowStartDay = toLocalDay(startDate);
  const windowEndDay = toLocalDay(endDate);

  // Load existing collected.json so we can merge — historical records outside
  // this pull's window must survive the rolling auto-sync.
  const collectedPath = path.join(DATA_DIR, "collected.json");
  let existing = null;
  try {
    if (fs.existsSync(collectedPath)) {
      existing = JSON.parse(readFileSyncRetry(collectedPath, "utf-8"));
    }
  } catch {
    existing = null;
  }

  const prevStart = existing?._meta?.startDate;
  const prevEnd = existing?._meta?.endDate;
  const collected = {
    _meta: {
      pulledAt: now,
      startDate: prevStart && prevStart < windowStartDay ? prevStart : windowStartDay,
      endDate: prevEnd && prevEnd > windowEndDay ? prevEnd : windowEndDay,
    },
  };

  // Pull from each integration that has collect: true or a databaseConfig
  const integrationIds = Object.keys(INTEGRATIONS).filter((id) => {
    const integration = INTEGRATIONS[id];
    // sharesDatabaseWith: the owner integration already pulls this DB —
    // pulling it again would duplicate every row (WoW shares Steam's DB).
    return (
      integration.databaseConfig &&
      !integration.sharesDatabaseWith
    );
  });

  for (const id of integrationIds) {
    const existingBucket = Array.isArray(existing?.[id]) ? existing[id] : [];
    try {
      spinner.start(`Pulling ${INTEGRATIONS[id].name}...`);
      const integrationDb = new IntegrationDatabase(id);
      const pages = await integrationDb.getAllInDateRange(startDate, endDate);
      const pulled = pages.map(extractAllProperties);
      const datePropertyName = resolveDatePropertyName(integrationDb);
      collected[id] = mergeCollectedBucket(existingBucket, pulled, datePropertyName, windowStartDay, windowEndDay);
      spinner.stop(`  ✓ ${pulled.length} pulled / ${collected[id].length} total ${INTEGRATIONS[id].name}`);
      await delay(config.sources.rateLimits.notion.backoffMs);
    } catch (error) {
      // On error preserve the existing bucket rather than wiping it — a
      // transient API failure shouldn't drop historical data.
      spinner.stop(`  ✗ ${INTEGRATIONS[id].name}: ${error.message} (kept ${existingBucket.length} existing)`);
      collected[id] = existingBucket;
    }
  }

  ensureDir(DATA_DIR);
  writeFileSyncRetry(
    path.join(DATA_DIR, "collected.json"),
    JSON.stringify(collected, null, 2)
  );
  console.log("✅ data/collected.json written");

  return collected;
}

async function pullSummaries(spinner, year) {
  const now = new Date().toISOString();
  const summaries = {
    _meta: { pulledAt: now, year },
    personalWeekly: [],
    workWeekly: [],
    personalMonthlyRecap: [],
    workMonthlyRecap: [],
  };

  // Personal weekly summaries
  const personalSummaryDbId = yearTable("personalSummary", year);
  {
    spinner.start("Pulling personal weekly summaries...");
    const pages = await db.queryDatabaseAll(personalSummaryDbId);
    summaries.personalWeekly = pages.map(extractAllProperties);
    spinner.stop(
      `  ✓ ${summaries.personalWeekly.length} personal weekly summaries`
    );
    await delay(config.sources.rateLimits.notion.backoffMs);
  }

  // Work weekly summaries
  const workSummaryDbId = yearTable("workSummary", year);
  {
    spinner.start("Pulling work weekly summaries...");
    const pages = await db.queryDatabaseAll(workSummaryDbId);
    summaries.workWeekly = pages.map(extractAllProperties);
    spinner.stop(`  ✓ ${summaries.workWeekly.length} work weekly summaries`);
    await delay(config.sources.rateLimits.notion.backoffMs);
  }

  // Personal monthly recaps
  const personalRecapDbId = yearTable("personalMonthlyRecap", year);
  {
    spinner.start("Pulling personal monthly recaps...");
    const pages = await db.queryDatabaseAll(personalRecapDbId);
    summaries.personalMonthlyRecap = pages.map(extractAllProperties);
    spinner.stop(
      `  ✓ ${summaries.personalMonthlyRecap.length} personal monthly recaps`
    );
    await delay(config.sources.rateLimits.notion.backoffMs);
  }

  // Work monthly recaps
  const workRecapDbId = yearTable("workMonthlyRecap", year);
  {
    spinner.start("Pulling work monthly recaps...");
    const pages = await db.queryDatabaseAll(workRecapDbId);
    summaries.workMonthlyRecap = pages.map(extractAllProperties);
    spinner.stop(
      `  ✓ ${summaries.workMonthlyRecap.length} work monthly recaps`
    );
    await delay(config.sources.rateLimits.notion.backoffMs);
  }

  yearData.save("summaries.json", summaries, { year });
  console.log(`✅ data/${year}/summaries.json written`);

  return summaries;
}

/**
 * Format a Date as a `YYYY-MM-DD` day string in LOCAL time.
 *
 * Using toISOString() here would shift by the UTC offset and can name the wrong
 * calendar day (e.g. an ET end-of-day rolls into the next UTC date). The merge
 * window boundary is compared as a day string, so it must match the LOCAL day
 * the fetch actually reached — otherwise an edge day the fetch didn't cover gets
 * treated as in-window and wiped. See mergeCalendarBucket + pullCalendar.
 */
function toLocalDay(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Merge a freshly-pulled calendar bucket against the existing bucket.
 *
 * Per-event rules (keyed by Google event id = _calendarId):
 *   - In pulled + not in existing            → insert (new event)
 *   - In pulled + existing._hash matches     → keep existing (no-op, preserves _lastPulled)
 *   - In pulled + existing._hash differs     → replace with pulled (Google-side edit)
 *   - In existing + not in pulled, start IN  window → drop (deleted/cancelled in Google)
 *   - In existing + not in pulled, start OUT window → keep (we have no info on it this run)
 *
 * The window is the pull's date range. Deletion is only inferred inside the window —
 * outside the window, absence is the expected case and doesn't imply deletion.
 *
 * Compares window membership as `YYYY-MM-DD` strings to dodge TZ ambiguity in
 * all-day events (whose `start` is a bare date string).
 */
function mergeCalendarBucket(existingEvents, pulledEvents, windowStartDay, windowEndDay) {
  const existingById = new Map();
  for (const evt of existingEvents) {
    if (evt._calendarId) existingById.set(evt._calendarId, evt);
  }
  const pulledIds = new Set(pulledEvents.map((e) => e._calendarId));

  const result = [];

  for (const newEvt of pulledEvents) {
    const prev = existingById.get(newEvt._calendarId);
    if (prev && prev._hash === newEvt._hash) {
      result.push(prev);
    } else {
      result.push(newEvt);
    }
  }

  for (const evt of existingEvents) {
    if (pulledIds.has(evt._calendarId)) continue;
    const day = (evt.start || "").slice(0, 10);
    if (day && day >= windowStartDay && day <= windowEndDay) continue;
    result.push(evt);
  }

  result.sort((a, b) => (a.start || "").localeCompare(b.start || ""));
  return result;
}

async function pullCalendar(spinner, startDate, endDate) {
  const now = new Date().toISOString();
  const windowStartDay = toLocalDay(startDate);
  const windowEndDay = toLocalDay(endDate);

  // Load existing calendar.json so we can merge — historical events outside this
  // pull's window must survive the rolling auto-sync.
  const calendarPath = path.join(DATA_DIR, "calendar.json");
  let existing = null;
  try {
    if (fs.existsSync(calendarPath)) {
      existing = JSON.parse(readFileSyncRetry(calendarPath, "utf-8"));
    }
  } catch {
    existing = null;
  }

  const prevStart = existing?._meta?.startDate;
  const prevEnd = existing?._meta?.endDate;
  const calendar = {
    _meta: {
      pulledAt: now,
      startDate: prevStart && prevStart < windowStartDay ? prevStart : windowStartDay,
      endDate: prevEnd && prevEnd > windowEndDay ? prevEnd : windowEndDay,
    },
  };

  // Try personal calendar service
  let personalService;
  try {
    personalService = new GoogleCalendarService("personal");
  } catch (error) {
    console.log("  ✗ Personal Google Calendar not configured");
  }

  // Try work calendar service
  let workService;
  try {
    workService = new GoogleCalendarService("work");
  } catch (error) {
    // Work calendar is optional
  }

  // Pull from each calendar in CALENDARS registry
  // Skip non-calendar entries (tasks, workTasks are Notion databases, not Google Calendars)
  const SKIP_CALENDAR_IDS = new Set(["tasks", "workTasks"]);
  let authErrors = 0;

  for (const [calId, calConfig] of Object.entries(CALENDARS)) {
    if (SKIP_CALENDAR_IDS.has(calId)) continue;
    const calendarId = process.env[calConfig.envVar];
    if (!calendarId) continue;

    // Determine which service to use (work calendars use work service)
    const isWorkCalendar = calId === "workCalendar" || calId === "workPRs";
    const service = isWorkCalendar ? workService : personalService;
    if (!service) continue;

    const existingBucket = Array.isArray(existing?.[calId]) ? existing[calId] : [];

    try {
      spinner.start(`Pulling ${calConfig.name}...`);
      const events = await service.listEvents(calendarId, startDate, endDate);
      const pulled = events.map((event) => stampHash({
        _calendarId: event.id,
        _calendarName: calConfig.name,
        _lastPulled: now,
        summary: event.summary || "",
        description: event.description || "",
        start: event.start?.dateTime || event.start?.date || "",
        end: event.end?.dateTime || event.end?.date || "",
        location: event.location || "",
        status: event.status || "",
        attendees: (event.attendees || []).map((a) => ({
          email: a.email || "",
          name: a.displayName || "",
          response: a.responseStatus || "",
          self: !!a.self,
        })),
      }));
      calendar[calId] = mergeCalendarBucket(existingBucket, pulled, windowStartDay, windowEndDay);
      spinner.stop(`  ✓ ${pulled.length} pulled / ${calendar[calId].length} total ${calConfig.name}`);
    } catch (error) {
      // On error preserve the existing bucket rather than wiping it — a transient
      // API failure shouldn't drop historical data.
      spinner.stop(`  ✗ ${calConfig.name}: ${error.message} (kept ${existingBucket.length} existing)`);
      calendar[calId] = existingBucket;
      if (error.message.includes("invalid_grant")) {
        authErrors++;
      }
    }
  }

  ensureDir(DATA_DIR);
  writeFileSyncRetry(
    path.join(DATA_DIR, "calendar.json"),
    JSON.stringify(calendar, null, 2)
  );
  console.log("✅ data/calendar.json written");

  if (authErrors > 0) {
    console.log(`  ⚠️  ${authErrors} calendar(s) failed with invalid_grant — run: yarn tokens:setup`);
  }

  return { authErrors };
}

// --- HTML generation ---

function generateDataViewerHtml(title, dataFile) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; margin: 2rem; background: #fafaf9; color: #1c1917; }
    h1 { margin-bottom: 1rem; }
    .meta { color: #a8a29e; margin-bottom: 1rem; font-size: 0.9rem; }
    .section { margin-bottom: 2rem; }
    .section h2 { border-bottom: 1px solid #e7e5e4; padding-bottom: 0.5rem; margin-bottom: 1rem; }
    table { border-collapse: collapse; width: 100%; margin-bottom: 1rem; font-size: 0.85rem; }
    th, td { border: 1px solid #e7e5e4; padding: 6px 10px; text-align: left; max-width: 300px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    th { background: #f5f5f4; font-weight: 600; position: sticky; top: 0; }
    tr:nth-child(even) { background: #fafaf9; }
    tr:hover { background: #f0f0ef; }
    .count { color: #78716c; font-size: 0.85rem; }
    .error { color: #dc2626; }
    #search { padding: 8px 12px; width: 300px; border: 1px solid #e7e5e4; border-radius: 6px; margin-bottom: 1rem; font-size: 0.9rem; }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <div class="meta" id="meta"></div>
  <input type="text" id="search" placeholder="Search..." oninput="filterData()" />
  <div id="content">Loading...</div>

  <script>
    let rawData = null;

    async function loadData() {
      try {
        const resp = await fetch('${dataFile}');
        rawData = await resp.json();
        if (rawData._meta) {
          document.getElementById('meta').textContent = 'Pulled: ' + new Date(rawData._meta.pulledAt).toLocaleString();
        }
        renderData(rawData);
      } catch (e) {
        document.getElementById('content').innerHTML = '<p class="error">Failed to load data: ' + e.message + '</p>';
      }
    }

    function renderData(data) {
      const container = document.getElementById('content');
      container.innerHTML = '';

      for (const [key, value] of Object.entries(data)) {
        if (key === '_meta') continue;
        const section = document.createElement('div');
        section.className = 'section';

        const items = Array.isArray(value) ? value : [];
        section.innerHTML = '<h2>' + key + ' <span class="count">(' + items.length + ')</span></h2>';

        if (items.length === 0) {
          section.innerHTML += '<p>No data</p>';
        } else {
          const allKeys = new Set();
          items.forEach(item => Object.keys(item).forEach(k => { if (!k.startsWith('_')) allKeys.add(k); }));
          const keys = Array.from(allKeys);

          let html = '<table><thead><tr>';
          keys.forEach(k => html += '<th>' + k + '</th>');
          html += '</tr></thead><tbody>';
          items.forEach(item => {
            html += '<tr>';
            keys.forEach(k => {
              let val = item[k];
              if (val === null || val === undefined) val = '';
              if (Array.isArray(val)) val = val.join(', ');
              if (typeof val === 'object') val = JSON.stringify(val);
              html += '<td title="' + String(val).replace(/"/g, '&quot;') + '">' + String(val) + '</td>';
            });
            html += '</tr>';
          });
          html += '</tbody></table>';
          section.innerHTML += html;
        }

        container.appendChild(section);
      }
    }

    function filterData() {
      const query = document.getElementById('search').value.toLowerCase();
      if (!rawData || !query) { renderData(rawData); return; }

      const filtered = {};
      for (const [key, value] of Object.entries(rawData)) {
        if (key === '_meta') continue;
        if (!Array.isArray(value)) continue;
        filtered[key] = value.filter(item =>
          Object.values(item).some(v => String(v).toLowerCase().includes(query))
        );
      }
      renderData(filtered);
    }

    loadData();
  </script>
</body>
</html>`;
}

function generateNycViewerHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>NYC Guide</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; margin: 2rem; background: #fafaf9; color: #1c1917; }
    h1 { margin-bottom: 0.5rem; }
    .controls { display: flex; gap: 1rem; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; }
    .meta { color: #a8a29e; font-size: 0.9rem; }
    select, #search { padding: 8px 12px; border: 1px solid #e7e5e4; border-radius: 6px; font-size: 0.9rem; }
    select { min-width: 180px; }
    #search { width: 250px; }
    .filter-pills { display: flex; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 1rem; }
    .pill { padding: 4px 12px; border: 1px solid #d6d3d1; border-radius: 999px; font-size: 0.8rem; cursor: pointer; background: white; transition: all 0.15s; }
    .pill:hover { background: #f5f5f4; }
    .pill.active { background: #1c1917; color: white; border-color: #1c1917; }
    table { border-collapse: collapse; width: 100%; font-size: 0.85rem; }
    th, td { border: 1px solid #e7e5e4; padding: 6px 10px; text-align: left; max-width: 300px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    th { background: #f5f5f4; font-weight: 600; position: sticky; top: 0; cursor: pointer; }
    th:hover { background: #e7e5e4; }
    tr:nth-child(even) { background: #fafaf9; }
    tr:hover { background: #f0f0ef; }
    .count { color: #78716c; font-size: 0.85rem; }
    .error { color: #dc2626; }
    a { color: #2563eb; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .status-done { color: #16a34a; font-weight: 500; }
    .status-want { color: #d97706; font-weight: 500; }
    .empty { color: #a8a29e; font-style: italic; }
  </style>
</head>
<body>
  <h1>NYC Guide</h1>
  <div class="meta" id="meta"></div>
  <div class="controls">
    <select id="section" onchange="switchSection()">
      <option value="restaurants">Restaurants</option>
      <option value="venues">Venues</option>
      <option value="museums">Museums</option>
      <option value="tattoos">Tattoos</option>
    </select>
    <input type="text" id="search" placeholder="Search..." oninput="renderTable()" />
  </div>
  <div class="filter-pills" id="pills"></div>
  <div id="content">Loading...</div>

  <script>
    let rawData = null;
    let currentSection = 'restaurants';
    let activeFilter = null;
    let sortCol = null;
    let sortAsc = true;

    const LINK_COLS = new Set(['GoogleMapsLink', 'Reservations', 'Website', 'Source']);
    const HIDE_COLS = new Set(['_notionId', '_lastPulled', '_hash']);

    async function loadData() {
      try {
        const resp = await fetch('../../data/nyc.json');
        rawData = await resp.json();
        if (rawData._meta) {
          document.getElementById('meta').textContent = 'Pulled: ' + new Date(rawData._meta.pulledAt).toLocaleString();
        }
        switchSection();
      } catch (e) {
        document.getElementById('content').innerHTML = '<p class="error">Failed to load data. Run: yarn pull (select NYC)</p>';
      }
    }

    function switchSection() {
      currentSection = document.getElementById('section').value;
      activeFilter = null;
      sortCol = null;
      sortAsc = true;
      buildPills();
      renderTable();
    }

    function buildPills() {
      const pills = document.getElementById('pills');
      pills.innerHTML = '';
      const items = rawData[currentSection] || [];
      if (items.length === 0) return;

      // Find a good pill field (Category, Neighborhood, or Borough)
      const pillField = ['Category', 'Neighborhood', 'Borough', 'Cuisine', 'Price'].find(f =>
        items.some(i => i[f] && i[f] !== '')
      );
      if (!pillField) return;

      const values = [...new Set(items.map(i => i[pillField]).filter(Boolean))].sort();
      const allPill = document.createElement('span');
      allPill.className = 'pill active';
      allPill.textContent = 'All (' + items.length + ')';
      allPill.onclick = () => { activeFilter = null; buildPills(); renderTable(); };
      pills.appendChild(allPill);

      for (const val of values) {
        const count = items.filter(i => i[pillField] === val).length;
        const pill = document.createElement('span');
        pill.className = 'pill' + (activeFilter === val ? ' active' : '');
        pill.textContent = val + ' (' + count + ')';
        pill.onclick = () => { activeFilter = (activeFilter === val ? null : val); buildPills(); renderTable(); };
        pills.appendChild(pill);
        if (activeFilter === val) allPill.classList.remove('active');
      }
    }

    function renderTable() {
      const container = document.getElementById('content');
      let items = rawData[currentSection] || [];
      if (items.length === 0) { container.innerHTML = '<p class="empty">No data</p>'; return; }

      // Determine pill filter field
      const pillField = ['Category', 'Neighborhood', 'Borough', 'Cuisine', 'Price'].find(f =>
        items.some(i => i[f] && i[f] !== '')
      );

      // Apply filters
      if (activeFilter && pillField) {
        items = items.filter(i => i[pillField] === activeFilter);
      }
      const query = document.getElementById('search').value.toLowerCase();
      if (query) {
        items = items.filter(item =>
          Object.entries(item).some(([k, v]) => !HIDE_COLS.has(k) && String(v).toLowerCase().includes(query))
        );
      }

      // Sort
      if (sortCol !== null) {
        items = [...items].sort((a, b) => {
          const va = String(a[sortCol] || '');
          const vb = String(b[sortCol] || '');
          return sortAsc ? va.localeCompare(vb) : vb.localeCompare(va);
        });
      }

      // Build columns (skip hidden/meta)
      const allKeys = [];
      const seen = new Set();
      (rawData[currentSection] || []).forEach(item => {
        Object.keys(item).forEach(k => { if (!HIDE_COLS.has(k) && !k.startsWith('_') && !seen.has(k)) { seen.add(k); allKeys.push(k); } });
      });

      let html = '<table><thead><tr>';
      allKeys.forEach((k, i) => {
        const arrow = sortCol === k ? (sortAsc ? ' ↑' : ' ↓') : '';
        html += '<th onclick="sortBy(\\''+k+'\\')">' + k + arrow + '</th>';
      });
      html += '</tr></thead><tbody>';

      items.forEach(item => {
        html += '<tr>';
        allKeys.forEach(k => {
          let val = item[k];
          if (val === null || val === undefined || val === '') {
            html += '<td></td>';
          } else if (LINK_COLS.has(k) && String(val).startsWith('http')) {
            html += '<td><a href="' + val + '" target="_blank">Link</a></td>';
          } else {
            const s = String(val);
            const cls = k === 'Status' ? (s === 'Done' ? ' class="status-done"' : s.includes('Want') ? ' class="status-want"' : '') : '';
            html += '<td' + cls + ' title="' + s.replace(/"/g, '&quot;') + '">' + s + '</td>';
          }
        });
        html += '</tr>';
      });

      html += '</tbody></table>';
      html += '<p class="count">' + items.length + ' items</p>';
      container.innerHTML = html;
    }

    function sortBy(col) {
      if (sortCol === col) { sortAsc = !sortAsc; }
      else { sortCol = col; sortAsc = true; }
      renderTable();
    }

    loadData();
  </script>
</body>
</html>`;
}

function generateHtmlViews(years = []) {
  // Plan viewer (source template in src/viewers/plan.html). It picks its
  // year from ?year=YYYY, else the year of today's week.
  ensureDir(path.join(LOCAL_DIR, "plan"));
  fs.copyFileSync(
    path.join(__dirname, "..", "src", "viewers", "plan.html"),
    path.join(LOCAL_DIR, "plan", "index.html")
  );

  // Collected data viewer
  ensureDir(path.join(LOCAL_DIR, "collected"));
  writeFileSyncRetry(
    path.join(LOCAL_DIR, "collected", "index.html"),
    generateDataViewerHtml("Collected Data", "../../data/collected.json")
  );

  // Calendar viewer
  ensureDir(path.join(LOCAL_DIR, "calendar"));
  writeFileSyncRetry(
    path.join(LOCAL_DIR, "calendar", "index.html"),
    generateDataViewerHtml("Calendar Events", "../../data/calendar.json")
  );

  // NYC viewer
  ensureDir(path.join(LOCAL_DIR, "nyc"));
  writeFileSyncRetry(
    path.join(LOCAL_DIR, "nyc", "index.html"),
    generateNycViewerHtml()
  );

  // Year-file viewers: one per year, local/<year>/<section>/index.html
  for (const year of years) {
    for (const [section, title] of [
      ["summaries", "Summaries & Recaps"],
      ["retro", "Retro Data"],
      ["life", "Life Data"],
    ]) {
      ensureDir(path.join(LOCAL_DIR, String(year), section));
      writeFileSyncRetry(
        path.join(LOCAL_DIR, String(year), section, "index.html"),
        generateDataViewerHtml(`${year} ${title}`, `../../../data/${year}/${section}.json`)
      );
    }
  }

  console.log("✅ local/ HTML views updated");
}

// --- Main ---

async function main() {
  console.log("\n🤖 Brickomations - Pull Data\n");

  let sections, startDate, endDate;

  if (autoMode) {
    // Auto mode: pull everything; date-scoped window is -29 / +14 days.
    // Forward window is load-bearing: the daily brief reads calendar.json from
    // the prior night's sync, and /plan-week needs the whole target week — plus
    // next week — present. A short forward window silently drops the back half
    // of the current week from calendar.json, because the fetch cutoff lands
    // mid-week (this is what +14 fixes; +3 only reached ~Thursday).
    // "nyc" removed for now — Museums DB not shared with the BrickBot integration (object_not_found)
    sections = ["plan", "collected", "summaries", "calendar", "retro", "life"];
    endDate = new Date();
    endDate.setDate(endDate.getDate() + 14);
    endDate.setHours(23, 59, 59, 999);
    startDate = new Date();
    startDate.setDate(startDate.getDate() - 29);
    startDate.setHours(0, 0, 0, 0);
    console.log(`Auto mode: all sections (${sections.length}), -29 / +14 days for date-scoped (${toLocalDay(startDate)} to ${toLocalDay(endDate)})\n`);
  } else {
    const answers = await inquirer.prompt([
      {
        type: "checkbox",
        name: "sections",
        message: "What would you like to pull?",
        choices: [
          { name: "Plan data (Weeks, Months, Rocks, Events, Trips)", value: "plan", checked: true },
          { name: "Collected data (Oura, Strava, GitHub, Steam, Withings)", value: "collected", checked: true },
          { name: "Summaries & Recaps", value: "summaries", checked: true },
          { name: "Calendar events", value: "calendar", checked: true },
          { name: "NYC (Museums, Restaurants, Tattoos, Venues)", value: "nyc", checked: false },
          { name: "Retro data (Personal & Work Week Retros)", value: "retro", checked: true },
          { name: "Life data (Goals, Themes, Relationships, Tasks, Habits, Monthly Plans)", value: "life", checked: true },
        ],
        validate: (answer) => answer.length > 0 ? true : "Select at least one",
      },
    ]);
    sections = answers.sections;

    // Date range for collected/calendar data
    const needsDateRange = sections.includes("collected") || sections.includes("calendar");

    if (needsDateRange) {
      const { range } = await inquirer.prompt([
        {
          type: "list",
          name: "range",
          message: "Date range for collected/calendar data:",
          choices: [
            { name: "Last 30 days", value: 30 },
            { name: "Last 90 days", value: 90 },
            { name: "This year", value: "year" },
            { name: "Custom range", value: "custom" },
          ],
        },
      ]);

      endDate = new Date();
      endDate.setHours(23, 59, 59, 999);

      if (range === "year") {
        startDate = new Date(new Date().getFullYear(), 0, 1);
      } else if (range === "custom") {
        const dateAnswers = await inquirer.prompt([
          {
            type: "input",
            name: "start",
            message: "Start date (YYYY-MM-DD):",
            validate: (input) => !isNaN(Date.parse(input)) || "Invalid date",
          },
          {
            type: "input",
            name: "end",
            message: "End date (YYYY-MM-DD):",
            validate: (input) => !isNaN(Date.parse(input)) || "Invalid date",
          },
        ]);
        startDate = new Date(dateAnswers.start);
        endDate = new Date(dateAnswers.end);
        endDate.setHours(23, 59, 59, 999);
      } else {
        startDate = new Date();
        startDate.setDate(startDate.getDate() - range + 1);
        startDate.setHours(0, 0, 0, 0);
      }

      console.log(
        `\nDate range: ${startDate.toISOString().split("T")[0]} to ${endDate.toISOString().split("T")[0]}\n`
      );
    }
  }

  // Which years the year files are pulled for (plan, summaries, retro, life).
  const yearFlag = yearData.parseYearFlag(process.argv);
  let years;
  if (yearFlag !== null) {
    years = [yearFlag];
  } else {
    const picked = yearData.pullYears();
    years = picked.years;
    for (const s of picked.skipped) console.log(`  ⊘ ${s.year}: ${s.reason}, not pulled`);
  }
  const yearSections = ["plan", "summaries", "retro", "life"].filter((s) => sections.includes(s));
  if (yearSections.length > 0) console.log(`Years: ${years.join(", ")}\n`);

  const spinner = createSpinner("Pulling...");
  let hasErrors = false;

  try {
    if (sections.includes("plan")) {
      for (const year of years) {
        console.log(`\nPulling ${year} plan data...`);
        await pullPlanData(spinner, year);
      }
    }

    if (sections.includes("collected")) {
      console.log("\nPulling collected data...");
      await pullCollectedData(spinner, startDate, endDate);
    }

    if (sections.includes("summaries")) {
      for (const year of years) {
        console.log(`\nPulling ${year} summaries...`);
        await pullSummaries(spinner, year);
      }
    }

    let calendarResult;
    if (sections.includes("calendar")) {
      console.log("\nPulling calendar events...");
      calendarResult = await pullCalendar(spinner, startDate, endDate);
      if (calendarResult?.authErrors > 0) hasErrors = true;
    }

    if (sections.includes("nyc")) {
      console.log("\nPulling NYC data...");
      await pullNycData(spinner);
    }

    if (sections.includes("retro")) {
      for (const year of years) {
        console.log(`\nPulling ${year} retro data...`);
        await pullRetroData(spinner, year);
      }
    }

    if (sections.includes("life")) {
      for (const year of years) {
        console.log(`\nPulling ${year} life data...`);
        await pullLifeData(spinner, year);
      }
    }

    // Generate HTML views
    console.log("");
    generateHtmlViews(yearData.yearsOnDisk());

    if (hasErrors) {
      console.log("\n⚠️  Pull complete (calendar auth errors — run: yarn tokens:setup)\n");
      if (autoMode) process.exit(1);
    } else {
      console.log("\n✅ Pull complete.\n");
    }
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
