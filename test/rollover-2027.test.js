// Rollover brickosystem to 2027, Problem 1: new data goes to the right year.
// Weeks run Sun–Sat and belong to the year their Thursday is in, so
// Fri 2027-01-01 and Sat 2027-01-02 are 2026's Week 53 and Sun 2027-01-03 is
// 2027's Week 1. Tables come from test/fixtures/notion-tables.json (fake IDs
// "fake-<year>-<key>"; 2027 has no rocks).

const fs = require("fs");
const path = require("path");
const { assert, assertEqual } = require("./helpers");
const tables = require("../src/config/tables");

// --- helpers ---

function withToday(day, fn) {
  const before = process.env.BRICK_TODAY;
  process.env.BRICK_TODAY = day;
  const restore = () => {
    if (before === undefined) delete process.env.BRICK_TODAY;
    else process.env.BRICK_TODAY = before;
  };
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

function throws(fn, pattern) {
  try {
    fn();
  } catch (e) {
    if (pattern && !pattern.test(e.message)) throw new Error(`wrong error: ${e.message}`);
    return true;
  }
  return false;
}

async function rejects(promise, pattern) {
  try {
    await promise;
  } catch (e) {
    if (pattern && !pattern.test(e.message)) throw new Error(`wrong error: ${e.message}`);
    return true;
  }
  return false;
}

// Notion-shaped property values, so the real extractProperty reads them.
const text = (s) => ({ type: "rich_text", rich_text: [{ plain_text: s }] });
const title = (s) => ({ type: "title", title: [{ plain_text: s }] });
const status = (s) => ({ type: "status", status: { name: s } });

/**
 * A fake Notion behind NotionDatabase: rows per table, every write recorded
 * in order. `failCreate` makes createPage throw (an interrupted run).
 */
async function withFakeNotion(store, fn, { failCreate = false } = {}) {
  const NotionDatabase = require("../src/databases/NotionDatabase");
  const config = require("../src/config");
  const proto = NotionDatabase.prototype;
  const saved = {};
  const names = ["queryDatabaseAll", "createPage", "updatePage", "replacePageContent", "getPageBlocks", "setPageIcon"];
  for (const n of names) saved[n] = proto[n];
  const backoff = config.sources.rateLimits.notion.backoffMs;
  config.sources.rateLimits.notion.backoffMs = 0;

  const writes = [];
  let n = 0;
  proto.queryDatabaseAll = async (id) => store[id] || [];
  proto.createPage = async (databaseId, properties) => {
    if (failCreate) throw new Error("Notion is down");
    writes.push({ op: "create", databaseId, properties });
    return { id: `new-${++n}` };
  };
  proto.updatePage = async (pageId, properties) => {
    writes.push({ op: "update", pageId, status: properties.Status?.status?.name, properties });
    return { id: pageId };
  };
  proto.replacePageContent = async () => {};
  proto.getPageBlocks = async () => [];
  proto.setPageIcon = async () => {};
  try {
    return await fn(writes);
  } finally {
    for (const k of names) proto[k] = saved[k];
    config.sources.rateLimits.notion.backoffMs = backoff;
  }
}

const taskRow = (id, linearId, st) => ({
  id,
  properties: { Task: title(`Task ${linearId}`), "Linear ID": text(linearId), Status: status(st) },
});
const ticket = (id, stateType, extra = {}) => ({
  Identifier: id,
  Task: `Task ${id}`,
  "State Type": stateType,
  URL: `https://linear.app/x/${id}`,
  Content: "",
  Team: "PD",
  ...extra,
});
const projectRow = (id, linearId, st) => ({
  id,
  properties: { Project: title(`Project ${linearId}`), "Linear ID": text(linearId), Status: status(st) },
});
const project = (id, state, extra = {}) => ({
  Id: id,
  Name: `Project ${id}`,
  URL: `https://linear.app/p/${id}`,
  State: state,
  Teams: ["PD"],
  Content: "",
  ...extra,
});

const created = (writes) => writes.filter((w) => w.op === "create");
const goneIds = (writes) => writes.filter((w) => w.op === "update" && w.status === "🫥 Gone").map((w) => w.pageId);

module.exports = {
  // ── Year of a date, column names ──
  "yearOf follows the week: Fri 2027-01-01 is 2026, Sun 2027-01-03 is 2027"() {
    assertEqual(tables.yearOf("2026-12-31"), 2026);
    assertEqual(tables.yearOf("2027-01-01"), 2026);
    assertEqual(tables.yearOf("2027-01-02"), 2026);
    assertEqual(tables.yearOf("2027-01-03"), 2027);
    assertEqual(tables.yearOf("2025-12-28"), 2026, "Sun 2025-12-28 is 2026's Week 1");
  },
  "currentYear follows BRICK_TODAY"() {
    withToday("2027-01-02", () => assertEqual(tables.currentYear(), 2026));
    withToday("2027-01-03", () => assertEqual(tables.currentYear(), 2027));
  },
  "col puts the year after the emoji"() {
    assertEqual(tables.col("⏰ Weeks", 2027), "⏰ 2027 Weeks");
    assertEqual(tables.col("💎 Projects", 2026), "💎 2026 Projects");
    assertEqual(tables.col("🏔️ High Level Goals", 2027), "🏔️ 2027 High Level Goals");
    assertEqual(tables.col("Weeks Report - Personal", 2027), "2027 Weeks Report - Personal");
    assertEqual(tables.columnFor({ name: "⏰ Weeks", yearInName: true }, 2027), "⏰ 2027 Weeks");
    assertEqual(tables.columnFor({ name: "Date" }, 2027), "Date");
  },
  "a create goes to its date's year's table"() {
    assertEqual(tables.tableId("oura", tables.yearOf("2027-01-02")), "fake-2026-oura");
    assertEqual(tables.tableId("oura", tables.yearOf("2027-01-03")), "fake-2027-oura");
  },
  "rows are found in either year by their table"() {
    assertEqual(tables.tableYearOfPage({ parent: { database_id: "fake-2027-supplements" } }), 2027);
    assertEqual(tables.findTable("fake-2026-tasks").key, "tasks");
    assertEqual(tables.tableIdsAllYears("tasks").map((t) => t.id).join(" "), "fake-2026-tasks fake-2027-tasks");
  },
  "a leftover shared section (the old NYC tables) still loads and is ignored"() {
    const file = JSON.parse(fs.readFileSync(process.env.NOTION_TABLES_FILE, "utf-8"));
    file.shared = { nycMuseums: "fake-shared-nycMuseums", anything: "fake-shared-anything" };
    try {
      tables._resetTables(file);
      assertEqual(tables.tableId("tasks", 2027), "fake-2027-tasks");
      assertEqual(tables.findTable("fake-shared-nycMuseums"), null);
    } finally {
      tables._resetTables();
    }
  },

  // ── Nothing skipped silently ──
  "rocks is the only table a year may leave out"() {
    assertEqual(tables.tableId("rocks", 2027), null);
    assert(throws(() => tables.tableId("weeks", 2028), /2028/), "unlisted year throws");
  },
  "a required table missing from a year throws and names it"() {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "notion-tables.json"), "utf8"));
    delete data.years["2027"].tasks;
    tables._resetTables(data);
    try {
      assert(throws(() => tables.tableId("tasks", 2027), /tasks/), "missing 2027 tasks throws");
      assert(throws(() => tables.tableIdsAllYears("weeks")) === false, "other tables still resolve");
    } finally {
      tables._resetTables();
    }
  },
  "with the 2026 env vars emptied, every reader still finds its tables"() {
    const names = Object.values(tables.TABLES).map((t) => t.env).filter(Boolean);
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    for (const n of names) process.env[n] = "";
    try {
      tables._resetTables();
      for (const key of Object.keys(tables.TABLES)) {
        assertEqual(tables.tableId(key, 2026), `fake-2026-${key}`, key);
      }
      const { isNotionGroupAvailable } = require("../src/summarizers");
      if (typeof isNotionGroupAvailable === "function") {
        assert(isNotionGroupAvailable("tasks") !== false, "tasks summary group still available");
      }
      const { databases } = require("../src/config/notion");
      withToday("2027-01-03", () => assertEqual(databases.linearTasks, "fake-2027-tasks"));
    } finally {
      for (const n of names) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
    }
  },
  "no year is typed into a column name in src, cli or scripts"() {
    const roots = ["src", "cli", "scripts"].map((d) => path.join(__dirname, "..", d));
    const hits = [];
    const columnLiteral = /["'`](?:\p{Extended_Pictographic}\uFE0F?\s)?20\d\d [A-Z][^"'`\n]*["'`]/u;
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.(js|html)$/.test(ent.name) && !/generate-year/.test(ent.name)) {
          fs.readFileSync(p, "utf8")
            .split("\n")
            .forEach((line, i) => {
              if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
              if (columnLiteral.test(line)) hits.push(`${path.relative(path.join(__dirname, ".."), p)}:${i + 1}`);
            });
        }
      }
    };
    roots.forEach(walk);
    assertEqual(hits.join(", "), "", "year-typed column names");
  },

  // ── Calendar cleanup keeps both years' events ──
  "the keep set holds events from rows in both years"() {
    const { buildKeepSet, orphanedEvents } = require("../src/workflows/notion-databases-to-calendar");
    const repo = {
      extractEventId: (r) => r.eventId,
      extractProperty: () => null,
    };
    const rows = [
      { eventId: "ev-fri-2027-01-01", parent: { database_id: "fake-2026-oura" } },
      { eventId: "ev-sun-2027-01-03", parent: { database_id: "fake-2027-oura" } },
    ];
    const { validEventIds } = buildKeepSet("oura", repo, rows);
    const events = [{ id: "ev-fri-2027-01-01" }, { id: "ev-sun-2027-01-03" }, { id: "ev-stray" }];
    assertEqual(orphanedEvents(events, validEventIds).map((e) => e.id).join(" "), "ev-stray");
  },
  "a cleanup window touching an unlisted year deletes nothing"() {
    const day = (s) => new Date(`${s}T12:00:00`);
    withToday("2027-01-03", () => {
      assert(!throws(() => tables.assertWindowYearsListed(day("2026-12-27"), day("2027-01-09"))));
    });
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "notion-tables.json"), "utf8"));
    delete data.years["2026"];
    tables._resetTables(data);
    try {
      withToday("2027-01-03", () => {
        assert(throws(() => tables.assertWindowYearsListed(day("2026-12-27"), day("2027-01-09")), /2026.*Nothing deleted/));
      });
    } finally {
      tables._resetTables();
    }
  },

  // ── Body weight / blood pressure rebuild ──
  "a rebuild deletes only the days it rebuilds; edge-day weigh-ins survive"() {
    const { splitEventsForRebuild } = require("../src/utils/daily-rebuild");
    const events = [
      { id: "sat-before", start: { dateTime: "2027-01-02T09:00:00-05:00" } },
      { id: "sun", start: { dateTime: "2027-01-03T09:00:00-05:00" } },
      { id: "sat", start: { date: "2027-01-09" } },
      { id: "sun-after", start: { dateTime: "2027-01-10T08:00:00-05:00" } },
      { id: "late-sat-utc", start: { dateTime: "2027-01-10T03:30:00Z" } }, // 22:30 Sat in New York
    ];
    const { toDelete, kept } = splitEventsForRebuild(
      events,
      new Date("2027-01-03T00:00:00"),
      new Date("2027-01-09T23:59:59")
    );
    assertEqual(toDelete.map((e) => e.id).join(" "), "sun sat late-sat-utc");
    assertEqual(kept.map((e) => e.id).join(" "), "sat-before sun-after");
  },

  // ── Supplements: 2027 rows use the list format ──
  "2027 supplements read the AM/PM lists; 2026 keeps the routine format"() {
    const { supplementFormatForYear } = require("../src/config/notion/supplements");
    assertEqual(supplementFormatForYear(2026), "routine");
    assertEqual(supplementFormatForYear(2027), "list");
    const { transformSupplementToCalendarEvent, parseSupplementList } = require("../src/transformers/notion-supplements-to-calendar");
    assertEqual(parseSupplementList("Vitamin D, Fish oil ,").join("|"), "Vitamin D|Fish oil");
    const repo = { extractProperty: (r, name) => (r.props[name] === undefined ? null : r.props[name]) };
    const row = (props) => ({ props, parent: { type: "database_id", database_id: "fake-2027-supplements" } });
    const out = transformSupplementToCalendarEvent(
      row({ Date: "2027-01-04", Status: "Morning only", "AM Supplement List": "Vitamin D, Fish oil", "PM Supplement List": "Magnesium" }),
      repo
    );
    if (out.skipped) return; // no supplements calendar on this machine
    assertEqual(out.event.summary, "🍬 Supplements (AM)");
    assertEqual(out.event.description, "AM: ✅ Vitamin D, ✅ Fish oil\nPM: ❌ skipped");
  },

  // ── Summaries: Rocks Roll Up only where the year has rocks ──
  "Rocks Roll Up columns are dropped for 2027, kept for 2026"() {
    const { formulaMapForYear, PERSONAL_FORMULA_TO_TEXT, WORK_FORMULA_TO_TEXT } = require("../src/databases/SummaryDatabase");
    for (const map of [PERSONAL_FORMULA_TO_TEXT, WORK_FORMULA_TO_TEXT].filter(Boolean)) {
      const has = (m) => Object.keys(m).some((k) => /Rocks Roll Up$/.test(k));
      assert(has(formulaMapForYear(map, 2026)), "2026 keeps Rocks Roll Up");
      assert(!has(formulaMapForYear(map, 2027)), "2027 drops Rocks Roll Up");
    }
  },

  // ── Linear tickets ──
  async "an open ticket with only a 2026 row: 2027 row created, then the 2026 row marked Gone"() {
    const { syncLinearTasks } = require("../src/workflows/linear-to-notion-tasks");
    const store = { "fake-2026-tasks": [taskRow("p26", "PD-1", "🔵 Doing")] };
    await withToday("2027-01-03", () =>
      withFakeNotion(store, async (writes) => {
        const out = await syncLinearTasks([ticket("PD-1", "started")]);
        assertEqual(writes[0].op, "create", "create comes first");
        assertEqual(writes[0].databaseId, "fake-2027-tasks");
        assertEqual(goneIds(writes).join(" "), "p26");
        assert(writes.findIndex((w) => w.pageId === "p26") > 0, "Gone after the create");
        assertEqual(out.retiredRows.length, 1);
        assertEqual(out.retiredRows[0].year, 2026);
      })
    );
  },
  async "if the 2027 create fails, the 2026 row is left open"() {
    const { syncLinearTasks } = require("../src/workflows/linear-to-notion-tasks");
    const store = { "fake-2026-tasks": [taskRow("p26", "PD-1", "🔵 Doing")] };
    await withToday("2027-01-03", () =>
      withFakeNotion(
        store,
        async (writes) => {
          assert(await rejects(syncLinearTasks([ticket("PD-1", "started")]), /Notion is down/));
          assertEqual(goneIds(writes).length, 0, "nothing marked Gone");
        },
        { failCreate: true }
      )
    );
  },
  async "the next run finishes an interrupted carry-over"() {
    const { syncLinearTasks } = require("../src/workflows/linear-to-notion-tasks");
    const store = {
      "fake-2026-tasks": [taskRow("p26", "PD-1", "🔵 Doing")],
      "fake-2027-tasks": [taskRow("p27", "PD-1", "🔵 Doing")],
    };
    await withToday("2027-01-03", () =>
      withFakeNotion(store, async (writes) => {
        await syncLinearTasks([ticket("PD-1", "started")]);
        assertEqual(created(writes).length, 0, "no second 2027 row");
        assertEqual(goneIds(writes).join(" "), "p26");
      })
    );
  },
  async "a settled ticket with only a 2026 row is updated in 2026, never moved or Gone"() {
    const { syncLinearTasks } = require("../src/workflows/linear-to-notion-tasks");
    const store = { "fake-2026-tasks": [taskRow("p26", "PD-2", "🔵 Doing")] };
    await withToday("2027-01-03", () =>
      withFakeNotion(store, async (writes) => {
        await syncLinearTasks([ticket("PD-2", "completed", { "Completed At": "2026-12-30T15:00:00Z" })]);
        assertEqual(created(writes).length, 0);
        assertEqual(goneIds(writes).length, 0);
        assertEqual(writes.filter((w) => w.pageId === "p26")[0].status, "🟢 Done");
      })
    );
  },
  async "a reopened ticket whose 2026 row is Done: 2027 row created, the Done row keeps its status"() {
    const { syncLinearTasks } = require("../src/workflows/linear-to-notion-tasks");
    const store = { "fake-2026-tasks": [taskRow("p26", "PD-3", "🟢 Done")] };
    await withToday("2027-01-03", () =>
      withFakeNotion(store, async (writes) => {
        await syncLinearTasks([ticket("PD-3", "started")]);
        assertEqual(created(writes).length, 1);
        assertEqual(writes.filter((w) => w.pageId === "p26").length, 0, "Done row untouched");
      })
    );
  },
  async "a settled ticket with no row goes to its completed or canceled date's year"() {
    const { syncLinearTasks } = require("../src/workflows/linear-to-notion-tasks");
    await withToday("2027-01-03", () =>
      withFakeNotion({}, async (writes) => {
        await syncLinearTasks([
          ticket("PD-4", "completed", { "Completed At": "2026-12-30T15:00:00Z" }),
          ticket("PD-5", "canceled", { "Canceled At": "2027-01-03T03:00:00Z" }), // 22:00 Sat 2027-01-02 NY
          ticket("PD-6", "completed", { "Completed At": "2027-01-04T15:00:00Z" }),
          ticket("PD-7", "started"),
        ]);
        assertEqual(
          created(writes).map((w) => w.databaseId).join(" "),
          "fake-2026-tasks fake-2026-tasks fake-2027-tasks fake-2027-tasks"
        );
      })
    );
  },
  async "the Gone pass for missing tickets only touches current-year rows, never settled ones"() {
    const { syncLinearTasks } = require("../src/workflows/linear-to-notion-tasks");
    const store = {
      "fake-2026-tasks": [taskRow("old-open", "PD-8", "🔵 Doing")],
      "fake-2027-tasks": [taskRow("new-open", "PD-9", "🔴 To Do"), taskRow("new-done", "PD-10", "🟢 Done")],
    };
    await withToday("2027-01-03", () =>
      withFakeNotion(store, async (writes) => {
        await syncLinearTasks([]);
        assertEqual(goneIds(writes).join(" "), "new-open");
      })
    );
  },
  async "before 2027 starts, nothing carries over"() {
    const { syncLinearTasks } = require("../src/workflows/linear-to-notion-tasks");
    const store = { "fake-2026-tasks": [taskRow("p26", "PD-1", "🔵 Doing")] };
    await withToday("2026-12-29", () =>
      withFakeNotion(store, async (writes) => {
        await syncLinearTasks([ticket("PD-1", "started")]);
        assertEqual(created(writes).length, 0);
        assertEqual(goneIds(writes).length, 0);
      })
    );
  },

  // ── Linear projects ──
  async "an Icebox (backlog) project counts as open and carries over"() {
    const { syncLinearProjects } = require("../src/workflows/linear-to-notion-projects");
    const store = { "fake-2026-projects": [projectRow("p26", "proj-1", "🧊 Icebox")] };
    await withToday("2027-01-03", () =>
      withFakeNotion(store, async (writes) => {
        const out = await syncLinearProjects([project("proj-1", "backlog")]);
        assertEqual(writes[0].op, "create");
        assertEqual(writes[0].databaseId, "fake-2027-projects");
        assertEqual(goneIds(writes).join(" "), "p26");
        assertEqual(out.retiredRows.length, 1);
      })
    );
  },
  async "a project with a 2027 row is always updated there, whatever its state"() {
    const { syncLinearProjects } = require("../src/workflows/linear-to-notion-projects");
    const store = {
      "fake-2026-projects": [projectRow("p26", "proj-2", "🔵 Doing")],
      "fake-2027-projects": [projectRow("p27", "proj-2", "🔵 Doing")],
    };
    await withToday("2027-01-03", () =>
      withFakeNotion(store, async (writes) => {
        await syncLinearProjects([project("proj-2", "completed", { "Completed At": "2027-01-05T12:00:00Z" })]);
        assertEqual(created(writes).length, 0);
        assertEqual(writes.filter((w) => w.pageId === "p27")[0].status, "🟢 Done");
        assertEqual(goneIds(writes).join(" "), "p26", "the leftover open 2026 row retires");
      })
    );
  },
  async "a finished project with only a 2026 row stays in 2026"() {
    const { syncLinearProjects } = require("../src/workflows/linear-to-notion-projects");
    const store = { "fake-2026-projects": [projectRow("p26", "proj-3", "🟢 Done")] };
    await withToday("2027-01-03", () =>
      withFakeNotion(store, async (writes) => {
        await syncLinearProjects([project("proj-3", "completed", { "Completed At": "2026-11-01T12:00:00Z" })]);
        assertEqual(created(writes).length, 0);
        assertEqual(goneIds(writes).length, 0);
      })
    );
  },
  async "a finished project with no row goes to its completed or canceled year"() {
    const { syncLinearProjects } = require("../src/workflows/linear-to-notion-projects");
    await withToday("2027-01-03", () =>
      withFakeNotion({}, async (writes) => {
        await syncLinearProjects([
          project("proj-4", "canceled", { "Canceled At": "2026-11-01T12:00:00Z" }),
          project("proj-5", "planned"),
        ]);
        assertEqual(created(writes).map((w) => w.databaseId).join(" "), "fake-2026-projects fake-2027-projects");
      })
    );
  },

  // ── Project updates ──
  async "a 2027 update on a project with only a 2026 row is saved in 2027, link empty, with a warning"() {
    const { syncLinearProjectUpdates } = require("../src/workflows/linear-to-notion-project-updates");
    const store = { "fake-2026-projects": [projectRow("p26", "proj-3", "🟢 Done")] };
    await withToday("2027-01-05", () =>
      withFakeNotion(store, async (writes) => {
        const out = await syncLinearProjectUpdates([
          { Id: "u-1", Project: "Project proj-3", "Project Id": "proj-3", Date: "2027-01-05", Health: "onTrack", URL: "u" },
        ]);
        assertEqual(created(writes).length, 1);
        assertEqual(created(writes)[0].databaseId, "fake-2027-projectUpdates");
        const rel = created(writes)[0].properties["💎 2027 Projects"];
        assert(rel, "relation uses the 2027 column name");
        assertEqual(rel.relation.length, 0, "link left empty");
        assertEqual(out.unlinked, 1);
        assert(/only has a 2026 row/.test(out.warnings[0]), out.warnings[0]);
      })
    );
  },
  async "a late-December update links the 2026 project row"() {
    const { syncLinearProjectUpdates } = require("../src/workflows/linear-to-notion-project-updates");
    const store = { "fake-2026-projects": [projectRow("p26-id", "proj-3", "🔵 Doing")] };
    await withToday("2027-01-05", () =>
      withFakeNotion(store, async (writes) => {
        await syncLinearProjectUpdates([
          { Id: "u-2", Project: "Project proj-3", "Project Id": "proj-3", Date: "2027-01-01", URL: "u" },
        ]);
        assertEqual(created(writes)[0].databaseId, "fake-2026-projectUpdates");
        assertEqual(created(writes)[0].properties["💎 2026 Projects"].relation[0].id, "p26id");
      })
    );
  },

  // ── Weeks rows ──
  "a date's week row comes from its own year's Weeks table"() {
    const { matchWeekRow } = require("../src/utils/week-rows");
    const wk = (id, t, start, end) => ({
      id,
      properties: { Week: title(t), "Date Range (SET)": { type: "date", date: { start, end } } },
    });
    const pages2026 = [wk("w52", "Week 52", "2026-12-20", "2026-12-26"), wk("w53", "Week 53", "2026-12-27", "2027-01-02")];
    assertEqual(matchWeekRow(pages2026, "2027-01-01", 2026).id, "w53");
    assertEqual(matchWeekRow(pages2026, "2027-01-01", 2026).number, 53);
    assert(throws(() => matchWeekRow(pages2026, "2027-01-03", 2026), /No week covering 2027-01-03/));
  },
};
