// Unified summary database for both Personal and Work summaries

const NotionDatabase = require("./NotionDatabase");
const { weeksRelationIds, weekRowDateProblem } = require("../utils/tables-year");
const config = require("../config");
const { buildDataProperties } = require("../utils/data-properties");
const {
  MONTHLY_RECAP_BLOCK_PROPERTIES,
  MONTHLY_RECAP_TASK_PROPERTIES,
} = require("../config/unified-sources");
const { delay } = require("../utils/async");
const tables = require("../config/tables");

// Formula → free-text snapshot map (Personal monthly recap).
// Convention: aggregate formula columns end in " Roll Up"; the paired free-text
// column drops the suffix.
const PERSONAL_FORMULA_TO_VALUES = {
  "Personal Rocks Roll Up": "Personal Rocks",
  "Monthly Habits Roll Up": "Monthly Habits",
  "Personal Trips & Events Roll Up": "Personal Trips & Events",
  "My What went well? Roll Up": "My What went well?",
  "My What did not go so well? Roll Up": "My What did not go so well?",
  "My What did I learn? Roll Up": "My What did I learn?",
  "AI What went well? Roll Up": "AI What went well?",
  "AI What did not go so well? Roll Up": "AI What did not go so well?",
  "AI What did I learn? Roll Up": "AI What did I learn?",
};

// Formula → free-text snapshot map (Work monthly recap).
const WORK_FORMULA_TO_VALUES = {
  "Work Rocks Roll Up": "Work Rocks",
  "Work Trips & Events Roll Up": "Work Trips & Events",
  "My What went well? Roll Up": "My What went well?",
  "My What did not go so well? Roll Up": "My What did not go so well?",
  "My What did I learn? Roll Up": "My What did I learn?",
  "AI What went well? Roll Up": "AI What went well?",
  "AI What did not go so well? Roll Up": "AI What did not go so well?",
  "AI What did I learn? Roll Up": "AI What did I learn?",
};

/**
 * The formula → text map for a year. Rocks Roll Up columns exist only in a
 * year that lists a Big Rocks table (2026); 2027 has none, so they're left
 * out instead of written blank. Pure.
 */
function formulaMapForYear(map, year) {
  const hasRocks = !!tables.tableId("rocks", year);
  if (hasRocks) return map;
  return Object.fromEntries(Object.entries(map).filter(([formula]) => !/Rocks Roll Up$/.test(formula)));
}

/**
 * Generic summary database for both Personal and Work summaries
 * Handles both weekly summaries and monthly summaries
 * Follows the same pattern as IntegrationDatabase
 *
 * @param {string} summaryType - "personal", "work", or "personalHabits"
 * @param {number} year - The year of the week or month being handled; picks
 *   that year's tables. Required — a summary never guesses its year.
 */
class SummaryDatabase extends NotionDatabase {
  constructor(summaryType, year) {
    super();
    if (!Number.isInteger(Number(year)) || !year) {
      throw new Error(`SummaryDatabase("${summaryType}") needs the year of the week or month it handles`);
    }
    this.year = Number(year);

    // Validate summaryType
    if (!["personal", "work", "personalHabits"].includes(summaryType)) {
      throw new Error(
        `Invalid summaryType: ${summaryType}. Must be "personal", "work", or "personalHabits"`,
      );
    }

    this.summaryType = summaryType;

    // For weekly summaries - detect if summaryType already has suffix
    const configKey =
      summaryType.endsWith("Habits") || summaryType.endsWith("Summary")
        ? summaryType
        : `${summaryType}Summary`;
    this.databaseId = tables.tableId(configKey, this.year);
    this.props = config.notion.properties[configKey];

    // For monthly summaries (separate database) - skip for personalHabits
    if (summaryType === "personalHabits") {
      this.monthlyDatabaseId = null;
      this.monthlyProps = null;
    } else {
      this.monthlyDatabaseId = tables.tableId(`${summaryType}MonthlyRecap`, this.year);
      this.monthlyProps =
        config.notion.properties[`${summaryType}MonthlyRecap`];
    }
  }

