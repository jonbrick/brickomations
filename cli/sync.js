#!/usr/bin/env node

/**
 * Sync CLI
 * Runs the Brickomations pipeline: tokens:refresh → collect → update → summarize → aggregate → linear → pull → vault-sync
 * Called by launchd (one job per tier) or manually via `yarn sync`
 *
 * Tiers (--tier=…; launchd always passes one):
 *   morning   heavy — every step, full Linear pull (tasks + projects + team cache, own heartbeat). 5:20 AM
 *   evening   heavy — same steps as morning. 9:00 PM, done before the 9:15 PM evening render
 *   hourly    light — tokens → collect → update → linear tasks-only → pull → granola-logs. Every 2 hours
 *   (none)    every step with Linear tasks-only — manual runs and backfills
 *
 * Usage:
 *   yarn sync                                       # Run full pipeline for today (interactive where applicable)
 *   yarn sync --auto                                # Non-interactive — default ±3 day window
 *   yarn sync:morning | sync:evening | sync:hourly  # One tier (launchd adds --auto)
 *   yarn sync --auto --tier=hourly --dry-run        # Print a tier's steps and their commands; runs nothing
 *   yarn sync --date=YYYY-MM-DD                     # Backfill a single past day end-to-end
 *   yarn sync --from=YYYY-MM-DD --to=YYYY-MM-DD     # Backfill a date range; summarize/aggregate fire once per unique week/month touched
 *
 * `--date` and `--from`/`--to` are forwarded to every date-aware child step so
 * each child applies the range at its own granularity (day/week/month).
 * Range backfills bypass the 15-min wall-clock cap (manual run, not on the wakelock).
 */

