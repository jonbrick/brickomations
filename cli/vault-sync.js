#!/usr/bin/env node

/**
 * Vault Sync CLI
 * Syncs personal planning data from data/<year>/*.json to markdown mirrors,
 * one folder per year, for every year that has a data/<year>/ folder:
 *   retros / goals / high-level-goals / goal-themes
 *                           → the Brickocampus vault's personal/<type>/<year>/
 *   personal projects       → <brickography>/projects/<year>/<todo|doing|done>/
 * (brickography root = the folder the data/ symlink points into).
 * A year only ever writes into its own folders, so 2027 can't overwrite
 * 2026. Links between mirrors include the year folder. --prune works one year
 * at a time and refuses a year whose files are missing or empty.
 * Zero AI tokens — pure JS transformation with hash-based diff detection.
 *
 * Usage:
 *   yarn vault-sync                      # Run sync
 *   yarn vault-sync --auto               # Non-interactive (used by launchd via sync.js)
 *   yarn vault-sync --prune              # Sync, then delete vault files whose notion_id
 *                                        # is not in the canonical record set (orphans
 *                                        # from Notion deletes / status reverts / renames
 *                                        # that changed the slug)
 *   yarn vault-sync --prune --dry-run    # Report orphans without deleting
 *
 * BRICK_VAULT_PERSONAL_DIR and BRICK_PROJECTS_DIR point the mirrors elsewhere
 * (tests, dry runs).
 *
 * @layer 0 - Local (Vault)
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const VAULT_DIR =
  process.env.BRICK_VAULT_PERSONAL_DIR ||
  path.join(process.env.HOME, "projects", "brickocampus", "personal");
// Links are written from the vault root: personal/<type>/<year>/<slug>.
const VAULT_LINK_ROOT = "personal";
const { readFileSyncRetry, writeFileSyncRetry } = require("../src/utils/fs-retry");
const yearData = require("../src/utils/year-data");
const { relationIds } = yearData;
const DATA_DIR = yearData.dataDir();
const {
  bucketFor,
  isPersonal,
  fileNameFor,
  shortId,
  renderProject,
} = require("../src/utils/personal-projects-mirror");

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

/** A mirror's folder for one year: personal/<type>/<year>/. */
function mirrorDir(type, year) {
  return path.join(VAULT_DIR, type, String(year));
}

/** A link to another mirror file, with its year folder. */
function mirrorLink(type, year, slug) {
  return `${VAULT_LINK_ROOT}/${type}/${year}/${slug}|${slug}`;
}

// --- Helpers ---

/** Strip leading emoji characters from a string (e.g., "🔴 To Do" → "To Do") */
function stripEmoji(str) {
  if (!str) return "";
  return str.replace(/^[^\x00-\x7F]+\s*/, "").trim();
}

/** Convert a title to a kebab-case filename slug */
function slugify(title) {
  return title
    .replace(/^\?\?\?\s*/, "") // strip leading ???
    .replace(/\(([^)]+)\)/, "$1") // unwrap parenthetical
    .replace(/ Personal Retro$/i, "") // strip retro suffix
    .replace(/[^\w\s-]/g, "") // strip non-alphanumeric
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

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

/** Escape double quotes for YAML frontmatter strings */
function yamlEscape(str) {
  return str.replace(/"/g, '\\"');
}

/** MD5 hash of markdown content (used for diff detection) */
function computeSyncHash(markdown) {
  return crypto.createHash("md5").update(markdown).digest("hex");
}

/** Read sync_hash from an existing vault file's frontmatter */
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

/** Extract the 32-char Notion ID from a notion.so URL */
function extractNotionIdFromUrl(url) {
  if (!url) return "";
  const match = String(url).match(/([0-9a-f]{32})/i);
  return match ? match[1].toLowerCase() : "";
}

/**
 * Parse YAML-style frontmatter from a markdown file.
 * Returns { hasFM, frontmatter (key→unquotedValue), lines (preserved order), body }.
 * Tokenizes line-by-line — handles flat scalar values only (sufficient for project schema).
 * Preserves comments, unknown keys, and ordering.
 */
function parseFrontmatter(content) {
  const result = { hasFM: false, frontmatter: {}, lines: [], body: content };

  const fmMatch = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!fmMatch) return result;

  result.hasFM = true;
  result.body = fmMatch[2];

  for (const rawLine of fmMatch[1].split("\n")) {
    const m = rawLine.match(/^([a-z_][a-z0-9_]*)\s*:\s*(.*)$/i);
    if (m) {
      const key = m[1];
      const valueRaw = m[2];
      const qm = valueRaw.match(/^"(.*)"$/);
      const value = qm ? qm[1] : valueRaw;
      result.frontmatter[key] = value;
      result.lines.push({ rawLine, key, valueRaw });
    } else {
      result.lines.push({ rawLine, key: null, valueRaw: null });
    }
  }

  return result;
}

