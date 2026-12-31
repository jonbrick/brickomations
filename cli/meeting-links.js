#!/usr/bin/env node
/**
 * meeting-links.js — link each new Granola meeting to the people in it. No AI.
 *
 * Granola Sync (the Obsidian plugin) saves every meeting's summary to
 * work/cortex/meetings/summaries/<YYYY-MM>/<MM-DD>/<file>.md with an
 * `attendees:` list of names. This step writes one small note per meeting
 * beside the old Evening Processor's notes:
 *
 *   <work|personal>/…/meetings/processed/<YYYY-MM>/<MM-DD>/<same file>.md
 *
 * Frontmatter only — title, date, attendees as quoted "[[Name]]" items (the
 * shape Dataview reads as links, same as the processor's notes), and links to
 * the summary and transcript. No body. Person pages pick the meeting up
 * through backlinks; the working-record skill finds it by filename.
 *
 * Sorting (the owner — the registry's `relationship: self` entry, name and
 * every alias — is left out of matching; he has his own personal note):
 *   - another attendee has a note in personal/people/  → personal/meetings/processed/
 *   - other attendees, none of them personal           → work/cortex/meetings/processed/
 *   - only the owner listed (no calendar invite)        → nothing written
 *
 * Names resolve through the People Registry (names + aliases), the people
 * files, personal/people and _automation/claude/corrections.md. Full names
 * only: a one-word alias ("Mike") would collide, so it never matches. Names
 * the registry lists under Ignored (bots, departed) are left out. A name
 * found nowhere is still wikilinked and gets one line in
 * work/cortex/people/_review.md.
 *
 * Never edits Granola's files (the plugin re-writes them for 40 days), people
 * files or the registry, and never moves a summary: a personal meeting's
 * summary stays under work/, and readers sort by where the link note sits.
 * A meeting that already has a note in either processed/ folder is skipped,
 * so the processor's old notes count and nothing is written twice.
 *
 * Runs as a `yarn sync` step in every tier (node, not bash: launchd shell
 * scripts are denied vault reads by TCC — see the watchdog's Granola comment).
 * Every vault read and write goes through src/utils/fs-retry.js, so a brief
 * iCloud lock (error -11) retries instead of failing the sync. A summary that
 * still can't be read fails the step loud after the rest are done.
 *
 * The People Registry must exist and name the owner (`relationship: self`).
 * Without it the owner can't be left out, and his own personal note would file
 * every meeting as personal — so the step stops with an error before writing
 * anything.
 *
 * Usage:
 *   node cli/meeting-links.js --auto                     # summaries from the last 14 days
 *   node cli/meeting-links.js --since=YYYY-MM-DD         # from a date
 *   node cli/meeting-links.js --dry-run [--since=…]      # print, write nothing
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { readFileSyncRetry, writeFileSyncRetry, withRetry } = require("../src/utils/fs-retry");

const DEFAULT_VAULT = process.env.BRICKOCAMPUS_DIR || path.join(os.homedir(), "projects", "brickocampus");
const WINDOW_DAYS = 14;

const P = {
  summaries: "work/cortex/meetings/summaries",
  workProcessed: "work/cortex/meetings/processed",
  personalProcessed: "personal/meetings/processed",
  registry: "work/cortex/people/People Registry.md",
  workPeople: "work/cortex/people",
  personalPeople: "personal/people",
  corrections: "_automation/claude/corrections.md",
  review: "work/cortex/people/_review.md",
};

// ---- small helpers ----------------------------------------------------------

const key = (s) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const isFullName = (s) => s.trim().split(/\s+/).length >= 2;
const unquote = (s) => s.trim().replace(/^["']|["']$/g, "").replace(/^\[\[|\]\]$/g, "").trim();

const readdir = (dir) => withRetry(() => fs.readdirSync(dir));

function readIfExists(file) {
  try {
    return readFileSyncRetry(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text || "");
  return m ? m[1] : "";
}

// A scalar (`name: X`) or a list (inline `[a, b]` or block `- a`) from frontmatter.
function fmField(fm, field) {
  const line = new RegExp(`^${field}:[ \\t]*(.*)$`, "m").exec(fm);
  if (!line) return null;
  const rest = line[1].trim();
  if (rest.startsWith("[")) {
    return rest.replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean);
  }
  if (rest) return unquote(rest);
  const block = new RegExp(`^${field}:[ \\t]*\\n((?:[ \\t]+- .*\\n?)+)`, "m").exec(fm);
  return block ? block[1].split("\n").map((l) => l.replace(/^\s+- /, "")).map(unquote).filter(Boolean) : [];
}

const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []);

// ---- people -----------------------------------------------------------------

// `- **Name** | email: … | relationship: … | aliases: a, b` lines, by section.
function parseRegistry(text) {
  const entries = [];
  let section = "";
  for (const line of (text || "").split("\n")) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) {
      section = h[1].toLowerCase();
      continue;
    }
    const m = /^- \*\*(.+?)\*\*(.*)$/.exec(line);
    if (!m || section === "common misspellings") continue;
    const rel = /relationship:\s*([^|]+)/.exec(m[2]);
    const al = /aliases:\s*([^|]+)/.exec(m[2]);
    entries.push({
      name: m[1].trim(),
      section,
      self: rel ? rel[1].trim() === "self" : false,
      aliases: al ? al[1].split(",").map((s) => s.trim()).filter(Boolean) : [],
    });
  }
  return entries;
}

// Name + full-name aliases of every person note in a folder (skips _files).
function peopleNotes(dir) {
  let files = [];
  try {
    files = readdir(dir).filter((f) => f.endsWith(".md") && !f.startsWith("_"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  return files.map((f) => {
    const fm = frontmatter(readIfExists(path.join(dir, f)));
    const canonical = path.basename(f, ".md");
    const names = [canonical, ...asList(fmField(fm, "name")), ...asList(fmField(fm, "aliases"))];
    return { canonical, names: names.filter(Boolean) };
  });
}

// Heard → correct rows of corrections.md whose "heard" side is a full name
// ("Adam Tall" → "Adam Tal"). One-word rows are transcript fixes, not names.
function parseCorrections(text) {
  const map = new Map();
  for (const line of (text || "").split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length < 4 || !cells[1] || /^-+$/.test(cells[1]) || cells[1] === "Heard") continue;
    for (const heard of cells[1].split("/").map((s) => s.trim())) {
      if (isFullName(heard) && isFullName(cells[2])) map.set(key(heard), cells[2]);
    }
  }
  return map;
}

/**
 * Everything needed to sort and link attendees, read once per run.
 *   self:     names that mean the owner (canonical + every alias, any length)
 *   ownerLink: the owner's canonical name
 *   known:    key → canonical, full names only
 *   personal: keys of personal people (owner removed)
 *   ignored:  keys the registry lists under Ignored
 *   triaged:  keys already waiting in the registry's Triage or _review.md
 */
