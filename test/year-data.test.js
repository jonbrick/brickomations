// Guards Rollover 2027, Problem 2: 2026 and 2027 side by side.
//
// One folder per year (data/<year>/); the year of today's week is the
// default; nothing ever falls back to another year; a write to one year
// leaves the other byte-identical; pull fetches the right years around
// New Year; new rows belong to the year of their date's week; mirrors keep
// years in their own folders and --prune never crosses a year.

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { assert, assertEqual } = require("./helpers");
const { makeFixture, withEnv, hashFile, tmpDir } = require("./helpers-year-fixture");
const tables = require("../src/config/tables");
const yearData = require("../src/utils/year-data");
const { createYear } = require("../src/utils/push-creates");

const REPO = path.join(__dirname, "..");

function throwsLike(fn, pattern, label) {
  try {
    fn();
  } catch (err) {
    assert(pattern.test(err.message), `${label}: message ${JSON.stringify(err.message)} doesn't match ${pattern}`);
    return;
  }
  throw new Error(`${label}: expected an error`);
}

/** Run a repo script as a child process, with a fixture data folder. */
function run(script, args, env) {
  return spawnSync(process.execPath, [path.join(REPO, script), ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

const FIXTURE_TABLES = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "notion-tables.json"), "utf8")
);

module.exports = {
  // --- the year of today's week ---

  "year: currentYear follows the week, not the calendar, on the boundary": () => {
    const cases = [
      ["2026-12-29", 2026],
      ["2027-01-01", 2026],
      ["2027-01-02", 2026],
      ["2027-01-03", 2027],
      ["2027-01-30", 2027],
    ];
    for (const [day, want] of cases) {
      withEnv({ BRICK_TODAY: day }, () => assertEqual(tables.currentYear(), want, day));
    }
  },

  "year: --year flag parsing": () => {
    assertEqual(yearData.parseYearFlag(["node", "x"]), null);
    assertEqual(yearData.parseYearFlag(["node", "x", "--year=2026"]), 2026);
    throwsLike(() => yearData.parseYearFlag(["node", "x", "--year", "2026"]), /--year=/, "bare --year");
    throwsLike(() => yearData.parseYearFlag(["node", "x", "--year=26"]), /four-digit|YYYY|year/i, "2-digit");
    throwsLike(
      () => yearData.parseYearFlag(["node", "x", "--year=2026", "--year=2027"]),
      /given 2 times/,
      "repeated"
    );
    assertEqual(
      yearData.withoutYearFlag(["node", "x", "53", "--year=2026"]).join(" "),
      "node x 53"
    );
    withEnv({ BRICK_TODAY: "2027-01-05" }, () => {
      assertEqual(yearData.yearArg(["node", "x"]), 2027, "default = year of today's week");
      assertEqual(yearData.yearArg(["node", "x", "--year=2026"]), 2026, "flag wins");
    });
  },

  // --- loading: one year, never another ---

  "load: a missing year stops with the year and the pull command, no fallback": () => {
    const { dataDir } = makeFixture({ years: [2026] });
    withEnv({ BRICK_DATA_DIR: dataDir }, () => {
      assertEqual(yearData.load("plan.json", { year: 2026 })._meta.year, 2026);
      throwsLike(
        () => yearData.load("plan.json", { year: 2027 }),
        /No 2027 plan\.json.*yarn pull --year=2027.*Nothing falls back/,
        "missing 2027"
      );
      throwsLike(() => yearData.load("plan.json", {}), /four-digit year/, "no year");
      throwsLike(() => yearData.load("calendar.json", { year: 2026 }), /isn't a year file/, "shared file");
    });
  },

  "load: yearsOnDisk lists only year folders": () => {
    const { dataDir } = makeFixture();
    fs.mkdirSync(path.join(dataDir, "briefs"));
    withEnv({ BRICK_DATA_DIR: dataDir }, () => {
      assertEqual(yearData.yearsOnDisk().join(","), "2026,2027");
    });
  },

  "loadRange: a window across Sun 2027-01-03 reads both years and stamps each row": () => {
    const { dataDir } = makeFixture();
    withEnv({ BRICK_DATA_DIR: dataDir }, () => {
      const life = yearData.loadRange("life.json", "2026-12-29", "2027-01-05");
      assertEqual(life._years.join(","), "2026,2027");
      const byId = Object.fromEntries(life.tasks.map((t) => [t._notionId, t._year]));
      assertEqual(byId["t26-53"], 2026);
      assertEqual(byId["t27-01"], 2027);
      assertEqual(life._meta[2026].year, 2026);
      assertEqual(life._meta[2027].year, 2027);
    });
  },

  "loadRange: a missing neighbour year errors, or is reported with allowMissing": () => {
    const { dataDir } = makeFixture({ years: [2026] });
    withEnv({ BRICK_DATA_DIR: dataDir }, () => {
      throwsLike(() => yearData.loadRange("life.json", "2026-12-29", "2027-01-05"), /No 2027 life\.json/, "strict");
      const life = yearData.loadRange("life.json", "2026-12-29", "2027-01-05", { allowMissing: true });
      assertEqual(life._years.join(","), "2026");
      assertEqual(life._missing.join(","), "2027");
    });
  },

  "saveByYear: a 2026 edit changes 2026 only; 2027 stays byte-identical": () => {
    const { dataDir } = makeFixture();
    withEnv({ BRICK_DATA_DIR: dataDir }, () => {
      const f26 = yearData.dataPath("life.json", 2026);
      const f27 = yearData.dataPath("life.json", 2027);
      const before26 = hashFile(f26);
      const before27 = hashFile(f27);
      const life = yearData.loadRange("life.json", "2026-12-29", "2027-01-05");
      life.tasks.find((t) => t._notionId === "t26-53").Status = "🟢 Done";
      yearData.saveByYear("life.json", life);
      assert(hashFile(f26) !== before26, "2026 file should change");
      assertEqual(hashFile(f27), before27, "2027 file bytes");
      const saved = JSON.parse(fs.readFileSync(f26, "utf8"));
      assertEqual(saved.tasks.find((t) => t._notionId === "t26-53").Status, "🟢 Done");
      assert(saved.tasks.every((t) => !("_year" in t)), "_year is stripped");
      assertEqual(saved._meta.year, 2026, "own _meta kept");
    });
  },

  "saveByYear: a row with no _year stops the write": () => {
    const { dataDir } = makeFixture();
    withEnv({ BRICK_DATA_DIR: dataDir }, () => {
      const f26 = yearData.dataPath("life.json", 2026);
      const before = hashFile(f26);
      const life = yearData.loadRange("life.json", "2026-12-29", "2027-01-05");
      life.tasks.push({ Task: "orphan", "Due Date": "2026-12-30" });
      throwsLike(() => yearData.saveByYear("life.json", life), /has year undefined.*nothing written/, "missing _year");
      assertEqual(hashFile(f26), before, "nothing written");
    });
  },

  "week: Week 53 belongs to 2026 only": () => {
    yearData.assertWeekInYear(53, 2026);
    throwsLike(() => yearData.assertWeekInYear(53, 2027), /2027 has no Week 53 .*--year=2026/, "2027 wk 53");
  },

  "relationIds: reads the year-named relation of any year": () => {
    assertEqual(yearData.relationIds({ "⏰ 2026 Weeks": ["a"] }, "⏰ Weeks").join(), "a");
    assertEqual(yearData.relationIds({ "⏰ 2027 Weeks": ["b"] }, "⏰ Weeks").join(), "b");
    assertEqual(yearData.relationIds({}, "⏰ Weeks").length, 0);
  },

  // --- which years pull fetches ---

  "pullYears: the boundary dates fetch 2026 and 2027, never 2025": () => {
    const cases = [
      ["2026-12-29", "2026,2027"],
      ["2027-01-01", "2026,2027"],
      ["2027-01-02", "2026,2027"],
      ["2027-01-03", "2026,2027"],
      ["2027-01-30", "2026,2027"],
      ["2027-01-31", "2027"],
    ];
    for (const [day, want] of cases) {
      const { years, skipped } = yearData.pullYears(day);
      assertEqual(years.join(","), want, day);
      assert(!years.includes(2025), `${day}: 2025 is never pulled`);
      assert(skipped.every((s) => s.year !== 2026 && s.year !== 2027), `${day}: listed years aren't skipped`);
    }
    // Fri 2027-01-01's week window starts in 2026, whose previous year (2025)
    // isn't listed: it's skipped, not fetched.
    assertEqual(yearData.pullYears("2026-12-10").years.join(","), "2026", "mid-December");
  },

  "pullYears: with only 2026 listed, Sun 2027-01-03 stops": () => {
    const only2026 = { years: { 2026: FIXTURE_TABLES.years["2026"] } };
    try {
      tables._resetTables(only2026);
      const { years, skipped } = yearData.pullYears("2027-01-02");
      assertEqual(years.join(","), "2026", "Sat 2027-01-02");
      assertEqual(skipped.map((s) => s.year).join(","), "2027", "2027 skipped, not fetched");
      throwsLike(() => yearData.pullYears("2027-01-03"), /2027 .*isn't in the Notion tables file/, "Sun 2027-01-03");
    } finally {
      tables._resetTables();
    }
  },

  // --- new rows go to the year of their date's week ---

  "new rows: the year of the date's week, folder mismatch is a problem": () => {
    const task = (due) => ({ Task: `t ${due}`, "Due Date": due, _create: true });
    const ok26 = yearData.createYearProblems(
      [{ record: task("2026-12-31"), configKey: "tasks", section: "life.json tasks", dateKey: "Due Date" }],
      2026,
      createYear
    );
    assertEqual(ok26.length, 0, "Thu 2026-12-31 in 2026");
    const ok27 = yearData.createYearProblems(
      [{ record: task("2027-01-04"), configKey: "tasks", section: "life.json tasks", dateKey: "Due Date" }],
      2027,
      createYear
    );
    assertEqual(ok27.length, 0, "Mon 2027-01-04 in 2027");
    const bad = yearData.createYearProblems(
      [{ record: task("2027-01-01"), configKey: "tasks", section: "life.json tasks", dateKey: "Due Date" }],
      2027,
      createYear
    );
    assertEqual(bad.length, 1, "Fri 2027-01-01 in 2027");
    assert(/belongs to 2026.*data\/2027/.test(bad[0]), bad[0]);
    withEnv({ BRICK_TODAY: "2027-01-05" }, () => {
      assertEqual(createYear({ Task: "undated" }, "tasks"), 2027, "undated → current year");
    });
  },

  "new rows: push stops before anything is pushed when a row is in the wrong folder": () => {
    const { dataDir } = makeFixture();
    const lifeFile = path.join(dataDir, "2027", "life.json");
    const life = JSON.parse(fs.readFileSync(lifeFile, "utf8"));
    life.tasks.push({ Task: "Fri 2027-01-01 thing", "Due Date": "2027-01-01", Status: "🟢 Done", _create: true });
    fs.writeFileSync(lifeFile, JSON.stringify(life, null, 2));
    const before = hashFile(lifeFile);
    const r = run("cli/push.js", ["--auto", "--only=tasks", "--year=2027"], {
      BRICK_DATA_DIR: dataDir,
      BRICK_TODAY: "2027-01-05",
      NOTION_TOKEN: "not-a-real-token",
    });
    assertEqual(r.status, 1, `exit code (stderr: ${r.stderr.slice(0, 300)})`);
    assert(/New rows in the wrong year's folder .*Nothing pushed/s.test(r.stderr), r.stderr);
    assert(/belongs to 2026/.test(r.stderr), r.stderr);
    assert(!/Pushing/.test(r.stdout), "spinner never started");
    assertEqual(hashFile(lifeFile), before, "file untouched");
  },

  // --- bundles pick the right year when both have Week 01 / 01. Jan ---

  "bundles: Week 01 and 01. Jan come from the chosen year": () => {
    const { dataDir } = makeFixture();
    withEnv({ BRICK_DATA_DIR: dataDir, BRICK_TODAY: "2027-01-05" }, () => {
      const { buildBundle } = require("../cli/plan-bundle");
      const b27 = buildBundle(1, 2027);
      assertEqual(b27.year, 2027);
      assertEqual(b27.week.start || b27.week["Date Range (SET)"] || b27.start, "2027-01-03", "2027 Week 01");
      const b26 = buildBundle(1, 2026);
      assertEqual(b26.year, 2026);
      assertEqual(b26.week.start || b26.week["Date Range (SET)"] || b26.start, "2025-12-28", "2026 Week 01");

      const { buildMonthBundle } = require("../cli/month-bundle");
      const m27 = buildMonthBundle(1, 2027);
      const m26 = buildMonthBundle(1, 2026);
      assertEqual(m27.year, 2027);
      assertEqual(m26.year, 2026);
      const recapTitle = (b) => JSON.stringify(b);
      assert(recapTitle(m27).includes("w27-01") && !recapTitle(m27).includes("w26-01"), "2027 Jan weeks");
      assert(recapTitle(m26).includes("w26-01") && !recapTitle(m26).includes("w27-01"), "2026 Jan weeks");
    });
  },

  "bundles: Week 53 retro and December recap read 2026; Week 53 of 2027 stops": () => {
    const { dataDir } = makeFixture();
    withEnv({ BRICK_DATA_DIR: dataDir, BRICK_TODAY: "2027-01-05" }, () => {
      const { buildWeekRetroBundle, buildMonthRetroBundle } = require("../cli/retro-bundle");
      const w53 = buildWeekRetroBundle(53, 2026);
      assertEqual(w53.year, 2026);
      assert(JSON.stringify(w53).includes("2026-12-27") && JSON.stringify(w53).includes("2027-01-02"), "53 dates");
      throwsLike(() => buildWeekRetroBundle(53, 2027), /2027 has no Week 53/, "no year → 2027");
      const dec = buildMonthRetroBundle(12, 2026);
      assertEqual(dec.year, 2026);
      assertEqual(dec.recap.personal["Month Recap"], "12. Dec Personal Recap", "December 2026 recap row");
      assertEqual(dec.month.end, "2027-01-02", "December ends with Week 53");
    });
  },

  "scripts: retro-weeks and recap-months read the chosen year": () => {
    const { dataDir } = makeFixture();
    const env = { BRICK_DATA_DIR: dataDir, BRICK_TODAY: "2027-01-05" };
    const w = run("scripts/retro-weeks.js", ["personal", "--year=2026"], env);
    assertEqual(w.status, 0, w.stderr);
    assert(/Week 53 \(2026-12-27 to 2027-01-02\)/.test(w.stdout), w.stdout);
    const m = run("scripts/recap-months.js", ["personal", "--year=2026"], env);
    assertEqual(m.status, 0, m.stderr);
    assert(/12\. Dec Personal Recap/.test(m.stdout), m.stdout);
    const w27 = run("scripts/retro-weeks.js", ["personal"], env);
    assertEqual(w27.status, 0, w27.stderr);
    assert(/^2027 weeks/m.test(w27.stdout) && !/Week 53/.test(w27.stdout), w27.stdout);
  },

  // --- mirrors: each year in its own folder; prune never crosses a year ---

  "vault-sync: 2027 never overwrites 2026, links carry the year folder": () => {
    const { dataDir, root } = makeFixture();
    const vault = path.join(root, "vault-personal");
    const projects = path.join(root, "projects");
    const env = { BRICK_DATA_DIR: dataDir, BRICK_VAULT_PERSONAL_DIR: vault, BRICK_PROJECTS_DIR: projects };
    const r = run("cli/vault-sync.js", [], env);
    assertEqual(r.status, 0, r.stderr + r.stdout);
    for (const y of [2026, 2027]) {
      assert(fs.existsSync(path.join(vault, "retros", String(y), "week-01.md")), `${y} week-01`);
      assert(fs.existsSync(path.join(vault, "goals", String(y), "be-healthy.md")), `${y} goal`);
      assert(fs.existsSync(path.join(projects, String(y), "doing", "Shared title.md")), `${y} project`);
    }
    assert(!fs.existsSync(path.join(vault, "retros", "week-01.md")), "nothing flat");
    const goal27 = fs.readFileSync(path.join(vault, "goals", "2027", "be-healthy.md"), "utf8");
    assert(goal27.includes("[[personal/high-level-goals/2027/health|health]]"), goal27);
    assert(goal27.includes('notion_id: "g27"'), "2027 goal content");
    const goal26 = fs.readFileSync(path.join(vault, "goals", "2026", "be-healthy.md"), "utf8");
    assert(goal26.includes('notion_id: "g26"'), "2026 goal untouched by 2027");
  },

  "vault-sync: --prune works one year at a time and refuses an empty year": () => {
    const { dataDir, root } = makeFixture();
    const vault = path.join(root, "vault-personal");
    const projects = path.join(root, "projects");
    const env = { BRICK_DATA_DIR: dataDir, BRICK_VAULT_PERSONAL_DIR: vault, BRICK_PROJECTS_DIR: projects };
    assertEqual(run("cli/vault-sync.js", [], env).status, 0, "first sync");
    const files26 = [
      path.join(vault, "retros", "2026", "week-01.md"),
      path.join(vault, "goals", "2026", "be-healthy.md"),
      path.join(projects, "2026", "doing", "Shared title.md"),
    ];
    const hashes26 = files26.map(hashFile);

    // 2027 loses its goal in Notion; its mirror goes, 2026's same-slug file stays.
    const life27 = path.join(dataDir, "2027", "life.json");
    const l = JSON.parse(fs.readFileSync(life27, "utf8"));
    l.goals = [];
    l.personalProjects = [];
    fs.writeFileSync(life27, JSON.stringify(l));
    const p = run("cli/vault-sync.js", ["--prune"], env);
    assertEqual(p.status, 0, p.stderr + p.stdout);
    assert(!fs.existsSync(path.join(vault, "goals", "2027", "be-healthy.md")), "2027 orphan pruned");
    assert(!fs.existsSync(path.join(projects, "2027", "doing", "Shared title.md")), "2027 project orphan pruned");
    files26.forEach((f, i) => assertEqual(hashFile(f), hashes26[i], f));

    // An empty 2026 retro.json: prune refuses 2026, deletes nothing there.
    fs.writeFileSync(path.join(dataDir, "2026", "retro.json"), JSON.stringify({ _meta: { year: 2026 }, personalWeekly: [], workWeekly: [] }));
    const e = run("cli/vault-sync.js", ["--prune"], env);
    assert(/2026: retro\.json is empty — nothing pruned for 2026/.test(e.stdout), e.stdout);
    files26.forEach((f) => assert(fs.existsSync(f), `kept ${f}`));
  },

  // --- the one-time move into 2026/ ---

  "migrate:years: checks the year, moves, and undoes to the Trash": () => {
    const root = tmpDir("migrate");
    const dataDir = path.join(root, "data");
    const vault = path.join(root, "vault-personal");
    const projects = path.join(root, "projects");
    const trash = path.join(root, "trash");
    fs.mkdirSync(dataDir, { recursive: true });
    const { data2026 } = require("./helpers-year-fixture");
    const d = data2026();
    for (const [k, v] of Object.entries(d)) fs.writeFileSync(path.join(dataDir, `${k}.json`), JSON.stringify(v));
    fs.writeFileSync(path.join(dataDir, "calendar.json"), "{}");
    fs.mkdirSync(path.join(vault, "retros"), { recursive: true });
    fs.writeFileSync(path.join(vault, "retros", "week-53.md"), "---\nnotion_id: \"pr26-53\"\n---\n");
    fs.mkdirSync(path.join(projects, "doing"), { recursive: true });
    fs.writeFileSync(path.join(projects, "doing", "Shared title.md"), "x");
    const env = { BRICK_DATA_DIR: dataDir, BRICK_VAULT_PERSONAL_DIR: vault, BRICK_PROJECTS_DIR: projects, BRICK_TRASH_DIR: trash };
    const planHash = hashFile(path.join(dataDir, "plan.json"));

    const wrong = run("cli/migrate-years.js", ["--year=2027", "--dry-run"], env);
    assertEqual(wrong.status, 1, "2027 is refused");
    assert(/Week 01.*starts 2025-12-28, but 2027's Week 01 starts 2027-01-03/.test(wrong.stderr), wrong.stderr);

    const dry = run("cli/migrate-years.js", ["--year=2026", "--dry-run"], env);
    assertEqual(dry.status, 0, dry.stderr);
    assert(fs.existsSync(path.join(dataDir, "plan.json")), "dry run moves nothing");

    const log = path.join(root, "backup", "move-log.json");
    const go = run("cli/migrate-years.js", ["--year=2026", `--log=${log}`], env);
    assertEqual(go.status, 0, go.stderr);
    assertEqual(hashFile(path.join(dataDir, "2026", "plan.json")), planHash, "moved, same bytes");
    assert(fs.existsSync(path.join(vault, "retros", "2026", "week-53.md")), "retro moved");
    assert(fs.existsSync(path.join(projects, "2026", "doing", "Shared title.md")), "project moved");
    assert(fs.existsSync(path.join(dataDir, "calendar.json")), "shared file stays");
    assertEqual(JSON.parse(fs.readFileSync(log, "utf8")).moves.length, 6, "log: 4 data + 1 retro + 1 project");

    const again = run("cli/migrate-years.js", ["--year=2026", "--dry-run"], env);
    assertEqual(again.status, 1, "second run stops (files gone)");

    // A 2027 pull happened after go-live; undo puts 2026 back and trashes 2027.
    fs.mkdirSync(path.join(dataDir, "2027"));
    fs.writeFileSync(path.join(dataDir, "2027", "plan.json"), "{}");
    fs.mkdirSync(path.join(vault, "retros", "2027"));
    fs.writeFileSync(path.join(vault, "retros", "2027", "week-01.md"), "x");
    fs.mkdirSync(path.join(projects, "2027", "doing"), { recursive: true });
    fs.mkdirSync(trash, { recursive: true });
    fs.mkdirSync(path.join(trash, "data-2027")); // already in the Trash from an earlier try
    const undo = run("cli/migrate-years.js", ["--undo", `--log=${log}`], env);
    assertEqual(undo.status, 0, undo.stderr);
    assertEqual(hashFile(path.join(dataDir, "plan.json")), planHash, "back in place");
    assert(fs.existsSync(path.join(vault, "retros", "week-53.md")), "retro back");
    assert(fs.existsSync(path.join(projects, "doing", "Shared title.md")), "project back");
    assert(!fs.existsSync(path.join(dataDir, "2026")), "empty 2026 folder removed");
    assert(!fs.existsSync(path.join(dataDir, "2027")), "2027 folder gone from data/");
    assert(!fs.existsSync(path.join(vault, "retros", "2027")), "2027 retros gone from the vault");
    const trashed = fs.readdirSync(trash).sort().join(",");
    assertEqual(trashed, "data-2027,data-2027 2,projects-2027,retros-2027", "2027 folders are in the Trash, not deleted");
  },

  // --- guard: only the loader names the year files' paths ---

  "guard: no code outside the loader builds a path to the four year files": () => {
    // git grep exits 1 when nothing matches: that's the pass.
    const r = spawnSync(
      "git",
      ["grep", "-nE", String.raw`(\.\./data/|"data", ")(plan|life|retro|summaries)\.json|data/(plan|life|retro|summaries)\.json["'\x60]`, "--", "cli", "src", "scripts", "lambda"],
      { cwd: REPO, encoding: "utf8" }
    );
    assert(r.status === 0 || r.status === 1, `git grep failed: ${r.stderr}`);
    const out = (r.stdout || "").trim();
    assertEqual(out, "", "paths outside src/utils/year-data.js");
  },
};