/**
 * Serialize updated frontmatter back to a string, preserving line order,
 * comments, and unknown keys. Updates is a map of key → fully-formed YAML
 * value (e.g. '"Doing"' for a quoted string, 'now' for a bare select).
 * New keys not in original frontmatter are appended at end of FM block.
 */
function serializeFrontmatter(parsed, updates) {
  const newLines = [];
  const used = new Set();

  for (const line of parsed.lines) {
    if (line.key && Object.prototype.hasOwnProperty.call(updates, line.key)) {
      newLines.push(`${line.key}: ${updates[line.key]}`);
      used.add(line.key);
    } else {
      newLines.push(line.rawLine);
    }
  }

  for (const [key, val] of Object.entries(updates)) {
    if (!used.has(key)) {
      newLines.push(`${key}: ${val}`);
    }
  }

  return `---\n${newLines.join("\n")}\n---\n${parsed.body}`;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** One year's file, or null when that year has none. */
function readYearSafe(filename, year) {
  if (!yearData.exists(filename, year)) return null;
  return yearData.load(filename, { year });
}

// --- Transformers ---

function transformRetro(record) {
  const title = record["Personal Retro"] || "";
  const weekMatch = title.match(/Week\s+(\d+)/);
  const weekNum = weekMatch ? parseInt(weekMatch[1], 10) : 0;
  const weekPadded = String(weekNum).padStart(2, "0");

  const frontmatter = [
    "---",
    `aliases: ["${yamlEscape(title)}"]`,
    "type: retro",
    `week: ${weekNum}`,
    `month: "${record["Month"] || ""}"`,
    `status: ${record["Status"] || "Not started"}`,
    `notion_id: "${record._notionId}"`,
    'sync_hash: ""',
    "---",
  ].join("\n");

  const sections = [];

  if (record["Personal Rocks"]) {
    sections.push(`## Rocks\n${record["Personal Rocks"]}`);
  }

  const reflections = [
    ["What Went Well", "What went well?"],
    ["What Did Not Go So Well", "What did not go so well?"],
    ["What Did I Learn", "What did I learn?"],
    ["My Retro", "My Retro"],
    ["AI Retro", "AI Retro"],
  ];
  for (const [heading, field] of reflections) {
    if (record[field]) sections.push(`## ${heading}\n${record[field]}`);
  }

  const summaries = [
    ["Habits", "Weekly Habits"],
    ["Time Blocks", "Weekly Blocks"],
    ["Tasks", "Weekly Tasks"],
    ["Trips & Events", "Personal Trips & Events"],
  ];
  for (const [heading, field] of summaries) {
    if (record[field]) sections.push(`## ${heading}\n${record[field]}`);
  }

  const markdown = frontmatter + "\n\n" + sections.join("\n\n") + "\n";
  return { slug: `week-${weekPadded}`, markdown };
}

function transformGoal(record, highLevelGoalLookup, goalThemeLookup) {
  const rawTitle = titleOf(record);
  const cleanTitle = rawTitle
    .replace(/^\?\?\?\s*/, "")
    .replace(/\(([^)]+)\)/, "$1")
    .trim();
  const slug = slugify(rawTitle);

  const links = (ids, lookup) =>
    (ids || [])
      .map((id) => lookup[id])
      .filter(Boolean)
      .map((s) => `"[[${s}]]"`);
  const highLevelGoalLinks = links(relationIds(record, "🏔️ High Level Goals"), highLevelGoalLookup);
  const goalThemeLinks = links(relationIds(record, "🔗 Goal Themes"), goalThemeLookup);

  const lines = [
    "---",
    `aliases: ["${yamlEscape(cleanTitle)}"]`,
    "type: goal",
    `status: "${stripEmoji(record["Status"] || "")}"`,
    `category: "${stripEmoji(record["Category"] || "")}"`,
    record["PERSONAL Category"] ? `personal_category: "${stripEmoji(record["PERSONAL Category"])}"` : null,
    record["WORK Category"] ? `work_category: "${stripEmoji(record["WORK Category"])}"` : null,
    `goal_type: ${record["Goal Type"] || "Primary"}`,
    `high_level_goals: [${highLevelGoalLinks.join(", ")}]`,
    `goal_themes: [${goalThemeLinks.join(", ")}]`,
    record["Date"] ? `date: ${record["Date"]}` : null,
    record["Month"] ? `month: "${record["Month"]}"` : null,
    `notion_id: "${record._notionId}"`,
    'sync_hash: ""',
    "---",
  ];

  const frontmatter = lines.filter(Boolean).join("\n");
  const sections = [];

  if (record["Clarifying Statement"]) {
    sections.push(
      `## Clarifying Statement\n${record["Clarifying Statement"]}`
    );
  }
  if (record["Outcome"]) {
    sections.push(`## Outcome\n${record["Outcome"]}`);
  }

  const markdown =
    frontmatter + "\n\n" + (sections.length ? sections.join("\n\n") + "\n" : "");
  return { slug, markdown };
}