function loadPeople(vault) {
  const registryText = readIfExists(path.join(vault, P.registry));
  if (registryText === null) {
    throw new Error(`People Registry not found (${P.registry}) — nothing written`);
  }
  const registry = parseRegistry(registryText);
  const selfEntry = registry.find((e) => e.self);
  if (!selfEntry) {
    throw new Error(`People Registry has no "relationship: self" entry (${P.registry}) — nothing written`);
  }
  const corrections = parseCorrections(readIfExists(path.join(vault, P.corrections)));
  const self = new Set([selfEntry.name, ...selfEntry.aliases].map(key));
  const ownerLink = selfEntry.name;

  const known = new Map();
  const add = (alias, canonical) => {
    if (isFullName(alias) && !known.has(key(alias))) known.set(key(alias), canonical);
  };
  const ignored = new Set();
  const triaged = new Set();
  for (const e of registry) {
    if (e.section === "ignored") {
      ignored.add(key(e.name));
      continue;
    }
    if (e.section === "triage") triaged.add(key(e.name));
    add(e.name, e.name);
    for (const a of e.aliases) add(a, e.name);
  }
  for (const n of peopleNotes(path.join(vault, P.workPeople))) for (const a of n.names) add(a, n.canonical);

  const personal = new Set();
  for (const n of peopleNotes(path.join(vault, P.personalPeople))) {
    if (n.names.some((a) => self.has(key(a)))) continue; // the owner's own note
    for (const a of n.names) {
      if (!isFullName(a)) continue;
      personal.add(key(a));
      add(a, n.canonical);
    }
  }

  const review = readIfExists(path.join(vault, P.review)) || "";
  for (const m of review.matchAll(/^- \*\*(.+?)\*\*/gm)) triaged.add(key(m[1]));

  return { self, ownerLink, known, personal, ignored, triaged, corrections };
}

