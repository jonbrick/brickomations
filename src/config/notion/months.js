/**
 * Months database configuration
 * Used for organizing months and their relation to years and weeks
 */
module.exports = {

  properties: {
    month: { name: "Month", type: "title", enabled: true },
    // yearInName: the real column has the year after the emoji ("⏰ 2027
    // Weeks"); src/config/tables.js columnFor(prop, year) adds it.
    year: { name: "☀️ Year", yearInName: true, type: "relation", enabled: true },
    weeks: { name: "⏰ Weeks", yearInName: true, type: "relation", enabled: true },
  },

  fieldMappings: {
    month: "month",
    year: "year",
    weeks: "weeks",
  },
};

