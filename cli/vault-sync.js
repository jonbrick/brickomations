#!/usr/bin/env node

/**
 * Vault Sync CLI
 * Mirrors personal projects from data/<year>/life.json to markdown in
 * Brickography, one folder per year, for every year that has a data/<year>/
 * folder:
 *   personal projects       → <brickography>/projects/<year>/<todo|doing|done>/
 * (brickography root = the folder the data/ symlink points into).
 * A year only ever writes into its own folder, so 2027 can't overwrite 2026.
 * Goals are listed by name, as plain text.
 * Zero AI tokens — pure JS transformation with hash-based diff detection.
 *
 * It no longer writes goals, high level goals, goal themes or retros into the
 * Brickocampus vault (nothing read them; Notion and data/*.json are the
 * record). The name stays because the plan skills run `yarn vault-sync`.
 *
 * Usage:
 *   yarn vault-sync                      # Run sync
 *   yarn vault-sync --auto               # Non-interactive (used by launchd via sync.js)
 *   yarn vault-sync --dry-run            # Report what would change, write nothing
 *
 * Any other flag (including the retired --prune) stops the run. A project
 * file whose Notion row is gone is reported and left in place; move it to
 * the Trash by hand.
 *
 * BRICK_PROJECTS_DIR points the mirror elsewhere (tests, dry runs).
 *
 * @layer 0 - Local (Vault)
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { readFileSyncRetry, writeFileSyncRetry } = require("../src/utils/fs-retry");
const { findUnknownArgs } = require("../src/utils/cli-flags");
const yearData = require("../src/utils/year-data");
const DATA_DIR = yearData.dataDir();
const {
  bucketFor,
  isPersonal,
  fileNameFor,
  shortId,
  renderProject,
} = require("../src/utils/personal-projects-mirror");

const ALLOWED_FLAGS = ["--auto", "--dry-run"];

/**
 * Brickography root: the folder the data/ symlink resolves into. Derived, not
 * configured, so when brickography moves (and the symlink is re-pointed) the
 * project mirror follows with zero edits here.
 */
function brickographyRoot() {
  return path.dirname(fs.realpathSync(DATA_DIR));
}

/** <brickography>/projects, or BRICK_PROJECTS_DIR. */
function projectsRoot() {
  return process.env.BRICK_PROJECTS_DIR || path.join(brickographyRoot(), "projects");
}

// --- Helpers ---

/**
 * Read a record's title value via the collector-supplied `_titleKey`, so the
 * sync follows Notion's title column no matter what it's renamed to
 * (e.g. Goals "Goal" → "Name", High Level Goals "Epic" → "Name"). pull.js tags
 * `_titleKey` with whichever property has type "title". Returns "" if absent.
 */
function titleOf(record) {
  const key = record && record._titleKey;
  return (key && record[key]) || "";
}

/** MD5 hash of markdown content (used for diff detection) */
function computeSyncHash(markdown) {
  return crypto.createHash("md5").update(markdown).digest("hex");
}