function transformHighLevelGoal(record, goalLookup) {
  const title = titleOf(record);
  const slug = slugify(title);

  const goalIds = relationIds(record, "🌄 Goals");
  const goalLinks = goalIds
    .map((id) => goalLookup[id])
    .filter(Boolean)
    .map((s) => `- [[${s}]]`);

  const frontmatter = [
    "---",
    `aliases: ["${yamlEscape(title)}"]`,
    "type: high-level-goal",
    `category: "${stripEmoji(record["Category"] || "")}"`,
    `notion_id: "${record._notionId}"`,
    'sync_hash: ""',
    "---",
  ].join("\n");

  const sections = [];

  if (record["Description"]) {
    sections.push(`## Description\n${record["Description"]}`);
  }
  if (goalLinks.length > 0) {
    sections.push(`## Goals\n${goalLinks.join("\n")}`);
  }

  const markdown =
    frontmatter + "\n\n" + (sections.length ? sections.join("\n\n") + "\n" : "");
  return { slug, markdown };
}

// --- Sync functions ---

function syncRetros(records, year) {
  const dir = mirrorDir("retros", year);
  ensureDir(dir);
  const results = { written: 0, skipped: 0, errors: [] };

  const completed = records.filter((r) => r.Status === "Done");

  for (const record of completed) {
    try {
      const { slug, markdown } = transformRetro(record);
      const filePath = path.join(dir, `${slug}.md`);
      if (writeIfChanged(filePath, markdown)) {
        results.written++;
      } else {
        results.skipped++;
      }
    } catch (err) {
      results.errors.push(`${record["Personal Retro"]}: ${err.message}`);
    }
  }

  return results;
}

// Goal Themes: title + backlinked goals, nothing else.
function transformGoalTheme(record, goalLookup) {
  const title = titleOf(record);
  const slug = slugify(title);

  const goalLinks = relationIds(record, "🌄 Goals")
    .map((id) => goalLookup[id])
    .filter(Boolean)
    .map((s) => `- [[${s}]]`);

  const frontmatter = [
    "---",
    `aliases: ["${yamlEscape(title)}"]`,
    "type: goal-theme",
    `notion_id: "${record._notionId}"`,
    'sync_hash: ""',
    "---",
  ].join("\n");

  const markdown =
    frontmatter + "\n\n" + (goalLinks.length ? `## Goals\n${goalLinks.join("\n")}\n` : "");
  return { slug, markdown };
}

function syncGoals(goals, highLevelGoals, goalThemes, year) {
  const dir = mirrorDir("goals", year);
  ensureDir(dir);
  const results = { written: 0, skipped: 0, errors: [] };

  const slugLookup = (records, type) =>
    Object.fromEntries(records.map((r) => [r._notionId, mirrorLink(type, year, slugify(titleOf(r)))]));
  const highLevelGoalLookup = slugLookup(highLevelGoals, "high-level-goals");
  const goalThemeLookup = slugLookup(goalThemes, "goal-themes");

  const seenSlugs = new Set();
  for (const record of goals) {
    try {
      let { slug, markdown } = transformGoal(record, highLevelGoalLookup, goalThemeLookup);
      if (seenSlugs.has(slug)) {
        slug = `${slug}-${record._notionId.slice(0, 8)}`;
        markdown = markdown.replace(
          'sync_hash: ""',
          'sync_hash: ""' // re-generate with corrected slug context
        );
      }
      seenSlugs.add(slug);

      const filePath = path.join(dir, `${slug}.md`);
      if (writeIfChanged(filePath, markdown)) {
        results.written++;
      } else {
        results.skipped++;
      }
    } catch (err) {
      results.errors.push(`${titleOf(record)}: ${err.message}`);
    }
  }

  return results;
}