/**
 * Sort one meeting's attendee names.
 * Returns { domain: "work" | "personal" | null, links: [canonical…], unknown: [name…] }.
 * domain null = nobody but the owner — write nothing.
 */
function classify(attendees, people) {
  const others = [];
  for (const raw of attendees) {
    const name = unquote(raw);
    if (!name) continue;
    if (people.self.has(key(name))) continue;
    const fixed = people.corrections.get(key(name)) || name;
    if (people.ignored.has(key(fixed))) continue;
    others.push(fixed);
  }
  if (others.length === 0) return { domain: null, links: [], unknown: [] };

  const links = people.ownerLink ? [people.ownerLink] : [];
  const unknown = [];
  let personal = false;
  for (const name of others) {
    const canonical = people.known.get(key(name));
    if (people.personal.has(key(name))) personal = true;
    if (!canonical) unknown.push(name);
    const link = canonical || name;
    if (!links.includes(link)) links.push(link);
  }
  return { domain: personal ? "personal" : "work", links, unknown };
}

// ---- meetings ---------------------------------------------------------------

// Summaries under summaries/<YYYY-MM>/<MM-DD>/ on or after `since` (YYYY-MM-DD).
function listSummaries(vault, since) {
  const root = path.join(vault, P.summaries);
  const out = [];
  let months = [];
  try {
    months = readdir(root).filter((d) => /^\d{4}-\d{2}$/.test(d));
  } catch (e) {
    if (e.code === "ENOENT") return out;
    throw e;
  }
  for (const ym of months.sort()) {
    for (const md of readdir(path.join(root, ym)).filter((d) => /^\d{2}-\d{2}$/.test(d)).sort()) {
      const date = `${ym.slice(0, 4)}-${md}`;
      if (since && date < since) continue;
      for (const file of readdir(path.join(root, ym, md)).filter((f) => f.endsWith(".md")).sort()) {
        out.push({ ym, md, date, file });
      }
    }
  }
  return out;
}

const processedPath = (vault, domain, m) =>
  path.join(vault, domain === "personal" ? P.personalProcessed : P.workProcessed, m.ym, m.md, m.file);

// Where an existing processed note for this meeting sits, or null.
function existingNote(vault, m) {
  if (fs.existsSync(processedPath(vault, "work", m))) return "work";
  if (fs.existsSync(processedPath(vault, "personal", m))) return "personal";
  return null;
}

function renderNote(m, fm, links) {
  const title = fmField(fm, "title") || path.basename(m.file, ".md");
  const transcript = fmField(fm, "transcript");
  const lines = [
    "---",
    `title: ${JSON.stringify(title)}`,
    `date: ${m.date}`,
    "attendees:",
    ...links.map((n) => `  - ${JSON.stringify(`[[${n}]]`)}`),
    `summary: ${JSON.stringify(`[[${P.summaries}/${m.ym}/${m.md}/${path.basename(m.file, ".md")}]]`)}`,
  ];
  if (transcript) lines.push(`transcript: ${JSON.stringify(`[[${transcript}]]`)}`);
  lines.push("source: meeting-links", "---", "");
  return lines.join("\n");
}