  /**
   * Find week summary record by week number and year
   * Falls back to date range query if Week Number property doesn't exist
   *
   * @param {number} weekNumber - Week number (1-52/53)
   * @param {number} year - Year
   * @param {Date} startDate - Start date of week (for fallback)
   * @param {Date} endDate - End date of week (for fallback)
   * @returns {Promise<Object|null>} Existing page or null
   */
  async findWeekSummary(weekNumber, year, startDate = null, endDate = null) {
    if (!this.databaseId) {
      return null;
    }

    const titleProperty = config.notion.getPropertyName(this.props.title);

    // Format week number with zero-padding (e.g., "01", "48")
    const weekNumberStr = String(weekNumber).padStart(2, "0");
    const summaryLabel =
      this.summaryType === "personal"
        ? "Personal Summary"
        : this.summaryType === "personalHabits"
          ? "Habits Summary"
          : "Work Summary";
    const titleValue = `Week ${weekNumberStr} ${summaryLabel}`;

    // Query by title property
    try {
      const filter = {
        property: titleProperty,
        title: {
          equals: titleValue,
        },
      };

      const results = await this.queryDatabase(this.databaseId, filter);
      if (results.length > 0) {
        return results[0];
      }
    } catch (error) {
      // If title property query fails, return null
      return null;
    }

    return null;
  }

  /**
   * Find the week's summary row for a write, and check it is the right week:
   * the row's "⏰ <year> Weeks" link must point at a week starting on
   * startDate. A row found by title in the wrong year's tables, or linked to a
   * different week, throws instead of being overwritten.
   * @returns {Promise<Object|null>} The row, or null when no row has the title
   */
  async findWeekSummaryForWrite(weekNumber, year, startDate, endDate = null) {
    const page = await this.findWeekSummary(weekNumber, year, startDate, endDate);
    if (!page) return null;

    const label = `Week ${String(weekNumber).padStart(2, "0")} (${this.summaryType})`;
    const weekIds = weeksRelationIds(page);
    if (!weekIds || weekIds.length !== 1) {
      throw new Error(
        `${label} summary row should link exactly one week, found ${weekIds ? weekIds.length : "no ⏰ Weeks column"} — not writing`
      );
    }
    const weekPage = await this.getPage(weekIds[0]);
    const problem = weekRowDateProblem(weekPage, startDate);
    if (problem) {
      throw new Error(`${label} summary row doesn't match: ${problem} — not writing`);
    }
    return page;
  }

  /**
   * Query weekly summaries by weeks array
   * @param {Array} weeks - Array of week objects with weekNumber and year
   * @returns {Promise<Array>} Array of weekly summary pages
   */
  async queryWeeklySummariesByWeeks(weeks) {
    const summaries = [];

    for (const week of weeks) {
      // A week is looked up in its own year's table (a month's weeks can
      // belong to another year, like Week 53 of 2026).
      const repo =
        week.year && Number(week.year) !== this.year
          ? new SummaryDatabase(this.summaryType, week.year)
          : this;
      const summary = await repo.findWeekSummary(week.weekNumber, week.year);
      if (summary) {
        summaries.push(summary);
      }
    }

    return summaries;
  }

  /**
   * Update week summary with summary data
   *
   * @param {string} pageId - Page ID to update
   * @param {Object} summaryData Summary data to update
   * @param {Array<string>} selectedCalendars - Array of calendar keys to ensure all fields are included for
   * @returns {Promise<Object>} Updated page
   */
  async updateWeekSummary(pageId, summaryData, selectedCalendars = []) {
    // Build properties with validation - throws clear error if config is missing
    const properties = buildDataProperties(
      summaryData,
      this.props,
      selectedCalendars,
    );

    return await this.updatePage(pageId, properties);
  }

