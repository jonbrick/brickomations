/**
 * @fileoverview Oura Database Configuration
 * @layer 1 - API → Notion (Integration name)
 *
 * Purpose: Defines Notion database properties and field mappings for Oura database
 *
 * Responsibilities:
 * - Define database ID (from environment variable)
 * - Define property names and types
 * - Define field mappings for data transformation
 * - Define sleep categorization rules
 *
 * Data Flow:
 * - Used by: OuraDatabase, oura-to-notion-oura transformer
 * - Naming: Uses INTEGRATION name (oura)
 *
 * Example:
 * ```
 * const config = require('./config/notion');
 * const dbId = config.databases.oura;
 * ```
 */

module.exports = {

  properties: {
    awakeTime: { name: "Awake Time", type: "number", enabled: true },
    bedtime: { name: "Bedtime", type: "text", enabled: true },
    calendarCreated: {
      name: "Calendar Created",
      type: "checkbox",
      enabled: true,
    },
    deepSleep: { name: "Deep Sleep", type: "number", enabled: true },
    efficiency: { name: "Efficiency", type: "number", enabled: true },
    googleCalendar: {
      name: "Google Calendar",
      type: "select",
      options: ["Normal Wake Up", "Sleep In", "Naps"],
      enabled: true,
    },
    heartRateAvg: { name: "Heart Rate Avg", type: "number", enabled: true },
    heartRateLow: { name: "Heart Rate Low", type: "number", enabled: true },
    hrv: { name: "HRV", type: "number", enabled: true },
    lightSleep: { name: "Light Sleep", type: "number", enabled: true },
    nightOfDate: { name: "Night of Date", type: "date", enabled: true },
    ouraDate: { name: "Oura Date", type: "date", enabled: true },
    readinessScore: { name: "Readiness Score", type: "number", enabled: true },
    recoveryIndex: { name: "Recovery Index", type: "number", enabled: false },
    remSleep: { name: "REM Sleep", type: "number", enabled: true },
    respiratoryRate: {
      name: "Respiratory Rate",
      type: "number",
      enabled: true,
    },
    restlessPeriods: {
      name: "Restless Periods",
      type: "number",
      enabled: false,
    },
    sleepBalance: { name: "Sleep Balance", type: "number", enabled: false },
    sleepDuration: { name: "Sleep Duration", type: "number", enabled: true },
    sleepId: { name: "Sleep ID", type: "text", enabled: true },
    sleepLatency: { name: "Sleep Latency", type: "number", enabled: false },
    sleepPeriod: { name: "Sleep Period", type: "number", enabled: false },
    temperatureDeviation: {
      name: "Temperature Deviation",
      type: "number",
      enabled: false,
    },
    timeInBed: { name: "Time in Bed", type: "number", enabled: false },
    title: { name: "Night of", type: "title", enabled: true },
    type: { name: "Type", type: "text", enabled: true },
    wakeTime: { name: "Wake Time", type: "text", enabled: true },
  },

  fieldMappings: {
    awakeTime: "awake_time",
    bedtime: "bedtime_start",
    calendarCreated: "calendarCreated",
    deepSleep: "deep_sleep_duration",
    efficiency: "efficiency",
    googleCalendar: "googleCalendar",
    heartRateAvg: "average_heart_rate",
    heartRateLow: "lowest_heart_rate",
    hrv: "average_hrv",
    lightSleep: "light_sleep_duration",
    nightOfDate: "nightOfDate",
    ouraDate: "day",
    readinessScore: "readinessScore",
    remSleep: "rem_sleep_duration",
    respiratoryRate: "average_breath",
    sleepDuration: "total_sleep_duration",
    sleepId: "id",
    title: "nightOf",
    type: "type",
    wakeTime: "bedtime_end",
  },

  // Sleep-specific configurations
  categorization: {
    // Wake time threshold for categorization (7 AM in hours)
    wakeTimeThreshold: 7,
    normalWakeUpLabel: "Normal Wake Up",
    sleepInLabel: "Sleep In",
    // Naps routing: Oura type === "sleep" sessions where duration is in
    // [min, max] hours AND wake hour is in [wakeHourMin, wakeHourMax) go to
    // the Naps calendar. Everything else with type === "sleep" is dropped
    // (drowsy noise or fragmented main sleep). Active only when
    // NAPS_CALENDAR_ID is set.
    napsLabel: "Naps",
    napDurationMinHours: 0.5,
    napDurationMaxHours: 3,
    napWakeHourMin: 10,
    napWakeHourMax: 20,
    napsEnabled: !!process.env.NAPS_CALENDAR_ID,
  },
};
