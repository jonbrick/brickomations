// Generic integration database operations
// Replaces integration-specific database classes (OuraDatabase, StravaDatabase, etc.)

const NotionDatabase = require("./NotionDatabase");
const config = require("../config");
const { formatDate } = require("../utils/date");
const { INTEGRATIONS } = require("../config/unified-sources");
const tables = require("../config/tables");

// Each integration has one table per year (src/config/tables.js).
// - Reads (date ranges, unique-ID lookups) query EVERY listed year's table and
//   combine the rows: a year's table can hold rows dated in the other year,
//   and a duplicate check must see both.
// - Creates go to the table of the record's own date (the year of its week).
// - Updates go by page ID, so they land in whichever table holds the row.

class IntegrationDatabase extends NotionDatabase {
  /**
   * Create an IntegrationDatabase instance for a specific integration
   *
   * @param {string} configKey - Integration config key (e.g., "oura", "strava", "github")
   */
  constructor(configKey) {
    super();

    // Validate integration exists
    const integration = INTEGRATIONS[configKey];
    if (!integration) {
      throw new Error(`Integration config not found for: ${configKey}`);
    }

    // Validate databaseConfig exists
    if (!integration.databaseConfig) {
      throw new Error(
        `databaseConfig not found for integration: ${configKey}. Please add databaseConfig to INTEGRATIONS.${configKey}`
      );
    }

    this.configKey = configKey;
    this.databaseConfig = integration.databaseConfig;
    this.props = config.notion.properties[configKey];

    // Validate props exist
    if (!this.props) {
      throw new Error(
        `Properties not found in config for ${configKey}. Check that config.notion.properties.${configKey} is properly loaded.`
      );
    }
  }

  /** Every listed year's table for this integration: [{year, id}]. */
  tablesAllYears() {
    return tables.tableIdsAllYears(this.configKey);
  }

  /** The table for a record dated `date` (the year of its week). */
  databaseIdForDate(date) {
    return tables.tableId(this.configKey, tables.yearOf(date));
  }

  /** Notion name of this integration's date property. */
  datePropertyName() {
    const key = this.databaseConfig.dateProperty;
    return this.props[key] ? config.notion.getPropertyName(this.props[key]) : key;
  }

  /**
   * The table a new row belongs in, from the date in its properties. Throws
   * when the row has no date: a dated table can't take an undated row.
   */
  databaseIdForProperties(properties) {
    const name = this.datePropertyName();
    const value = properties ? properties[name] : null;
    if (!value) {
      throw new Error(`Can't pick a year for a new ${this.configKey} row: it has no "${name}" date`);
    }
    return this.databaseIdForDate(value);
  }

  /** Query every year's table with the same filter; rows combined. */
  async queryAllYears(filter) {
    const rows = [];
    for (const { id } of this.tablesAllYears()) {
      rows.push(...(await this.queryDatabaseAll(id, filter)));
    }
    return rows;
  }

  /**
   * Create a new page in a database
   * Override to pass configKey for scoped property type detection
   *
   * @param {string} databaseId - Database ID
   * @param {Object} properties - Page properties
   * @param {Array} children - Page content blocks
   * @returns {Promise<Object>} Created page
   */
  async createPage(databaseId, properties, children = []) {
    return super.createPage(databaseId, properties, children, this.configKey);
  }

  /**
   * Update an existing page
   * Override to pass configKey for scoped property type detection
   *
   * @param {string} pageId - Page ID
   * @param {Object} properties - Properties to update
   * @returns {Promise<Object>} Updated page
   */
  async updatePage(pageId, properties) {
    return super.updatePage(pageId, properties, this.configKey);
  }

  /**
   * Find record by unique ID
   *
   * @param {string|number} uniqueId - Unique ID to search for
   * @returns {Promise<Object|null>} Existing page or null
   */
  async findByUniqueId(uniqueId) {
    // Return null if uniqueIdProperty is not configured (e.g., BloodPressure)
    if (!this.databaseConfig.uniqueIdProperty) {
      return null;
    }

    const propertyName = config.notion.getPropertyName(
      this.props[this.databaseConfig.uniqueIdProperty]
    );

    // Handle number type with custom filter (like Strava)
    if (this.databaseConfig.uniqueIdType === "number") {
      const filter = {
        property: propertyName,
        number: {
          equals:
            typeof uniqueId === "string" ? parseFloat(uniqueId) : uniqueId,
        },
      };

      for (const { id } of this.tablesAllYears()) {
        const results = await this.queryDatabase(id, filter);
        if (results.length > 0) return results[0];
      }
      return null;
    }

    // Handle text type with findPageByProperty — every year, so a record
    // already stored in the other year's table isn't created twice.
    for (const { id } of this.tablesAllYears()) {
      const found = await this.findPageByProperty(id, propertyName, uniqueId);
      if (found) return found;
    }
    return null;
  }

