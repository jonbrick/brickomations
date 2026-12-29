/**
 * @fileoverview Each year's Notion tables, and which year a date belongs to.
 * @layer 1 - Config
 *
 * The table IDs live outside the repo (it's public), in one JSON file that
 * iCloud syncs to both Macs:
 *
 *   ~/Documents/brickography/config/notion-tables.json
 *   (override with NOTION_TABLES_FILE)
 *
 *   {
 *     "years":  { "2026": { "tasks": "<id>", "weeks": "<id>", ... },
 *                 "2027": { ... } },
 *     "shared": { "nycMuseums": "<id>", ... }
 *   }
 *
 * `yarn tables:build` fills it, `yarn tables:check` verifies it.
 *
 * Rules:
 * - A record's date picks its year, and the year follows the week: weeks run
 *   Sunday to Saturday and belong to the year their Thursday is in, so Fri
 *   2027-01-01 is 2026 and Sun 2027-01-03 starts 2027 (src/utils/date.js).
 * - Something with no date goes to the current year: the year of today's week.
 *   BRICK_TODAY=YYYY-MM-DD pretends today is another day (dry runs).
 * - A year or table that isn't listed stops the run. Nothing falls back to
 *   another year, and nothing is skipped quietly. Only OPTIONAL_TABLES may be
 *   missing from a year (Big Rocks is gone in 2027).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { getWeekAndYear } = require("../utils/date");

const DEFAULT_TABLES_FILE = path.join(
  os.homedir(),
  "Documents",
  "brickography",
  "config",
  "notion-tables.json"
);

/**
 * Every table the scripts use. `env` is the .env name that held the 2026 ID
 * (read once, by tables:build). `title` is how the table is named on a year
 * page; "{year}" stands for the year. Titles without a year are confirmed by
 * their parent page instead.
 */
