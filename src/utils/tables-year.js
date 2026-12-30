/**
 * Summary-row week checks. Which year's tables a week or month goes to now
 * comes from src/config/tables.js (each week's own year); the old
 * one-year-per-run guards that lived here are gone.
 */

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
  weeksRelationIds,
  weekRowDateProblem,
  localDay,
};
