/**
 * Years database configuration
 * Used for organizing years in the Notion database structure
 */
module.exports = {

  properties: {
    year: { name: "Year", type: "title", enabled: true },
  },

  fieldMappings: {
    year: "year",
  },
};

