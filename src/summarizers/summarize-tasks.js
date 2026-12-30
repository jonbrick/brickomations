/**
 * @fileoverview Collect Completed Tasks from Notion
 * @layer 3 - Calendar → Summary (Domain name)
 *
 * Purpose: Fetches completed tasks from Notion Tasks database for a specific date range,
 * preparing it for Personal Summary aggregation.
 *
 * Responsibilities:
 * - Query Notion Tasks database
 * - Filter by completion status and due date
 * - Map task data to collector format
 *
 * Data Flow:
 * - Input: Date range
 * - Fetches: Notion API (Tasks database query)
 * - Output: Array of completed task objects with standardized fields
 * - Naming: Uses DOMAIN names (task categories)
 *
 * Example:
 * ```
 * const tasks = await fetchCompletedTasks(startDate, endDate);
 * ```
 */

/**
 * Task Collector
 * Fetches completed tasks from Notion Tasks database
 */

const NotionDatabase = require("../databases/NotionDatabase");
const { formatDate } = require("../utils/date");

/**
 * Fetch completed tasks within date range
 * @param {Date} startDate - Start date
 * @param {Date} endDate - End date
 * @returns {Promise<Array>} Array of completed tasks
 */
async function fetchCompletedTasks(startDate, endDate) {
  // Every year's Tasks table: a task's due date and its table's year can
  // differ (a ticket carried into 2027 keeps its December due date). Only
  // one row per ticket is ever Done, so nothing is counted twice.
  const tasksTables = require("../config/tables").tableIdsAllYears("tasks");

  try {
    const collector = new NotionDatabase();

    // Filter by Due Date within range and Status = "🟢 Done"
    const filter = {
      and: [
        {
          property: "Due Date",
          date: {
            on_or_after: formatDate(startDate),
          },
        },
        {
          property: "Due Date",
          date: {
            on_or_before: formatDate(endDate),
          },
        },
        {
          property: "Status",
          status: {
            equals: "🟢 Done",
          },
        },
      ],
    };

    const tasks = [];
    for (const { id } of tasksTables) {
      tasks.push(...(await collector.queryDatabaseAll(id, filter)));
    }

    return tasks.map((task) => ({
      id: task.id,
      title: collector.extractProperty(task, "Task"),
      category: collector.extractProperty(task, "Category"),
      dueDate: collector.extractProperty(task, "Due Date"),
      workCategory: collector.extractProperty(task, "Work Category"),
      personalCategory: collector.extractProperty(task, "Personal Category"),
    }));
  } catch (error) {
    throw new Error(`Failed to fetch tasks: ${error.message}`);
  }
}

module.exports = {
  fetchCompletedTasks,
};