const TABLES = {
  oura: { env: "NOTION_SLEEP_DATABASE_ID", title: "Oura (Sleep)" },
  strava: { env: "NOTION_WORKOUTS_DATABASE_ID", title: "Strava (Workouts)" },
  githubPersonal: { env: "NOTION_PERSONAL_PRS_DATABASE_ID", title: "Github Personal (Activity)" },
  githubWork: { env: "NOTION_WORK_PRS_DATABASE_ID", title: "Github Work (PRs)" },
  steam: { env: "NOTION_VIDEO_GAMES_DATABASE_ID", title: "Steam (Video Games)" },
  withings: { env: "NOTION_BODY_WEIGHT_DATABASE_ID", title: "Withings (Body Weight)" },
  bloodPressure: { env: "NOTION_BLOOD_PRESSURE_DATABASE_ID", title: "Withings (Blood Pressure)" },
  medications: { env: "NOTION_MEDICATIONS_DATABASE_ID", title: "{year} Medication" },
  supplements: { env: "NOTION_SUPPLEMENTS_DATABASE_ID", title: "{year} Supplements" },
  events: { env: "NOTION_EVENTS_DATABASE_ID", title: "{year} Events" },
  trips: { env: "NOTION_TRIPS_DATABASE_ID", title: "{year} Trips" },
  personalSummary: { env: "PERSONAL_WEEK_SUMMARY_DATABASE_ID", title: "{year} Weeks Report - Personal" },
  workSummary: { env: "WORK_WEEK_SUMMARY__DATABASE_ID", title: "{year} Weeks Report - Work" },
  personalHabits: { env: "HABITS_WEEK_SUMMARY_DATABASE_ID", title: "{year} Weeks Report - Habits" },
  personalMonthlyRecap: { env: "PERSONAL_MONTHLY_RECAP_DATABASE_ID", title: "{year} Months Recap - Personal" },
  workMonthlyRecap: { env: "WORK_MONTHLY_RECAP_DATABASE_ID", title: "{year} Months Recap - Work" },
  personalRetro: { env: "PERSONAL_WEEK_RETRO_DATABASE_ID", title: "{year} Weeks Retro - Personal" },
  workRetro: { env: "WORK_WEEK_RETRO_DATABASE_ID", title: "{year} Weeks Retro - Work" },
  personalWeeksPlan: { env: "PERSONAL_WEEKS_PLAN_DATABASE_ID", title: "{year} Weeks Plan - Personal" },
  workWeeksPlan: { env: "WORK_WEEKS_PLAN_DATABASE_ID", title: "{year} Weeks Plan - Work" },
  personalMonthlyPlan: { env: "PERSONAL_MONTHLY_PLAN_DATABASE_ID", title: "{year} Month Plan - Personal" },
  workMonthlyPlan: { env: "WORK_MONTHLY_PLAN_DATABASE_ID", title: "{year} Month Plan - Work" },
  relationships: { env: "NOTION_RELATIONSHIPS_DATABASE_ID", title: "{year} Relationships" },
  goals: { env: "NOTION_GOALS_DATABASE_ID", title: "{year} Goals" },
  highLevelGoals: { env: "NOTION_HIGH_LEVEL_GOALS_DATABASE_ID", title: "{year} High Level Goals" },
  goalThemes: { env: "NOTION_GOAL_THEMES_DATABASE_ID", title: "{year} Goal Themes" },
  years: { env: "NOTION_YEARS_DATABASE_ID", title: "{year} Year" },
  months: { env: "MONTHS_DATABASE_ID", title: "{year} Months" },
  weeks: { env: "WEEKS_DATABASE_ID", title: "{year} Weeks" },
  dailyRecords: { env: "NOTION_DAILY_RECORDS_DATABASE_ID", title: "Daily Records" },
  rocks: { env: "NOTION_ROCKS_DATABASE_ID", title: "{year} Big Rocks" },
  tasks: { env: "TASKS_DATABASE_ID", title: "{year} Tasks" },
  projects: { env: "NOTION_PERSONAL_PROJECTS_DATABASE_ID", title: "{year} Projects" },
  projectUpdates: { env: "NOTION_PROJECT_UPDATES_DATABASE_ID", title: "{year} Project Updates" },
};

/** The only tables the scripts use that every year shares. */
const SHARED_TABLES = {
  nycMuseums: { env: "NYC_MUSEUMS_DATABASE_ID" },
  nycRestaurants: { env: "NYC_RESTAURANTS_DATABASE_ID" },
  nycTattoos: { env: "NYC_TATTOOS_DATABASE_ID" },
  nycVenues: { env: "NYC_VENUES_DATABASE_ID" },
};

/** Tables a year may leave out. Reading one that's missing gives null. */
const OPTIONAL_TABLES = new Set(["rocks"]);

/** Older config keys that name the same table. */
const ALIASES = {
  wow: "steam",
  linearTasks: "tasks",
  linearProjects: "projects",
  linearProjectUpdates: "projectUpdates",
};

const canonicalKey = (key) => ALIASES[key] || key;

let cache = null;

function tablesFilePath() {
  return process.env.NOTION_TABLES_FILE || DEFAULT_TABLES_FILE;
}

/** Validate the parsed file. Pure, for tests. */
function validateTablesFile(data, file = "notion-tables.json") {
  if (!data || typeof data !== "object" || !data.years || typeof data.years !== "object") {
    throw new Error(`${file} has no "years" section`);
  }
  for (const [year, tables] of Object.entries(data.years)) {
    if (!/^\d{4}$/.test(year)) throw new Error(`${file}: "${year}" is not a year`);
    for (const key of Object.keys(tables || {})) {
      if (!TABLES[key]) throw new Error(`${file}: ${year} lists unknown table "${key}"`);
    }
  }
  for (const key of Object.keys(data.shared || {})) {
    if (!SHARED_TABLES[key]) throw new Error(`${file}: unknown shared table "${key}"`);
  }
  return data;
}