// High Level Goals and Goal Themes mirror the same way: one file per row,
// goals listed from the row's back-relation.
function syncGoalParents(records, goals, folder, transform, year) {
  const dir = mirrorDir(folder, year);
  ensureDir(dir);
  const results = { written: 0, skipped: 0, errors: [] };

  const goalLookup = {};
  for (const goal of goals) {
    goalLookup[goal._notionId] = mirrorLink("goals", year, slugify(titleOf(goal)));
  }

  for (const record of records) {
    try {
      const { slug, markdown } = transform(record, goalLookup);
      const filePath = path.join(dir, `${slug}.md`);
      if (writeIfChanged(filePath, markdown)) {
        results.written++;
      } else {
        results.skipped++;
      }
    } catch (err) {
      results.errors.push(`${titleOf(record)}: ${err.message}`);
    }
  }

  return results;
}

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
      `${path.relative(dir, full)}: no matching personal project in Notion — left in place (\`--prune\` removes it)`
    );
  }
  if (unmanaged) {
    results.warnings.push(`${unmanaged} file(s) under projects/ have no notion_id — ignored`);
  }

  return results;
}

// --- Prune ---

/**
 * Delete one year's mirror files whose notion_id is not in that year's
 * records (deleted in Notion / retro status reverted from Done) OR whose
 * slug doesn't match the expected slug for that record's current title
 * (stale rename). Looks only inside <type>/<year>/ and projects/<year>/ —
 * never another year's folder or the old flat folders. Files without a
 * notion_id frontmatter (manual notes) are left untouched.
 *
 * Refuses (prunes nothing for that year) when the year's retro.json or
 * life.json is missing or empty: an empty file would make every mirror look
 * orphaned.
 */
function pruneYearRefusal(retroData, lifeData) {
  if (!retroData) return "retro.json is missing";
  if (!lifeData) return "life.json is missing";
  const hasRows = (data) =>
    Object.entries(data).some(([k, v]) => k !== "_meta" && Array.isArray(v) && v.length > 0);
  if (!hasRows(retroData)) return "retro.json is empty";
  if (!hasRows(lifeData)) return "life.json is empty";
  return null;
}

function pruneOrphans({ retroData, lifeData, dryRun, year }) {
  const results = { pruned: [], unmanaged: 0, kept: 0, refused: null };
  const refusal = pruneYearRefusal(retroData, lifeData);
  if (refusal) {
    results.refused = `${year}: ${refusal} — nothing pruned for ${year}`;
    return results;
  }

  const expected = {
    goals: new Map(
      (lifeData?.goals || []).map((g) => [
        g._notionId,
        transformGoal(g, {}, {}).slug,
      ])
    ),
    "high-level-goals": new Map(
      (lifeData?.highLevelGoals || []).map((t) => [
        t._notionId,
        transformHighLevelGoal(t, {}).slug,
      ])
    ),
    "goal-themes": new Map(
      (lifeData?.goalThemes || []).map((t) => [
        t._notionId,
        transformGoalTheme(t, {}).slug,
      ])
    ),
    retros: new Map(
      (retroData?.personalWeekly || [])
        .filter((r) => r.Status === "Done")
        .map((r) => [r._notionId, transformRetro(r).slug])
    ),
  };

  for (const type of Object.keys(expected)) {
    const dir = mirrorDir(type, year);
    if (!fs.existsSync(dir)) continue;

    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
    for (const file of files) {
      const fullPath = path.join(dir, file);
      const content = readFileSyncRetry(fullPath, "utf8");
      const match = content.match(/^notion_id:\s*"([^"]+)"/m);

      if (!match) {
        // Files without notion_id are unmanaged (manual notes OR personal-project
        // files that use notion_url instead — both are intentionally skipped).
        results.unmanaged++;
        continue;
      }

      const notionId = match[1];
      const fileSlug = file.replace(/\.md$/, "");
      const expectedSlug = expected[type].get(notionId);

      if (expectedSlug === undefined) {
        results.pruned.push({ type: `${type}/${year}`, file, notionId, reason: "deleted" });
        if (!dryRun) fs.unlinkSync(fullPath);
      } else if (expectedSlug !== fileSlug) {
        results.pruned.push({ type: `${type}/${year}`, file, notionId, reason: "renamed" });
        if (!dryRun) fs.unlinkSync(fullPath);
      } else {
        results.kept++;
      }
    }
  }

  // Personal-project mirrors live outside the vault; prune by notion_id too,
  // inside this year's projects/<year>/ only.
  const personalIds = new Set(
    (lifeData?.personalProjects || []).filter(isPersonal).map((p) => normalizeNotionId(p._notionId))
  );
  let projectsDir = null;
  try {
    projectsDir = path.join(projectsRoot(), String(year));
  } catch {
    projectsDir = null;
  }
  if (projectsDir && fs.existsSync(projectsDir)) {
    for (const bucket of ["todo", "doing", "done"]) {
      const bucketDir = path.join(projectsDir, bucket);
      if (!fs.existsSync(bucketDir)) continue;
      for (const file of fs.readdirSync(bucketDir).filter((f) => f.endsWith(".md"))) {
        const fullPath = path.join(bucketDir, file);
        const match = readFileSyncRetry(fullPath, "utf8").match(/^notion_id:\s*"([^"]+)"/m);
        if (!match) {
          results.unmanaged++;
          continue;
        }
        if (!personalIds.has(normalizeNotionId(match[1]))) {
          results.pruned.push({ type: `projects/${year}/${bucket}`, file, notionId: match[1], reason: "deleted" });
          if (!dryRun) fs.unlinkSync(fullPath);
        } else {
          results.kept++;
        }
      }
    }
  }

  return results;
}

