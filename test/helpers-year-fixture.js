// A small two-year data folder for the side-by-side tests (Rollover 2027,
// Problem 2). Both years have a "Week 01" and a "01. Jan", so a lookup that
// ignores the year finds the wrong one. 2026 has Week 53 (Sun 2026-12-27 →
// Sat 2027-01-02); 2027 starts Sun 2027-01-03. Not a *.test.js file, so the
// runner doesn't run it on its own.

const fs = require("fs");
const os = require("os");
const path = require("path");

function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `brick-${label}-`));
}

function week(id, n, start, end, year) {
  return {
    _notionId: id,
    Week: `Week ${String(n).padStart(2, "0")}`,
    "Date Range (SET)": start,
    "Date Range (SET) End": end,
    [`🗓️ ${year} Months`]: [],
  };
}

function data2026() {
  const W = "⏰ 2026 Weeks";
  const M = "🗓️ 2026 Months";
  return {
    plan: {
      _meta: { pulledAt: "2026-12-29T12:00:00.000Z", year: 2026 },
      weeks: [
        week("w26-01", 1, "2025-12-28", "2026-01-03", 2026),
        week("w26-02", 2, "2026-01-04", "2026-01-10", 2026),
        week("w26-52", 52, "2026-12-20", "2026-12-26", 2026),
        week("w26-53", 53, "2026-12-27", "2027-01-02", 2026),
      ],
      months: [
        { _notionId: "m26-01", Month: "01. Jan", [W]: ["w26-01", "w26-02"] },
        { _notionId: "m26-12", Month: "12. Dec", [W]: ["w26-52", "w26-53"] },
      ],
      rocks: [
        { _notionId: "r26-53", Rock: "Close out 2026", Category: "🌱 Personal", Status: "🔵 Doing", [W]: ["w26-53"] },
        { _notionId: "r26-01", Rock: "January 2026 rock", Category: "🌱 Personal", Status: "🟢 Done", [W]: ["w26-01"] },
      ],
      events: [
        { _notionId: "e26-nye", "Event Name": "NYE 2026", Date: "2026-12-31", Status: "🟡 Scheduled", [W]: ["w26-53"] },
        { _notionId: "e26-jan", "Event Name": "Jan 2026 dinner", Date: "2026-01-02", Status: "🟢 Done", [W]: ["w26-01"] },
      ],
      trips: [],
    },
    life: {
      _meta: { pulledAt: "2026-12-29T12:00:00.000Z", year: 2026 },
      tasks: [
        { _notionId: "t26-53", Task: "Week 53 task", "Due Date": "2026-12-31", "Week Number": "Week 53", Status: "🔴 To Do", Category: "🌱 Personal", "PERSONAL Category": "🌱 Admin" },
        { _notionId: "t26-01", Task: "Week 1 of 2026 task", "Due Date": "2026-01-02", "Week Number": "Week 1", Status: "🟢 Done", Category: "🌱 Personal", "PERSONAL Category": "🌱 Admin" },
      ],
      goals: [
        { _notionId: "g26", _titleKey: "Goal", Goal: "Be healthy", Status: "🔵 Doing", "🏔️ 2026 High Level Goals": ["h26"], "🔗 2026 Goal Themes": ["th26"] },
      ],
      highLevelGoals: [{ _notionId: "h26", _titleKey: "High Level Goal", "High Level Goal": "Health", "🌄 2026 Goals": ["g26"] }],
      goalThemes: [{ _notionId: "th26", _titleKey: "Theme", Theme: "I want to be healthy", "🌄 2026 Goals": ["g26"] }],
      personalProjects: [
        { _notionId: "p26", Project: "Shared title", Category: "🌱 Personal", Status: "🔵 Doing", "🏆 Goal": ["g26"] },
      ],
      habits: [],
      habitsPlan: [{ _notionId: "hp26-53", Name: "Week 53 Personal Plan", Status: "Done", [W]: ["w26-53"] }],
      workWeeksPlan: [{ _notionId: "wp26-53", Name: "Week 53 Work Plan", Status: "Done", [W]: ["w26-53"] }],
      personalMonthlyPlans: [{ _notionId: "pm26-12", Name: "12. Dec Personal Plan", [M]: ["m26-12"] }],
      workMonthlyPlans: [],
    },
    retro: {
      _meta: { pulledAt: "2026-12-29T12:00:00.000Z", year: 2026 },
      personalWeekly: [
        { _notionId: "pr26-01", "Personal Retro": "Week 01 Personal Retro", Status: "Done", Date: "2026-01-03", [W]: ["w26-01"] },
        { _notionId: "pr26-53", "Personal Retro": "Week 53 Personal Retro", Status: "In progress", Date: "2027-01-02", [W]: ["w26-53"] },
      ],
      workWeekly: [
        { _notionId: "wr26-53", "Work Retro": "Week 53 Work Retro", Status: "Not started", Date: "2027-01-02", [W]: ["w26-53"] },
      ],
    },
    summaries: {
      _meta: { pulledAt: "2026-12-29T12:00:00.000Z", year: 2026 },
      personalWeekly: [{ _notionId: "ps26-53", Name: "Week 53 Personal Summary", [W]: ["w26-53"] }],
      workWeekly: [],
      personalMonthlyRecap: [
        { _notionId: "pmr26-01", "Month Recap": "01. Jan Personal Recap", Status: "Done", "AI Recap": "January 2026 was quiet.", [M]: ["m26-01"] },
        { _notionId: "pmr26-12", "Month Recap": "12. Dec Personal Recap", Status: "Not started", [M]: ["m26-12"] },
      ],
      workMonthlyRecap: [
        { _notionId: "wmr26-12", "Month Recap": "12. Dec Work Recap", Status: "Not started", [M]: ["m26-12"] },
      ],
    },
  };
}

