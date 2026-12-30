// Guards the Events / Trips create path in `yarn push`: only rows staged with
// `_create` are created, a same-name row on the same day is never doubled, and
// creates land only in the 2026 tables (the 2027 tables are filled by hand
// during rollover; a .env flipped early must not receive this year's rows).

const { assert, assertEqual } = require("./helpers");
const { planCreates, databaseTitle, assertCreateYear, createYear } = require("../src/utils/push-creates");

const TYPES = { "Event Name": "title", Date: "date", Status: "status", Category: "select" };
const pulled = (name, date) => ({
  _notionId: `id-${name}`,
  _titleKey: "Event Name",
  _propertyTypes: TYPES,
  "Event Name": name,
  Date: date,
});
const staged = (name, date, extra = {}) => ({ _create: true, "Event Name": name, Date: date, ...extra });

const throws = (fn) => {
  try {
    fn();
  } catch {
    return true;
  }
  return false;
};

module.exports = {
  "a staged event is accepted and borrows title key + types from pulled rows"() {
    const row = staged("Dentist", "2026-12-18");
    const { accepted, skipped } = planCreates([pulled("Family visit", "2026-12-30"), row], "events");
    assertEqual(accepted.length, 1);
    assertEqual(skipped.length, 0);
    assertEqual(row._titleKey, "Event Name");
    assertEqual(row._propertyTypes.Date, "date");
  },
  "same name (any case / spacing) on the same day is a dupe"() {
    const { accepted, skipped } = planCreates(
      [pulled("Family visit", "2026-12-30"), staged("  family  visit ", "2026-12-30")],
      "events"
    );
    assertEqual(accepted.length, 0);
    assert(skipped[0].reason.includes("already on 2026-12-30"), skipped[0].reason);
  },
  "same name on a different day is not a dupe"() {
    const { accepted } = planCreates([pulled("Family visit", "2026-12-30"), staged("Family visit", "2026-12-31")], "events");
    assertEqual(accepted.length, 1);
  },
  "two identical staged rows create once"() {
    const { accepted, skipped } = planCreates(
      [pulled("x", "2026-01-01"), staged("Dinner", "2026-12-20"), staged("Dinner", "2026-12-20")],
      "events"
    );
    assertEqual(accepted.length, 1);
    assertEqual(skipped.length, 1);
  },
  "name and date are required"() {
    const { accepted, skipped } = planCreates(
      [pulled("x", "2026-01-01"), staged("", "2026-12-20"), staged("No date", null)],
      "events"
    );
    assertEqual(accepted.length, 0);
    assertEqual(skipped.length, 2);
  },
  "rows without _create, or with an id, are not creates"() {
    const { accepted, skipped } = planCreates(
      [pulled("x", "2026-01-01"), { "Event Name": "loose", Date: "2026-12-20" }],
      "events"
    );
    assertEqual(accepted.length + skipped.length, 0);
  },
  "trips dedupe on Trip Name + Date"() {
    const trip = { _notionId: "t1", _titleKey: "Trip Name", _propertyTypes: { "Trip Name": "title" }, "Trip Name": "Sample trip", Date: "2026-12-12" };
    const { accepted, skipped } = planCreates(
      [trip, { _create: true, "Trip Name": "Sample trip", Date: "2026-12-12" }, { _create: true, "Trip Name": "Philly", Date: "2026-12-19" }],
      "trips"
    );
    assertEqual(accepted.length, 1);
    assertEqual(accepted[0]["Trip Name"], "Philly");
    assertEqual(skipped.length, 1);
  },
  "tasks keep their staging-time dedupe (no second pass here)"() {
    const row = { _create: true, Task: "Drinks", "Due Date": "2026-12-09" };
    const { accepted } = planCreates([row], "tasks");
    assertEqual(accepted.length, 1);
  },
  "sections without a create target refuse staged rows"() {
    const { accepted, skipped } = planCreates([{ _create: true, Name: "w" }], "weeks");
    assertEqual(accepted.length, 0);
    assertEqual(skipped.length, 1);
  },

  // --- year guard ---
  "a table titled with the create's year passes the guard"() {
    assertEqual(databaseTitle({ title: [{ plain_text: "2026 Events" }] }), "2026 Events");
    assert(!throws(() => assertCreateYear("2026 Events", "Events", 2026)));
    assert(!throws(() => assertCreateYear("✈️ 2026 Trips", "Trips", 2026)));
    assert(!throws(() => assertCreateYear("2027 Events", "Events", 2027)));
  },
  "another year's table, a mixed title, or no year is refused"() {
    assert(throws(() => assertCreateYear("2027 Events", "Events", 2026)));
    assert(throws(() => assertCreateYear("2026 Events", "Events", 2027)));
    assert(throws(() => assertCreateYear("2026 → 2027 Events", "Events", 2026)));
    assert(throws(() => assertCreateYear("Events", "Events", 2026)));
    assert(throws(() => assertCreateYear("", "Events", 2026)));
  },

  // --- create year ---
  "a create goes to the year of its date's week"() {
    assertEqual(createYear({ Date: "2026-12-30" }, "events"), 2026);
    assertEqual(createYear({ Date: "2027-01-01" }, "events"), 2026, "Fri 2027-01-01 is Week 53 of 2026");
    assertEqual(createYear({ Date: "2027-01-03" }, "trips"), 2027);
    assertEqual(createYear({ "Due Date": "2027-01-04" }, "tasks"), 2027, "tasks use Due Date");
  },
  "an undated create goes to the current year"() {
    const before = process.env.BRICK_TODAY;
    process.env.BRICK_TODAY = "2027-01-03";
    try {
      assertEqual(createYear({}, "tasks"), 2027);
    } finally {
      if (before === undefined) delete process.env.BRICK_TODAY;
      else process.env.BRICK_TODAY = before;
    }
  },
};