// NOTE: Do NOT load dotenv here. Each step runs as a child process that inherits
// this process's env. dotenv won't override existing vars, so if we load .env here,
// child processes get stale tokens even after tokens:refresh updates .env.
const { execSync, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { parseDateRangeFromArgv, dateRangeFlags, defaultAutoRange } = require("../src/utils/cli");

const autoMode = process.argv.includes("--auto");
const dryRun = process.argv.includes("--dry-run");

const TIERS = ["morning", "evening", "hourly"];
const tierArg = process.argv.find((a) => a.startsWith("--tier="));
const tier = tierArg ? tierArg.slice("--tier=".length) : null;
if (tier !== null && !TIERS.includes(tier)) {
  console.error(`Invalid --tier value: "${tier}". Expected one of: ${TIERS.join(", ")}.`);
  process.exit(1);
}

const { range: explicitRange, error: rangeError } = parseDateRangeFromArgv(process.argv);
if (rangeError) {
  console.error(rangeError);
  process.exit(1);
}
const isBackfill = !!explicitRange;
// In --auto with no explicit --from/--to, fall back to a centralized week-aligned
// window (last + this + next week) so every date-scoped step shares one window
// definition instead of each computing its own. Explicit --from/--to backfills
// pass through unchanged and keep isBackfill semantics (wall-clock-timeout bypass
// + backfill log name). The forwarded `--auto --from --to` flag shape is the same
// one backfills already use, so the steps' range handling is unchanged.
const range = explicitRange || (autoMode ? defaultAutoRange() : null);

const projectDir = path.resolve(__dirname, "..");
const logDir = path.join(projectDir, "local", "logs");
const lockFile = path.join(projectDir, "local", "sync.lock");
const today = new Date().toISOString().slice(0, 10);
const logFile = path.join(
  logDir,
  isBackfill ? `daily-${today}-backfill-${range.from}_to_${range.to}.log` : `daily-${today}.log`
);

// Use process.execPath so launchd child processes find node
// (launchd's shell PATH doesn't include /opt/homebrew/bin)
const NODE = process.execPath;

const DEFAULT_TIMEOUT = 3 * 60 * 1000; // 3 minutes per step
const WALL_CLOCK_TIMEOUT = 15 * 60 * 1000; // 15 minutes total — caps the caffeinate wakelock so a runaway pipeline can't hold the mini awake forever. See ~/Documents/brickosystem/_automation/_automation-readme.md "Wakelock and timeout contract". Bypassed for --date/--from/--to backfills (manual runs, not on the wakelock).

const rangeFlag = dateRangeFlags(range);

// NOTE: `push` (local → Notion) is intentionally NOT in this pipeline. Nothing
// edits data/*.json between automated runs, so an auto push could only ever
// clobber Notion (the source of truth) with stale local state. `yarn push` is
// manual + push-skill invoked only. See harden-brickomations-sync-layer-brief §4a.4.
//
// Tiers: `heavy` steps run only in the morning/evening tiers (and untiered
// runs) — the rollups, mirrors and records nothing reads mid-day. The plan
// skills run `yarn pull --auto && yarn vault-sync` themselves before reading,
// so vault-sync lagging a few hours costs nothing. Every other step runs in
// every tier.
function buildSteps(tier, rangeFlag, node = NODE) {
  const heavyTier = tier === "morning" || tier === "evening";
  const all = [
    { name: "tokens:refresh", cmd: `${node} cli/tokens/refresh.js --auto` },
    { name: "collect", cmd: `${node} cli/collect-data.js --auto${rangeFlag}` },
    // Events/Trips sync their full DB every run (syncEntireDb); give this step
    // headroom over the 3-min default. 6 min was breached on 2026-08-12 once the
    // Events DB reached 207 events (~340s of unconditional re-writes) — see the
    // change-detection fast path in workflows/notion-databases-to-calendar.js,
    // which is the actual fix. This margin stays as a backstop for the daily
    // full-resync run, which still writes everything. The full resync itself is
    // keyed off local/last-full-resync (first run of the day), which is now the
    // 5:20 AM morning tier; later runs take the unchanged-records fast path.
    { name: "update", cmd: `${node} cli/update-calendar.js --auto${rangeFlag}`, timeout: 9 * 60 * 1000 },
    { name: "summarize", cmd: `${node} cli/summarize-week.js --auto${rangeFlag}`, heavy: true },
    { name: "aggregate", cmd: `${node} cli/aggregate-month.js --auto${rangeFlag}`, heavy: true },
    // Assigned Linear issues → Notion 2026 Tasks, so a ticket closed at 2 PM
    // reaches Notion by the next run. Runs before `pull` so the same run brings
    // the change down to data/life.json. Deliberately no ${rangeFlag} — the
    // default 21-day settled window. Morning/evening run the full pull (tasks +
    // projects + data/linearTeam.json) and it pings the pull-linear heartbeat
    // itself; every other run is --tasks-only, which never pings. `soft`: a
    // Linear failure is logged and the run moves on — it doesn't fail this run
    // or the yarn-sync heartbeat, so a Linear outage can't stale or alarm the
    // Notion/Calendar side (a failed full pull still alerts via pull-linear).
    // 4-min step timeout sits just above pull-linear's own 3-min wall-clock cap,
    // so its clearer message wins the race.
    {
      name: "linear",
      cmd: heavyTier ? `${node} cli/pull-linear.js` : `${node} cli/pull-linear.js --tasks-only`,
      soft: true,
      timeout: 4 * 60 * 1000,
    },
    // pull fetches the year files for every year the pull-years rule picks
    // (src/utils/year-data.js): two years around New Year, so a little more room.
    { name: "pull", cmd: `${node} cli/pull.js --auto`, timeout: 10 * 60 * 1000 },
    { name: "vault-sync", cmd: `${node} cli/vault-sync.js --auto`, heavy: true },
    // Trash every Granola Sync debug log but the newest — the watchdog reads only
    // that one, and the rest sync to every device via the vault's iCloud container.
    { name: "granola-logs", cmd: `${node} cli/rotate-granola-logs.js --auto` },
    // Deliberately no ${rangeFlag}: Daily Records doesn't backfill. The step's
    // own --auto window is fixed at yesterday→tomorrow (missing notes skip), so
    // the sync-wide 3-week window can't create rows for days whose notes only
    // exist because they always have. Runs after `pull` so plan.json is fresh
    // for the week relation.
    { name: "daily-records", cmd: `${node} cli/daily-records.js --auto`, heavy: true },
  ];
  return tier === "hourly" ? all.filter((s) => !s.heavy) : all;
}

const STEPS = buildSteps(tier, rangeFlag);

function log(message) {
  const line = message + "\n";
  if (autoMode) {
    fs.appendFileSync(logFile, line);
  } else {
    process.stdout.write(line);
  }
}

function cleanOldLogs() {
  try {
    const files = fs.readdirSync(logDir).filter((f) => f.startsWith("daily-") && f.endsWith(".log"));
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    for (const file of files) {
      const filePath = path.join(logDir, file);
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs < cutoff) {
        fs.unlinkSync(filePath);
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}


// Cap to keep heartbeat iMessages and console output readable.
function capDetail(text) {
  return text.length > 240 ? text.slice(0, 237) + "..." : text;
}

// Pull a one-line summary out of a failed step's output so failures surface
// without log-grepping. Prefers lines marked with ❌ / ✗ or "Error:/Failed:";
// falls back to the last few non-empty lines.
//
// A step killed by its timeout (SIGTERM) prints no error marker at all — its last
// output is simply the progress line it had reached, which is usually a ✅. Passing
// that through verbatim produced the 2026-08-12 alert that read
// "status=failed: ... ✅ 2 records → 11 synced". So signal kills describe themselves
// by the signal, and ✅ lines are never eligible as a failure explanation.
function extractErrorDetail(err, step) {
  const text = (err.stderr || err.stdout || err.message || "").toString();
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);

  if (err.signal) {
    const limitMin = Math.round((step?.timeout || DEFAULT_TIMEOUT) / 60000);
    const lastReached = lines[lines.length - 1];
    return capDetail(
      `killed by ${err.signal} after ${limitMin}min` +
        (lastReached ? ` (last reached: ${lastReached})` : "")
    );
  }

  if (lines.length === 0) return null;
  // ✗ is cli/pull.js's per-source failure marker; ❌ is used everywhere else.
  const failures = lines.filter(
    (l) =>
      l.includes("❌") ||
      l.includes("✗") ||
      /^(Error:|Failed:|TypeError:|ReferenceError:)/.test(l)
  );
  const picked =
    failures.length > 0
      ? failures
      : lines.filter((l) => !l.startsWith("✅")).slice(-3);
  if (picked.length === 0) return null;
  return capDetail(picked.join(" | "));
}

function sendNotification(title, message) {
  try {
    execSync(
      `osascript -e 'display notification "${message}" with title "${title}"'`,
      { stdio: "ignore" }
    );
  } catch {
    log("Warning: Failed to send notification");
  }
}

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireLock() {
  try {
    const content = fs.readFileSync(lockFile, "utf8").trim();
    const pid = parseInt(content, 10);
    if (pid && isProcessRunning(pid)) {
      return pid; // Another sync is running
    }
    // Stale lock — process is gone, clean up and continue
  } catch {
    // No lock file — good to go
  }
  fs.writeFileSync(lockFile, String(process.pid));
  return null;
}

function releaseLock() {
  try {
    fs.unlinkSync(lockFile);
  } catch {
    // Ignore — file may already be gone
  }
}

function printDryRun() {
  console.log(`[dry-run] tier ${tier || "none (full)"} — ${STEPS.length} steps, nothing run (no lock, no log, no heartbeat):`);
  STEPS.forEach((step, i) => {
    const cmd = step.cmd.replace(NODE, "node");
    const notes = [
      `timeout ${Math.round((step.timeout || DEFAULT_TIMEOUT) / 60000)}min`,
      step.soft ? "soft — a failure is logged, the run continues" : null,
    ].filter(Boolean).join("; ");
    console.log(`  ${i + 1}. ${step.name}: ${cmd}  (${notes})`);
  });
}

function main() {
  if (dryRun) {
    printDryRun();
    return;
  }

  // Ensure log directory exists
  fs.mkdirSync(logDir, { recursive: true });

  // Prevent concurrent syncs
  const runningPid = acquireLock();
  if (runningPid) {
    const msg = `Sync already running (PID ${runningPid}), skipping.`;
    if (autoMode) {
      fs.appendFileSync(logFile, msg + "\n");
    } else {
      console.log(msg);
    }
    process.exit(0);
  }

  if (autoMode) {
    cleanOldLogs();
  }

  if (range) {
    const label = isBackfill ? "backfill" : tier ? `auto, ${tier} tier` : "auto";
    const weekDesc = range.weeks.map((w) => `W${w.weekNumber}/${w.year}`).join(", ");
    const monthDesc = range.months.map((m) => `${m.month}/${m.year}`).join(", ");
    log(`=== Brickomations Run: ${new Date().toLocaleString()} [${label} ${range.from} → ${range.to}; weeks ${weekDesc}; months ${monthDesc}] ===`);
  } else {
    log(`=== Brickomations Run: ${new Date().toLocaleString()} ===`);
  }

  const errors = [];
  const errorDetails = {}; // step name → one-line failure summary
  const startTime = Date.now();

  for (const step of STEPS) {
    if (!isBackfill && Date.now() - startTime > WALL_CLOCK_TIMEOUT) {
      log(`ABORT: Wall-clock timeout (${WALL_CLOCK_TIMEOUT / 60000} min) exceeded before ${step.name}`);
      errors.push("wall-clock-timeout");
      break;
    }
    log(`--- ${step.name} ---`);
    try {
      const output = execSync(step.cmd, {
        cwd: projectDir,
        timeout: step.timeout || DEFAULT_TIMEOUT,
        encoding: "utf8",
        stdio: autoMode ? "pipe" : "inherit",
      });
      if (autoMode && output) {
        fs.appendFileSync(logFile, output);
      }
    } catch (err) {
      if (step.soft) {
        if (autoMode && err.stdout) fs.appendFileSync(logFile, err.stdout);
        if (autoMode && err.stderr) fs.appendFileSync(logFile, err.stderr);
        const detail = extractErrorDetail(err, step);
        const exitInfo = err.signal ? `signal ${err.signal}` : `exit code ${err.status}`;
        log(`WARN: ${step.name} failed (${exitInfo}), continuing${detail ? ` — ${detail}` : ""}`);
        continue;
      }
      errors.push(step.name);
      if (autoMode && err.stdout) {
        fs.appendFileSync(logFile, err.stdout);
      }
      if (autoMode && err.stderr) {
        fs.appendFileSync(logFile, err.stderr);
      }
      const detail = extractErrorDetail(err, step);
      const exitInfo = err.signal ? `signal ${err.signal}` : `exit code ${err.status}`;
      // Signal kills already name themselves ("killed by SIGTERM after Nmin");
      // exit-code failures get the code prefixed so the heartbeat carries the
      // reason too, not just the log line.
      const exitCode = err.status ?? "?";
      const heartbeatDetail = err.signal
        ? detail
        : detail
        ? `exit ${exitCode}: ${detail}`
        : `exit ${exitCode}`;
      if (heartbeatDetail) errorDetails[step.name] = heartbeatDetail;
      log(`ERROR: ${step.name} failed (${exitInfo})${detail ? ` — ${detail}` : ""}`);
      if (step.name === "tokens:refresh") {
        log("Bailing: tokens:refresh failed — network or API likely down");
        break;
      }
    }
  }

  log(`=== Done: ${new Date().toLocaleString()} ===\n`);

  releaseLock();

  // Write heartbeat ping. Watchdog (com.brickomations.watchdog) reads this and alerts
  // via iMessage if the file is stale or status=failed. Silent on success.
  // See ~/Documents/brickosystem/_automation/_automation-readme.md "Heartbeat design".
  const pingScript = path.join(projectDir, "scripts", "heartbeat-ping.sh");
  const pingStatus = errors.length > 0 ? "failed" : "ok";
  const pingArgs = ["yarn-sync", pingStatus];
  if (errors.length > 0) {
    const failedDescription = errors
      .map((s) => (errorDetails[s] ? `${s}: ${errorDetails[s]}` : s))
      .join("; ");
    pingArgs.push(`Failed: ${failedDescription}`);
  }
  try {
    execFileSync(pingScript, pingArgs, { stdio: "ignore" });
  } catch {
    log("Warning: heartbeat ping failed");
  }

  if (errors.length > 0) {
    const failedSteps = errors
      .map((s) => (errorDetails[s] ? `${s} (${errorDetails[s]})` : s))
      .join(", ");
    if (autoMode) {
      sendNotification("Brickomations", `Sync failed: ${failedSteps}. Check logs.`);
    }
    console.error(`Failed steps: ${failedSteps}`);
    process.exit(1);
  }
}

// Clean up lock on unexpected exit (Ctrl+C, kill, etc.)
process.on("SIGINT", () => { releaseLock(); process.exit(130); });
process.on("SIGTERM", () => { releaseLock(); process.exit(143); });

// Only run the pipeline when invoked directly, so test/error-detail.test.js can
// require this file for extractErrorDetail without kicking off a sync.
if (require.main === module) {
  main();
}

module.exports = { extractErrorDetail, STEPS, buildSteps, TIERS };
