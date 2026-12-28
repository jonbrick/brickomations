#!/usr/bin/env node

// format-alert.js — turns a watchdog alert into the short iMessage Jon reads on
// his phone. The raw error stays in the ping file and the watchdog log; the
// text only says what happened, when, and what fixes it:
//
//   ❌ Sync failed
//   iCloud offloaded collected.json
//   Failed at 7:02 PM
//   Fix: Keep Downloaded on its folder
//
// Line 1 = job + state, line 2 = what happened, line 3 = time, line 4 = fix.
// Lines that don't apply are left out. Map agreed Fri 2026-12-04.
//
// CLI (called by scripts/heartbeat-watchdog.sh):
//   node format-alert.js --job yarn-sync --state failed --at <ISO|epoch> \
//     [--time-kind failed|expected] [--fix "..."] -- <raw detail>

const JOB_NAMES = {
  "yarn-sync": "Sync",
  "pull-linear": "Linear pull",
  "brickomations-daily-brief": "Daily brief",
  "cowork-morning-brief": "Morning brief",
  "cowork-evening-processor": "Evening processor",
  "granola-sync": "Granola",
  "app-launcher": "App launcher",
  "catch-up": "Login catch-up",
};

const STATES = { failed: "failed", "didnt-run": "didn't run", stalled: "stalled" };

const RETRIES = "Next run retries";
const CODE_FIX = "Needs a code fix";

// Services an error can name; first one found in the text wins.
const SERVICES = [
  "Linear", "Notion", "Oura", "Withings", "Strava", "GitHub", "Google Calendar",
  "Google", "Granola", "Todoist", "Steam", "Spotify",
];

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function basename(p) {
  return p.replace(/\/+$/, "").split("/").pop();
}

function findService(text) {
  return SERVICES.find((s) => text.includes(s)) || null;
}

function dayDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${DAYS[new Date(y, m - 1, d).getDay()]} ${iso}`;
}

// Strip the wrappers the pipeline stacks on an error ("Failed: pull: exit 1:
// ❌ Error: ...") so the fallback line starts at the actual message.
function stripWrappers(text) {
  let t = text.trim();
  let prev;
  do {
    prev = t;
    t = t
      .replace(/^status=failed:?\s*/i, "")
      .replace(/^(❌|✗)\s*/, "")
      .replace(/^(Error|Failed|TypeError|ReferenceError):\s*/, "")
      .replace(/^[\w-]+: exit \d+:\s*/, "")
      .trim();
  } while (t !== prev);
  return t;
}

function cap(text, n = 100) {
  return text.length > n ? text.slice(0, n - 3) + "..." : text;
}

// raw error text → { what, fix }. One rule per row of the agreed table; order
// matters where texts overlap (a timeout inside a Notion error is a timeout).
function classify(raw) {
  const text = (raw || "").replace(/\\"/g, '"');
  let m;

  // iCloud evicted the file to a dataless placeholder (EDEADLK).
  if (/system error -11\b/i.test(text)) {
    m = text.match(/(?:open|read|stat) '([^']+)'/);
    return {
      what: `iCloud offloaded ${m ? basename(m[1]) : "a file"}`,
      fix: "Fix: Keep Downloaded on its folder",
    };
  }

  // A step killed at its time limit (cli/sync.js extractErrorDetail).
  if ((m = text.match(/killed by SIG\w+ after (\d+)\s*min(?: \(last reached: ([^)]*)\))?/))) {
    const step = (m[2] || "")
      .split(":")[0]
      .replace(/^[^A-Za-z]+/, "")
      .replace(/^Refreshing\s+/, "")
      .replace(/\.+$/, "")
      .trim();
    return { what: `${step || "A step"} timed out (${m[1]} min)`, fix: RETRIES };
  }

  if ((m = text.match(/^\W*([A-Za-z][\w ()]*?)(?: failed)?: .*Refresh token expired or revoked/))
      || /token (?:expired|revoked)|invalid_grant/i.test(text)) {
    const svc = (m && m[1].replace(/\s*\(.*\)$/, "")) || findService(text) || "A service";
    return { what: `${svc} login expired`, fix: "Fix: yarn tokens:setup" };
  }

  if ((m = text.match(/([^:.|]+?) is not a property that exists/))) {
    return { what: `Notion field "${m[1].trim()}" is gone`, fix: CODE_FIX };
  }
  if ((m = text.match(/Status option "([^"]+)" does not exist/))) {
    return { what: `Notion status "${m[1]}" is gone`, fix: CODE_FIX };
  }

  if (/timeout of \d+ms exceeded|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|status(?: code)?:? 5\d\d\b/i.test(text)) {
    return { what: `${findService(text) || "A service"} didn't respond`, fix: RETRIES };
  }
  if ((m = text.match(/Request to (\w+) API failed with status:? (\d+)/))) {
    return { what: `${m[1]} API error ${m[2]}`, fix: RETRIES };
  }

  if ((m = text.match(/No daily note found for (\d{4}-\d{2}-\d{2})/))) {
    return { what: `No daily note for ${dayDate(m[1])}`, fix: null };
  }

  if ((m = text.match(/ENOENT: no such file or directory, (\w+) '([^']+)'/))) {
    const kind = /^(mkdir|scandir|opendir|rmdir)$/.test(m[1]) ? "Folder" : "File";
    return { what: `${kind} not found: ${basename(m[2])}`, fix: null };
  }

  const stripped = stripWrappers(text);
  return { what: stripped ? cap(stripped) : null, fix: null };
}

function toDate(at) {
  if (at === undefined || at === null || at === "") return null;
  if (/^\d+$/.test(String(at))) return new Date(Number(at) * 1000);
  // BSD-style ±HHMM offsets → ±HH:MM so Date parses them everywhere.
  const d = new Date(String(at).replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return isNaN(d.getTime()) ? null : d;
}

function clock(d) {
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function formatAlert({ job, state = "failed", raw = "", at, timeKind, fix }) {
  const name = JOB_NAMES[job] || job;
  const { what, fix: autoFix } = classify(raw);
  const lines = [`❌ ${name} ${STATES[state] || state}`];
  if (what) lines.push(what);
  const d = toDate(at);
  if (d) {
    const kind = timeKind || (state === "didnt-run" ? "expected" : "failed");
    lines.push(`${kind === "expected" ? "Expected" : "Failed"} at ${clock(d)}`);
  }
  const finalFix = fix === undefined ? autoFix : fix;
  if (finalFix) lines.push(finalFix);
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = {};
  const dash = argv.indexOf("--");
  const flags = dash === -1 ? argv : argv.slice(0, dash);
  opts.raw = dash === -1 ? "" : argv.slice(dash + 1).join(" ");
  for (let i = 0; i < flags.length; i += 2) {
    const key = flags[i].replace(/^--/, "").replace(/-(\w)/g, (_, c) => c.toUpperCase());
    opts[key] = flags[i + 1];
  }
  return opts;
}

if (require.main === module) {
  process.stdout.write(formatAlert(parseArgs(process.argv.slice(2))) + "\n");
}

module.exports = { formatAlert, classify, JOB_NAMES };