  /**
   * Find monthly recap record by month and year
   *
   * @param {number} month - Month (1-12)
   * @param {number} year - Year
   * @returns {Promise<Object|null>} Existing page or null
   */
  async findMonthRecap(month, year) {
    if (!this.monthlyDatabaseId) {
      return null;
    }

    const titleProperty = config.notion.getPropertyName(
      this.monthlyProps.title,
    );

    // Format: "12. Dec Personal Recap" or "12. Dec Work Recap"
    const monthNames = [
      "Jan",
      "Feb",
      "Mar",
      "Apr",
      "May",
      "Jun",
      "Jul",
      "Aug",
      "Sep",
      "Oct",
      "Nov",
      "Dec",
    ];
    const monthStr = String(month).padStart(2, "0");
    const monthAbbr = monthNames[month - 1];
    const recapLabel =
      this.summaryType === "personal" ? "Personal Recap" : "Work Recap";
    const titleValue = `${monthStr}. ${monthAbbr} ${recapLabel}`;

    try {
      const filter = {
        property: titleProperty,
        title: {
          equals: titleValue,
        },
      };

      const results = await this.queryDatabase(this.monthlyDatabaseId, filter);
      if (results.length > 0) {
        return results[0];
      }
    } catch (error) {
      // If title property query fails, return null
      return null;
    }

    return null;
  }

  /**
   * Update monthly recap with summary data
   * Note: Monthly recap records must be pre-created in Notion with format "12. Dec Personal Recap" or "12. Dec Work Recap"
   *
   * @param {string} pageId - Page ID to update (required - record must exist)
   * @param {Object} summaryData Summary data to update
   * @returns {Promise<Object>} Updated page
   */
  async upsertMonthRecap(pageId, summaryData) {
    if (!this.monthlyDatabaseId) {
      throw new Error(`Monthly recap database ID not configured`);
    }

    // Require existing pageId - records must be pre-created in Notion
    if (!pageId) {
      const monthNames = [
        "Jan",
        "Feb",
        "Mar",
        "Apr",
        "May",
        "Jun",
        "Jul",
        "Aug",
        "Sep",
        "Oct",
        "Nov",
        "Dec",
      ];
      const monthStr = String(summaryData.month).padStart(2, "0");
      const monthAbbr = monthNames[summaryData.month - 1];
      const recapLabel =
        this.summaryType === "personal" ? "Personal Recap" : "Work Recap";
      const expectedTitle = `${monthStr}. ${monthAbbr} ${recapLabel}`;
      throw new Error(
        `Monthly recap record not found. Please create a record in Notion with title: "${expectedTitle}"`,
      );
    }

    const properties = {};

    // Map only the properties relevant to this summaryType
    const allProps =
      this.summaryType === "personal"
        ? {
            ...MONTHLY_RECAP_BLOCK_PROPERTIES.personal,
            ...MONTHLY_RECAP_TASK_PROPERTIES.personal,
          }
        : {
            ...MONTHLY_RECAP_BLOCK_PROPERTIES.work,
            ...MONTHLY_RECAP_TASK_PROPERTIES.work,
          };

    Object.entries(allProps).forEach(([categoryKey, propConfig]) => {
      const dataKey = propConfig.key;
      if (summaryData[dataKey] !== undefined) {
        properties[config.notion.getPropertyName(this.monthlyProps[dataKey])] =
          summaryData[dataKey] || "";
      }
    });

    return await this.updatePage(pageId, properties);
  }

  /**
   * Copy formula property values to their corresponding Values text properties.
   * Call after upsertMonthRecap so formulas are computed; then read page and write to Value columns.
   *
   * @param {string} pageId - Monthly recap page ID
   * @returns {Promise<void>}
   */
  async syncFormulaValuesToValueProperties(pageId) {
    if (this.summaryType !== "personal" && this.summaryType !== "work") {
      return;
    }
    const map = formulaMapForYear(
      this.summaryType === "personal" ? PERSONAL_FORMULA_TO_VALUES : WORK_FORMULA_TO_VALUES,
      this.year
    );
    const page = await this.getPage(pageId);
    await delay(config.sources.rateLimits.notion.backoffMs);

    const properties = {};
    for (const [formulaName, valueName] of Object.entries(map)) {
      const val = this.extractProperty(page, formulaName);
      properties[valueName] = val != null ? String(val) : "";
    }
    if (Object.keys(properties).length === 0) return;

    await this.updatePage(pageId, properties);
    await delay(config.sources.rateLimits.notion.backoffMs);
  }
}

module.exports = SummaryDatabase;
module.exports.formulaMapForYear = formulaMapForYear;
module.exports.PERSONAL_FORMULA_TO_VALUES = PERSONAL_FORMULA_TO_VALUES;
module.exports.WORK_FORMULA_TO_VALUES = WORK_FORMULA_TO_VALUES;
