// Upserts pulled Linear projects directly into each year's Notion Projects
// table (Linear → Notion → local: Notion is the one holistic
// layer; the phone reads it natively with no MCP/API call). Same pattern
// as linear-to-notion-tasks — no separate mirror DB.
//
// Field ownership — the sync owns columns, not rows:
//   - Sync-owned, overwritten every run: Project (title, verbatim from
//     Linear), Status, Date, Priority, Linear Lead (the lead's Linear display
//     name — the only way to tell Jon's projects from teammates'), Linear
//     ID, Linear URL, Description
//     (Linear's short summary metadata), the page BODY (Linear's project
//     overview doc, converted markdown → blocks), and the page ICON
//     (emoji by team — 🎨 PD/DSGN, 🏗️ DE; projects only, tasks get none).
//     Editing these in Notion gets reverted next run — that edit belongs
//     in Linear. A Linear project with no overview doc means an empty
//     Notion body; one with no mapped team keeps whatever icon it has.
//   - Jon-owned, never touched: Category (set to 💼 Work on create only),
//     Work Category (seeded from the project's teams on create only —
//     DSGN → 🎨 Design, DE → 🖥️ Coding), Lead,
//     Goal/Products/Tasks relations, everything else.
//   - Rows without a Linear ID (all personal projects) are invisible to
//     the sync.
//
// Reconciliation rules:
//   - Upsert on `Linear ID` (project UUID — projects have no DSGN-123-style
//     identifier) — two consecutive runs produce identical state.
//   - Status maps by Linear project state *type* (never status name —
//     project statuses are customized per project: "In Design", "Duplicate")
//     onto the existing 2026 Projects option set.
//   - Rows whose Linear ID is absent from the pull (archived, or out of
//     scope — e.g. a DE project Jon no longer leads) get Status 🫥 Gone — unless already settled
//     (🟢 Done / ❌ Canceled rows stay as they are). Rows are never
//     deleted — retiring one is a manual [DELETE] pass.
//   - Years: every year's Projects table is read and
//     helpers/linear-year-plan.js decides where each project is written. A
//     current-year row is always updated, whatever the state. An open
//     project (backlog/Icebox, planned, started, paused) with only an older
//     row gets a current-year row, and the older row is marked 🫥 Gone after
//     that create succeeds. Completed and canceled projects with no
//     current-year row stay in their year and are never created in the new
//     one; Gone projects aren't in the pull, so they never carry over.
//   - Read-only sync: no write-back to Linear, ever.

const NotionDatabase = require("../databases/NotionDatabase");
const config = require("../config");
const tables = require("../config/tables");
const { planLinearYears } = require("./helpers/linear-year-plan");
const { delay } = require("../utils/async");
const {
  markdownToBlocks,
  blocksToMarkdown,
  chunkRichText,
  normalizedBody,
  canonicalizeLinksForCompare,
} = require("../utils/notion-content");

const CONFIG_KEY = "linearProjects";
const GONE_STATUS = "🫥 Gone";

// Option names verbatim from the Notion 2026 Projects Status property —
// "⏸️  Paused" really has two spaces after the emoji.
const STATUS_BY_STATE = {
  backlog: "🧊 Icebox",
  planned: "🔴 To Do",
  started: "🔵 Doing",
  paused: "⏸️  Paused",
  completed: "🟢 Done",
  canceled: "❌ Canceled",
};

// Terminal in Linear's eyes — the gone pass leaves these alone.
const SETTLED_STATUSES = new Set(["🟢 Done", "❌ Canceled", GONE_STATUS]);

// 2026 Projects Priority uses "Medium" (unlike 2026 Tasks' "Med").
// Linear "No priority" arrives as "" (mapped upstream) and clears the select.
const PRIORITY_MAP = { Urgent: "Urgent", High: "High", Medium: "Medium", Low: "Low" };

const CREATE_ONLY_CATEGORY = "💼 Work";

// Work Category is Jon-owned like Category: seeded from the project's
// teams on create only, never overwritten. A project can be on several
// teams — first mapped key wins. Unmapped teams get no seed.
// PD is the Product Design team's key since Sep 2026; DSGN kept so
// pre-rename local snapshots still resolve.
const CREATE_ONLY_WORK_CATEGORY_BY_TEAM = {
  PD: "🎨 Design",
  DSGN: "🎨 Design",
  DE: "🖥️ Coding",
};

function workCategoryFor(project) {
  const key = (project.Teams || []).find(
    (k) => CREATE_ONLY_WORK_CATEGORY_BY_TEAM[k]
  );
  return key ? CREATE_ONLY_WORK_CATEGORY_BY_TEAM[key] : null;
}

// Page icon by team — sync-owned, unlike Work Category: a hand-changed
// icon gets reverted next run. Cross-team projects: first mapped key wins.
// Unmapped teams get "" and the icon is left alone.
const ICON_BY_TEAM = {
  PD: "🎨",
  DSGN: "🎨",
  DE: "🏗️",
};

