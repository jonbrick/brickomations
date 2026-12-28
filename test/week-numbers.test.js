// Week numbering across New Year's (Mon 2026-12-28). The scripts called the
// week with January 1 in it Week 1, so the sync window — which has reached
// into January since Sun 2026-12-20 — wrote Sun 2026-12-27 to Sat 2027-01-02
// into the 2026 "Week 01" summary rows. One rule now: weeks run Sunday to
// Saturday and belong to the year their Thursday is in (Google Calendar).

const { assert, assertEqual } = require("./helpers");
const { getWeekAndYear, getWeekNumber, parseWeekNumber, weeksInYear } = require("../src/utils/date");
const { deriveWeeksAndMonths } = require("../src/utils/cli");
const { deriveWeeksFromDateRange, getWeeksForMonthLocal } = require("../src/utils/date-pickers");
const {
  yearFromYearsRows,
  splitWeeksByTablesYear,
  resolveMonthsForTables,
  weeksRelationIds,
  weekRowDateProblem,
  localDay,
} = require("../src/utils/tables-year");

const day = (s) => new Date(`${s}T12:00:00`);
const wy = (s) => {
  const { weekNumber, year } = getWeekAndYear(day(s));
  return `W${weekNumber}/${year}`;
};
const range = (w, y) => {
  const { startDate, endDate } = parseWeekNumber(w, y);
  return `${localDay(startDate)}..${localDay(endDate)}`;
};
const label = (weeks) => weeks.map((w) => `W${w.weekNumber}/${w.year}`).join(" ");
const yearsRow = (title) => ({ properties: { Year: { title: [{ plain_text: title }] } } });

async function assertRejects(promise, pattern) {
  try {
    await promise;
  } catch (error) {
    assert(pattern.test(error.message), `wrong error: ${error.message}`);
    return;
  }
  throw new Error("expected a failure, got none");
}

