// Guards /reset-today's window, task selection, block verdicts, and the
// life.json edits reset:apply makes before `yarn push --only=tasks`.

const { assert, assertEqual } = require("./helpers");
const {
  DONE_STATUS,
  todayString,
  resetWindow,
  openTasks,
  plannedBlocks,
  numberItems,
  applyTaskAnswers,
  openEntries,
  applyEntryAnswers,
  applyCreateAnswers,
  WONT_DO_STATUS,
} = require("../src/workflows/reset-today");
const { findActual } = require("../src/utils/planned-events");
const { applyPlannedAction } = require("../src/workflows/planned-event-actions");

const WINDOW = { start: "2026-11-08", end: "2026-11-14" };

function task(fields) {
  return { _titleKey: "Task", Status: "🔴 To Do", "Linear ID": "", "Linear URL": null, ...fields };
}

function event(id, summary, start) {
  return { id, summary, start: { dateTime: start }, end: { dateTime: start } };
}

module.exports = {
  "window is the past 7 days through yesterday, across week boundaries": () => {
    const w = resetWindow("2026-11-15");
    assertEqual(w.start, "2026-11-08");
    assertEqual(w.end, "2026-11-14");
    const wed = resetWindow("2026-11-18");
    assertEqual(wed.start, "2026-11-11");
    assertEqual(wed.end, "2026-11-17");
  },

  "--from overrides the default: from that day through yesterday": () => {
    const w = resetWindow("2026-12-14", "2026-12-01");
    assertEqual(w.start, "2026-12-01");
    assertEqual(w.end, "2026-12-13");
    for (const bad of ["12/01", "2026-12-14", "2026-12-20"]) {
      let threw = false;
      try { resetWindow("2026-12-14", bad); } catch { threw = true; }
      assertEqual(threw, true, `--from ${bad} should be refused`);
    }
  },

  "today is New York's date, not UTC's": () => {
    // 02:00 UTC Mon = 21:00 Sun in New York
    assertEqual(todayString(new Date("2026-11-16T02:00:00Z")), "2026-11-15");
  },

  "open tasks: in window, not Done, not [DELETE], oldest first": () => {
    const tasks = [
      task({ _notionId: "a", Task: "Laundry", "Due Date": "2026-11-14", Status: "🔵 Doing" }),
      task({ _notionId: "b", Task: "Retro", "Due Date": "2026-11-14", Status: DONE_STATUS }),
      task({ _notionId: "c", Task: "Today's thing", "Due Date": "2026-11-15" }),
      task({ _notionId: "d", Task: "Old", "Due Date": "2026-11-07" }),
      task({ _notionId: "e", Task: "[DELETE] Dupe", "Due Date": "2026-11-10" }),
      task({ _notionId: "f", Task: "Icons", "Due Date": "2026-11-09", "Linear ID": "PD-650", "Linear URL": "https://x" }),
    ];
    const open = openTasks(tasks, WINDOW);
    assertEqual(open.map((t) => t.notionId).join(","), "f,a");
    assertEqual(open[0].source, "PD-650");
    assertEqual(open[1].source, "Notion");
  },

  "block verdicts: actual → done, manual → ask, auto without actual → not done": () => {
    const calendarData = {
      workout: [{ summary: "💪 Afternoon Workout", start: "2026-11-14T16:39:00-05:00" }],
      cooking: [],
    };
    const events = [
      event("1", "Planned: Workout", "2026-11-14T11:30:00-05:00"),
      event("2", "Planned: Workout", "2026-11-13T07:00:00-05:00"),
      event("3", "Planned: Cook — chili", "2026-11-12T18:00:00-05:00"),
      event("4", "Planned: Workout", "2026-11-15T07:00:00-05:00"),
    ];
    const blocks = plannedBlocks(events, calendarData, WINDOW);
    assertEqual(blocks.map((b) => `${b.id}:${b.verdict}`).join(","), "3:ask,2:open,1:done");
    assertEqual(blocks[2].actual.summary, "💪 Afternoon Workout");
  },

  "findActual matches on the local date only": () => {
    const data = { workout: [{ summary: "Run", start: "2026-11-14T23:30:00-05:00" }] };
    assert(findActual(data, "workout", "2026-11-14"));
    assertEqual(findActual(data, "workout", "2026-11-15"), null);
    assertEqual(findActual(data, "unknown", "2026-11-14"), null);
  },

  "items are numbered: tasks 1..n, blocks fresh from 1": () => {
    const { tasks, blocks } = numberItems([{ title: "a" }, { title: "b" }], [{ id: "x" }]);
    assertEqual(tasks[1].n, 2);
    assertEqual(blocks[0].n, 1);
  },

  "applyTaskAnswers edits Due Date and Status, skips Linear-born and bad dates": () => {
    const life = [
      task({ _notionId: "a", Task: "Laundry", "Due Date": "2026-11-14", Status: "🔵 Doing" }),
      task({ _notionId: "b", Task: "Book travel", "Due Date": "2026-11-14" }),
      task({ _notionId: "f", Task: "Icons", "Due Date": "2026-11-09", "Linear ID": "PD-650" }),
      task({ _notionId: "g", Task: "Plan", "Due Date": "2026-11-14" }),
    ];
    const { changes, skipped } = applyTaskAnswers(life, [
      { n: 1, notionId: "a", title: "Laundry", action: "done" },
      { n: 2, notionId: "b", title: "Book travel", action: "date", date: "2026-11-15" },
      { n: 3, notionId: "f", title: "Icons", action: "date", date: "2026-11-15" },
      { n: 4, notionId: "g", title: "Plan", action: "date", date: "Sun" },
      { n: 5, notionId: "a", title: "Laundry", action: "done", applied: "earlier" },
      { n: 6, notionId: "zz", title: "Gone", action: "done" },
    ]);
    assertEqual(changes.length, 2);
    assertEqual(life[0].Status, DONE_STATUS);
    assertEqual(life[1]["Due Date"], "2026-11-15");
    assertEqual(life[1].Status, "🔴 To Do");
    assertEqual(life[2]["Due Date"], "2026-11-09");
    assertEqual(life[3]["Due Date"], "2026-11-14");
    assertEqual(skipped.map((s) => s.n).join(","), "3,4,6");
  },

  "applyCreateAnswers stages new done rows marked _create; skips dupes, bad input, applied": () => {
    const life = [task({ _notionId: "a", Task: "Dinner at Naya", "Due Date": "2026-11-12", Status: DONE_STATUS })];
    const { changes, skipped } = applyCreateAnswers(life, [
      { n: 1, action: "create", title: "Drinks with Nick", date: "2026-11-13", category: "🍻 Interpersonal" },
      { n: 2, action: "create", title: "Cooked chili", date: "2026-11-11", category: "🌱 Personal", personalCategory: "🍗 Cooking" },
      { n: 3, action: "create", title: "dinner at naya ", date: "2026-11-12", category: "🌱 Personal" },
      { n: 4, action: "create", title: "Bad date", date: "Wed", category: "🌱 Personal" },
      { n: 5, action: "create", title: "No category", date: "2026-11-11" },
      { n: 6, action: "create", title: "Already done", date: "2026-11-11", category: "🌱 Personal", applied: "earlier" },
      { n: 7, action: "create", title: "Drinks with Nick", date: "2026-11-13", category: "🍻 Interpersonal" },
    ]);
    assertEqual(changes.map((c) => c.n).join(","), "1,2");
    assertEqual(skipped.map((s) => s.n).join(","), "3,4,5,7");
    assertEqual(life.length, 3);
    const chili = life[2];
    assert(chili._create === true && !chili._notionId, "staged for create, no id");
    assertEqual(chili.Status, DONE_STATUS);
    assertEqual(chili["PERSONAL Category"], "🍗 Cooking");
    assertEqual(chili._propertyTypes.Task, "title");
    assertEqual(chili._propertyTypes["Due Date"], "date");
    assertEqual(changes[1].category, "🌱 Personal / 🍗 Cooking");
  },

  "open entries: past their last day, not settled; a trip under way is not stale": () => {
    const events = [
      { _notionId: "e1", _titleKey: "Event Name", "Event Name": "Therapy", Status: "🟡 Scheduled", Date: "2026-11-13" },
      { _notionId: "e2", _titleKey: "Event Name", "Event Name": "Game", Status: "🟢 Done", Date: "2026-11-05T20:15:00.000-05:00" },
      { _notionId: "e3", _titleKey: "Event Name", "Event Name": "Skipped", Status: "🛑 Won't Do", Date: "2026-11-10" },
      { _notionId: "e4", _titleKey: "Event Name", "Event Name": "MNF", Status: "🟡 Scheduled", Date: "2026-11-16T20:15:00.000-05:00" },
    ];
    const trips = [
      { _notionId: "t1", _titleKey: "Trip Name", "Trip Name": "Baltimore", Status: "🟠 To Book", Date: "2026-11-13", "Date End": "2026-11-16" },
      { _notionId: "t2", _titleKey: "Trip Name", "Trip Name": "Philly", Status: "🟡 Scheduled", Date: "2026-11-09", "Date End": "2026-11-10" },
    ];
    const open = openEntries(events, trips, WINDOW);
    assertEqual(open.map((e) => e.notionId).join(","), "t2,e1");
    assertEqual(open[0].kind, "trip");
    assertEqual(open[0].dateEnd, "2026-11-10");
  },

  "applyEntryAnswers: done, won't do, and re-dates that keep time and range length": () => {
    const events = [
      { _notionId: "e1", Status: "🟡 Scheduled", Date: "2026-11-13" },
      { _notionId: "e2", Status: "🟡 Scheduled", Date: "2026-11-12T19:00:00.000-05:00" },
      { _notionId: "e3", Status: "🟠 To Book", Date: "2026-11-11" },
    ];
    const trips = [{ _notionId: "t1", Status: "🟡 Scheduled", Date: "2026-11-09", "Date End": "2026-11-10" }];
    const { changes, skipped } = applyEntryAnswers(events, trips, [
      { n: 1, notionId: "e1", title: "Therapy", action: "done" },
      { n: 2, notionId: "e2", title: "Dinner", action: "date", date: "2026-11-18" },
      { n: 3, notionId: "e3", title: "Show", action: "wontdo" },
      { n: 4, notionId: "t1", title: "Philly", action: "date", date: "2026-11-22" },
      { n: 5, notionId: "e1", title: "Therapy", action: "date", date: "soon" },
    ]);
    assertEqual(changes.length, 4);
    assertEqual(events[0].Status, DONE_STATUS);
    assertEqual(events[1].Date, "2026-11-18T19:00:00.000-05:00");
    assertEqual(events[2].Status, WONT_DO_STATUS);
    assertEqual(trips[0].Date, "2026-11-22");
    assertEqual(trips[0]["Date End"], "2026-11-23");
    assertEqual(skipped.map((s) => s.n).join(","), "5");
  },

  "planned action: never touches an event that isn't a live Planned: placeholder": async () => {
    const calls = [];
    const svc = {
      getEvent: async (cal, id) =>
        ({ real: { summary: "Dinner with Mom", status: "confirmed" }, gone: { summary: "Planned: X", status: "cancelled" } })[id] || null,
      deleteEvent: async (...a) => calls.push(["delete", ...a]),
      createEvent: async (...a) => calls.push(["create", ...a]),
    };
    for (const id of ["real", "gone", "missing"]) {
      const r = await applyPlannedAction(svc, "main", { id, action: "delete" });
      assertEqual(r.result, "skipped");
    }
    assertEqual(calls.length, 0);
  },

  "planned action: reschedule creates the new slot, then deletes the old": async () => {
    const calls = [];
    const svc = {
      getEvent: async () => ({ summary: "Planned: Workout", status: "confirmed", start: {}, end: {} }),
      deleteEvent: async (cal, id) => calls.push(`delete ${id}`),
      createEvent: async (cal, ev) => calls.push(`create ${ev.summary} ${ev.start.dateTime}`),
    };
    const r = await applyPlannedAction(svc, "main", {
      id: "e1",
      action: "reschedule",
      newStart: "2026-11-15T18:00:00-05:00",
      newEnd: "2026-11-15T19:00:00-05:00",
    });
    assertEqual(r.result, "rescheduled");
    assertEqual(calls.join(" | "), "create Planned: Workout 2026-11-15T18:00:00-05:00 | delete e1");

    const dry = [];
    svc.deleteEvent = async () => dry.push("x");
    svc.createEvent = async () => dry.push("x");
    await applyPlannedAction(svc, "main", { id: "e1", action: "delete" }, { dryRun: true });
    assertEqual(dry.length, 0);
  },
};
