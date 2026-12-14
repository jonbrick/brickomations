/**
 * @layer 2 - Domain
 *
 * Pure half of scripts/push-health-ticks.js: turn a day's answer ("AM taken,
 * PM skipped", "none") into the 💊 Medication / 🍬 Supplements checkbox
 * values, and diff them against the row as it stands. No I/O here.
 *
 * Only the five day-level checkboxes are ever written. Status, the medication
 * / supplement lists, the item-level Skipped multi-selects, and rows
 * themselves are out of scope: every day of the year already has a row, and
 * the Status formula reads the boxes. (Medications and supplements are
 * hand-filled — see brickosystem-instructions.md; filling missed days on
 * Jon's go was decided Mon 2026-12-14.)
 *
 * Answer shape (one per day):
 *   { "tracker": "meds" | "supps", "date": "YYYY-MM-DD",
 *     "am": "taken" | "skipped", "pm": "taken" | "skipped" }   // either or both
 *   { "tracker": "meds" | "supps", "date": "YYYY-MM-DD", "none": true }
 */

const medications = require("../config/notion/medications");
const supplements = require("../config/notion/supplements");

/** Config key for the database, and the five checkbox names, per tracker. */
const TRACKERS = {
  meds: {
    configKey: "medications",
    props: medications.properties,
    boxes: {
      am: medications.properties.amMeds.name,
      amSkipped: medications.properties.amMedsSkipped.name,
      pm: medications.properties.pmMeds.name,
      pmSkipped: medications.properties.pmMedsSkipped.name,
      none: medications.properties.noMeds.name,
    },
  },
  supps: {
    configKey: "supplements",
    props: supplements.properties,
    boxes: {
      am: supplements.properties.amSupps.name,
      amSkipped: supplements.properties.amSuppsSkipped.name,
      pm: supplements.properties.pmSupps.name,
      pmSkipped: supplements.properties.pmSuppsSkipped.name,
      none: supplements.properties.noSupps.name,
    },
  },
};

const BATCH = ["taken", "skipped"];

/**
 * Validate one answer. Returns an error string, or null when it's usable.
 *
 * @param {Object} entry
 * @param {string} today - YYYY-MM-DD; future days can't have been taken
 * @returns {string|null}
 */
function validateEntry(entry, today) {
  if (!entry || typeof entry !== "object") return "not an object";
  if (!TRACKERS[entry.tracker]) return `tracker must be "meds" or "supps"`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.date || "")) return "date must be YYYY-MM-DD";
  if (entry.date > today) return `${entry.date} is in the future`;
  const hasBatch = entry.am !== undefined || entry.pm !== undefined;
  if (entry.none === true && hasBatch) return `"none" can't be combined with am / pm`;
  if (entry.none !== true && !hasBatch) return `needs am, pm, or "none": true`;
  for (const k of ["am", "pm"]) {
    if (entry[k] !== undefined && !BATCH.includes(entry[k])) return `${k} must be "taken" or "skipped"`;
  }
  return null;
}

/**
 * The checkbox values an answer sets. Batches left out of the answer are left
 * out here too, so they keep whatever the row already has.
 *
 * @param {Object} entry - a validated answer
 * @returns {Object} { "<checkbox name>": boolean, … }
 */
function targetBoxes(entry) {
  const b = TRACKERS[entry.tracker].boxes;
  if (entry.none === true) {
    return { [b.none]: true, [b.am]: false, [b.amSkipped]: false, [b.pm]: false, [b.pmSkipped]: false };
  }
  const out = { [b.none]: false };
  if (entry.am) Object.assign(out, { [b.am]: entry.am === "taken", [b.amSkipped]: entry.am === "skipped" });
  if (entry.pm) Object.assign(out, { [b.pm]: entry.pm === "taken", [b.pmSkipped]: entry.pm === "skipped" });
  return out;
}

/**
 * Only the boxes that actually change. Empty → the row already says this.
 *
 * @param {Object} current - { "<checkbox name>": boolean } as the row stands
 * @param {Object} target - from targetBoxes()
 * @returns {Object} the subset of target that differs from current
 */
function diffBoxes(current, target) {
  const changes = {};
  for (const [name, value] of Object.entries(target)) {
    if (Boolean(current[name]) !== value) changes[name] = value;
  }
  return changes;
}

/** "AM Meds ✓ · AM Meds Skipped ✗" — for dry-run and run output. */
function describeChanges(changes) {
  return Object.entries(changes)
    .map(([name, v]) => `${name} ${v ? "✓" : "✗"}`)
    .join(" · ");
}

module.exports = { TRACKERS, validateEntry, targetBoxes, diffBoxes, describeChanges };
