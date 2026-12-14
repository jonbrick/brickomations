/**
 * @layer 2 - Domain
 *
 * Which days a hand-tracked health source was left dark. One definition,
 * shared by scripts/retro-readiness.js (a calendar week) and cli/reset-view.js
 * (the rolling 7-day reset window), so the two never disagree about a gap.
 *
 * Sources and what counts as dark:
 *   Meds / Supps  data/collected.json rows, read through the DB's own Status
 *                 formula (utils/day-status.js): "not logged" or no row is
 *                 dark; one batch logged and the other still open is
 *                 "pending" (half logged). Taken / only / skipped are logged.
 *                 Rows pulled before the Status column existed fall back to
 *                 the checkboxes: dark when every box (and list) is empty.
 *   Sleep         data/calendar.json normalWakeUp + sleepIn: a day with no
 *                 night ending on it. Oura lands a day late, so a fresh gap
 *                 may just be an unsynced ring.
 *   Alcohol       data/calendar.json sober + drinking: a day with no all-day
 *                 event on either calendar.
 *
 * Pure — callers pass the data in. `days` is the list of YYYY-MM-DD to check;
 * callers pass elapsed days only (today is still in motion).
 */

const { classifyDayStatus } = require("./day-status");

const MED_BOXES = ["AM Meds", "PM Meds", "AM Meds Skipped", "PM Meds Skipped", "No Meds"];
const SUPP_BOXES = ["AM Supps", "PM Supps", "AM Supps Skipped", "PM Supps Skipped", "No Supps"];
const SUPP_LISTS = ["AM Skipped", "PM Skipped"];

/** First 10 chars of a date or datetime string, or null. */
function dateOnly(v) {
  return typeof v === "string" && v.length >= 10 ? v.slice(0, 10) : null;
}

/**
 * Split a tracker's days into `dark` and `pending`.
 *
 * @param {Array} rows - collected.json rows for the tracker
 * @param {string[]} days
 * @param {string[]} boxes - checkbox fields, for rows without a Status
 * @param {string[]} [lists] - multi-select fields, same fallback
 * @returns {{dark: string[], pending: string[]}}
 */
function trackerGaps(rows, days, boxes, lists = []) {
  const byDate = new Map();
  for (const r of rows || []) {
    const d = dateOnly(r.Date);
    if (d) byDate.set(d, r);
  }
  const dark = [];
  const pending = [];
  for (const d of days) {
    const r = byDate.get(d);
    if (!r) {
      dark.push(d);
      continue;
    }
    const status = classifyDayStatus(r.Status);
    if (status.kind !== "missing") {
      if (status.kind === "not-logged") dark.push(d);
      else if (status.kind === "pending") pending.push(d);
      continue;
    }
    const anyBox = boxes.some((b) => r[b] === true);
    const anyList = lists.some((l) => Array.isArray(r[l]) && r[l].length > 0);
    if (!anyBox && !anyList) dark.push(d);
  }
  return { dark, pending };
}

/**
 * Days with no sleep record. Records are bedtime-stamped; a night belongs to
 * the morning it precedes, so key on the wake date (end), never the bedtime.
 */
function sleepGaps(calendar, days) {
  const have = new Set();
  for (const key of ["normalWakeUp", "sleepIn"]) {
    for (const e of (calendar && calendar[key]) || []) {
      const d = dateOnly(e.end) || dateOnly(e.start);
      if (d) have.add(d);
    }
  }
  return days.filter((d) => !have.has(d));
}

/** Days with no all-day event on either the Sober or Drinking calendar. */
function alcoholGaps(calendar, days) {
  const have = new Set();
  for (const key of ["sober", "drinking"]) {
    for (const e of (calendar && calendar[key]) || []) {
      const d = dateOnly(e.start);
      if (d) have.add(d);
    }
  }
  return days.filter((d) => !have.has(d));
}

/**
 * Every source's gaps over `days`.
 *
 * @param {{collected: Object, calendar: Object}} data
 * @param {string[]} days
 */
function healthGaps({ collected, calendar }, days) {
  return {
    meds: trackerGaps(collected && collected.medications, days, MED_BOXES),
    supps: trackerGaps(collected && collected.supplements, days, SUPP_BOXES, SUPP_LISTS),
    sleep: sleepGaps(calendar, days),
    alcohol: alcoholGaps(calendar, days),
  };
}

const SOURCE_ORDER = ["meds", "supps", "alcohol", "sleep"];

/**
 * Flatten gaps into one list, by day then source: the shape /reset-today asks
 * from, one line per thing to fill.
 *
 * @returns {Array<{date: string, source: string, gap: string}>}
 */
function gapItems(gaps) {
  const items = [];
  for (const source of ["meds", "supps"]) {
    for (const date of gaps[source].dark) items.push({ date, source, gap: "not logged" });
    for (const date of gaps[source].pending) items.push({ date, source, gap: "half logged" });
  }
  for (const date of gaps.alcohol) items.push({ date, source: "alcohol", gap: "no sober / drinking day" });
  for (const date of gaps.sleep) items.push({ date, source: "sleep", gap: "no night recorded" });
  return items.sort(
    (a, b) => a.date.localeCompare(b.date) || SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source)
  );
}

module.exports = { healthGaps, gapItems, trackerGaps, sleepGaps, alcoholGaps };