/** The whole file, read once per process. Fails loud. */
function loadTables() {
  if (cache) return cache;
  const file = tablesFilePath();
  let text;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (error) {
    const hint =
      error.code === "ENOENT"
        ? "Run `yarn tables:build`, or set NOTION_TABLES_FILE."
        : /-11|EDEADLK|ETIMEDOUT|EAGAIN/.test(`${error.code} ${error.errno} ${error.message}`)
        ? "iCloud may have evicted it: open it once from a shell (cat the file) so iCloud downloads it, then rerun."
        : "";
    throw new Error(`Can't read the Notion tables file ${file}: ${error.message}. ${hint}`.trim());
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`The Notion tables file ${file} isn't valid JSON: ${error.message}`);
  }
  cache = validateTablesFile(data, file);
  return cache;
}

/** For tests: forget the cached file (and optionally use this data instead). */
function _resetTables(data = null) {
  cache = data ? validateTablesFile(data) : null;
}

/** Years listed in the file, oldest first. */
function listedYears() {
  return Object.keys(loadTables().years)
    .map(Number)
    .sort((a, b) => a - b);
}

/**
 * A year's table ID. Throws when the year or table isn't listed, except an
 * OPTIONAL_TABLES key, which gives null.
 */
function tableId(key, year) {
  const k = canonicalKey(key);
  if (!TABLES[k]) throw new Error(`Unknown Notion table "${key}"`);
  const y = Number(year);
  if (!Number.isInteger(y)) throw new Error(`tableId("${key}") needs a year, got ${year}`);
  const tables = loadTables().years[String(y)];
  if (!tables) {
    throw new Error(
      `${y} isn't in the Notion tables file (${tablesFilePath()}) — listed: ${listedYears().join(", ")}. Nothing falls back to another year.`
    );
  }
  const id = tables[k];
  if (!id) {
    if (OPTIONAL_TABLES.has(k)) return null;
    throw new Error(`The ${y} tables have no "${k}" table (${tablesFilePath()}).`);
  }
  return id;
}

/** A shared table's ID. Throws when missing. */
function sharedTableId(key) {
  if (!SHARED_TABLES[key]) throw new Error(`Unknown shared Notion table "${key}"`);
  const id = (loadTables().shared || {})[key];
  if (!id) throw new Error(`The Notion tables file has no shared "${key}" table (${tablesFilePath()}).`);
  return id;
}

/** Every listed year's ID for a table: [{year, id}]. Optional tables skip years without one. */
function tableIdsAllYears(key) {
  const out = [];
  for (const year of listedYears()) {
    const id = tableId(key, year);
    if (id) out.push({ year, id });
  }
  if (out.length === 0) throw new Error(`No year lists a "${canonicalKey(key)}" table`);
  return out;
}

/** Which table and year an ID belongs to, or null. */
function findTable(databaseId) {
  if (!databaseId) return null;
  const norm = (s) => String(s).replace(/-/g, "").toLowerCase();
  const target = norm(databaseId);
  const data = loadTables();
  for (const [year, tables] of Object.entries(data.years)) {
    for (const [key, id] of Object.entries(tables)) {
      if (id && norm(id) === target) return { key, year: Number(year) };
    }
  }
  for (const [key, id] of Object.entries(data.shared || {})) {
    if (id && norm(id) === target) return { key, year: null };
  }
  return null;
}

/**
 * The year of the table a Notion page sits in (from its parent database).
 * Throws when the page's table isn't in the file.
 */
function tableYearOfPage(page) {
  const parent = (page && page.parent) || {};
  const found = findTable(parent.database_id);
  if (!found || found.year === null) {
    throw new Error(
      `Page ${page && page.id} isn't in any year's table in the Notion tables file (parent ${parent.database_id || parent.type || "unknown"})`
    );
  }
  return found.year;
}

// --- Dates ---

