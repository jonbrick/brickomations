/**
 * Linear Service
 * Service for interacting with the Linear GraphQL API
 *
 * Read-only: queries projects and issues. Nothing in brickomations writes to
 * Linear (Linear writes stay manual / skill-gated on the vault side).
 *
 * @layer 1 - Integration (API-Specific)
 */

const axios = require("axios");

const PAGE_SIZE = 100;

/**
 * Issue filter for a settled-issue window: open issues always pass;
 * completed / canceled issues only when they settled inside
 * `{ from, to }` (ISO datetimes; `to` null = open-ended to now).
 * Shared by every assigned-issue query so "the window" means one thing.
 */
function settledWindowFilter({ from, to }) {
  const inWindow = to ? { gt: from, lt: to } : { gt: from };
  return {
    or: [
      { and: [{ completedAt: { null: true } }, { canceledAt: { null: true } }] },
      { completedAt: inWindow },
      { canceledAt: inWindow },
    ],
  };
}

class LinearService {
  constructor() {
    this.apiKey = process.env.LINEAR_API_KEY;

    if (!this.apiKey) {
      throw new Error("LINEAR_API_KEY is required");
    }

    this.client = axios.create({
      baseURL: "https://api.linear.app",
      headers: {
        // Personal API keys are sent bare (no "Bearer" prefix).
        Authorization: this.apiKey,
        "Content-Type": "application/json",
      },
      timeout: 30000,
    });
  }

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Execute a GraphQL query. Retries once on 429 (honoring Retry-After),
   * throws on transport or GraphQL-level errors — fail loud, never partial.
   */
  async graphql(query, variables = {}) {
    let response;
    try {
      response = await this.client.post("/graphql", { query, variables });
    } catch (error) {
      if (error.response?.status === 429) {
        const retryAfter = parseInt(error.response.headers["retry-after"]) || 30;
        await this._sleep(retryAfter * 1000);
        response = await this.client.post("/graphql", { query, variables });
      } else {
        const detail = error.response?.data?.errors?.[0]?.message || error.message;
        throw new Error(`Linear API request failed: ${detail}`);
      }
    }

    if (response.data.errors?.length) {
      throw new Error(
        `Linear GraphQL error: ${response.data.errors.map((e) => e.message).join("; ")}`
      );
    }

    return response.data.data;
  }

  /** The authenticated user (whose assigned issues we pull). */
  async getViewer() {
    const data = await this.graphql(`query { viewer { id name email } }`);
    return data.viewer;
  }

  /** Resolve team keys (e.g. from LINEAR_PROJECT_TEAM_KEYS) to teams. */
  async getTeamsByKey(teamKeys) {
    const data = await this.graphql(
      `query TeamsByKey($keys: [String!]!) {
        teams(filter: { key: { in: $keys } }, first: 50) {
          nodes { id key name }
        }
      }`,
      { keys: teamKeys }
    );
    return data.teams.nodes;
  }

  /**
   * All projects for a team in the given states (e.g. started, planned).
   * Members are fetched only as IDs — enough to derive the viewer's role.
   */
  async getTeamProjects(teamId, states) {
    const nodes = [];
    let after = null;

    do {
      const data = await this.graphql(
        `query TeamProjects($teamId: String!, $states: [String!]!, $first: Int!, $after: String) {
          team(id: $teamId) {
            projects(first: $first, after: $after, filter: { state: { in: $states } }) {
              nodes {
                id
                name
                url
                description
                state
                status { name }
                priorityLabel
                lead { id name }
                members(first: 100) { nodes { id } }
                labels(first: 25) { nodes { name } }
                startDate
                targetDate
                startedAt
                updatedAt
              }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`,
        { teamId, states, first: PAGE_SIZE, after }
      );
      const page = data.team.projects;
      nodes.push(...page.nodes);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);

    return nodes;
  }

