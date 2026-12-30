#!/usr/bin/env node
/**
 * Build the Notion tables file (src/config/tables.js) — read-only on Notion.
 *
 *   yarn tables:build --page=<new year's page URL> [--year=2027] [--out=path] [--write]
 *
 * - The first year's IDs (2026) come from the old .env names (TABLES[k].env),
 *   and the shared NYC tables likewise. Each is retrieved and its title
 *   checked against the expected name.
 * - The new year's IDs come from walking its year page and the page's
 *   "Databases" subpage, matching table titles ("{year} Weeks" → "2027
 *   Weeks"). Titles with no year ("Daily Records", "Oura (Sleep)") are told
 *   apart by their parent page: every match must sit under the year page
 *   (a synced block showing last year's tables doesn't count).
 * - Stops on a missing or ambiguous match. Big Rocks may be missing.
 * - Without --write it only prints the matches (IDs masked). --write needs
 *   --out, so nothing lands in the real file by accident.
 *
 * Page URLs and IDs are never committed: pass the page at run time.
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { Client, LogLevel } = require("@notionhq/client");
const config = require("../src/config/notion");
const { TABLES, SHARED_TABLES, OPTIONAL_TABLES, validateTablesFile } = require("../src/config/tables");

const arg = (name) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const flag = (name) => process.argv.includes(`--${name}`);

const FIRST_YEAR = 2026;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Mask every Notion ID inside a message (API errors quote the full ID). */
const maskIds = (text) =>
  String(text).replace(/[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi, (m) => mask(m));
const mask = (id) => {
  const s = String(id || "").replace(/-/g, "");
  return s.length < 10 ? "(none)" : `${s.slice(0, 4)}…${s.slice(-4)}`;
};
const norm = (s) =>
  String(s || "")
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
const idOf = (s) => {
  const m = String(s || "").match(/[0-9a-f]{32}|[0-9a-f-]{36}/i);
  return m ? m[0].replace(/-/g, "").toLowerCase() : null;
};
const plain = (rich) => (rich || []).map((t) => t.plain_text).join("");

function client() {
  // Quiet the SDK's own warning log: it prints full table IDs.
  return new Client({ auth: config.getToken ? config.getToken() : process.env.NOTION_TOKEN, logLevel: LogLevel.ERROR, logger: () => {} });
}

/** Expected titles for a table in a year: the full name, then the yearless fallback. */
function expectedTitles(key, year) {
  const t = TABLES[key].title;
  const full = t.replace("{year}", String(year));
  const out = [full];
  if (t.includes("{year}")) out.push(t.replace("{year} ", ""));
  return out.map(norm);
}

async function listChildren(notion, blockId) {
  const out = [];
  let cursor;
  do {
    const res = await notion.blocks.children.list({ block_id: blockId, start_cursor: cursor, page_size: 100 });
    out.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
    await sleep(150);
  } while (cursor);
  return out;
}

/**
 * Every inline table under a page: [{id, title, where}]. Descends into
 * columns, toggles and synced blocks; into child pages only when titled
 * "Databases" (or "<year> Databases").
 */
async function findTables(notion, pageId, where, depth = 0) {
  const found = [];
  for (const b of await listChildren(notion, pageId)) {
    if (b.type === "child_database") {
      found.push({ id: b.id.replace(/-/g, ""), title: b.child_database.title, where });
    } else if (b.type === "child_page") {
      if (depth === 0 && /(^|\s)databases$/i.test(b.child_page.title.trim())) {
        found.push(...(await findTables(notion, b.id, `"${b.child_page.title}" subpage`, depth + 1)));
      }
    } else if (b.has_children) {
      found.push(...(await findTables(notion, b.id, where, depth)));
    }
  }
  return found;
}

/** True when a database sits (somewhere) under the given page. */
async function isUnder(notion, databaseId, pageId) {
  let parent = (await notion.databases.retrieve({ database_id: databaseId })).parent;
  for (let hops = 0; hops < 12 && parent; hops++) {
    await sleep(120);
    if (parent.type === "workspace") return false;
    const id = (parent.page_id || parent.block_id || parent.database_id || "").replace(/-/g, "");
    if (parent.type === "page_id" && id === pageId) return true;
    if (parent.type === "page_id") parent = (await notion.pages.retrieve({ page_id: id })).parent;
    else if (parent.type === "block_id") parent = (await notion.blocks.retrieve({ block_id: id })).parent;
    else if (parent.type === "database_id") parent = (await notion.databases.retrieve({ database_id: id })).parent;
    else return false;
  }
  return false;
}

/** The new year's tables, by walking its page. Returns {ids, report, problems}. */
async function buildYearFromPage(notion, pageUrl, year) {
  const pageId = idOf(pageUrl);
  if (!pageId) throw new Error(`--page doesn't look like a Notion page URL or ID`);
  const page = await notion.pages.retrieve({ page_id: pageId });
  const pageTitle = plain(Object.values(page.properties || {}).find((p) => p.type === "title")?.title);
  if (!new RegExp(`\\b${year}\\b`).test(pageTitle)) {
    throw new Error(`The page is titled "${pageTitle}", not ${year}`);
  }
  const found = await findTables(notion, pageId, "year page");
  const ids = {};
  const report = [];
  const problems = [];
  for (const key of Object.keys(TABLES)) {
    const [full, yearless] = expectedTitles(key, year);
    let hits = found.filter((f) => norm(f.title) === full);
    let rule = "title";
    if (hits.length === 0 && yearless) {
      hits = found.filter((f) => norm(f.title) === yearless);
      rule = "title without year";
    }
    // Same table found twice (page + subpage link) counts once.
    hits = hits.filter((h, i) => hits.findIndex((x) => x.id === h.id) === i);
    const confirmed = [];
    for (const h of hits) if (await isUnder(notion, h.id, pageId)) confirmed.push(h);
    if (confirmed.length === 1) {
      ids[key] = confirmed[0].id;
      report.push({ key, id: confirmed[0].id, title: confirmed[0].title, where: confirmed[0].where, rule });
    } else if (confirmed.length === 0) {
      if (OPTIONAL_TABLES.has(key)) report.push({ key, id: null, title: "(none — optional)", where: "", rule: "" });
      else problems.push(`${key}: no table titled "${TABLES[key].title.replace("{year}", year)}" under the ${year} page${hits.length ? ` (${hits.length} found elsewhere)` : ""}`);
    } else {
      problems.push(`${key}: ${confirmed.length} tables match — ${confirmed.map((c) => `"${c.title}" (${c.where}, ${mask(c.id)})`).join(", ")}`);
    }
  }
  const used = new Set(Object.values(ids));
  const unmatched = found.filter((f) => !used.has(f.id)).map((f) => `"${f.title}" (${f.where})`);
  return { ids, report, problems, unmatched };
}

/** The first year's tables from the old .env names, each title checked. */
async function buildYearFromEnv(notion, year) {
  const ids = {};
  const report = [];
  const problems = [];
  for (const [key, t] of Object.entries(TABLES)) {
    const id = (process.env[t.env] || "").replace(/-/g, "");
    if (!id) {
      if (OPTIONAL_TABLES.has(key)) report.push({ key, id: null, title: "(none — optional)" });
      else problems.push(`${key}: ${t.env} is empty`);
      continue;
    }
    let title = "";
    try {
      title = plain((await notion.databases.retrieve({ database_id: id })).title);
    } catch (e) {
      problems.push(`${key}: ${t.env} can't be read (${e.message})`);
      continue;
    }
    await sleep(120);
    const ok = expectedTitles(key, year).includes(norm(title));
    ids[key] = id;
    report.push({ key, id, title, note: ok ? "" : "⚠ title differs from the expected name" });
  }
  return { ids, report, problems };
}

function buildShared() {
  const shared = {};
  const problems = [];
  for (const [key, t] of Object.entries(SHARED_TABLES)) {
    const id = (process.env[t.env] || "").replace(/-/g, "");
    if (id) shared[key] = id;
    else problems.push(`${key}: ${t.env} is empty`);
  }
  return { shared, problems };
}

function printReport(label, rows) {
  console.log(`\n${label}`);
  for (const r of rows) {
    const extra = [r.where, r.rule && r.rule !== "title" ? `matched by ${r.rule}` : "", r.note].filter(Boolean).join(" · ");
    console.log(`  ${r.key.padEnd(22)} ${mask(r.id).padEnd(10)} ${r.title}${extra ? `  — ${extra}` : ""}`);
  }
}

async function main() {
  const pageUrl = arg("page");
  const year = Number(arg("year") || FIRST_YEAR + 1);
  const out = arg("out");
  if (!pageUrl) throw new Error("--page=<the new year's page URL> is required");
  if (flag("write") && !out) throw new Error("--write needs --out=<path>");

  const notion = client();
  const first = await buildYearFromEnv(notion, FIRST_YEAR);
  const next = await buildYearFromPage(notion, pageUrl, year);
  const { shared, problems: sharedProblems } = buildShared();

  printReport(`${FIRST_YEAR} (from .env)`, first.report);
  printReport(`${year} (from the year page)`, next.report);
  console.log(`\nShared: ${Object.entries(shared).map(([k, v]) => `${k} ${mask(v)}`).join(", ")}`);
  if (next.unmatched.length) console.log(`\nTables on the ${year} page no script uses: ${next.unmatched.join(", ")}`);

  const problems = [...first.problems, ...next.problems, ...sharedProblems];
  if (problems.length) {
    console.log(`\n❌ ${problems.length} problem(s), nothing written:\n  ${problems.join("\n  ")}`);
    process.exitCode = 1;
    return;
  }
  const data = { years: { [FIRST_YEAR]: first.ids, [year]: next.ids }, shared };
  for (const y of Object.keys(data.years)) {
    for (const k of Object.keys(data.years[y])) if (!data.years[y][k]) delete data.years[y][k];
  }
  validateTablesFile(data);
  if (!flag("write")) {
    console.log(`\n✓ All matched. Nothing written (pass --write --out=<path> to write).`);
    return;
  }
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(path.resolve(out), JSON.stringify(data, null, 2) + "\n");
  console.log(`\n✅ Wrote ${path.resolve(out)}`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`❌ ${e.message}`);
    process.exit(1);
  });
}

module.exports = { maskIds, expectedTitles, norm, mask, idOf, isUnder, client };