  /**
   * Get unsynced records (where Calendar Created = false)
   *
   * @param {Date} startDate - Start date
   * @param {Date} endDate - End date
   * @returns {Promise<Array>} Unsynced records
   */
  async getUnsynced(startDate, endDate) {
    try {

      // Get property names from config
      const datePropertyName = config.notion.getPropertyName(
        this.props[this.databaseConfig.dateProperty]
      );
      const calendarCreatedPropertyName = config.notion.getPropertyName(
        this.props[this.databaseConfig.calendarCreatedProperty]
      );

      // Build filter: date range + calendarCreated checkbox
      const filter = {
        and: [
          {
            property: datePropertyName,
            date: {
              on_or_after: formatDate(startDate),
            },
          },
          {
            property: datePropertyName,
            date: {
              on_or_before: formatDate(endDate),
            },
          },
          {
            property: calendarCreatedPropertyName,
            checkbox: {
              equals: false,
            },
          },
        ],
      };

      return await this.queryAllYears(filter);
    } catch (error) {
      throw new Error(
        `Failed to get unsynced ${this.configKey} records: ${error.message}`
      );
    }
  }

  /**
   * Mark record as synced (update Calendar Created checkbox)
   *
   * @param {string} pageId - Notion page ID
   * @returns {Promise<Object>} Updated page
   */
  async markSynced(pageId) {
    try {
      const propertyName = config.notion.getPropertyName(
        this.props[this.databaseConfig.calendarCreatedProperty]
      );

      const properties = {
        [propertyName]: true,
      };

      return await this.updatePage(pageId, properties);
    } catch (error) {
      throw new Error(
        `Failed to mark ${this.configKey} record as synced: ${error.message}`
      );
    }
  }

  /**
   * Get unsynced records by checkbox (where Calendar Created checkbox is false)
   * Similar to getUnsynced() but explicitly uses calendarCreatedProperty
   *
   * @param {Date} startDate - Start date
   * @param {Date} endDate - End date
   * @returns {Promise<Array>} Unsynced records
   */
  async getUnsyncedByCheckbox(startDate, endDate) {
    try {

      // Validate calendarCreatedProperty exists
      if (!this.databaseConfig.calendarCreatedProperty) {
        throw new Error(
          `calendarCreatedProperty not configured for ${this.configKey}. Required for checkbox pattern.`
        );
      }

      // Get property names
      // For Events/Trips: databaseConfig contains actual Notion property names, use directly
      // For old integrations: databaseConfig contains config keys, resolve through props
      const datePropertyConfigKey = this.databaseConfig.dateProperty;
      const calendarCreatedPropertyConfigKey =
        this.databaseConfig.calendarCreatedProperty;

      // Check if the config key exists in props (old pattern) or use directly (new pattern)
      let datePropertyName;
      let calendarCreatedPropertyName;

      if (this.props[datePropertyConfigKey]) {
        // Old pattern: config key exists in props, resolve through getPropertyName
        datePropertyName = config.notion.getPropertyName(
          this.props[datePropertyConfigKey]
        );
      } else {
        // New pattern: databaseConfig contains actual Notion property name, use directly
        datePropertyName = datePropertyConfigKey;
      }

      if (this.props[calendarCreatedPropertyConfigKey]) {
        // Old pattern: config key exists in props, resolve through getPropertyName
        calendarCreatedPropertyName = config.notion.getPropertyName(
          this.props[calendarCreatedPropertyConfigKey]
        );
      } else {
        // New pattern: databaseConfig contains actual Notion property name, use directly
        calendarCreatedPropertyName = calendarCreatedPropertyConfigKey;
      }

      // Build filter: date range + calendarCreated checkbox equals false
      const filter = {
        and: [
          {
            property: datePropertyName,
            date: {
              on_or_after: formatDate(startDate),
            },
          },
          {
            property: datePropertyName,
            date: {
              on_or_before: formatDate(endDate),
            },
          },
          {
            property: calendarCreatedPropertyName,
            checkbox: {
              equals: false,
            },
          },
        ],
      };

      return await this.queryAllYears(filter);
    } catch (error) {
      throw new Error(
        `Failed to get unsynced ${this.configKey} records by checkbox: ${error.message}`
      );
    }
  }

  /**
   * Get all records in date range (regardless of sync status)
   * Returns all records without any checkbox or event ID filtering
   *
   * @param {Date} startDate - Start date
   * @param {Date} endDate - End date
   * @returns {Promise<Array>} All records in date range
   */
  async getAllInDateRange(startDate, endDate) {
    try {

      // Get date property name (handles both old and new patterns)
      const datePropertyConfigKey = this.databaseConfig.dateProperty;
      let datePropertyName;

      if (this.props[datePropertyConfigKey]) {
        // Old pattern: config key exists in props, resolve through getPropertyName
        datePropertyName = config.notion.getPropertyName(
          this.props[datePropertyConfigKey]
        );
      } else {
        // New pattern: databaseConfig contains actual Notion property name, use directly
        datePropertyName = datePropertyConfigKey;
      }

      // Build filter: date range only (no checkbox filter)
      const filter = {
        and: [
          {
            property: datePropertyName,
            date: {
              on_or_after: formatDate(startDate),
            },
          },
          {
            property: datePropertyName,
            date: {
              on_or_before: formatDate(endDate),
            },
          },
        ],
      };

      return await this.queryAllYears(filter);
    } catch (error) {
      throw new Error(
        `Failed to get all ${this.configKey} records in date range: ${error.message}`
      );
    }
  }

