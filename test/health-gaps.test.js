// Guards src/utils/health-gaps.js — the one definition of a dark health day,
// shared by retro-readiness (a week) and reset:view (the rolling 7 days).

const { assertEqual } = require("./helpers");
const { healthGaps, gapItems, alcoholGaps, sleepGaps } = require("../src/utils/health-gaps");

const DAYS = ["2026-12-08", "2026-12-09", "2026-12-10"];

module.exports = {
  "alcohol: a day with neither a sober nor a drinking event is a gap"() {
    const cal = {
      sober: [{ start: "2026-12-08", end: "2026-12-09" }],
      drinking: [{ start: "2026-12-10", end: "2026-12-11" }],
    };
    assertEqual(JSON.stringify(alcoholGaps(cal, DAYS)), JSON.stringify(["2026-12-09"]));
  },
  "sleep: a night belongs to the morning it ends on"() {
    const cal = {
      normalWakeUp: [{ start: "2026-12-07T23:30:00-05:00", end: "2026-12-08T06:30:00-05:00" }],
      sleepIn: [{ start: "2026-12-10T00:30:00-05:00", end: "2026-12-10T09:00:00-05:00" }],
    };
    assertEqual(JSON.stringify(sleepGaps(cal, DAYS)), JSON.stringify(["2026-12-09"]));
  },
  "meds: not-logged and missing rows are dark, pending is half logged, taken is fine"() {
    const collected = {
      medications: [
        { Date: "2026-12-08", Status: "✅ Taken" },
        { Date: "2026-12-09", Status: "Morning ✅ · evening pending" },
        // 2026-12-10: no row at all
      ],
    };
    const g = healthGaps({ collected, calendar: {} }, DAYS);
    assertEqual(JSON.stringify(g.meds.dark), JSON.stringify(["2026-12-10"]));
    assertEqual(JSON.stringify(g.meds.pending), JSON.stringify(["2026-12-09"]));
  },
  "gap items sort by day, then meds → supps → alcohol → sleep"() {
    const items = gapItems({
      meds: { dark: ["2026-12-09"], pending: [] },
      supps: { dark: [], pending: ["2026-12-08"] },
      alcohol: ["2026-12-08"],
      sleep: ["2026-12-08"],
    });
    assertEqual(
      items.map((i) => `${i.date.slice(8)} ${i.source} ${i.gap}`).join(" | "),
      "08 supps half logged | 08 alcohol no sober / drinking day | 08 sleep no night recorded | 09 meds not logged"
    );
  },
  "no data at all: every day is a gap in every source"() {
    const items = gapItems(healthGaps({ collected: {}, calendar: {} }, DAYS));
    assertEqual(items.length, DAYS.length * 4);
  },
};
