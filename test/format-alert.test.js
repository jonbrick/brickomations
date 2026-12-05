// Guards the phone text the watchdog sends (scripts/format-alert.js). Each case
// is one row of the map agreed Fri 2026-12-04, fed the raw error text the
// pipeline actually produced (from local/logs). Shape, one item per line:
//
//   ❌ <Job> <state>
//   <what happened>
//   Failed at <time>   |   Expected at <time>
//   <fix>

const { assert, assertEqual } = require("./helpers");
const { formatAlert, classify } = require("../scripts/format-alert");

// 7:02 PM Eastern; the formatter prints local time, so compare against what
// this machine renders for the same instant.
const AT = "2026-12-04T19:02:34-0500";
const clock = new Date("2026-12-04T19:02:34-05:00").toLocaleTimeString("en-US", {
  hour: "numeric",
  minute: "2-digit",
});

module.exports = {
  "iCloud eviction: names the file, says how to keep it local"() {
    const msg = formatAlert({
      job: "yarn-sync",
      state: "failed",
      at: AT,
      raw: "Failed: pull: exit 1: ❌ Error: Unknown system error -11: Unknown system error -11, open '/Users/jonathanbrick/projects/brickomations/data/collected.json'",
    });
    assertEqual(
      msg,
      `❌ Sync failed\niCloud offloaded collected.json\nFailed at ${clock}\nFix: Keep Downloaded on its folder`
    );
  },

  "iCloud eviction with no path still reads as iCloud"() {
    const { what } = classify("Unknown system error -11: Unknown system error -11, read");
    assertEqual(what, "iCloud offloaded a file");
  },

  "a Claude-written Cowork message about -11 is still iCloud"() {
    const { what } = classify(
      "brief 2026-12-04.json missing; upstream brickomations-daily-brief failed again (system error -11 read, iCloud file deadlock) - 2nd day running"
    );
    assertEqual(what, "iCloud offloaded a file");
  },

  "timeout: names the step and the limit"() {
    const r = classify(
      "Failed: update: killed by SIGTERM after 3min (last reached: Goal Themes: 0 written, 2 unchanged, 9 errors)"
    );
    assertEqual(r.what, "Goal Themes timed out (3 min)");
    assertEqual(r.fix, "Next run retries");
  },

  "timeout on a progress line strips the emoji and 'Refreshing'"() {
    const r = classify("killed by SIGTERM after 3min (last reached: ℹ️  Refreshing Work Google Calendar...)");
    assertEqual(r.what, "Work Google Calendar timed out (3 min)");
  },

  "service didn't respond"() {
    const r = classify("❌ Linear API request failed: timeout of 30000ms exceeded");
    assertEqual(r.what, "Linear didn't respond");
    assertEqual(r.fix, "Next run retries");
    assertEqual(
      classify("❌ Oura (Sleep) failed: Failed to fetch Oura sleep data: timeout of 30000ms exceeded").what,
      "Oura didn't respond"
    );
  },

  "Notion API error status"() {
    const r = classify(
      "❌ Error: Failed to query database with pagination: Request to Notion API failed with status: 400"
    );
    assertEqual(r.what, "Notion API error 400");
  },

  "Notion field renamed or removed"() {
    const r = classify(
      "❌ Work: Failed to update page: Exploration Tasks Complete is not a property that exists. Exploration Task Details is not a property that exists."
    );
    assertEqual(r.what, 'Notion field "Exploration Tasks Complete" is gone');
    assertEqual(r.fix, "Needs a code fix");
  },

  "Notion status option removed (escaped quotes from the ping JSON)"() {
    const r = classify(
      'Failed to update page: Invalid status option. Status option \\"🧊 Backlog\\" does not exist".'
    );
    assertEqual(r.what, 'Notion status "🧊 Backlog" is gone');
  },

  "login expired"() {
    const r = classify("❌ Withings: Refresh token expired or revoked");
    assertEqual(r.what, "Withings login expired");
    assertEqual(r.fix, "Fix: yarn tokens:setup");
  },

  "missing daily note gets the weekday"() {
    const msg = formatAlert({
      job: "cowork-evening-processor",
      state: "failed",
      at: AT,
      raw: "Error: No daily note found for 2026-12-04 in /Users/x/brickocampus/_daily",
    });
    assertEqual(msg, `❌ Evening processor failed\nNo daily note for Fri 2026-12-04\nFailed at ${clock}`);
  },

  "missing folder vs missing file"() {
    assertEqual(
      classify("❌ Error: ENOENT: no such file or directory, mkdir '/Users/x/vault/personal/goals'").what,
      "Folder not found: goals"
    );
    assertEqual(
      classify("ENOENT: no such file or directory, open '/Users/x/data/plan.json'").what,
      "File not found: plan.json"
    );
  },

  "didn't run: expected time, fix from the caller"() {
    const expected = Math.floor(new Date("2026-12-04T06:00:00-05:00").getTime() / 1000);
    const msg = formatAlert({
      job: "cowork-morning-brief",
      state: "didnt-run",
      at: String(expected),
      raw: "No run recorded",
      fix: "Mini asleep or Claude closed",
    });
    const six = new Date(expected * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    assertEqual(msg, `❌ Morning brief didn't run\nNo run recorded\nExpected at ${six}\nMini asleep or Claude closed`);
  },

  "Granola stalled: no time line when none given"() {
    const msg = formatAlert({
      job: "granola-sync",
      state: "stalled",
      raw: "No sync since 2:30 PM",
      fix: "Obsidian closed",
    });
    assertEqual(msg, "❌ Granola stalled\nNo sync since 2:30 PM\nObsidian closed");
  },

  "fallback strips the wrappers and caps at 100 characters"() {
    const r = classify("Failed: update: exit 1: ❌ Error: " + "x".repeat(200));
    assert(r.what.startsWith("xxx"), r.what);
    assertEqual(r.what.length, 100);
    assertEqual(r.fix, null);
  },

  "an empty fix suppresses the automatic one"() {
    const msg = formatAlert({ job: "yarn-sync", state: "failed", raw: "Unknown system error -11, read", fix: "" });
    assertEqual(msg, "❌ Sync failed\niCloud offloaded a file");
  },

  "failed with no message is just the first line and the time"() {
    assertEqual(formatAlert({ job: "pull-linear", state: "failed", at: AT }), `❌ Linear pull failed\nFailed at ${clock}`);
  },

  "unknown job names pass through"() {
    assert(formatAlert({ job: "new-job", state: "failed" }).startsWith("❌ new-job failed"));
  },
};
