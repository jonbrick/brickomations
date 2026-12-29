#!/usr/bin/env node

// Test runner. Discovers test/*.test.js, runs every exported case, reports.
// Usage: yarn test [substring]   — substring filters by test name.
//
// Cases may be sync or async — an async case is awaited, so a rejected
// promise fails the case instead of escaping as an unhandled rejection.

const fs = require("fs");
const path = require("path");

// Tests never read the real Notion tables file: they use fake IDs for 2026
// and 2027 (2027 has no Big Rocks, like the real one).
process.env.NOTION_TABLES_FILE =
  process.env.NOTION_TABLES_FILE_FOR_TESTS || path.join(__dirname, "fixtures", "notion-tables.json");

// Tests never read or write the live data files (data/ is a symlink to them
// in every checkout): the default data folder is one that doesn't exist.
// Tests that need data build their own (test/helpers-year-fixture.js).
process.env.BRICK_DATA_DIR = path.join(require("os").tmpdir(), "brick-tests-no-live-data");
process.env.BRICK_VAULT_PERSONAL_DIR = path.join(require("os").tmpdir(), "brick-tests-no-vault");
process.env.BRICK_PROJECTS_DIR = path.join(require("os").tmpdir(), "brick-tests-no-projects");

const filter = process.argv[2] || "";
const testDir = __dirname;

const files = fs
  .readdirSync(testDir)
  .filter((f) => f.endsWith(".test.js"))
  .sort();

async function main() {
  let pass = 0;
  let fail = 0;
  const failures = [];

  for (const file of files) {
    const cases = require(path.join(testDir, file));
    const names = Object.keys(cases).filter((n) => n.includes(filter));
    if (names.length === 0) continue;

    console.log(`\n${file}`);
    for (const name of names) {
      try {
        await cases[name]();
        console.log(`  ✓ ${name}`);
        pass++;
      } catch (error) {
        console.log(`  ✗ ${name}`);
        console.log(`      ${error.message}`);
        failures.push(`${file} → ${name}: ${error.message}`);
        fail++;
      }
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);

  if (fail > 0) {
    console.log("\nFailures:");
    for (const f of failures) console.log(`  ${f}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(`Runner crashed: ${error.stack || error.message}`);
  process.exit(1);
});