/**
 * Link every unlinked meeting since `since`. Returns a report; writes only
 * when dryRun is false.
 */
function run({ vault = DEFAULT_VAULT, since, dryRun = false, log = () => {} } = {}) {
  const people = loadPeople(vault);
  const report = { scanned: 0, already: 0, work: 0, personal: 0, ownerOnly: 0, review: [], errors: [], written: [] };
  const reviewLines = [];

  for (const m of listSummaries(vault, since)) {
    report.scanned++;
    try {
      if (existingNote(vault, m)) {
        report.already++;
        continue;
      }
      const fm = frontmatter(readFileSyncRetry(path.join(vault, P.summaries, m.ym, m.md, m.file), "utf8"));
      const { domain, links, unknown } = classify(asList(fmField(fm, "attendees")), people);
      if (!domain) {
        report.ownerOnly++;
        continue;
      }
      report[domain]++;
      const target = processedPath(vault, domain, m);
      log(`${dryRun ? "would write" : "write"} ${domain}: ${path.relative(vault, target)} (${links.length} attendees)`);
      if (!dryRun) {
        withRetry(() => fs.mkdirSync(path.dirname(target), { recursive: true }));
        try {
          // "wx": never overwrite. A retry after a lock that let the first
          // attempt create the file lands here as EEXIST — the note exists.
          writeFileSyncRetry(target, renderNote(m, fm, links), { flag: "wx" });
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          report.already++;
          report[domain]--;
          continue;
        }
      }
      report.written.push(path.relative(vault, target));
      for (const name of unknown) {
        if (people.triaged.has(key(name))) continue;
        people.triaged.add(key(name));
        report.review.push(name);
        reviewLines.push(
          `- **${name}** (no email) — seen ${m.date} in [[${path.basename(m.file, ".md")}]] — added by meeting-links, attendance only.`
        );
      }
    } catch (e) {
      report.errors.push(`${m.ym}/${m.md}/${m.file}: ${e.message}`);
    }
  }

  if (reviewLines.length && !dryRun) {
    const file = path.join(vault, P.review);
    const current = readIfExists(file) || "";
    writeFileSyncRetry(file, (current && !current.endsWith("\n") ? "\n" : "") + reviewLines.join("\n") + "\n", { flag: "a" });
  }
  return report;
}

// ---- CLI --------------------------------------------------------------------

function todayNY() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

function minusDays(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

function main(argv) {
  const dryRun = argv.includes("--dry-run");
  const sinceArg = argv.find((a) => a.startsWith("--since="));
  const since = sinceArg ? sinceArg.slice("--since=".length) : minusDays(todayNY(), WINDOW_DAYS);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    console.error(`Invalid --since: "${since}". Expected YYYY-MM-DD.`);
    return 1;
  }
  let r;
  try {
    r = run({ since, dryRun, log: (l) => console.log(`[meeting-links] ${l}`) });
  } catch (e) {
    console.error(`❌ meeting-links: ${e.message}`);
    return 1;
  }
  console.log(
    `[meeting-links] since ${since}: ${r.scanned} summaries — ${r.already} already linked, ` +
      `${r.work} work, ${r.personal} personal, ${r.ownerOnly} owner-only (skipped), ` +
      `${r.review.length} new names for _review.md${dryRun ? " (dry run, nothing written)" : ""}`
  );
  if (r.errors.length) {
    for (const e of r.errors) console.error(`❌ meeting-links: ${e}`);
    return 1;
  }
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { run, classify, loadPeople, parseRegistry, parseCorrections, listSummaries, renderNote, existingNote };
