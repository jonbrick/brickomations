#!/usr/bin/env node
/**
 * @layer 1 - Integration (CLI)
 *
 * One-time move into per-year folders (Rollover 2027, Problem 2). Moves
 * today's single-year files into the year they hold:
 *
 *   data/{plan,life,retro,summaries}.json    → data/<year>/
 *   personal/{retros,goals,high-level-goals,goal-themes}/*.md
 *                                            → personal/<type>/<year>/
 *   <brickography>/projects/<bucket>/*.md    → projects/<year>/<bucket>/
 *
 * Moves only (rename on the same disk), never copies or deletes. Before
 * moving it checks the data really is that year: plan.json's Week 01 and
 * last week must have that year's dates (2026: Sun 2025-12-28 and
 * Sun 2026-12-27 → Sat 2027-01-02). Anything already at a target stops
 * the run before the first move. Every move is written to a log; --undo
 * replays the log in reverse and sends the next year's folders (made by the
 * first pull after go-live) to the Trash.
 *
 * Usage:
 *   yarn migrate:years --year=2026 --dry-run
 *   yarn migrate:years --year=2026 --log=<backup-dir>/move-log.json
 *   yarn migrate:years --undo --log=<backup-dir>/move-log.json [--dry-run]
 *
 * BRICK_DATA_DIR, BRICK_VAULT_PERSONAL_DIR, BRICK_PROJECTS_DIR and
 * BRICK_TRASH_DIR point it at copies (tests, rehearsals).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const yearData = require("../src/utils/year-data");
const { parseWeekNumber, weeksInYear } = require("../src/utils/date");
const { findUnknownArgs } = require("../src/utils/cli-flags");

const MIRROR_TYPES = ["retros", "goals", "high-level-goals", "goal-themes"];
const BUCKETS = ["todo", "doing", "done"];

function vaultPersonalDir() {
  return (
    process.env.BRICK_VAULT_PERSONAL_DIR ||
    path.join(os.homedir(), "projects", "brickocampus", "personal")
  );
}

function projectsDir() {
  return (
    process.env.BRICK_PROJECTS_DIR ||
    path.join(path.dirname(fs.realpathSync(yearData.dataDir())), "projects")
  );
}

function trashDir() {
  return process.env.BRICK_TRASH_DIR || path.join(os.homedir(), ".Trash");
}

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Read a file fully (also makes iCloud download an evicted one). */
function readFully(file) {
  return fs.readFileSync(file);
}

/**
 * Problems with treating today's data/plan.json as `year` (empty = fine).
 * Pure apart from reading the file.
 */
function checkPlanYear(planFile, year) {
  const problems = [];
  let plan;
  try {
    plan = JSON.parse(readFully(planFile).toString("utf8"));
  } catch (err) {
    return [`can't read ${planFile}: ${err.message}`];
  }
  if (plan._meta && Number.isInteger(plan._meta.year) && plan._meta.year !== year) {
    problems.push(`plan.json says _meta.year ${plan._meta.year}, not ${year}`);
  }
  const weeks = plan.weeks || [];
  const last = weeksInYear(year);
  for (const wk of [1, last]) {
    const title = `Week ${String(wk).padStart(2, "0")}`;
    const row = weeks.find((w) => w.Week === title);
    const want = ymd(parseWeekNumber(wk, year).startDate);
    if (!row) problems.push(`plan.json has no "${title}" (${year} should end on Week ${last})`);
    else if (String(row["Date Range (SET)"] || "").slice(0, 10) !== want) {
      problems.push(`plan.json "${title}" starts ${row["Date Range (SET)"]}, but ${year}'s ${title} starts ${want}`);
    }
  }
  return problems;
}

/** Every move for `year`: [{kind, from, to}]. Only files, only flat folders. */
function plannedMoves(year) {
  const moves = [];
  const data = yearData.dataDir();
  for (const name of yearData.YEAR_FILES) {
    moves.push({ kind: "data", from: path.join(data, name), to: path.join(data, String(year), name) });
  }
  const vault = vaultPersonalDir();
  for (const type of MIRROR_TYPES) {
    const dir = path.join(vault, type);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      moves.push({ kind: type, from: path.join(dir, entry.name), to: path.join(dir, String(year), entry.name) });
    }
  }
  const projects = projectsDir();
  for (const bucket of BUCKETS) {
    const dir = path.join(projects, bucket);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      moves.push({
        kind: "projects",
        from: path.join(dir, entry.name),
        to: path.join(projects, String(year), bucket, entry.name),
      });
    }
  }
  return moves;
}

/** Problems that stop a move before anything moves (empty = fine). */
function preflight(moves, year) {
  const problems = [];
  const data = moves.filter((m) => m.kind === "data");
  for (const m of data) {
    if (!fs.existsSync(m.from)) problems.push(`missing ${m.from}`);
  }
  const planMove = data.find((m) => m.from.endsWith("plan.json"));
  if (planMove && fs.existsSync(planMove.from)) problems.push(...checkPlanYear(planMove.from, year));
  for (const m of moves) {
    if (fs.existsSync(m.to)) problems.push(`already there: ${m.to}`);
  }
  return problems;
}

