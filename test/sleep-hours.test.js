// Weekly sleep hours read time ASLEEP; the calendar block shows time IN BED.
//
// An Oura sleep event spans bedtime → wake, so summing block lengths counted
// time in bed (week 48: 58.9h in bed vs 49.2h asleep). The asleep figure lives
// in the event title, so the weekly total reads it from there. The block keeps
// its span, and the description writes that span out as "Time in Bed".

const { assertEqual } = require("./helpers");
const {
  withSleepHoursAsleep,
  calculateCalendarData,
} = require("../src/utils/calendar-data-helpers");
const {
  formatTimeInBed,
} = require("../src/transformers/notion-oura-to-calendar-sleep");

function event(summary, durationHours, date = "2026-11-25") {
  return { date, summary, durationHours };
}

module.exports = {
  "reads hours asleep from the Oura title"() {
    const e = withSleepHoursAsleep(
      event("🛏️ Sleep - 5.8hrs (64% efficiency)", 9.1)
    );
    assertEqual(e.durationHours, 5.8);
  },
  "whole-number titles parse"() {
    const e = withSleepHoursAsleep(event("🛏️ Sleep - 7hrs (91% efficiency)", 8));
    assertEqual(e.durationHours, 7);
  },
  "hand-made events without hours keep the block span"() {
    assertEqual(withSleepHoursAsleep(event("Sleep in", 9.5)).durationHours, 9.5);
    assertEqual(withSleepHoursAsleep(event("🛏️ Sleep", 8)).durationHours, 8);
    assertEqual(withSleepHoursAsleep({ date: "2026-11-25", durationHours: 8 }).durationHours, 8);
  },
  "does not mutate the original event"() {
    const original = event("🛏️ Sleep - 6.8hrs (88% efficiency)", 8.4);
    withSleepHoursAsleep(original);
    assertEqual(original.durationHours, 8.4);
  },
  "weekly total sums time asleep, not time in bed"() {
    const weekStart = new Date("2026-11-23T00:00:00");
    const weekEnd = new Date("2026-11-29T23:59:59");
    const events = [
      event("🛏️ Sleep - 5.8hrs (64% efficiency)", 9.1, "2026-11-25"),
      event("🛏️ Sleep - 7hrs (91% efficiency)", 7.7, "2026-11-26"),
      event("Sleep in", 9, "2026-11-27"),
    ].map(withSleepHoursAsleep);
    const { hoursTotal, days } = calculateCalendarData(events, weekStart, weekEnd, true);
    assertEqual(hoursTotal, 21.8);
    assertEqual(days, 3);
  },
  "time in bed is the bedtime → wake span"() {
    assertEqual(
      formatTimeInBed("2026-11-24T22:30:00.000-05:00", "2026-11-25T07:36:00.000-05:00"),
      "9.1hrs"
    );
    assertEqual(
      formatTimeInBed("2026-11-24T23:00:00.000-05:00", "2026-11-25T07:00:00.000-05:00"),
      "8hrs"
    );
  },
  "time in bed is N/A when a time is missing or backwards"() {
    assertEqual(formatTimeInBed(null, "2026-11-25T07:00:00.000-05:00"), "N/A");
    assertEqual(formatTimeInBed("2026-11-25T07:00:00.000-05:00", null), "N/A");
    assertEqual(
      formatTimeInBed("2026-11-25T07:00:00.000-05:00", "2026-11-24T23:00:00.000-05:00"),
      "N/A"
    );
  },
};
