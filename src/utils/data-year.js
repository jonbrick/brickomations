/**
 * @layer 1 - Utils
 *
 * The year the local data files were pulled for: data/plan.json's
 * _meta.year (yarn pull writes the current year there), else the current
 * year. Readers of data/*.json use it to name year-carrying columns
 * ("⏰ 2027 Weeks") so a file pulled on Sat 2027-01-02 (still 2026's Week 53)
 * is read with 2026's names until the next pull.
 */

const fs = require("fs");
const path = require("path");
const tables = require("../config/tables");

const PLAN_FILE = path.join(__dirname, "..", "..", "data", "plan.json");

function dataYear(planFile = PLAN_FILE) {
  try {
    const year = JSON.parse(fs.readFileSync(planFile, "utf8"))?._meta?.year;
    if (Number.isInteger(year)) return year;
  } catch {
    // No plan.json yet: fall back to the current year.
  }
  return tables.currentYear();
}

module.exports = { dataYear };
