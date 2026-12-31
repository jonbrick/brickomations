/**
 * 📋 Daily Records — one row per vault daily note, the page body mirroring the
 * note's markdown. Retired with the daily note (Thu 2026-12-31): nothing writes
 * it any more, the 2026 table stays as a frozen copy, and 2027 has none
 * (optional in src/config/tables.js). Kept so the table key still resolves.
 */
module.exports = {
  properties: {
    day: { name: "Day", type: "title", enabled: true },
    date: { name: "Date", type: "date", enabled: true },
    source: { name: "Source", type: "rich_text", enabled: true },
    synced: { name: "Synced", type: "date", enabled: true },
  },
  fieldMappings: {},
};
