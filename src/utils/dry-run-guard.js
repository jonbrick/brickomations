/**
 * @layer 1 - Utils
 *
 * Dry-run write guard. Once installed, a process can only READ: every write
 * path is patched to throw before anything leaves the process.
 *
 * - Files: every fs write (sync, callback and promise forms, write streams,
 *   opens with a write flag) throws unless its real path — symlinks resolved —
 *   is under an allowed folder (default: this repo's local/ and the OS temp
 *   folder). The repo's data/ is a symlink to the live files, so it resolves
 *   outside local/ and is blocked, as is every hard-coded live path.
 * - Notion: @notionhq/client's Client.prototype.request allows GET, database
 *   and data-source queries, and search. Anything else (create, update,
 *   archive, block append/delete) throws.
 * - Google (Calendar): gaxios' request allows GET and the OAuth token refresh.
 * - Linear and other HTTP via axios or fetch: GET, OAuth token calls,
 *   GraphQL queries and Notion reads (same rule as above) are allowed; a
 *   GraphQL mutation or any other write throws.
 * - Child processes: spawning throws (a child would run unguarded), except
 *   the read-only `gh auth token` config validation runs.
 *
 * Each block is recorded in blocked() and printed to stderr as
 * "[dry-run guard] blocked …" with Notion IDs masked.
 *
 * Preload it with `node -r ./src/utils/dry-run-guard.js` and
 * ROLLOVER_DRY_RUN_GUARD=1, or call install() first thing.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const records = [];
let installed = false;
let allowRoots = [];

const ID_RE = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;
const maskIds = (s) => String(s).replace(ID_RE, (m) => `${m.replace(/-/g, "").slice(0, 4)}…${m.slice(-4)}`);

function realish(p) {
  // Real path of the nearest existing ancestor, plus the rest.
  let cur = path.resolve(String(p));
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(String(p));
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isAllowedPath(p) {
  if (p === undefined || p === null || typeof p === "number") return false;
  const target = realish(p instanceof URL ? p.pathname : p);
  return allowRoots.some((root) => target === root || target.startsWith(root + path.sep));
}

function block(kind, detail) {
  const msg = `${kind}: ${maskIds(detail)}`;
  records.push({ kind, detail: maskIds(detail) });
  process.stderr.write(`[dry-run guard] blocked ${msg}\n`);
  const err = new Error(`dry-run guard blocked ${msg}`);
  err.code = "DRY_RUN_BLOCKED";
  return err;
}

const WRITE_FNS = [
  "writeFile", "appendFile", "mkdir", "rename", "unlink", "rm", "rmdir",
  "copyFile", "cp", "symlink", "link", "truncate", "chmod", "chown",
  "utimes", "lchown", "lutimes", "mkdtemp",
];

function patchFs() {
  const guardPathArgs = (name, args) => {
    // Paths are args 0 (and 1 for rename/copy/link/symlink destinations).
    const paths = ["rename", "copyFile", "cp", "symlink", "link"].includes(name)
      ? [args[1]]
      : [args[0]];
    for (const p of paths) {
      if (!isAllowedPath(p)) throw block("file write", `${name} ${p}`);
    }
  };
  for (const name of WRITE_FNS) {
    for (const [obj, fn] of [[fs, name], [fs, `${name}Sync`], [fs.promises, name]]) {
      const orig = obj[fn];
      if (typeof orig !== "function") continue;
      obj[fn] = function guarded(...args) {
        guardPathArgs(name, args);
        return orig.apply(this, args);
      };
    }
  }
  const writeFlag = (flags) => typeof flags === "string" ? /[wa+]/.test(flags) : typeof flags === "number" ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT)) !== 0 : false;
  for (const [obj, fn] of [[fs, "open"], [fs, "openSync"], [fs.promises, "open"]]) {
    const orig = obj[fn];
    obj[fn] = function guarded(p, flags, ...rest) {
      if (writeFlag(flags) && !isAllowedPath(p)) throw block("file write", `open(${flags}) ${p}`);
      return orig.call(this, p, flags, ...rest);
    };
  }
  const origStream = fs.createWriteStream;
  fs.createWriteStream = function guarded(p, ...rest) {
    if (!isAllowedPath(p)) throw block("file write", `createWriteStream ${p}`);
    return origStream.call(this, p, ...rest);
  };
}

function notionAllowed(method, p) {
  const m = String(method || "get").toLowerCase();
  if (m === "get") return true;
  if (m !== "post") return false;
  return /^(databases|data_sources)\/[^/]+\/query$/.test(p) || p === "search";
}

function patchNotion() {
  const { Client } = require("@notionhq/client");
  const orig = Client.prototype.request;
  Client.prototype.request = function guarded(args) {
    if (!notionAllowed(args?.method, args?.path)) {
      return Promise.reject(block("Notion write", `${String(args?.method).toUpperCase()} ${args?.path}`));
    }
    return orig.call(this, args);
  };
}

const isTokenUrl = (url) => /oauth2?\b|\/token\b/i.test(String(url));
const isMutation = (body) => {
  let q = body;
  if (typeof body === "string") {
    try { q = JSON.parse(body); } catch { return /\bmutation\b/.test(body); }
  }
  return Boolean(q && typeof q.query === "string" && /^\s*mutation\b/.test(q.query));
};
const isGraphqlQuery = (url, body) => /graphql/i.test(String(url)) && !isMutation(body);
// The Notion client sends its requests through fetch: a Notion URL gets
// the same read-only rule as Client.request (queries are POSTs).
const notionUrlAllowed = (url, method) => {
  const m = String(url).match(/^https:\/\/api\.notion\.com\/v1\/([^?]*)/);
  return Boolean(m) && notionAllowed(method, m[1]);
};
const httpAllowed = (method, url, body) =>
  method === "GET" || isTokenUrl(url) || isGraphqlQuery(url, body) || notionUrlAllowed(url, method);

function patchGaxios() {
  const { Gaxios } = require("gaxios");
  const orig = Gaxios.prototype.request;
  Gaxios.prototype.request = function guarded(opts = {}) {
    const method = String(opts.method || "GET").toUpperCase();
    if (method !== "GET" && !isTokenUrl(opts.url)) {
      return Promise.reject(block("Google write", `${method} ${opts.url}`));
    }
    return orig.call(this, opts);
  };
}

function patchAxios() {
  const axios = require("axios");
  const Axios = axios.Axios || axios.default?.Axios;
  const orig = Axios.prototype.request;
  Axios.prototype.request = function guarded(configOrUrl, maybeConfig) {
    const cfg = typeof configOrUrl === "string" ? { ...(maybeConfig || {}), url: configOrUrl } : configOrUrl || {};
    const method = String(cfg.method || "get").toUpperCase();
    const url = `${cfg.baseURL || this.defaults?.baseURL || ""}${cfg.url || ""}`;
    if (!httpAllowed(method, url, cfg.data)) {
      return Promise.reject(block("HTTP write", `${method} ${url}${isMutation(cfg.data) ? " (GraphQL mutation)" : ""}`));
    }
    return orig.call(this, configOrUrl, maybeConfig);
  };
}

function patchFetch() {
  if (typeof globalThis.fetch !== "function") return;
  const orig = globalThis.fetch;
  globalThis.fetch = function guarded(input, init = {}) {
    const url = typeof input === "string" ? input : input?.url;
    const method = String(init.method || input?.method || "GET").toUpperCase();
    if (!httpAllowed(method, String(url), init.body)) {
      return Promise.reject(block("HTTP write", `${method} ${url}`));
    }
    return orig.call(this, input, init);
  };
}

// Read-only commands config loading runs (the GitHub token lookup).
const READ_ONLY_COMMANDS = [/^(\S*\/)?gh auth token$/];

function patchChildProcess() {
  const cp = require("child_process");
  for (const fn of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    const orig = cp[fn];
    cp[fn] = function guarded(cmd, ...rest) {
      const line = ["execFile", "execFileSync", "spawn", "spawnSync"].includes(fn) && Array.isArray(rest[0])
        ? [cmd, ...rest[0]].join(" ")
        : String(cmd);
      if (READ_ONLY_COMMANDS.some((re) => re.test(line.trim()))) return orig.call(this, cmd, ...rest);
      throw block("child process", `${fn} ${line}`);
    };
  }
}

/**
 * @param {{allow?: string[]}} [opts] - folders writes may land in
 */
function install(opts = {}) {
  if (installed) return;
  installed = true;
  const fromEnv = (process.env.ROLLOVER_DRY_RUN_ALLOW || "").split(path.delimiter).filter(Boolean);
  allowRoots = [
    ...(opts.allow || [path.join(REPO_ROOT, "local"), os.tmpdir()]),
    ...fromEnv,
  ].map(realish);
  patchFs();
  patchNotion();
  patchGaxios();
  patchAxios();
  patchFetch();
  patchChildProcess();
}

const blocked = () => records.slice();

if (process.env.ROLLOVER_DRY_RUN_GUARD === "1") install();

module.exports = { install, blocked, isAllowedPath, notionAllowed, isMutation, maskIds };