module.exports = {
  // ── The rule, Dec 27 – Jan 10 across this New Year's ──
  "Sun 2026-12-27 to Sat 2027-01-02 is Week 53 of 2026"() {
    for (const d of ["2026-12-27", "2026-12-28", "2026-12-31", "2027-01-01", "2027-01-02"]) {
      assertEqual(wy(d), "W53/2026", d);
    }
  },
  "Sun 2027-01-03 to Sat 2027-01-09 is Week 1 of 2027"() {
    for (const d of ["2027-01-03", "2027-01-05", "2027-01-09"]) assertEqual(wy(d), "W1/2027", d);
  },
  "Sun 2027-01-10 is Week 2 of 2027"() {
    assertEqual(wy("2027-01-10"), "W2/2027");
  },
  "Sat 2026-12-26 is still Week 52 of 2026"() {
    assertEqual(wy("2026-12-26"), "W52/2026");
  },
  "week numbers to dates, across this New Year's"() {
    assertEqual(range(52, 2026), "2026-12-20..2026-12-26");
    assertEqual(range(53, 2026), "2026-12-27..2027-01-02");
    assertEqual(range(1, 2027), "2027-01-03..2027-01-09");
    assertEqual(range(2, 2027), "2027-01-10..2027-01-16");
  },
  "2027 has 52 weeks, Week 52 ends Sat 2028-01-01"() {
    assertEqual(weeksInYear(2027), 52);
    assertEqual(range(52, 2027), "2027-12-26..2028-01-01");
    assertEqual(wy("2028-01-01"), "W52/2027");
    assertEqual(wy("2028-01-02"), "W1/2028");
  },
  "Week 53 of 2027 doesn't exist"() {
    let threw = false;
    try {
      parseWeekNumber(53, 2027);
    } catch (e) {
      threw = true;
    }
    assert(threw, "parseWeekNumber(53, 2027) should throw");
  },

  // ── The 2025 → 2026 New Year's: nothing moved ──
  "Sun 2025-12-28 to Sat 2026-01-03 is still Week 1 of 2026"() {
    for (const d of ["2025-12-28", "2025-12-31", "2026-01-01", "2026-01-03"]) assertEqual(wy(d), "W1/2026", d);
    assertEqual(range(1, 2026), "2025-12-28..2026-01-03");
  },
  "Sat 2025-12-27 is Week 52 of 2025, Sun 2026-01-04 is Week 2 of 2026"() {
    assertEqual(wy("2025-12-27"), "W52/2025");
    assertEqual(wy("2026-01-04"), "W2/2026");
  },
  "every 2026 week keeps the old rule's dates"() {
    // Old rule: Week 1 starts the Sunday of the week containing Jan 1.
    const oldWeek1 = new Date(2026, 0, 1);
    oldWeek1.setDate(oldWeek1.getDate() - oldWeek1.getDay());
    assertEqual(weeksInYear(2026), 53);
    for (let w = 1; w <= 53; w++) {
      const expected = new Date(oldWeek1);
      expected.setDate(oldWeek1.getDate() + (w - 1) * 7);
      assertEqual(localDay(parseWeekNumber(w, 2026).startDate), localDay(expected), `Week ${w}`);
    }
  },
  "getWeekNumber matches getWeekAndYear, ignoring the old contextYear argument"() {
    assertEqual(getWeekNumber(day("2027-01-01"), 2027), 53);
    assertEqual(getWeekNumber(day("2027-01-03")), 1);
  },

  // ── Ranges: each week carries its own year ──
  "Fri 2027-01-01's sync window: Weeks 52 and 53 of 2026, Week 1 of 2027"() {
    // Same window on Sat 2027-01-02 (same Sun–Sat week).
    const { weeks, months } = deriveWeeksAndMonths(day("2026-12-20"), day("2027-01-09"));
    assertEqual(label(weeks), "W52/2026 W53/2026 W1/2027");
    assertEqual(months.map((m) => `${m.year}-${m.month}`).join(" "), "2026-12 2027-1");
  },
  "Sun 2027-01-03's sync window: Week 53 of 2026, Weeks 1–2 of 2027"() {
    const { weeks } = deriveWeeksAndMonths(day("2026-12-27"), day("2027-01-16"));
    assertEqual(label(weeks), "W53/2026 W1/2027 W2/2027");
  },
  "the 2025 → 2026 window: Week 52 of 2025, Weeks 1–2 of 2026"() {
    const { weeks } = deriveWeeksAndMonths(day("2025-12-21"), day("2026-01-10"));
    assertEqual(label(weeks), "W52/2025 W1/2026 W2/2026");
  },
  "custom date range across New Year's gives each week its own year"() {
    const weeks = deriveWeeksFromDateRange(day("2026-12-24"), day("2027-01-05"));
    assertEqual(label(weeks), "W52/2026 W53/2026 W1/2027");
  },
  "month view: January 2027 starts with Week 53 of 2026"() {
    assertEqual(label(getWeeksForMonthLocal(2027, 1)), "W53/2026 W1/2027 W2/2027 W3/2027 W4/2027 W5/2027");
  },

  // ── Which year .env's tables belong to ──
  "the Years table's one row names the tables' year"() {
    assertEqual(yearFromYearsRows([yearsRow("2027")], "Year"), 2027);
  },
  "an empty or mixed Years table fails loudly"() {
    for (const rows of [[], [yearsRow("2026"), yearsRow("2027")], [yearsRow("Twenty")]]) {
      let threw = false;
      try {
        yearFromYearsRows(rows, "Year");
      } catch (e) {
        threw = true;
      }
      assert(threw, `should throw for ${JSON.stringify(rows)}`);
    }
  },

  // ── Weeks from a different year are skipped ──
  "2026 tables on Fri 2027-01-01: Week 1 of 2027 is skipped"() {
    const { weeks } = deriveWeeksAndMonths(day("2026-12-20"), day("2027-01-09"));
    const { keep, skipped } = splitWeeksByTablesYear(weeks, 2026);
    assertEqual(label(keep), "W52/2026 W53/2026");
    assertEqual(label(skipped), "W1/2027");
  },
  "2027 tables on Sun 2027-01-03, window back into December 2026: Week 53 of 2026 is skipped"() {
    const { weeks } = deriveWeeksAndMonths(day("2026-12-27"), day("2027-01-16"));
    const { keep, skipped } = splitWeeksByTablesYear(weeks, 2027);
    assertEqual(label(keep), "W1/2027 W2/2027");
    assertEqual(label(skipped), "W53/2026");
  },
  "2027 tables mid-week Wed 2027-01-06 (window Dec 27 – Jan 16): same split"() {
    const { weeks } = deriveWeeksAndMonths(day("2026-12-27"), day("2027-01-16"));
    assertEqual(label(splitWeeksByTablesYear(weeks, 2027).keep), "W1/2027 W2/2027");
  },

  // ── Months from a different year are skipped; same-year gaps fail loudly ──
  async "2026 tables: January 2027 is skipped, December 2026 resolved"() {
    const asked = [];
    const getWeeks = async (y, m) => {
      asked.push(`${y}-${m}`);
      return [{ weekNumber: 53, year: 2026 }];
    };
    const { months, skipped } = await resolveMonthsForTables(
      [{ month: 12, year: 2026 }, { month: 1, year: 2027 }],
      2026,
      getWeeks
    );
    assertEqual(months.map((m) => `${m.year}-${m.month}`).join(" "), "2026-12");
    assertEqual(skipped.map((m) => `${m.year}-${m.month}`).join(" "), "2027-1");
    assertEqual(asked.join(" "), "2026-12", "never looks up the other year's month");
  },
  async "2027 tables, window back into December 2026: December 2026 is skipped"() {
    const { months, skipped } = await resolveMonthsForTables(
      [{ month: 12, year: 2026 }, { month: 1, year: 2027 }],
      2027,
      async () => [{ weekNumber: 1, year: 2027 }]
    );
    assertEqual(months.map((m) => `${m.year}-${m.month}`).join(" "), "2027-1");
    assertEqual(skipped.map((m) => `${m.year}-${m.month}`).join(" "), "2026-12");
  },
  async "2026 tables: December 2026 with no weeks still fails loudly"() {
    await assertRejects(
      resolveMonthsForTables([{ month: 12, year: 2026 }], 2026, async () => []),
      /No weeks found for 2026-12/
    );
  },
  async "2027 tables: January 2027 with no weeks still fails loudly"() {
    await assertRejects(
      resolveMonthsForTables([{ month: 12, year: 2026 }, { month: 1, year: 2027 }], 2027, async () => []),
      /No weeks found for 2027-01/
    );
  },

  // ── A same-year summary row that doesn't match fails loudly ──
  "summary row's ⏰ Weeks link is found whatever the year in its name"() {
    const page2026 = { properties: { "⏰ 2026 Weeks": { type: "relation", relation: [{ id: "a" }] } } };
    const page2027 = { properties: { "⏰ 2027 Weeks": { type: "relation", relation: [{ id: "b" }] } } };
    assertEqual(weeksRelationIds(page2026).join(), "a");
    assertEqual(weeksRelationIds(page2027).join(), "b");
    assertEqual(weeksRelationIds({ properties: {} }), null);
  },
  "summary row linked to the right week passes"() {
    const weekPage = { properties: { "Date Range (SET)": { date: { start: "2026-12-27", end: "2027-01-02" } } } };
    assertEqual(weekRowDateProblem(weekPage, parseWeekNumber(53, 2026).startDate), null);
  },
  "summary row linked to a different week fails (the 2026 Week 01 overwrite)"() {
    // 2026 "Week 01" row links Sun 2025-12-28; the old code wrote Sun 2026-12-27 into it.
    const weekPage = { properties: { "Date Range (SET)": { date: { start: "2025-12-28" } } } };
    const problem = weekRowDateProblem(weekPage, day("2026-12-27"));
    assert(problem && problem.includes("2025-12-28") && problem.includes("2026-12-27"), problem);
  },
  "summary row whose week has no dates fails"() {
    assert(weekRowDateProblem({ properties: {} }, day("2027-01-03")), "should report a problem");
  },
};
