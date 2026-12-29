/**
 * @layer 1 - Utils
 *
 * A date's row in its year's Weeks table. Replaces looking weeks up in
 * data/plan.json, which holds one year at a time: Fri 2027-01-01 needs
 * 2026's Week 53, Sun 2027-01-03 needs 2027's Week 01.
 *
 * Each year's Weeks table is read once per process.
 */

const tables = require("../config/tables");

const DATE_PROP = "Date Range (SET)";
const TITLE_PROP = "Week";

/** YYYY-MM-DD of a local Date. */
function dayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate()
  ).padStart(2, "0")}`;
}

/** A Weeks page as {id, title, number, start, end}, or null when undated. */
function toWeek(page) {
  const props = page.properties || {};
  const range = props[DATE_PROP] && props[DATE_PROP].date;
  const titleProp = props[TITLE_PROP];
  const title = titleProp && titleProp.title ? titleProp.title.map((t) => t.plain_text).join("") : "";
  if (!range || !range.start) return null;
  const start = range.start.slice(0, 10);
  const end = (range.end || range.start).slice(0, 10);
  const m = title.match(/Week (\d+)/i);
  return { id: page.id, title, number: m ? Number(m[1]) : null, start, end };
}

/**
 * The week covering dateISO among a year's Weeks pages. Throws when none or
 * more than one covers it. Pure, for tests.
 */
function matchWeekRow(pages, dateISO, year) {
  const hits = (pages || []).map(toWeek).filter((w) => w && dateISO >= w.start && dateISO <= w.end);
  if (hits.length === 0) throw new Error(`No week covering ${dateISO} in the ${year} Weeks table`);
  if (hits.length > 1) {
    throw new Error(`${hits.length} weeks cover ${dateISO} in the ${year} Weeks table: ${hits.map((w) => w.title).join(", ")}`);
  }
  return hits[0];
}

const cache = new Map();

/** Every page of a year's Weeks table (cached). */
async function weekPagesForYear(db, year) {
  if (!cache.has(year)) {
    cache.set(year, db.queryDatabaseAll(tables.tableId("weeks", year)));
  }
  return cache.get(year);
}

/**
 * The Weeks row for a date, from the table of the date's own year.
 * @param {Object} db - NotionDatabase
 * @param {string|Date} date
 * @returns {Promise<{id, title, number, start, end, year}>}
 */
async function findWeekRow(db, date) {
  const local = tables.toLocalDate(date);
  const year = tables.yearOf(local);
  const pages = await weekPagesForYear(db, year);
  return { ...matchWeekRow(pages, dayKey(local), year), year };
}

/** For tests. */
function _clearWeekCache() {
  cache.clear();
}

module.exports = { findWeekRow, matchWeekRow, toWeek, weekPagesForYear, _clearWeekCache };
