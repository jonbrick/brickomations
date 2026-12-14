/**
 * @layer 2 - Domain
 *
 * One way to name a calendar: its CALENDARS key in unified-sources.js
 * ("sober", "sleepIn", "cooking", …). The key resolves to the calendar's .env
 * var at write time, so skill-written JSON and manifests never carry a
 * calendar id, and a new calendar becomes addressable the moment it's added
 * to CALENDARS — no second alias list to keep in step.
 *
 * Matching is case-insensitive ("SleepIn", "sleepin" and "sleepIn" are one key).
 */

const { CALENDARS } = require("../config/unified-sources");

/** Lowercased key → { key, envVar } for every calendar that has an env var. */
const BY_KEY = Object.fromEntries(
  Object.entries(CALENDARS)
    .filter(([, cal]) => cal && cal.envVar)
    .map(([key, cal]) => [key.toLowerCase(), { key, envVar: cal.envVar }])
);

/**
 * The env var behind a calendar key, or null when the value isn't a key.
 *
 * @param {string} value
 * @returns {string|null}
 */
function calendarEnvVar(value) {
  const hit = BY_KEY[String(value || "").toLowerCase()];
  return hit ? hit.envVar : null;
}

/**
 * Resolve a calendar key to its id. A value that isn't a key passes through
 * untouched (a raw calendar id or email). A key whose env var is unset throws,
 * so callers can fail the whole run before any write.
 *
 * @param {string} value - calendar key, id, or email
 * @param {Object} [env=process.env]
 * @returns {string}
 */
function resolveCalendar(value, env = process.env) {
  const envVar = calendarEnvVar(value);
  if (!envVar) return value;
  const id = env[envVar];
  if (!id) throw new Error(`calendar "${value}" needs ${envVar} in .env`);
  return id;
}

module.exports = { calendarEnvVar, resolveCalendar };