function migrate({ year, logFile, dryRun }) {
  const moves = plannedMoves(year);
  const problems = preflight(moves, year);
  const counts = moves.reduce((acc, m) => ((acc[m.kind] = (acc[m.kind] || 0) + 1), acc), {});
  if (problems.length > 0) return { ok: false, problems, moves, counts };
  if (dryRun) return { ok: true, dryRun: true, moves, counts };

  // Every file is read once first, so an iCloud-evicted file is downloaded
  // before anything moves.
  for (const m of moves) readFully(m.from);

  const log = { year, startedAt: new Date().toISOString(), moves: [] };
  const writeLog = () => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, JSON.stringify(log, null, 2) + "\n");
  };
  writeLog();
  for (const m of moves) {
    fs.mkdirSync(path.dirname(m.to), { recursive: true });
    fs.renameSync(m.from, m.to);
    log.moves.push({ kind: m.kind, from: m.from, to: m.to });
    writeLog();
  }
  log.finishedAt = new Date().toISOString();
  writeLog();
  return { ok: true, moves, counts };
}

/**
 * A path in the Trash that doesn't exist yet: "<parent>-<folder>" (several
 * folders are all called 2027: data-2027, goals-2027, projects-2027…), then a
 * counter if that's taken.
 */
function trashTarget(src) {
  const base = `${path.basename(path.dirname(src))}-${path.basename(src)}`;
  const dir = trashDir();
  let target = path.join(dir, base);
  for (let n = 2; fs.existsSync(target); n++) target = path.join(dir, `${base} ${n}`);
  return target;
}

/**
 * Undo: put every logged file back, then send the next year's folders (the
 * ones a post-go-live pull and vault-sync made) to the Trash. Stops before
 * the first move if anything is in the way.
 */
function undo({ logFile, dryRun }) {
  const log = JSON.parse(fs.readFileSync(logFile, "utf8"));
  const year = log.year;
  const next = year + 1;
  const problems = [];
  const back = [...log.moves].reverse();
  for (const m of back) {
    if (!fs.existsSync(m.to)) problems.push(`not where the log says: ${m.to}`);
    if (fs.existsSync(m.from)) problems.push(`in the way: ${m.from}`);
  }
  const nextFolders = [
    yearData.yearDir(next),
    ...MIRROR_TYPES.map((t) => path.join(vaultPersonalDir(), t, String(next))),
    path.join(projectsDir(), String(next)),
  ].filter((p) => fs.existsSync(p));
  if (problems.length > 0) return { ok: false, problems };
  if (dryRun) return { ok: true, dryRun: true, back, nextFolders };

  for (const m of back) {
    fs.mkdirSync(path.dirname(m.from), { recursive: true });
    fs.renameSync(m.to, m.from);
  }
  // Remove the now-empty <year> folders the move made.
  const madeDirs = new Set(back.map((m) => path.dirname(m.to)));
  for (const dir of [...madeDirs].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(dir);
      const parent = path.dirname(dir);
      if (path.basename(parent) === String(year)) fs.rmdirSync(parent);
    } catch {
      // Not empty (something else was put there): left in place.
    }
  }
  const trashed = [];
  fs.mkdirSync(trashDir(), { recursive: true });
  for (const folder of nextFolders) {
    const target = trashTarget(folder);
    fs.renameSync(folder, target);
    trashed.push({ from: folder, to: target });
  }
  return { ok: true, back, trashed };
}

function main() {
  const args = process.argv.slice(2);
  const unknown = findUnknownArgs(args, ["--year", "--log", "--dry-run", "--undo"]);
  if (unknown.length > 0) {
    console.error(`❌ migrate:years doesn't take ${unknown.join(" ")}. Nothing moved.`);
    process.exit(1);
  }
  const dryRun = args.includes("--dry-run");
  const logArg = args.find((a) => a.startsWith("--log="));
  const logFile = logArg ? path.resolve(logArg.slice("--log=".length)) : null;

  if (args.includes("--undo")) {
    if (!logFile) {
      console.error("❌ --undo needs --log=<move-log.json>. Nothing moved.");
      process.exit(1);
    }
    const r = undo({ logFile, dryRun });
    if (!r.ok) {
      console.error("❌ Can't undo. Nothing moved:");
      for (const p of r.problems) console.error(`  - ${p}`);
      process.exit(1);
    }
    console.log(`${dryRun ? "Would put back" : "Put back"} ${r.back.length} files.`);
    const folders = dryRun ? r.nextFolders : r.trashed.map((t) => t.from);
    for (const f of folders) console.log(`  ${dryRun ? "would trash" : "trashed"}: ${f}`);
    return;
  }

  const year = yearData.parseYearFlag(process.argv);
  if (year === null) {
    console.error("❌ Name the year the files hold: --year=2026. Nothing moved.");
    process.exit(1);
  }
  if (!dryRun && !logFile) {
    console.error("❌ A real move needs --log=<backup-dir>/move-log.json. Nothing moved.");
    process.exit(1);
  }
  const r = migrate({ year, logFile, dryRun });
  console.log(`\nMove into ${year}/ folders${dryRun ? " (dry run, nothing moved)" : ""}:`);
  for (const [kind, n] of Object.entries(r.counts)) console.log(`  ${kind}: ${n} file(s)`);
  if (!r.ok) {
    console.error("\n❌ Stopped before the first move:");
    for (const p of r.problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  if (dryRun) {
    for (const m of r.moves.filter((m) => m.kind === "data")) console.log(`  ${m.from} → ${m.to}`);
    console.log(`\n${r.moves.length} moves. Rerun without --dry-run, with --log=…, to move.`);
  } else {
    console.log(`\n✅ ${r.moves.length} moves. Log: ${logFile}`);
  }
}

if (require.main === module) main();

module.exports = { checkPlanYear, plannedMoves, preflight, migrate, undo };