/** Read sync_hash from an existing mirror file's frontmatter */
function readSyncHash(filePath) {
  try {
    const content = readFileSyncRetry(filePath, "utf8");
    const match = content.match(/^sync_hash:\s*"([a-f0-9]+)"/m);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** Write file only if content has changed (returns true if written) */
function writeIfChanged(filePath, markdown) {
  const hash = computeSyncHash(markdown);
  const finalMarkdown = markdown.replace(
    'sync_hash: ""',
    `sync_hash: "${hash}"`
  );

  if (readSyncHash(filePath) === hash) return false;

  writeFileSyncRetry(filePath, finalMarkdown);
  return true;
}

/** Strip dashes and lowercase a Notion ID for normalized comparison */
function normalizeNotionId(input) {
  if (!input) return "";
  return String(input).replace(/-/g, "").toLowerCase();
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** One year's file, or null when that year has none. */
function readYearSafe(filename, year) {
  if (!yearData.exists(filename, year)) return null;
  return yearData.load(filename, { year });
}

// --- Sync ---

function syncPersonalProjects(projects, goals, { dryRun = false, year } = {}) {
  const results = { written: 0, skipped: 0, moved: 0, warnings: [], errors: [], dir: "" };

  let root;
  try {
    root = projectsRoot();
  } catch (err) {
    results.errors.push(`cannot resolve brickography root from data/: ${err.message}`);
    return results;
  }
  // One folder per year: projects/<year>/<bucket>/.
  if (!Number.isInteger(year)) throw new Error("syncPersonalProjects needs a year");
  const dir = path.join(root, String(year));
  results.dir = dir.replace(process.env.HOME, "~");
  ensureDir(dir);

  const goalTitles = {};
  for (const goal of goals) {
    goalTitles[normalizeNotionId(goal._notionId)] = titleOf(goal);
  }

  const personal = projects.filter(isPersonal);
  if (personal.length && !personal.some((p) => typeof p._content === "string")) {
    results.warnings.push(
      "life.json carries no page bodies for personal projects yet — files get frontmatter only until the next `yarn pull`"
    );
  }

  // Index files already under projects/<bucket>/ by their notion_id so a
  // Notion rename or Status change becomes a move, not a duplicate.
  const existing = {};
  let unmanaged = 0;
  for (const bucket of ["todo", "doing", "done"]) {
    const bucketDir = path.join(dir, bucket);
    if (!fs.existsSync(bucketDir)) continue;
    for (const name of fs.readdirSync(bucketDir)) {
      if (!name.endsWith(".md") || name.startsWith(".")) continue;
      const full = path.join(bucketDir, name);
      let content;
      try {
        content = readFileSyncRetry(full, "utf8");
      } catch (err) {
        results.errors.push(`${bucket}/${name}: ${err.message}`);
        continue;
      }
      const m = content.match(/^notion_id:\s*"([^"]+)"/m);
      if (!m) {
        unmanaged++;
        continue;
      }
      existing[normalizeNotionId(m[1])] = full;
    }
  }

  const usedPaths = new Set();
  const ordered = [...personal].sort((a, b) =>
    `${a.Project || ""}${a._notionId}`.localeCompare(`${b.Project || ""}${b._notionId}`)
  );

  for (const record of ordered) {
    const id = normalizeNotionId(record._notionId);
    const title = record.Project || "";
    const bucket = bucketFor(record.Status);
    if (!bucket) {
      results.warnings.push(`"${title}": Status "${record.Status}" has no bucket — skipped`);
      continue;
    }

    let name = fileNameFor(title, record._notionId);
    if (usedPaths.has(`${bucket}/${name}`.toLowerCase())) {
      name = fileNameFor(`${title} (${shortId(record._notionId)})`, record._notionId);
      results.warnings.push(`"${title}": duplicate title in ${bucket}/ — written as ${name}`);
    }
    usedPaths.add(`${bucket}/${name}`.toLowerCase());

    const target = path.join(dir, bucket, name);
    const current = existing[id];
    delete existing[id];

    if (current && path.resolve(current) !== path.resolve(target)) {
      const from = path.relative(dir, current);
      const to = path.relative(dir, target);
      if (dryRun) {
        console.log(`  would move: ${from} → ${to}`);
      } else {
        try {
          ensureDir(path.dirname(target));
          fs.renameSync(current, target);
        } catch (err) {
          results.errors.push(`${from} → ${to}: ${err.message}`);
          continue;
        }
      }
      results.moved++;
    }

    const goalIds = record["🏆 Goal"] || [];
    const titles = goalIds.map((g) => goalTitles[normalizeNotionId(g)]).filter(Boolean);
    const markdown = renderProject(record, titles);

    if (dryRun) {
      if (readSyncHash(target) === computeSyncHash(markdown)) {
        results.skipped++;
      } else {
        console.log(`  would write: ${bucket}/${name}`);
        results.written++;
      }
      continue;
    }

    try {
      ensureDir(path.dirname(target));
      if (writeIfChanged(target, markdown)) results.written++;
      else results.skipped++;
    } catch (err) {
      results.errors.push(`${bucket}/${name}: ${err.message}`);
    }
  }

  for (const full of Object.values(existing)) {
    results.warnings.push(
      `${path.relative(dir, full)}: no matching personal project in Notion — left in place (move it to the Trash by hand)`
    );
  }
  if (unmanaged) {
    results.warnings.push(`${unmanaged} file(s) under projects/ have no notion_id — ignored`);
  }

  return results;
}

// --- Main ---

async function main() {
  const args = process.argv.slice(2);
  const unknown = findUnknownArgs(args, ALLOWED_FLAGS);
  if (unknown.length) {
    console.error(`Unknown option(s): ${unknown.join(" ")}. vault-sync takes only ${ALLOWED_FLAGS.join(", ")}.`);
    if (unknown.some((a) => a.split("=")[0] === "--prune")) {
      console.error("--prune was retired: vault-sync no longer writes vault copies. Move stale project files to the Trash by hand.");
    }
    process.exit(1);
  }
  const DRY_RUN = args.includes("--dry-run");

  console.log("Vault Sync — mirroring personal projects to Brickography...\n");

  // Every year that has a data/<year>/ folder, each into its own folder.
  const years = yearData.yearsOnDisk();
  if (years.length === 0) {
    console.log("No data/<year>/ folders found. Run yarn pull first.");
    process.exit(1);
  }

  const allResults = [];

  for (const year of years) {
    const lifeData = readYearSafe("life.json", year);
    console.log(`${year}:`);
    if (!lifeData) {
      console.log(`  no life.json in data/${year}/ — skipped`);
      continue;
    }

    if (lifeData.personalProjects) {
      if (DRY_RUN) console.log("  Personal Projects (dry-run):");
      const r = syncPersonalProjects(lifeData.personalProjects, lifeData.goals || [], {
        dryRun: DRY_RUN,
        year,
      });
      allResults.push({ name: `${year} Personal Projects`, ...r });
      const verb = DRY_RUN ? "would update" : "written";
      console.log(
        `  Personal Projects → ${r.dir || "?"}: ${r.written} ${verb}, ${r.skipped} unchanged, ${r.moved} moved` +
          (r.warnings.length ? `, ${r.warnings.length} warnings` : "") +
          (r.errors.length ? `, ${r.errors.length} errors` : "")
      );
      for (const w of r.warnings) console.log(`    ⚠ ${w}`);
    }
  }

  const totalWritten = allResults.reduce((sum, r) => sum + r.written, 0);
  const totalSkipped = allResults.reduce((sum, r) => sum + r.skipped, 0);
  const totalErrors = allResults.reduce((sum, r) => sum + r.errors.length, 0);

  console.log(
    `\nTotal: ${totalWritten} written, ${totalSkipped} unchanged, ${totalErrors} errors`
  );

  for (const r of allResults) {
    for (const err of r.errors) {
      console.error(`  Error [${r.name}]: ${err}`);
    }
  }

  if (totalErrors > 0) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}

module.exports = {
  syncPersonalProjects,
};
