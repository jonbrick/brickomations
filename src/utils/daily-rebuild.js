/**
 * @layer 1 - Utils
 *
 * Which calendar events a daily rebuild (body weight, blood pressure) may
 * delete. The rebuild lists one extra day on each side of the window so a
 * time-zone edge can't hide an event, but it only recreates days INSIDE the
 * window — so it must only delete events on those days. Deleting the listed
 * edge days is how Saturday weigh-ins disappeared from the calendar.
 */

const TIME_ZONE = "America/New_York";

/** YYYY-MM-DD of a local Date. */
function localDayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate()
  ).padStart(2, "0")}`;
}

/** The New York day an event is on (all-day or timed), or null. */
function eventDayKey(event) {
  const start = event && event.start;
  if (!start) return null;
  if (start.date) return start.date;
  if (start.dateTime) {
    return new Date(start.dateTime).toLocaleDateString("en-CA", { timeZone: TIME_ZONE });
  }
  return null;
}

/**
 * Split listed events into the ones on a rebuilt day (delete) and the ones
 * outside the window (keep).
 * @param {Array} events - Google Calendar events
 * @param {Date} startDate - First rebuilt day
 * @param {Date} endDate - Last rebuilt day
 * @returns {{toDelete: Array, kept: Array}}
 */
function splitEventsForRebuild(events, startDate, endDate) {
  const first = localDayKey(startDate);
  const last = localDayKey(endDate);
  const toDelete = [];
  const kept = [];
  for (const event of events || []) {
    const day = eventDayKey(event);
    if (day && day >= first && day <= last) toDelete.push(event);
    else kept.push(event);
  }
  return { toDelete, kept };
}

module.exports = { splitEventsForRebuild, eventDayKey, localDayKey };
