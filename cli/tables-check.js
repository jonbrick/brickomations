#!/usr/bin/env node
/**
 * Check the Notion tables file — read-only.
 *
 *   yarn tables:check
 *
 * Reads the file src/config/tables.js uses (NOTION_TABLES_FILE overrides),
 * retrieves every listed table, and checks its title against the expected
 * name for its year. Reports tables a year is missing. IDs print masked.
 * Exits 1 on any problem.
 */

require("dotenv").config();
const tables = require("../src/config/tables");
const { expectedTitles, norm, mask, maskIds, client } = require("./tables-build");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plain = (rich) => (rich || []).map((t) => t.plain_text).join("");

async function main() {
  const data = tables.loadTables();
  const notion = client();
  const problems = [];
  console.log(`Tables file: ${tables.tablesFilePath()}`);
  for (const year of tables.listedYears()) {
    console.log(`\n${year}`);
    for (const key of Object.keys(tables.TABLES)) {
      const id = data.years[year][key];
      if (!id) {
        if (tables.OPTIONAL_TABLES.has(key)) console.log(`  ${key.padEnd(22)} (none — optional)`);
        else problems.push(`${year} ${key}: not listed`);
        continue;
      }
      try {
        const title = plain((await notion.databases.retrieve({ database_id: id })).title);
        const ok = expectedTitles(key, year).includes(norm(title));
        console.log(`  ${key.padEnd(22)} ${mask(id).padEnd(10)} ${title}${ok ? "" : "  ⚠ unexpected title"}`);
        if (!ok) problems.push(`${year} ${key}: titled "${title}"`);
      } catch (e) {
        problems.push(`${year} ${key}: can't be read (${maskIds(e.message)})`);
      }
      await sleep(120);
    }
  }
  console.log(`\nShared`);
  for (const key of Object.keys(tables.SHARED_TABLES)) {
    try {
      const id = tables.sharedTableId(key);
      const title = plain((await notion.databases.retrieve({ database_id: id })).title);
      console.log(`  ${key.padEnd(22)} ${mask(id).padEnd(10)} ${title}`);
    } catch (e) {
      problems.push(`shared ${key}: ${maskIds(e.message)}`);
    }
    await sleep(120);
  }
  if (problems.length) {
    console.log(`\n❌ ${problems.length} problem(s):\n  ${problems.join("\n  ")}`);
    process.exitCode = 1;
  } else {
    console.log("\n✓ Every listed table reads and is named as expected.");
  }
}

main().catch((e) => {
  console.error(`❌ ${e.message}`);
  process.exit(1);
});
