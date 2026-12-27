// cli/journal-import.js kept only records whose date started with "2026", so
// every 5 Minute Journal entry from Fri 2027-01-01 on was silently dropped.
// transformRecords now keeps any well-formed date, whatever the year.

const { assert, assertEqual } = require("./helpers");
const { transformRecords } = require("../cli/journal-import");

function record(date, gratitude = ["coffee"]) {
  return {
    date,
    content: {
      sections: [
        { type: "morning", items: [{ type: "gratitude", content: { text: gratitude } }] },
      ],
    },
  };
}

module.exports = {
  "keeps 2027 entries (the year-rollover case)"() {
    const out = transformRecords([record("2027-01-01"), record("2027-03-15")]);
    assertEqual(out.map((r) => r.date).join(","), "2027-01-01,2027-03-15");
  },
  "keeps entries across years, sorted by date"() {
    const out = transformRecords([
      record("2028-06-01"),
      record("2026-12-31"),
      record("2025-05-05"),
      record("2027-01-01"),
    ]);
    assertEqual(out.map((r) => r.date).join(","), "2025-05-05,2026-12-31,2027-01-01,2028-06-01");
  },
  "skips malformed or missing dates"() {
    const out = transformRecords([record("not-a-date"), record(undefined), record("2027-01-02")]);
    assertEqual(out.map((r) => r.date).join(","), "2027-01-02");
  },
  "still skips empty entries"() {
    const out = transformRecords([record("2027-01-03", ["  "])]);
    assertEqual(out.length, 0);
  },
  "maps morning gratitude through"() {
    const [r] = transformRecords([record("2027-01-04", ["sun", ""])]);
    assert(r, "entry kept");
    assertEqual(r.gratitude.join("|"), "sun");
  },
};
