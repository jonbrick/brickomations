// Which year's table a pulled Linear ticket or project is written to, and
// which older rows get retired. Pure — the Tasks and Projects syncs read
// every year's table, call this, then do the writes.
//
// Rules (Rollover brickosystem to 2027, decided Tue 2026-12-29):
//   1. A row in the CURRENT year (the year of today's week) is always the
//      one updated, whatever the item's state.
//   2. An OPEN item (Icebox / backlog projects count as open) with no
//      current-year row gets one. Older rows still open are marked 🫥 Gone —
//      only after the new row is created, so a run that stops in between
//      leaves the old row for the next run to finish (rule 1 then retires it).
//   3. A SETTLED item (completed / canceled) with no current-year row
//      updates its newest older row: finished work stays in its year and is
//      never created in the new one.
//   4. A SETTLED item with no row anywhere goes to the year of its completed
//      or canceled date (clamped to the first year in the tables file).
//   5. Older rows that are finished (Done / Canceled / Gone) keep their real
//      status and are never marked Gone.
//   6. The Gone pass for items missing from the pull only looks at the
//      current year's rows.
//
// Rows in a year AFTER the current one are left alone (reported).
//
// @layer 2 - Workflow helper

/**
 * @param {Object} input
 * @param {Array<{id: string, settled: boolean, settledDate?: string, label?: string}>} input.items
 *   Pulled items. settledDate: YYYY-MM-DD of completion / cancelation.
 * @param {Object<number, Map<string, {pageId: string, status: string}>>} input.rowsByYear
 *   Existing rows per year, keyed by Linear ID.
 * @param {number} input.currentYear
 * @param {Set<string>} input.finishedStatuses - statuses never marked Gone
 * @param {(date: string) => number} input.yearOf
 * @returns {{
 *   writes: Array<{id, year, op: "update"|"create", pageId?: string, retire: Array<{year, pageId, status}>}>,
 *   gone: Array<{id, year, pageId, status}>,
 *   laterYearRows: Array<{id, year, pageId}>
 * }}
 */
function planLinearYears({ items, rowsByYear, currentYear, finishedStatuses, yearOf }) {
  const years = Object.keys(rowsByYear)
    .map(Number)
    .sort((a, b) => a - b);
  const firstYear = years.length ? years[0] : currentYear;
  const olderYears = years.filter((y) => y < currentYear).sort((a, b) => b - a); // newest first
  const laterYears = years.filter((y) => y > currentYear);
  const current = rowsByYear[currentYear] || new Map();

  const writes = [];
  const pulledIds = new Set();
  const laterYearRows = [];

  const openOlderRows = (id) => {
    const out = [];
    for (const y of olderYears) {
      const row = rowsByYear[y].get(id);
      if (row && !finishedStatuses.has(row.status)) out.push({ year: y, pageId: row.pageId, status: row.status });
    }
    return out;
  };

  for (const item of items) {
    if (!item.id) continue;
    pulledIds.add(item.id);
    for (const y of laterYears) {
      const row = rowsByYear[y].get(item.id);
      if (row) laterYearRows.push({ id: item.id, year: y, pageId: row.pageId });
    }

    const here = current.get(item.id);
    if (here) {
      // Rule 1 (+ finish an interrupted carry-over: open older rows retire).
      writes.push({ id: item.id, year: currentYear, op: "update", pageId: here.pageId, retire: openOlderRows(item.id) });
      continue;
    }

    const newestOlder = olderYears.map((y) => ({ y, row: rowsByYear[y].get(item.id) })).find((x) => x.row);

    if (!item.settled) {
      // Rule 2: open → a current-year row; open older rows retire after.
      writes.push({ id: item.id, year: currentYear, op: "create", retire: openOlderRows(item.id) });
      continue;
    }

    if (newestOlder) {
      // Rule 3: finished work stays in its year.
      writes.push({ id: item.id, year: newestOlder.y, op: "update", pageId: newestOlder.row.pageId, retire: [] });
      continue;
    }

    // Rule 4: settled, no row anywhere → its completed / canceled year.
    let year = item.settledDate ? yearOf(item.settledDate) : currentYear;
    if (year < firstYear) year = firstYear;
    if (year > currentYear) year = currentYear;
    writes.push({ id: item.id, year, op: "create", retire: [] });
  }

  // Rule 6: Gone pass over current-year rows only.
  const gone = [];
  for (const [id, row] of current) {
    if (pulledIds.has(id)) continue;
    if (finishedStatuses.has(row.status)) continue;
    gone.push({ id, year: currentYear, pageId: row.pageId, status: row.status });
  }

  return { writes, gone, laterYearRows };
}

module.exports = { planLinearYears };