// --- Main ---

async function main() {
  const args = process.argv.slice(2);
  const PRUNE = args.includes("--prune");
  const DRY_RUN = args.includes("--dry-run");

  console.log("Vault Sync — syncing personal data to Brickocampus...\n");

  // Every year that has a data/<year>/ folder, each into its own folders.
  const years = yearData.yearsOnDisk();
  if (years.length === 0) {
    console.log("No data/<year>/ folders found. Run yarn pull first.");
    process.exit(1);
  }

  const allResults = [];
  const perYear = [];

  for (const year of years) {
    const retroData = readYearSafe("retro.json", year);
    const lifeData = readYearSafe("life.json", year);
    perYear.push({ year, retroData, lifeData });
    console.log(`${year}:`);
    if (!retroData && !lifeData) {
      console.log(`  no retro.json or life.json in data/${year}/ — skipped`);
      continue;
    }

    if (retroData?.personalWeekly) {
      const results = syncRetros(retroData.personalWeekly, year);
      allResults.push({ name: `${year} Retros`, ...results });
      console.log(
        `  Retros: ${results.written} written, ${results.skipped} unchanged` +
          (results.errors.length ? `, ${results.errors.length} errors` : "")
      );
    }

    if (lifeData?.goals && lifeData?.highLevelGoals) {
      const goalThemes = lifeData.goalThemes || [];
      const goalResults = syncGoals(lifeData.goals, lifeData.highLevelGoals, goalThemes, year);
      allResults.push({ name: `${year} Goals`, ...goalResults });
      console.log(
        `  Goals: ${goalResults.written} written, ${goalResults.skipped} unchanged` +
          (goalResults.errors.length ? `, ${goalResults.errors.length} errors` : "")
      );

      const parents = [
        ["High Level Goals", lifeData.highLevelGoals, "high-level-goals", transformHighLevelGoal],
        ["Goal Themes", goalThemes, "goal-themes", transformGoalTheme],
      ];
      for (const [name, records, folder, transform] of parents) {
        const r = syncGoalParents(records, lifeData.goals, folder, transform, year);
        allResults.push({ name: `${year} ${name}`, ...r });
        console.log(
          `  ${name}: ${r.written} written, ${r.skipped} unchanged` +
            (r.errors.length ? `, ${r.errors.length} errors` : "")
        );
      }
    }

    if (lifeData?.personalProjects) {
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

  if (PRUNE) {
    console.log(DRY_RUN ? "\nPrune (dry-run):" : "\nPrune:");
    for (const { year, retroData, lifeData } of perYear) {
      const pruneResults = pruneOrphans({ retroData, lifeData, dryRun: DRY_RUN, year });
      if (pruneResults.refused) {
        console.log(`  ⊘ ${pruneResults.refused}`);
        continue;
      }
      if (pruneResults.pruned.length === 0) {
        console.log(`  ${year}: no orphans found`);
        continue;
      }
      for (const o of pruneResults.pruned) {
        const verb = DRY_RUN ? "would delete" : "deleted";
        console.log(`  ${verb}: ${o.type}/${o.file} [${o.reason}] (notion_id: ${o.notionId})`);
      }
      const verb = DRY_RUN ? "Would prune" : "Pruned";
      console.log(
        `\n  ${year}: ${verb} ${pruneResults.pruned.length} orphan(s), kept ${pruneResults.kept} valid, ignored ${pruneResults.unmanaged} unmanaged`
      );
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
  syncRetros,
  syncGoals,
  syncGoalParents,
  syncPersonalProjects,
  pruneOrphans,
  transformHighLevelGoal,
  transformGoalTheme,
  mirrorDir,
};