  /**
   * Get unsynced records (where Calendar Event ID is empty)
   * Uses text property pattern instead of checkbox pattern
   *
   * @param {Date} startDate - Start date
   * @param {Date} endDate - End date
   * @returns {Promise<Array>} Unsynced records
   */
  async getUnsyncedByEventId(startDate, endDate) {
    try {

      // Validate calendarEventIdProperty exists
      if (!this.databaseConfig.calendarEventIdProperty) {
        throw new Error(
          `calendarEventIdProperty not configured for ${this.configKey}. Required for event ID pattern.`
        );
      }

      // Get property names
      // For Events/Trips: databaseConfig contains actual Notion property names, use directly
      // For old integrations: databaseConfig contains config keys, resolve through props
      const datePropertyConfigKey = this.databaseConfig.dateProperty;
      const eventIdPropertyConfigKey =
        this.databaseConfig.calendarEventIdProperty;

      // Check if the config key exists in props (old pattern) or use directly (new pattern)
      let datePropertyName;
      let calendarEventIdPropertyName;

      if (this.props[datePropertyConfigKey]) {
        // Old pattern: config key exists in props, resolve through getPropertyName
        datePropertyName = config.notion.getPropertyName(
          this.props[datePropertyConfigKey]
        );
      } else {
        // New pattern: databaseConfig contains actual Notion property name, use directly
        datePropertyName = datePropertyConfigKey;
      }

      if (this.props[eventIdPropertyConfigKey]) {
        // Old pattern: config key exists in props, resolve through getPropertyName
        calendarEventIdPropertyName = config.notion.getPropertyName(
          this.props[eventIdPropertyConfigKey]
        );
      } else {
        // New pattern: databaseConfig contains actual Notion property name, use directly
        calendarEventIdPropertyName = eventIdPropertyConfigKey;
      }

      // Build filter: date range + calendarEventId is empty
      const filter = {
        and: [
          {
            property: datePropertyName,
            date: {
              on_or_after: formatDate(startDate),
            },
          },
          {
            property: datePropertyName,
            date: {
              on_or_before: formatDate(endDate),
            },
          },
          {
            property: calendarEventIdPropertyName,
            rich_text: {
              is_empty: true,
            },
          },
        ],
      };

      return await this.queryAllYears(filter);
    } catch (error) {
      throw new Error(
        `Failed to get unsynced ${this.configKey} records by event ID: ${error.message}`
      );
    }
  }

  /**
   * Mark record as synced with Google Calendar event ID
   * Stores the event ID in the calendarEventIdProperty (text property)
   *
   * @param {string} pageId - Notion page ID
   * @param {string} eventId - Google Calendar event ID
   * @returns {Promise<Object>} Updated page
   */
  async markSyncedWithEventId(pageId, eventId) {
    try {
      // Validate calendarEventIdProperty exists
      if (!this.databaseConfig.calendarEventIdProperty) {
        throw new Error(
          `calendarEventIdProperty not configured for ${this.configKey}. Required for event ID pattern.`
        );
      }

      // Check if the config key exists in props (old pattern) or use directly (new pattern)
      let propertyName;
      const eventIdPropertyConfigKey =
        this.databaseConfig.calendarEventIdProperty;

      if (this.props[eventIdPropertyConfigKey]) {
        // Old pattern: config key exists in props, resolve through getPropertyName
        propertyName = config.notion.getPropertyName(
          this.props[eventIdPropertyConfigKey]
        );
      } else {
        // New pattern: databaseConfig contains actual Notion property name, use directly
        propertyName = eventIdPropertyConfigKey;
      }

      // Update rich_text property with event ID
      const properties = {
        [propertyName]: eventId,
      };

      return await this.updatePage(pageId, properties);
    } catch (error) {
      throw new Error(
        `Failed to mark ${this.configKey} record as synced with event ID: ${error.message}`
      );
    }
  }

  /**
   * Extract existing Google Calendar event ID from a record
   * Helper method to get the event ID stored in calendarEventIdProperty
   *
   * @param {Object} record - Notion page object
   * @returns {string|null} Event ID string or null if not found
   */
  extractEventId(record) {
    try {
      // Validate calendarEventIdProperty exists
      if (!this.databaseConfig.calendarEventIdProperty) {
        return null;
      }

      // Resolve property name
      let propertyName;
      const eventIdPropertyConfigKey =
        this.databaseConfig.calendarEventIdProperty;

      if (this.props[eventIdPropertyConfigKey]) {
        // Old pattern: config key exists in props, resolve through getPropertyName
        propertyName = config.notion.getPropertyName(
          this.props[eventIdPropertyConfigKey]
        );
      } else {
        // New pattern: databaseConfig contains actual Notion property name, use directly
        propertyName = eventIdPropertyConfigKey;
      }

      // Extract value using extractProperty
      const eventId = this.extractProperty(record, propertyName);
      return eventId || null;
    } catch (error) {
      // Return null on error (non-critical helper method)
      return null;
    }
  }
}

module.exports = IntegrationDatabase;
