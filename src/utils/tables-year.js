/**
 * Which year the Notion tables in .env belong to, and the guards that keep a
 * week or month out of another year's tables.
 *
 * The year comes from the per-year Years table (NOTION_YEARS_DATABASE_ID): it
 * holds one row, titled with its year ("2026"). It moves with the rest of
 * .env's year block, so it always names the tables the run is writing to.
 *
 * Rule: a week or month from a DIFFERENT year is skipped with a warning (the
 * sync window reaches across New Year's on both sides of the switch). A week or
 * month from the SAME year that is missing or doesn't match fails loudly.
 */

/**
 * The year named by the Years table's rows. Pure, for tests.
 * @param {Array<Object>} rows - Notion pages from the Years table
 * @param {string} titleProp - Title property name ("Year")
 * @returns {number}
 */
function yearFromYearsRows(rows, titleProp) {
  const titles = (rows || []).map((page) => {
    const prop = page.properties && page.properties[titleProp];
    return prop && prop.title ? prop.title.map((t) => t.plain_text).join("").trim() : "";
  });
  const years = [...new Set(titles.filter((t) => /^\d{4}$/.test(t)))];
  if (years.length !== 1) {
    throw new Error(
      `Can't tell which year .env's Notion tables are for: the Years table should hold one year row, found ${
        titles.length ? titles.map((t) => `"${t}"`).join(", ") : "no rows"
      }`
    );
  }
  return Number(years[0]);
}

let cachedYear = null;

/** The year the .env tables belong to. One Notion query per process. */
async function getTablesYear() {
  if (cachedYear !== null) return cachedYear;
  const config = require("../config");
  const databaseId = config.notion.databases.years;
  if (!databaseId) throw new Error("NOTION_YEARS_DATABASE_ID is not configured");
  const NotionDatabase = require("../databases/NotionDatabase");
  const rows = await new NotionDatabase().queryDatabase(databaseId);
  cachedYear = yearFromYearsRows(rows, config.notion.getPropertyName(config.notion.properties.years.year));
  return cachedYear;
}

/**
 * Split weeks into the ones for these tables and the ones for another year.
 * @param {Array<{weekNumber:number, year:number}>} weeks
 * @param {number} tablesYear
 * @returns {{keep: Array, skipped: Array}}
 */
function splitWeeksByTablesYear(weeks, tablesYear) {
  const keep = [];
  const skipped = [];
  for (const w of weeks) (w.year === tablesYear ? keep : skipped).push(w);
  return { keep, skipped };
}

function skippedWeekMessage(w, tablesYear) {
  return `⚠️  Skipped Week ${w.weekNumber}, ${w.year}: it belongs to the ${w.year} tables, and .env points at ${tablesYear}.`;
}

function skippedMonthMessage(m, tablesYear) {
  return `⚠️  Skipped ${m.year}-${String(m.month).padStart(2, "0")}: it belongs to the ${m.year} tables, and .env points at ${tablesYear}.`;
}

/**
 * Resolve each month's weeks from these tables. Months from another year are
 * skipped; a month from this year with no weeks throws, as before.
 * @param {Array<{month:number, year:number}>} months
 * @param {number} tablesYear
 * @param {(year:number, month:number) => Promise<Array>} getWeeks
 * @returns {Promise<{months: Array<{month, year, weeks}>, skipped: Array<{month, year}>}>}
 */
async function resolveMonthsForTables(months, tablesYear, getWeeks) {
  const resolved = [];
  const skipped = [];
  for (const { month, year } of months) {
    if (year !== tablesYear) {
      skipped.push({ month, year });
      continue;
    }
    const weeks = await getWeeks(year, month);
    if (!weeks || weeks.length === 0) {
      throw new Error(`No weeks found for ${year}-${String(month).padStart(2, "0")}`);
    }
    resolved.push({ month, year, weeks });
  }
  return { months: resolved, skipped };
}

/** Local YYYY-MM-DD. */
function localDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate()
  ).padStart(2, "0")}`;
}

/**
 * IDs in a summary row's Weeks relation (the "⏰ <year> Weeks" column — the
 * year in the name changes, so match the ⏰ prefix).
 */
function weeksRelationIds(page) {
  for (const [name, prop] of Object.entries(page.properties || {})) {
    if (prop && prop.type === "relation" && name.startsWith("⏰") && /Weeks$/.test(name)) {
      return prop.relation.map((r) => r.id);
    }
  }
  return null;
}

/**
 * Null when the Weeks row starts on startDate, else what's wrong. Pure.
 * @param {Object} weekPage - Notion page from the Weeks table
 * @param {Date} startDate - Sunday the week should start on
 */
function weekRowDateProblem(weekPage, startDate) {
  const prop = weekPage && weekPage.properties && weekPage.properties["Date Range (SET)"];
  const start = prop && prop.date && prop.date.start ? prop.date.start.slice(0, 10) : null;
  const expected = localDay(startDate);
  if (!start) return `its week has no "Date Range (SET)" date (expected ${expected})`;
  if (start !== expected) return `its week starts ${start}, expected ${expected}`;
  return null;
}

module.exports = {
  yearFromYearsRows,
  getTablesYear,
  splitWeeksByTablesYear,
  skippedWeekMessage,
  skippedMonthMessage,
  resolveMonthsForTables,
  weeksRelationIds,
  weekRowDateProblem,
  localDay,
};