/** Local YYYY-MM-DD → Date at local midnight; Date → copy. */
function toLocalDate(value) {
  if (value instanceof Date) return new Date(value.getFullYear(), value.getMonth(), value.getDate());
  if (value && typeof value === "object" && value.start) return toLocalDate(value.start);
  const s = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  const parsed = new Date(s);
  if (!s || isNaN(parsed.getTime())) throw new Error(`Not a date: "${value}"`);
  // A timestamp counts on the local (New York) day it happened.
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

/** The year a date belongs to: the year of its week. */
function yearOf(date) {
  return getWeekAndYear(toLocalDate(date)).year;
}

/** Today, or BRICK_TODAY when a dry run pretends. */
function today() {
  const pretend = process.env.BRICK_TODAY;
  if (pretend) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pretend)) throw new Error(`BRICK_TODAY must be YYYY-MM-DD, got "${pretend}"`);
    return toLocalDate(pretend);
  }
  return toLocalDate(new Date());
}

/** The year of today's week. */
function currentYear() {
  return yearOf(today());
}

/** Years whose weeks overlap [start, end]. */
function yearsInRange(start, end) {
  const a = yearOf(start);
  const b = yearOf(end);
  const out = [];
  for (let y = Math.min(a, b); y <= Math.max(a, b); y++) out.push(y);
  return out;
}

/**
 * The first year the tables file covers. Years before it were never in the
 * pipeline, so a wide window (Events and Trips read ±5 years) doesn't need them.
 */
const FIRST_TABLES_YEAR = 2026;

/**
 * Before anything deletes calendar events from a window: every year from
 * FIRST_TABLES_YEAR through the current year that the window touches must be
 * listed, so its rows are read. Otherwise a missing year's events would look
 * orphaned. Throws; deletes nothing.
 */
function assertWindowYearsListed(start, end) {
  const listed = new Set(listedYears());
  const now = currentYear();
  const missing = yearsInRange(start, end).filter(
    (y) => y >= FIRST_TABLES_YEAR && y <= now && !listed.has(y)
  );
  if (missing.length > 0) {
    throw new Error(
      `Can't read every year in this window: ${missing.join(", ")} isn't in the Notion tables file. Nothing deleted.`
    );
  }
}

// --- Column names ---

/**
 * A column's real name in a year: "⏰ Weeks" → "⏰ 2027 Weeks". The year goes
 * after the leading emoji (or at the start when there's none).
 */
function col(baseName, year) {
  const y = Number(year);
  if (!Number.isInteger(y)) throw new Error(`col("${baseName}") needs a year, got ${year}`);
  const name = String(baseName).trim();
  const space = name.indexOf(" ");
  const first = space === -1 ? name : name.slice(0, space);
  if (/\p{Extended_Pictographic}/u.test(first)) {
    return `${first} ${y} ${name.slice(space + 1)}`;
  }
  return `${y} ${name}`;
}

/**
 * A config property's real column name in a year. Properties marked
 * `yearInName: true` hold the base name ("⏰ Weeks").
 */
function columnFor(prop, year) {
  const name = prop && typeof prop === "object" ? prop.name : prop;
  return prop && prop.yearInName ? col(name, year) : name;
}

/** The year in a year-named column ("💎 2027 Projects" → 2027), or null. */
function yearInColumnName(name) {
  const m = String(name || "").match(/(?:^|\s)(\d{4})\s/);
  return m ? Number(m[1]) : null;
}

module.exports = {
  TABLES,
  SHARED_TABLES,
  OPTIONAL_TABLES,
  ALIASES,
  DEFAULT_TABLES_FILE,
  tablesFilePath,
  validateTablesFile,
  loadTables,
  _resetTables,
  listedYears,
  tableId,
  sharedTableId,
  tableIdsAllYears,
  findTable,
  tableYearOfPage,
  canonicalKey,
  toLocalDate,
  yearOf,
  today,
  currentYear,
  yearsInRange,
  FIRST_TABLES_YEAR,
  assertWindowYearsListed,
  col,
  columnFor,
  yearInColumnName,
};
