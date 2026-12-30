/**
 * @layer 1 - Utils
 *
 * The four year files — plan.json, life.json, retro.json, summaries.json —
 * live one folder per year: data/2026/plan.json, data/2027/plan.json. Never
 * both years in one file: both years have a "Week 01" and a "01. Jan", so a
 * title lookup in a mixed file picks whichever year comes first.
 *
 * Every script reads and writes them through this file.
 *
 * - Which year: the year of today's week (src/config/tables.js), unless the
 *   script is given --year=YYYY. Fri 2027-01-01 is still 2026.
 * - A missing year file stops with an error. Nothing falls back to another
 *   year.
 * - Writes always name their year. There is no default year for a write.
 * - Look-backs (reset, daily brief, evening report) use loadRange, which
 *   reads every year a date window touches, and saveByYear, which puts each
 *   record back in its own year's file.
 *
 * BRICK_DATA_DIR points everything at another folder (tests, dry runs: data/
 * is a symlink to the live files in every checkout). BRICK_TODAY pretends
 * today is another day (src/config/tables.js).
 */

const fs = require("fs");
const path = require("path");
const tables = require("../config/tables");
const { parseWeekNumber, weeksInYear } = require("./date");
const { readFileSyncRetry, writeFileSyncRetry } = require("./fs-retry");

const YEAR_FILES = ["plan.json", "life.json", "retro.json", "summaries.json"];
const DEFAULT_DATA_DIR = path.join(__dirname, "..", "..", "data");

/** The data folder: BRICK_DATA_DIR, else the repo's data/. */
function dataDir() {
  return process.env.BRICK_DATA_DIR || DEFAULT_DATA_DIR;
}

function assertYearFile(name) {
  if (!YEAR_FILES.includes(name)) {
    throw new Error(`${name} isn't a year file (year files: ${YEAR_FILES.join(", ")})`);
  }
}

function assertYear(year, what) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2999) {
    throw new Error(`${what} needs a four-digit year, got ${JSON.stringify(year)}`);
  }
  return y;
}

/** data/<year>/<name>. */
function dataPath(name, year) {
  assertYearFile(name);
  return path.join(dataDir(), String(assertYear(year, `dataPath("${name}")`)), name);
}

/** data/<year>/ */
function yearDir(year) {
  return path.join(dataDir(), String(assertYear(year, "yearDir")));
}