  /**
   * Every project on any of the given team keys — any state, any lead.
   * Feeds the Notion 2026 Projects upsert; the caller applies the scope
   * rule (whole team vs. led-by-me), which needs the full teams list and
   * the lead, so both come along. Deliberately unfiltered by state so
   * backlog and completed projects land too (Gone then means only
   * archived-or-out-of-scope). Slim node: only the fields the Notion leg
   * writes. description is the short summary metadata line; content is
   * the project overview document as markdown — both land in Notion
   * (Description property / page body).
   */
  async getProjectsOnTeams(teamKeys) {
    const filter = { accessibleTeams: { some: { key: { in: teamKeys } } } };

    const nodes = [];
    let after = null;

    do {
      const data = await this.graphql(
        `query ProjectsOnTeams($filter: ProjectFilter!, $first: Int!, $after: String) {
          projects(first: $first, after: $after, filter: $filter) {
            nodes {
              id
              name
              url
              description
              content
              state
              priorityLabel
              startDate
              targetDate
              completedAt
              canceledAt
              lead { id name }
              teams(first: 10) { nodes { key } }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        { filter, first: PAGE_SIZE, after }
      );
      const page = data.projects;
      nodes.push(...page.nodes);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);

    return nodes;
  }

  /**
   * Issues assigned to any of the given member emails — any team, every
   * state, completed/canceled kept only within the settled window (same
   * semantics as getAssignedIssues). One query per member: the roster is
   * small and per-member filters stay trivial. Slim nodes for the local
   * team cache — no description (bulk) and no sync fields.
   */
  async getIssuesAssignedToEmails(emails, settledWindow) {
    const stateFilter = settledWindowFilter(settledWindow);

    const nodes = [];
    for (const email of emails) {
      let after = null;
      do {
        const data = await this.graphql(
          `query TeamMemberIssues($filter: IssueFilter!, $first: Int!, $after: String) {
            issues(first: $first, after: $after, filter: $filter) {
              nodes {
                identifier
                title
                url
                dueDate
                priorityLabel
                createdAt
                updatedAt
                completedAt
                canceledAt
                state { name type }
                assignee { name email }
                creator { name }
                project { name }
                team { key }
              }
              pageInfo { hasNextPage endCursor }
            }
          }`,
          {
            filter: { and: [{ assignee: { email: { eq: email } } }, stateFilter] },
            first: PAGE_SIZE,
            after,
          }
        );
        const page = data.issues;
        nodes.push(...page.nodes);
        after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (after);
    }

    return nodes;
  }

  /**
   * Comments the authenticated user wrote since the cutoff (ISO datetime),
   * newest first. Comments on projects/documents carry a null issue — the
   * caller filters to issue comments. Feeds the "what did I touch this
   * week" view in the local team cache.
   */
  async getMyRecentComments(cutoff) {
    const nodes = [];
    let after = null;

    do {
      const data = await this.graphql(
        `query MyRecentComments($filter: CommentFilter!, $first: Int!, $after: String) {
          comments(first: $first, after: $after, filter: $filter) {
            nodes {
              body
              createdAt
              url
              issue {
                identifier
                title
                url
                assignee { name }
                team { key }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        {
          filter: {
            user: { isMe: { eq: true } },
            createdAt: { gt: cutoff },
          },
          first: PAGE_SIZE,
          after,
        }
      );
      const page = data.comments;
      nodes.push(...page.nodes);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);

    return nodes;
  }

  /**
   * Project status updates (the "Project updates" posts) on projects owned
   * by any of the given team keys, created after `cutoff` (ISO datetime).
   * Every author comes along — the cache keeps the whole thread around a
   * project; consumers filter to the viewer's own posts via the Mine flag.
   */
  async getProjectUpdates(teamKeys, cutoff) {
    const nodes = [];
    let after = null;

    do {
      const data = await this.graphql(
        `query ProjectUpdates($filter: ProjectUpdateFilter!, $first: Int!, $after: String) {
          projectUpdates(first: $first, after: $after, filter: $filter, orderBy: createdAt) {
            nodes {
              id
              body
              health
              createdAt
              editedAt
              url
              user { name email }
              project {
                id
                name
                url
                teams(first: 10) { nodes { key } }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        {
          filter: {
            project: { accessibleTeams: { some: { key: { in: teamKeys } } } },
            createdAt: { gt: cutoff },
          },
          first: PAGE_SIZE,
          after,
        }
      );
      const page = data.projectUpdates;
      nodes.push(...page.nodes);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);

    return nodes;
  }

  /**
   * Every project-update post on the given projects (project UUIDs)
   * created after `cutoff` (ISO datetime), any author. diffMarkdown is
   * Linear's auto-generated change list on the post (status, dates, lead,
   * progress / milestone percentages).
   */
  async getProjectUpdatesOnProjects(projectIds, cutoff) {
    const nodes = [];
    let after = null;

    do {
      const data = await this.graphql(
        `query ProjectUpdatesOnProjects($filter: ProjectUpdateFilter!, $first: Int!, $after: String) {
          projectUpdates(first: $first, after: $after, filter: $filter, orderBy: createdAt) {
            nodes {
              id
              body
              health
              diffMarkdown
              createdAt
              url
              user { name }
              project { id name }
            }
            pageInfo { hasNextPage endCursor }
          }
        }`,
        {
          filter: {
            project: { id: { in: projectIds } },
            createdAt: { gt: cutoff },
          },
          first: PAGE_SIZE,
          after,
        }
      );
      const page = data.projectUpdates;
      nodes.push(...page.nodes);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);

    return nodes;
  }

  /**
   * Issues assigned to the authenticated user, any team, every state.
   * Completed and canceled issues only within the settled window
   * (`{ from, to }` ISO datetimes) — others fall out of the pull. Canceled
   * issues are kept so the Notion sync can mark them 🛑 Canceled rather
   * than 🫥 Gone.
   */
  async getAssignedIssues(settledWindow) {
    const filter = settledWindowFilter(settledWindow);

    const nodes = [];
    let after = null;

    do {
      const data = await this.graphql(
        `query AssignedIssues($filter: IssueFilter!, $first: Int!, $after: String) {
          viewer {
            assignedIssues(first: $first, after: $after, filter: $filter) {
              nodes {
                identifier
                title
                description
                url
                dueDate
                priorityLabel
                completedAt
                canceledAt
                state { name type }
                assignee { name }
                project { name }
                team { key }
              }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`,
        { filter, first: PAGE_SIZE, after }
      );
      const page = data.viewer.assignedIssues;
      nodes.push(...page.nodes);
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);

    return nodes;
  }
}

module.exports = LinearService;