function data2027() {
  const W = "⏰ 2027 Weeks";
  const M = "🗓️ 2027 Months";
  return {
    plan: {
      _meta: { pulledAt: "2027-01-04T12:00:00.000Z", year: 2027 },
      weeks: [
        week("w27-01", 1, "2027-01-03", "2027-01-09", 2027),
        week("w27-02", 2, "2027-01-10", "2027-01-16", 2027),
      ],
      months: [{ _notionId: "m27-01", Month: "01. Jan", [W]: ["w27-01", "w27-02"] }],
      rocks: [],
      events: [
        { _notionId: "e27-jan", "Event Name": "Jan 2027 show", Date: "2027-01-05", Status: "🟡 Scheduled", [W]: ["w27-01"] },
      ],
      trips: [],
    },
    life: {
      _meta: { pulledAt: "2027-01-04T12:00:00.000Z", year: 2027 },
      tasks: [
        { _notionId: "t27-01", Task: "Week 1 of 2027 task", "Due Date": "2027-01-05", "Week Number": "Week 1", Status: "🔴 To Do", Category: "🌱 Personal", "PERSONAL Category": "🌱 Admin" },
      ],
      goals: [
        { _notionId: "g27", _titleKey: "Goal", Goal: "Be healthy", Status: "🔴 To Do", "🏔️ 2027 High Level Goals": ["h27"], "🔗 2027 Goal Themes": ["th27"] },
      ],
      highLevelGoals: [{ _notionId: "h27", _titleKey: "High Level Goal", "High Level Goal": "Health", "🌄 2027 Goals": ["g27"] }],
      goalThemes: [{ _notionId: "th27", _titleKey: "Theme", Theme: "I want to be healthy", "🌄 2027 Goals": ["g27"] }],
      personalProjects: [
        { _notionId: "p27", Project: "Shared title", Category: "🌱 Personal", Status: "🔵 Doing", "🏆 Goal": ["g27"] },
      ],
      habits: [],
      habitsPlan: [],
      workWeeksPlan: [],
      personalMonthlyPlans: [],
      workMonthlyPlans: [],
    },
    retro: {
      _meta: { pulledAt: "2027-01-04T12:00:00.000Z", year: 2027 },
      personalWeekly: [
        { _notionId: "pr27-01", "Personal Retro": "Week 01 Personal Retro", Status: "Done", Date: "2027-01-09", [W]: ["w27-01"] },
      ],
      workWeekly: [],
    },
    summaries: {
      _meta: { pulledAt: "2027-01-04T12:00:00.000Z", year: 2027 },
      personalWeekly: [],
      workWeekly: [],
      personalMonthlyRecap: [
        { _notionId: "pmr27-01", "Month Recap": "01. Jan Personal Recap", Status: "Not started", [M]: ["m27-01"] },
      ],
      workMonthlyRecap: [],
    },
  };
}

const SHARED = {
  "calendar.json": { personalCalendar: [], workCalendar: [] },
  "collected.json": {},
  "journal.json": { entries: [] },
  "linearTeam.json": { projectUpdates: [] },
};

function writeYear(dataDir, year, files) {
  const dir = path.join(dataDir, String(year));
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(content, null, 2));
  }
}

/**
 * A fresh fixture data folder. years: which years get files (default both).
 * Returns { dataDir, root }.
 */
function makeFixture({ years = [2026, 2027] } = {}) {
  const root = tmpDir("years");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  for (const [name, content] of Object.entries(SHARED)) {
    fs.writeFileSync(path.join(dataDir, name), JSON.stringify(content));
  }
  if (years.includes(2026)) writeYear(dataDir, 2026, data2026());
  if (years.includes(2027)) writeYear(dataDir, 2027, data2027());
  return { root, dataDir };
}

/** Run fn with env vars set, restoring them after (sync or async). */
function withEnv(vars, fn) {
  const before = {};
  for (const k of Object.keys(vars)) before[k] = process.env[k];
  const restore = () => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    const out = fn();
    if (out && typeof out.then === "function") return out.finally(restore);
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

/** sha1 of a file's bytes. */
function hashFile(file) {
  return require("crypto").createHash("sha1").update(fs.readFileSync(file)).digest("hex");
}

module.exports = { makeFixture, withEnv, hashFile, tmpDir, data2026, data2027 };