/** Years that have a data/<year>/ folder, oldest first. */
function yearsOnDisk() {
  let entries = [];
  try {
    entries = fs.readdirSync(dataDir(), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && /^\d{4}$/.test(e.name))
    .map((e) => Number(e.name))
    .sort((a, b) => a - b);
}

/**
 * --year=YYYY from argv, or null. A bare `--year 2026` (no "=") and a year
 * that isn't four digits both stop with an error, so a flag can never be
 * silently ignored.
 */
function parseYearFlag(argv = process.argv) {
  const bareIndex = argv.indexOf("--year");
  if (bareIndex !== -1) {
    throw new Error(`Write --year=YYYY (with "="), e.g. --year=2026${argv[bareIndex + 1] ? ` (got "--year ${argv[bareIndex + 1]}")` : ""}`);
  }
  const flags = argv.filter((a) => a.startsWith("--year="));
  if (flags.length === 0) return null;
  if (flags.length > 1) throw new Error(`--year given ${flags.length} times`);
  const value = flags[0].slice("--year=".length);
  if (!/^\d{4}$/.test(value)) throw new Error(`--year takes a four-digit year, got "${value}"`);
  return Number(value);
}

/** The year a script works on: --year=YYYY, else the year of today's week. */
function yearArg(argv = process.argv) {
  const flag = parseYearFlag(argv);
  return flag === null ? tables.currentYear() : flag;
}

/** argv without --year=…, for scripts that read positional arguments. */
function withoutYearFlag(argv) {
  return argv.filter((a) => !a.startsWith("--year="));
}

/** True when data/<year>/<name> exists. */
function exists(name, year) {
  return fs.existsSync(dataPath(name, year));
}

/**
 * One year's file. Missing → an error naming the year and how to pull it.
 * Never reads another year instead.
 */
function load(name, { year } = {}) {
  const y = assertYear(year, `load("${name}")`);
  const file = dataPath(name, y);
  if (!fs.existsSync(file)) {
    throw new Error(
      `No ${y} ${name}: ${file} doesn't exist. Pull it with \`yarn pull --year=${y}\`. Nothing falls back to another year.`
    );
  }
  return JSON.parse(readFileSyncRetry(file, "utf-8"));
}

/** Write one year's file. The year is required. */
function save(name, data, { year } = {}) {
  const y = assertYear(year, `save("${name}")`);
  const file = dataPath(name, y);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileSyncRetry(file, JSON.stringify(data, null, 2));
  return file;
}

/**
 * The years a date window touches, limited to years in the tables file.
 * from/to: YYYY-MM-DD or Date.
 */
function yearsForRange(from, to) {
  const listed = new Set(tables.listedYears());
  return tables.yearsInRange(from, to).filter((y) => listed.has(y));
}

/**
 * Every year file a window touches, merged: each array bucket is the years'
 * rows concatenated (oldest year first), and every row carries `_year`.
 * `_years` lists the years read. A touched year with no file stops with an
 * error. A window inside one year reads one file.
 */
function loadRange(name, from, to, { allowMissing = false } = {}) {
  const touched = yearsForRange(from, to);
  if (touched.length === 0) {
    throw new Error(`No year in the tables file covers ${from} → ${to}`);
  }
  // allowMissing (look-ahead reads only): a touched year with no file yet is
  // listed in _missing instead of stopping. Its rows are absent, never
  // replaced by another year's.
  const years = allowMissing ? touched.filter((y) => exists(name, y)) : touched;
  const merged = { _years: years, _missing: touched.filter((y) => !years.includes(y)), _meta: {} };
  for (const year of years) {
    const data = load(name, { year });
    for (const [key, value] of Object.entries(data)) {
      if (key === "_meta") {
        merged._meta[year] = value;
        continue;
      }
      if (!Array.isArray(value)) continue;
      if (!merged[key]) merged[key] = [];
      for (const record of value) {
        if (record && typeof record === "object") record._year = year;
        merged[key].push(record);
      }
    }
  }
  return merged;
}

/**
 * The other half of loadRange: split every array bucket by `_year`, strip
 * `_year`, and write each year's file (keeping its own _meta and any bucket
 * the merge didn't carry). A row with no `_year`, or a year the merge didn't
 * read, stops with an error before anything is written. Returns the files
 * written.
 */
function saveByYear(name, merged) {
  const years = merged && Array.isArray(merged._years) ? merged._years : null;
  if (!years || years.length === 0) throw new Error(`saveByYear("${name}") needs what loadRange returned`);

  const byYear = new Map(years.map((y) => [y, {}]));
  for (const [key, value] of Object.entries(merged)) {
    if (key === "_years" || key === "_missing" || key === "_meta" || !Array.isArray(value)) continue;
    for (const y of years) byYear.get(y)[key] = [];
    value.forEach((record, i) => {
      const y = record && record._year;
      if (!byYear.has(y)) {
        throw new Error(
          `${name} ${key}[${i}] has year ${JSON.stringify(y)}, not one of ${years.join(", ")} — nothing written`
        );
      }
      byYear.get(y)[key].push(record);
    });
  }

  const written = [];
  for (const y of years) {
    const original = load(name, { year: y });
    const out = { ...original };
    for (const [key, records] of Object.entries(byYear.get(y))) {
      if (!(key in original) && records.length === 0) continue;
      out[key] = records.map((r) => {
        const { _year, ...rest } = r;
        return rest;
      });
    }
    written.push(save(name, out, { year: y }));
  }
  // Leave the merged rows as they were handed in (still stamped).
  return written;
}

// --- Year-named columns on local rows ---

/**
 * IDs in a row's year-named relation, whatever year the row is from:
 * relationIds(row, "⏰ Weeks") reads "⏰ 2026 Weeks" on a 2026 row and
 * "⏰ 2027 Weeks" on a 2027 row. A row only ever has its own year's column.
 */
function relationIds(record, baseName) {
  if (!record || typeof record !== "object") return [];
  const probe = tables.col(baseName, 1111);
  const escaped = probe.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("1111", "\\d{4}");
  const re = new RegExp(`^${escaped}$`, "u");
  const out = [];
  for (const [key, value] of Object.entries(record)) {
    if (Array.isArray(value) && re.test(key)) out.push(...value);
  }
  return out;
}

/**
 * Throws unless `year` has a Week `wk`. 2027 has no Week 53: the message
 * names the year that does.
 */
function assertWeekInYear(wk, year) {
  const max = weeksInYear(year);
  if (!Number.isInteger(wk) || wk < 1 || wk > max) {
    const hint = wk === 53 && weeksInYear(year - 1) === 53 ? ` For ${year - 1}, add --year=${year - 1}.` : "";
    throw new Error(`${year} has no Week ${wk} (it has ${max} weeks).${hint}`);
  }
}

// --- Which years a pull fetches ---

const DAY = 24 * 60 * 60 * 1000;

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Saturday that ends Week 4 of `year` (Sat 2027-01-30 for 2027). */
function lastYearCutoff(year) {
  return parseWeekNumber(4, year).endDate;
}

/**
 * Which years `yarn pull` fetches when no --year is given:
 * 1. every year whose weeks fall in the sync window (last week, this week,
 *    next week — the window cli/sync.js uses),
 * 2. plus the previous year through the end of Week 4 of the new year
 *    (Sat 2027-01-30), so December's recaps and Week 53's retro stay fresh,
 * 3. only years listed in the tables file (Jan 1–2 never asks for 2025),
 * 4. and today's own year must be listed, or it stops.
 *
 * @returns {{ years: number[], skipped: Array<{year, reason}> }}
 */
function pullYears(todayDate = tables.today()) {
  const today = tables.toLocalDate(todayDate);
  const thisYear = tables.yearOf(today);
  const listed = new Set(tables.listedYears());
  if (!listed.has(thisYear)) {
    throw new Error(
      `${thisYear} (the year of today's week, ${ymd(today)}) isn't in the Notion tables file — listed: ${[...listed].join(", ")}. Nothing falls back to another year.`
    );
  }

  const sunday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - today.getDay());
  const windowStart = new Date(sunday.getTime() - 7 * DAY);
  const windowEnd = new Date(sunday.getFullYear(), sunday.getMonth(), sunday.getDate() + 13);
  const wanted = new Set(tables.yearsInRange(windowStart, windowEnd));

  const cutoff = lastYearCutoff(thisYear);
  if (today <= cutoff) wanted.add(thisYear - 1);

  const years = [];
  const skipped = [];
  for (const y of [...wanted].sort((a, b) => a - b)) {
    if (listed.has(y)) years.push(y);
    else skipped.push({ year: y, reason: "not in the Notion tables file" });
  }
  return { years, skipped };
}

