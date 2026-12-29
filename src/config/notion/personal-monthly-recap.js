/**
 * Personal Monthly Recap Database Configuration
 * Properties are generated dynamically from unified-sources.js to ensure consistency
 */

const { generatePersonalMonthlyRecapProperties } = require("../unified-sources");

// Generate properties dynamically from unified-sources.js
const properties = generatePersonalMonthlyRecapProperties();

// Generate fieldMappings automatically (identity mappings)
const fieldMappings = {};
Object.keys(properties).forEach((key) => {
  if (key !== "title") {
    // Skip title as it's special
    fieldMappings[key] = key;
  }
});

module.exports = {
  properties,
  fieldMappings,
};

