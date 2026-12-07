/**
 * CLI flag validation.
 *
 * A CLI that reads flags with process.argv.includes() ignores anything it
 * doesn't know, so a typo or an unsupported flag runs the full job and reports
 * success: `yarn pull --auto --only=life` pulled every section (found
 * Sun 2026-11-29), same failure class as `--from X` (Sat 2026-08-08).
 * Fail loud instead.
 */

/**
 * Arguments that aren't in the allowed list.
 *
 * A flag with a value (`--only=life`) is matched by its name before `=`.
 * Positional arguments count as unknown — no CLI using this takes any.
 *
 * @param {string[]} args - Arguments after the script name (process.argv.slice(2))
 * @param {string[]} allowed - Accepted flag names, e.g. ["--auto"]
 * @returns {string[]} The unknown arguments, in order; empty when all are known
 */
function findUnknownArgs(args, allowed) {
  return (args || []).filter((arg) => !allowed.includes(arg.split("=")[0]));
}

module.exports = { findUnknownArgs };