function iconFor(project) {
  const key = (project.Teams || []).find((k) => ICON_BY_TEAM[k]);
  return key ? ICON_BY_TEAM[key] : "";
}

/**
 * Plain string values for change detection. Date is compared as a
 * start/end pair; end is "" when the project window is a single date.
 */
function syncedValues(project) {
  const start = project["Start Date"] || project["Target Date"] || "";
  const end =
    project["Start Date"] &&
    project["Target Date"] &&
    project["Target Date"] !== project["Start Date"]
      ? project["Target Date"]
      : "";
  return {
    Project: project.Name,
    Status: STATUS_BY_STATE[project.State] || "🔴 To Do",
    "Date Start": start,
    "Date End": end,
    Priority: PRIORITY_MAP[project.Priority] || "",
    "Linear Lead": project.Lead || "",
    "Linear ID": project.Id,
    "Linear URL": project.URL,
    Description: project.Description || "",
  };
}

/** The page's current sync-owned values, shaped exactly like syncedValues. */
function currentValues(db, page) {
  const range = db.extractDateRange(page, "Date");
  return {
    Project: db.extractProperty(page, "Project") || "",
    Status: db.extractProperty(page, "Status") || "",
    "Date Start": range ? range.start : "",
    // extractDateRange falls back end → start for single dates; normalize
    // that back to "" so single-date rows compare equal to single-date pulls.
    "Date End": range && range.end !== range.start ? range.end : "",
    Priority: db.extractProperty(page, "Priority") || "",
    "Linear Lead": db.extractProperty(page, "Linear Lead") || "",
    "Linear ID": db.extractProperty(page, "Linear ID") || "",
    "Linear URL": db.extractProperty(page, "Linear URL") || "",
    Description: db.extractProperty(page, "Description") || "",
  };
}

// Fully-formed Notion payloads (passed through _formatProperties verbatim)
// so the status-type property, the date range, and explicit nulls for
// cleared selects/dates need no config-driven detection.
function toPayload(values) {
  return {
    Project: { title: [{ text: { content: values.Project } }] },
    Status: { status: { name: values.Status } },
    Date: {
      date: values["Date Start"]
        ? {
            start: values["Date Start"],
            ...(values["Date End"] ? { end: values["Date End"] } : {}),
          }
        : null,
    },
    Priority: { select: values.Priority ? { name: values.Priority } : null },
    "Linear Lead": {
      select: values["Linear Lead"] ? { name: values["Linear Lead"] } : null,
    },
    "Linear ID": { rich_text: [{ text: { content: values["Linear ID"] } }] },
    "Linear URL": { url: values["Linear URL"] },
    Description: { rich_text: chunkRichText(values.Description) },
  };
}

/** Changed sync-owned fields as "Status: 🔵 Doing → 🟢 Done" fragments. */
function changedFields(current, values) {
  return Object.entries(values)
    .filter(([name, value]) => current[name] !== value)
    .map(
      ([name, value]) =>
        `${name}: ${current[name] || "(empty)"} → ${value || "(empty)"}`
    );
}

/** Linear project states that count as finished (everything else is open). */
const FINISHED_STATES = new Set(["completed", "canceled"]);

