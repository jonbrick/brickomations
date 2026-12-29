// The rollover dry run's write guard: once loaded, a process can only read.
// Runs the guard in a child process so this test process stays unpatched.

const path = require("path");
const os = require("os");
const fs = require("fs");
const { spawnSync } = require("child_process");
const { assert, assertEqual } = require("./helpers");
const { notionAllowed, isMutation, maskIds } = require("../src/utils/dry-run-guard");

const GUARD = path.join(__dirname, "..", "src", "utils", "dry-run-guard.js");

function guarded(script) {
  const r = spawnSync(process.execPath, ["-r", GUARD, "-e", script], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, ROLLOVER_DRY_RUN_GUARD: "1" },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

const tryIt = (expr) => `(async () => { try { await (${expr}); console.log("ALLOWED"); } catch (e) { console.log(e.code === "DRY_RUN_BLOCKED" ? "BLOCKED" : "OTHER " + e.message); } })()`;

module.exports = {
  "Notion: GET, queries and search pass; creates, updates and block edits don't"() {
    assert(notionAllowed("get", "pages/abc"));
    assert(notionAllowed("post", "databases/abc/query"));
    assert(notionAllowed("post", "search"));
    assert(!notionAllowed("post", "pages"));
    assert(!notionAllowed("patch", "pages/abc"));
    assert(!notionAllowed("patch", "blocks/abc/children"));
    assert(!notionAllowed("delete", "blocks/abc"));
  },

  "GraphQL mutation is told apart from a query"() {
    assert(isMutation({ query: "mutation { issueUpdate { success } }" }));
    assert(isMutation(JSON.stringify({ query: "  mutation X { a }" })));
    assert(!isMutation({ query: "query { viewer { id } }" }));
  },

  "Notion IDs are masked in guard messages"() {
    assertEqual(maskIds("x abcd1234-0000-4000-8000-00000000beef y"), "x abcd…beef y");
  },

  "a write into data/ (symlink to the live files) is blocked and leaves no file"() {
    const probe = path.join(__dirname, "..", "data", ".guard-test-probe");
    const r = guarded(tryIt(`require("fs").promises.writeFile(${JSON.stringify(probe)}, "x")`));
    assertEqual(r.out, "BLOCKED");
    assert(!fs.existsSync(probe));
    const r2 = guarded(`try { require("fs").writeFileSync(${JSON.stringify(probe)}, "x"); console.log("ALLOWED") } catch (e) { console.log(e.code) }`);
    assertEqual(r2.out, "DRY_RUN_BLOCKED");
    assert(!fs.existsSync(probe));
  },

  "a write under the OS temp folder is allowed"() {
    const probe = path.join(os.tmpdir(), `guard-test-${process.pid}.txt`);
    const r = guarded(`require("fs").writeFileSync(${JSON.stringify(probe)}, "x"); console.log("ALLOWED")`);
    assertEqual(r.out, "ALLOWED");
    fs.unlinkSync(probe);
  },

  "Notion create, Calendar delete, Linear mutation and spawning are blocked"() {
    const notion = guarded(tryIt(`new (require("@notionhq/client").Client)({ auth: "none" }).pages.create({ parent: { database_id: "x" }, properties: {} })`));
    assertEqual(notion.out, "BLOCKED");
    const google = guarded(tryIt(`new (require("gaxios").Gaxios)().request({ url: "https://www.googleapis.com/calendar/v3/calendars/c/events/e", method: "DELETE" })`));
    assertEqual(google.out, "BLOCKED");
    const linear = guarded(tryIt(`require("axios").post("https://api.linear.app/graphql", { query: "mutation { a }" })`));
    assertEqual(linear.out, "BLOCKED");
    const rawNotion = guarded(tryIt(`fetch("https://api.notion.com/v1/pages", { method: "POST", body: "{}" })`));
    assertEqual(rawNotion.out, "BLOCKED");
    const spawn = guarded(`try { require("child_process").execSync("true"); console.log("ALLOWED") } catch (e) { console.log(e.code) }`);
    assertEqual(spawn.out, "DRY_RUN_BLOCKED");
  },
};
