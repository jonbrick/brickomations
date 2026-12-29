/**
 * Main Configuration Loader
 * Loads all sub-configs and validates required environment variables
 * Fails fast on startup if misconfigured
 */

require("dotenv").config();

const notion = require("./notion/index");
const sources = require("./integrations/credentials");
const tokens = require("./tokens");
const calendar = require("./calendar/credentials");
const unifiedSources = require("./unified-sources");

/**
 * Validate that all required environment variables are present
 * @throws {Error} If any required variables are missing
 */
function validateConfig() {
  const errors = [];

  // Core API keys (always required)
  if (!process.env.NOTION_TOKEN) {
    errors.push("NOTION_TOKEN is required");
  }

  // The Notion tables file must load, and the current year must list the
  // integration tables. A missing table used to switch its checks off
  // quietly; now it's an error.
  const tablesConfig = require("./tables");
  let year = null;
  try {
    tablesConfig.loadTables();
    year = tablesConfig.currentYear();
  } catch (error) {
    errors.push(error.message);
  }
  const listed = (key) => {
    if (year === null) return false;
    try {
      return !!tablesConfig.tableId(key, year);
    } catch (error) {
      errors.push(error.message);
      return false;
    }
  };
  const has = {
    oura: listed("oura"),
    strava: listed("strava"),
    githubPersonal: listed("githubPersonal"),
    githubWork: listed("githubWork"),
    steam: listed("steam"),
    withings: listed("withings"),
  };

  // Oura validation
  if (has.oura) {
    if (!process.env.OURA_TOKEN) {
      errors.push(
        "OURA_TOKEN is required (the Oura (Sleep) table is listed)"
      );
    }
  }

  // Strava validation
  if (has.strava) {
    if (!process.env.STRAVA_CLIENT_ID) {
      errors.push(
        "STRAVA_CLIENT_ID is required (the Strava (Workouts) table is listed)"
      );
    }
    if (!process.env.STRAVA_CLIENT_SECRET) {
      errors.push(
        "STRAVA_CLIENT_SECRET is required (the Strava (Workouts) table is listed)"
      );
    }
    // Note: Access/refresh tokens are managed by TokenService, validate separately if needed
  }

  // GitHub Personal validation
  if (has.githubPersonal) {
    if (!sources.github.token) {
      errors.push(
        "GitHub token unavailable from `gh auth token` (the Github Personal table is listed). Run `gh auth login`."
      );
    }
    if (!process.env.GITHUB_USERNAME) {
      errors.push(
        "GITHUB_USERNAME is required (the Github Personal table is listed)"
      );
    }
  }

  // GitHub Work validation
  if (has.githubWork) {
    if (!sources.github.token) {
      errors.push(
        "GitHub token unavailable from `gh auth token` (the Github Work table is listed). Run `gh auth login`."
      );
    }
    if (!process.env.GITHUB_USERNAME) {
      errors.push(
        "GITHUB_USERNAME is required (the Github Work table is listed)"
      );
    }
  }

  // Steam validation
  if (has.steam) {
    // STEAM_URL is optional (has default), so no validation needed
    // But could add validation if custom URL is required
  }

  // Withings validation
  if (has.withings) {
    if (!process.env.WITHINGS_CLIENT_ID) {
      errors.push(
        "WITHINGS_CLIENT_ID is required (the Withings (Body Weight) table is listed)"
      );
    }
    if (!process.env.WITHINGS_CLIENT_SECRET) {
      errors.push(
        "WITHINGS_CLIENT_SECRET is required (the Withings (Body Weight) table is listed)"
      );
    }
    // Note: Access/refresh tokens are managed by TokenService
  }

  // Optional: Strict validation mode
  if (process.env.VALIDATE_ALL_INTEGRATIONS === "true") {
    // Validate all database IDs are set
    const requiredDatabases = ["oura", "strava", "steam", "withings"];
    requiredDatabases.forEach((dbKey) => {
      if (!has[dbKey]) {
        errors.push(
          `NOTION database ID for ${dbKey} is required (strict validation enabled)`
        );
      }
    });
  }

  // Validate calendar credentials (only if using calendar sync)
  if (process.env.ENABLE_CALENDAR_SYNC === "true") {
    if (!calendar.calendars.normalWakeUp) {
      errors.push("NORMAL_WAKE_UP_CALENDAR_ID is required for calendar sync");
    }
    if (!calendar.calendars.sleepIn) {
      errors.push("SLEEP_IN_CALENDAR_ID is required for calendar sync");
    }
    if (!calendar.personalCredentials.clientId) {
      errors.push("PERSONAL_GOOGLE_CLIENT_ID is required for calendar sync");
    }
    if (!calendar.personalCredentials.clientSecret) {
      errors.push(
        "PERSONAL_GOOGLE_CLIENT_SECRET is required for calendar sync"
      );
    }
    if (!calendar.personalCredentials.refreshToken) {
      errors.push(
        "PERSONAL_GOOGLE_REFRESH_TOKEN is required for calendar sync"
      );
    }
  }

  if (errors.length > 0) {
    console.error("\n❌ Configuration Errors:");
    errors.forEach((error) => console.error(`   - ${error}`));
    console.error("\n💡 Check your .env file (secrets) and the Notion tables file (yarn tables:check)\n");
    throw new Error("Configuration validation failed");
  }

  console.log("✅ Configuration validated successfully");
}

// Run validation on load
try {
  validateConfig();
} catch (error) {
  if (process.env.NODE_ENV !== "test") {
    process.exit(1);
  }
}

module.exports = {
  notion,
  sources,
  tokens,
  calendar,
  env: {
    isDevelopment: process.env.NODE_ENV === "development",
    isProduction: process.env.NODE_ENV === "production",
    debugApiCalls: process.env.DEBUG_API_CALLS === "true",
    trackCosts: process.env.TRACK_COSTS === "true",
  },
};
