// Guards the two write paths /reset-today and /retro-week use to fill missed
// health days: calendar keys (utils/calendar-alias — sober / drinking / sleep
// nights) and the 💊 / 🍬 checkbox ticks (workflows/health-ticks).

const { assert, assertEqual } = require("./helpers");
const { calendarEnvVar, resolveCalendar } = require("../src/utils/calendar-alias");
const { MOVE_TARGETS } = require("../src/utils/planned-events");
const { validateEntry, targetBoxes, diffBoxes } = require("../src/workflows/health-ticks");

const TODAY = "2026-12-14";

module.exports = {
  // --- calendar keys -------------------------------------------------------
  "the old alias keys still resolve to the same env vars"() {
    assertEqual(calendarEnvVar("sober"), "SOBER_CALENDAR_ID");
    assertEqual(calendarEnvVar("drinking"), "DRINKING_CALENDAR_ID");
    assertEqual(calendarEnvVar("cooking"), "COOKING_CALENDAR_ID");
  },
  "sleep calendars are addressable by key, case-insensitively"() {
    assertEqual(calendarEnvVar("sleepIn"), "SLEEP_IN_CALENDAR_ID");
    assertEqual(calendarEnvVar("SLEEPIN"), "SLEEP_IN_CALENDAR_ID");
    assertEqual(calendarEnvVar("normalWakeUp"), "NORMAL_WAKE_UP_CALENDAR_ID");
  },
  "a raw calendar id passes through untouched"() {
    assertEqual(resolveCalendar("abc@group.calendar.google.com", {}), "abc@group.calendar.google.com");
  },
  "a key resolves from env, and an unset env var throws"() {
    assertEqual(resolveCalendar("sober", { SOBER_CALENDAR_ID: "id-1" }), "id-1");
    let threw = false;
    try { resolveCalendar("sleepIn", {}); } catch { threw = true; }
    assert(threw, "unset SLEEP_IN_CALENDAR_ID should throw");
  },
  "every move target is a real calendar key; auto-tracked calendars are not targets"() {
    for (const k of MOVE_TARGETS) assert(calendarEnvVar(k), `${k} is not a CALENDARS key`);
    for (const k of ["workout", "sleepIn", "normalWakeUp"]) assert(!MOVE_TARGETS.includes(k), `${k} must not be a move target`);
  },

  // --- health ticks --------------------------------------------------------
  "valid answers pass"() {
    assertEqual(validateEntry({ tracker: "meds", date: "2026-12-10", am: "taken", pm: "skipped" }, TODAY), null);
    assertEqual(validateEntry({ tracker: "supps", date: "2026-12-10", pm: "taken" }, TODAY), null);
    assertEqual(validateEntry({ tracker: "supps", date: TODAY, none: true }, TODAY), null);
  },
  "bad answers are refused"() {
    for (const e of [
      { tracker: "vitamins", date: "2026-12-10", am: "taken" },
      { tracker: "meds", date: "12/10", am: "taken" },
      { tracker: "meds", date: "2026-12-15", am: "taken" }, // future
      { tracker: "meds", date: "2026-12-10" }, // nothing to say
      { tracker: "meds", date: "2026-12-10", none: true, am: "taken" },
      { tracker: "meds", date: "2026-12-10", am: "yes" },
    ]) {
      assert(validateEntry(e, TODAY), `should refuse ${JSON.stringify(e)}`);
    }
  },
  "taken / skipped set the batch pair and clear No Meds; an omitted batch is untouched"() {
    const t = targetBoxes({ tracker: "meds", date: "2026-12-10", am: "taken" });
    assertEqual(t["AM Meds"], true);
    assertEqual(t["AM Meds Skipped"], false);
    assertEqual(t["No Meds"], false);
    assert(!("PM Meds" in t) && !("PM Meds Skipped" in t), "PM boxes must be left alone");
    const s = targetBoxes({ tracker: "supps", date: "2026-12-10", pm: "skipped" });
    assertEqual(s["PM Supps"], false);
    assertEqual(s["PM Supps Skipped"], true);
  },
  "none sets No Supps and clears all four batch boxes"() {
    const t = targetBoxes({ tracker: "supps", date: "2026-12-10", none: true });
    assertEqual(t["No Supps"], true);
    for (const n of ["AM Supps", "AM Supps Skipped", "PM Supps", "PM Supps Skipped"]) assertEqual(t[n], false, n);
  },
  "diff keeps only real changes, so a re-run writes nothing"() {
    const target = targetBoxes({ tracker: "meds", date: "2026-12-10", am: "taken" });
    const already = { "AM Meds": true, "AM Meds Skipped": false, "No Meds": false };
    assertEqual(Object.keys(diffBoxes(already, target)).length, 0);
    const changes = diffBoxes({ "AM Meds": false }, target);
    assertEqual(JSON.stringify(changes), JSON.stringify({ "AM Meds": true }));
  },
};