function nyDateOf(isoTimestamp) {
  return new Date(isoTimestamp).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

/** Every year's Projects rows that carry a Linear ID, as in the Tasks sync. */
async function loadRowsByYear(db) {
  const rowsByYear = {};
  for (const { year, id } of tables.tableIdsAllYears("projects")) {
    const map = new Map();
    for (const page of await db.queryDatabaseAll(id)) {
      const linearId = db.extractProperty(page, "Linear ID");
      if (!linearId) continue;
      if (map.has(linearId)) {
        throw new Error(
          `${year} Projects has two rows for Linear project ${db.extractProperty(page, "Project")} — remove one, then rerun`
        );
      }
      map.set(linearId, { pageId: page.id, status: db.extractProperty(page, "Status") || "", page });
    }
    rowsByYear[year] = map;
  }
  return rowsByYear;
}

/**
 * @param {Array} projects - Project records from pull-linear's
 *   toProjectRecord
 * @param {{dryRun?: boolean}} [opts] - dryRun reads Notion and reports the
 *   plan (counts + actions) without writing a thing.
 * @returns {Promise<{created: number, updated: number, gone: number, retired: number, unchanged: number, actions: string[], retiredRows: Array}>}
 */
async function syncLinearProjects(projects, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const db = new NotionDatabase();
  const backoffMs = config.sources.rateLimits.notion.backoffMs;
  const currentYear = tables.currentYear();

  const rowsByYear = await loadRowsByYear(db);
  const byId = new Map(projects.filter((p) => p.Id).map((p) => [p.Id, p]));

  // The projects pull brings every state, so open vs finished is explicit:
  // completed / canceled are finished; backlog (🧊 Icebox), planned, started
  // and paused are open and carry over.
  const plan = planLinearYears({
    items: [...byId.values()].map((p) => {
      const settledAt = p["Completed At"] || p["Canceled At"] || "";
      return {
        id: p.Id,
        settled: FINISHED_STATES.has(p.State),
        settledDate: settledAt ? nyDateOf(settledAt) : null,
      };
    }),
    rowsByYear,
    currentYear,
    finishedStatuses: SETTLED_STATUSES,
    yearOf: tables.yearOf,
  });

  const counts = {
    created: 0,
    updated: 0,
    gone: 0,
    retired: 0,
    unchanged: 0,
    actions: [],
    retiredRows: [],
    laterYearRows: plan.laterYearRows,
  };

  const retire = async (r, title, reason) => {
    counts.actions.push(`✕ gone ${title} in ${r.year} (${r.status} → ${GONE_STATUS}; ${reason})`);
    counts.retired++;
    counts.retiredRows.push({ title, year: r.year, from: r.status, reason });
    if (dryRun) return;
    await db.updatePage(r.pageId, { Status: { status: { name: GONE_STATUS } } }, CONFIG_KEY);
    await delay(backoffMs);
  };

  for (const w of plan.writes) {
    const project = byId.get(w.id);
    const values = syncedValues(project);
    const desiredBlocks = markdownToBlocks(project.Content || "");
    const desiredBody = normalizedBody(project.Content);
    const desiredIcon = iconFor(project);

    if (w.op === "create") {
      const carried = w.retire.length > 0 ? ` (carried over from ${w.retire.map((r) => r.year).join(", ")})` : "";
      counts.actions.push(`+ create in ${w.year} [${values.Status}] ${values.Project}${carried}`);
      counts.created++;
      if (!dryRun) {
        const workCategory = workCategoryFor(project);
        const created = await db.createPage(
          tables.tableId("projects", w.year),
          {
            ...toPayload(values),
            Category: { select: { name: CREATE_ONLY_CATEGORY } },
            ...(workCategory ? { "Work Category": { select: { name: workCategory } } } : {}),
          },
          [],
          CONFIG_KEY
        );
        if (desiredIcon) {
          await delay(backoffMs);
          await db.setPageIcon(created.id, desiredIcon);
        }
        // Body via replacePageContent, not createPage children — the create
        // endpoint caps children at 100 blocks; replace appends in batches.
        if (desiredBlocks.length > 0) {
          await delay(backoffMs);
          await db.replacePageContent(created.id, desiredBlocks);
        }
        await delay(backoffMs);
      }
      // Only after the new row exists; a throw above leaves this for the
      // next run.
      for (const r of w.retire) await retire(r, values.Project, `now in ${w.year}`);
      continue;
    }

    const page = rowsByYear[w.year].get(w.id).page;
    const current = currentValues(db, page);
    const propChanges = changedFields(current, values);
    const currentIcon = page.icon?.type === "emoji" ? page.icon.emoji : "";
    const iconChanged = Boolean(desiredIcon) && desiredIcon !== currentIcon;
    // Body compare costs one block-list read per row per run (nested
    // fetches never trigger: sync-written bodies are flat).
    const currentBody = blocksToMarkdown(await db.getPageBlocks(page.id)).trim();
    await delay(backoffMs);
    const bodyChanged =
      canonicalizeLinksForCompare(currentBody) !== canonicalizeLinksForCompare(desiredBody);
    if (propChanges.length === 0 && !bodyChanged && !iconChanged) {
      counts.unchanged++;
    } else {
      const changes = [...propChanges];
      if (iconChanged) changes.push(`Icon: ${currentIcon || "(none)"} → ${desiredIcon}`);
      if (bodyChanged) changes.push("Body: rewritten from Linear");
      counts.actions.push(`~ update in ${w.year} ${values.Project} (${changes.join("; ")})`);
      counts.updated++;
      if (!dryRun) {
        if (propChanges.length > 0) {
          await db.updatePage(page.id, toPayload(values), CONFIG_KEY);
          await delay(backoffMs);
        }
        if (iconChanged) {
          await db.setPageIcon(page.id, desiredIcon);
          await delay(backoffMs);
        }
        if (bodyChanged) {
          await db.replacePageContent(page.id, desiredBlocks);
          await delay(backoffMs);
        }
      }
    }
    for (const r of w.retire) await retire(r, values.Project, `already in ${w.year}`);
  }

  for (const g of plan.gone) {
    const title = db.extractProperty(rowsByYear[g.year].get(g.id).page, "Project");
    counts.actions.push(`✕ gone ${title} in ${g.year} (${g.status} → ${GONE_STATUS}; not in the pull)`);
    counts.gone++;
    if (dryRun) continue;
    await db.updatePage(g.pageId, { Status: { status: { name: GONE_STATUS } } }, CONFIG_KEY);
    await delay(backoffMs);
  }

  return counts;
}

module.exports = {
  syncLinearProjects,
  // Exported for tests.
  syncedValues,
};
