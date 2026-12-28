/**
 * @layer 1 - Utils
 *
 * Which id-less rows `yarn push` may create, and where. Creates are opt-in:
 * a row must be staged with `_create: true` and no `_notionId`.
 *
 * - tasks  → 2026 Tasks (reset:apply's new done tasks; reset:apply dedupes
 *            them at staging time)
 * - events → Events, deduped on Event Name + Date
 * - trips  → Trips, deduped on Trip Name + Date
 *
 * Events and Trips creates are held to the CREATE_YEAR table: before the
 * first create the target database's title is read and must name that year,
 * so a .env pointed at next year's table (during year rollover) can't
 * receive rows meant for this one.
 */

const CREATE_YEAR = "2026";

const CREATE_TARGETS = {
  tasks: { envVar: "TASKS_DATABASE_ID" },
  events: {
    envVar: "NOTION_EVENTS_DATABASE_ID",
    titleKey: "Event Name",
    dateKey: "Date",
    dedupe: true,
    yearGuard: true,
  },
  trips: {
    envVar: "NOTION_TRIPS_DATABASE_ID",
    titleKey: "Trip Name",
    dateKey: "Date",
    dedupe: true,
    yearGuard: true,
  },
};

const isStagedCreate = (record) => !record._notionId && record._create === true;

const nameKey = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");

function createKey(record, target) {
  const name = nameKey(record[record._titleKey || target.titleKey]);
  const date = String(record[target.dateKey] || "").slice(0, 10);
  return `${name}|${date}`;
}

/**
 * Sort a section's staged creates into accepted and skipped, before any write.
 * Accepted rows get `_titleKey` and `_propertyTypes` filled in from the pulled
 * rows when they were staged without them.
 *
 * @param {Array} records - one section of a data file (e.g. plan.json's events)
 * @param {string} configKey
 * @returns {{ accepted: Array, skipped: Array<{ record, name, reason }> }}
 */
function planCreates(records, configKey) {
  const target = CREATE_TARGETS[configKey];
  const staged = (records || []).filter(isStagedCreate);
  if (!target) {
    return {
      accepted: [],
      skipped: staged.map((record) => ({ record, name: rowName(record), reason: "creates not supported for this section" })),
    };
  }
  if (!target.dedupe) return { accepted: staged, skipped: [] };

  const pulled = records.find((r) => r._notionId && r._propertyTypes);
  const seen = new Set(records.filter((r) => r._notionId).map((r) => createKey(r, target)));
  const accepted = [];
  const skipped = [];

  for (const record of staged) {
    if (!record._titleKey) record._titleKey = target.titleKey;
    if (!record._propertyTypes && pulled) record._propertyTypes = { ...pulled._propertyTypes };
    const name = String(record[record._titleKey] || "").trim();
    const date = String(record[target.dateKey] || "");
    if (!name) {
      skipped.push({ record, name: "(unnamed)", reason: `${record._titleKey} is required` });
      continue;
    }
    if (!/^\d{4}-\d{2}-\d{2}/.test(date)) {
      skipped.push({ record, name, reason: `${target.dateKey} must be YYYY-MM-DD (got ${JSON.stringify(record[target.dateKey])})` });
      continue;
    }
    if (!record._propertyTypes) {
      skipped.push({ record, name, reason: "no property types (run yarn pull first)" });
      continue;
    }
    const key = createKey(record, target);
    if (seen.has(key)) {
      skipped.push({ record, name, reason: `same name already on ${date.slice(0, 10)}` });
      continue;
    }
    seen.add(key);
    accepted.push(record);
  }

  return { accepted, skipped };
}

function rowName(record) {
  return (record._titleKey && record[record._titleKey]) || "(unnamed)";
}

/** Plain text of a Notion database's title. */
function databaseTitle(database) {
  return (database?.title || []).map((t) => t.plain_text ?? t.text?.content ?? "").join("").trim();
}

/** Throws unless the database title names CREATE_YEAR (and no other year). */
function assertCreateYear(title, label) {
  const years = title.match(/\b20\d{2}\b/g) || [];
  if (!years.includes(CREATE_YEAR) || years.some((y) => y !== CREATE_YEAR)) {
    throw new Error(
      `${label} target is "${title || "(untitled)"}", not a ${CREATE_YEAR} table — no rows created`
    );
  }
}

module.exports = {
  CREATE_YEAR,
  CREATE_TARGETS,
  isStagedCreate,
  planCreates,
  databaseTitle,
  assertCreateYear,
};