// --- New rows ---

/**
 * New-rows rule: a staged create belongs to the year of its date's week
 * (tables.yearOf), or the current year when undated — the same rule as
 * src/utils/push-creates.js createYear. A row sitting in another year's
 * folder stops everything: returns the problems (empty = fine). Pure apart
 * from the clock for undated rows.
 *
 * @param {Array<{record, configKey, section}>} creates
 * @param {number} folderYear
 * @param {(record, configKey) => number} yearOfCreate
 */
function createYearProblems(creates, folderYear, yearOfCreate) {
  const problems = [];
  for (const { record, configKey, section, dateKey } of creates) {
    const y = yearOfCreate(record, configKey);
    if (y !== folderYear) {
      const name = (record._titleKey && record[record._titleKey]) || record.Task || record["Event Name"] || record["Trip Name"] || "(unnamed)";
      const date = (dateKey && record[dateKey]) || "no date";
      problems.push(
        `${section}: "${name}" (${date}) belongs to ${y}, but it's in data/${folderYear}/ — move it to data/${y}/ or fix its date`
      );
    }
  }
  return problems;
}

module.exports = {
  YEAR_FILES,
  DEFAULT_DATA_DIR,
  dataDir,
  dataPath,
  yearDir,
  yearsOnDisk,
  parseYearFlag,
  yearArg,
  withoutYearFlag,
  exists,
  load,
  save,
  yearsForRange,
  loadRange,
  saveByYear,
  lastYearCutoff,
  pullYears,
  createYearProblems,
  relationIds,
  assertWeekInYear,
};
