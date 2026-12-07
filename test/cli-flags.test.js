// `yarn pull --auto --only=life` used to pull every section and report success —
// cli/pull.js only read --auto, so other flags were silently ignored. Unknown
// arguments now stop the run before anything is pulled.

const { assertEqual } = require("./helpers");
const { findUnknownArgs } = require("../src/utils/cli-flags");

const ALLOWED = ["--auto"];

module.exports = {
  "no arguments is fine"() {
    assertEqual(findUnknownArgs([], ALLOWED).length, 0);
  },
  "allowed flag passes"() {
    assertEqual(findUnknownArgs(["--auto"], ALLOWED).length, 0);
  },
  "unsupported flag with a value is caught (the --only=life case)"() {
    assertEqual(findUnknownArgs(["--auto", "--only=life"], ALLOWED).join(" "), "--only=life");
  },
  "typo of an allowed flag is caught"() {
    assertEqual(findUnknownArgs(["--atuo"], ALLOWED).join(" "), "--atuo");
  },
  "split flag value is caught (the --from X case)"() {
    assertEqual(findUnknownArgs(["--from", "X"], ALLOWED).join(" "), "--from X");
  },
  "allowed flag given a value still matches by name"() {
    assertEqual(findUnknownArgs(["--auto=true"], ALLOWED).length, 0);
  },
  "missing argument list is treated as empty"() {
    assertEqual(findUnknownArgs(undefined, ALLOWED).length, 0);
  },
};
