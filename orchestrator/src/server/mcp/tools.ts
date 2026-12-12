/**
 * Tool catalog for the private MCP server.
 *
 * The catalog is the public contract (names, descriptions, JSON schemas).
 * Implementations are registered in `MCP_TOOL_HANDLERS`; milestones before a
 * tool ships leave its entry out and the server answers `tool_not_implemented`.
 */

import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { PIPELINE_EXTRACTOR_SOURCE_IDS } from "@shared/extractors";
import {
  LOCATION_MATCH_STRICTNESS_VALUES,
  LOCATION_SEARCH_SCOPE_VALUES,
} from "@shared/location-preferences.js";
import {
  APPLICATION_OUTCOMES,
  APPLICATION_STAGES,
  MAX_PIPELINE_RUN_BUDGET,
} from "@shared/types";
import type { McpAuthContext } from "./auth";
import { JOB_TOOL_HANDLERS } from "./tools-jobs";
import { PIPELINE_TOOL_HANDLERS } from "./tools-pipeline";
import { SETTINGS_TOOL_HANDLERS } from "./tools-settings";
import { TAILORING_TOOL_HANDLERS } from "./tools-tailoring";
import { WATCHLIST_TOOL_HANDLERS } from "./tools-watchlist";

export type McpToolHandler = (
  args: Record<string, unknown> | undefined,
  auth: McpAuthContext,
) => Promise<CallToolResult>;

export const MCP_TOOL_HANDLERS: Partial<Record<string, McpToolHandler>> = {
  ...JOB_TOOL_HANDLERS,
  ...PIPELINE_TOOL_HANDLERS,
  ...TAILORING_TOOL_HANDLERS,
  ...WATCHLIST_TOOL_HANDLERS,
  ...SETTINGS_TOOL_HANDLERS,
};

const JOB_STATUS_VALUES = [
  "discovered",
  "processing",
  "ready",
  "applied",
  "in_progress",
  "skipped",
  "expired",
] as const;

const STAGE_VALUES = [...APPLICATION_STAGES, "no_change"] as const;

export const MCP_TOOLS: Tool[] = [
  {
    name: "jobs_list",
    description:
      "List the workspace's jobs with optional status filter and pagination.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: [...JOB_STATUS_VALUES] },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "jobs_get",
    description: "Fetch one job with its PDF status and metadata.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", minLength: 1 },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "jobs_update_status",
    description: "Change a job's pipeline status.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", minLength: 1 },
        status: { type: "string", enum: [...JOB_STATUS_VALUES] },
      },
      required: ["job_id", "status"],
      additionalProperties: false,
    },
  },
  {
    name: "jobs_set_outcome",
    description: "Set or clear a job's application outcome and closed date.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", minLength: 1 },
        outcome: {
          type: ["string", "null"],
          enum: [...APPLICATION_OUTCOMES, null],
        },
        closed_at: {
          type: ["integer", "null"],
          description: "Unix timestamp in seconds.",
        },
      },
      required: ["job_id", "outcome"],
      additionalProperties: false,
    },
  },
  {
    name: "jobs_record_stage",
    description:
      "Record an application-stage transition (or a no-change check-in).",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", minLength: 1 },
        to_stage: { type: "string", enum: [...STAGE_VALUES] },
        occurred_at: { type: ["integer", "null"] },
        metadata: { type: ["object", "null"], additionalProperties: true },
        outcome: {
          type: ["string", "null"],
          enum: [...APPLICATION_OUTCOMES, null],
        },
      },
      required: ["job_id", "to_stage"],
      additionalProperties: false,
    },
  },
  {
    name: "jobs_add_manual",
    description:
      "Create a job manually. Tailoring follows the workspace auto-tailor setting unless autoTailor is set; duplicate source ids are rejected.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", minLength: 1, maxLength: 120 },
        sourceJobId: { type: "string", maxLength: 500 },
        title: { type: "string", minLength: 1 },
        employer: { type: "string", minLength: 1 },
        jobUrl: { type: "string", minLength: 1 },
        applicationLink: { type: "string", minLength: 1 },
        location: { type: "string" },
        salary: { type: "string" },
        deadline: { type: "string" },
        jobDescription: { type: "string", minLength: 1 },
        jobType: { type: "string" },
        jobLevel: { type: "string" },
        jobFunction: { type: "string" },
        disciplines: { type: "string" },
        degreeRequired: { type: "string" },
        starting: { type: "string" },
        autoTailor: {
          type: "boolean",
          description:
            "Explicit override; omit to follow the workspace auto-tailor setting.",
        },
      },
      required: ["title", "employer", "jobUrl", "jobDescription"],
      additionalProperties: false,
    },
  },
  {
    name: "jobs_list_notes",
    description: "List the notes attached to a job.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", minLength: 1 },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "jobs_add_note",
    description: "Add a note to a job.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1, maxLength: 120 },
        content: { type: "string", minLength: 1, maxLength: 20_000 },
      },
      required: ["job_id", "title", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "jobs_update_note",
    description: "Update an existing job note.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", minLength: 1 },
        note_id: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1, maxLength: 120 },
        content: { type: "string", minLength: 1, maxLength: 20_000 },
      },
      required: ["job_id", "note_id", "title", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "pipeline_status",
    description: "Report the current pipeline run status and progress.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "pipeline_run",
    description: "Start a pipeline run with the given search configuration.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        topN: { type: "integer", minimum: 1, maximum: 50 },
        minSuitabilityScore: { type: "number", minimum: 0, maximum: 100 },
        sources: {
          type: "array",
          items: { type: "string", enum: [...PIPELINE_EXTRACTOR_SOURCE_IDS] },
          minItems: 1,
        },
        searchTerms: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
        scoringInstructions: { type: "string", maxLength: 4000 },
        country: { type: "string" },
        cityLocations: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
        proximity: {
          type: ["object", "null"],
          properties: {
            latitude: { type: "number", minimum: -90, maximum: 90 },
            longitude: { type: "number", minimum: -180, maximum: 180 },
            radiusMiles: { type: "integer", minimum: 1, maximum: 200 },
          },
          required: ["latitude", "longitude", "radiusMiles"],
          additionalProperties: false,
        },
        workplaceTypes: {
          type: "array",
          items: { type: "string", enum: ["remote", "hybrid", "onsite"] },
          minItems: 1,
          maxItems: 3,
        },
        searchScope: {
          type: "string",
          enum: [...LOCATION_SEARCH_SCOPE_VALUES],
        },
        matchStrictness: {
          type: "string",
          enum: [...LOCATION_MATCH_STRICTNESS_VALUES],
        },
        runBudget: {
          type: "integer",
          minimum: 1,
          maximum: MAX_PIPELINE_RUN_BUDGET,
        },
        watchlistSelectedSourceIds: {
          type: "array",
          items: { type: "string" },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "pipeline_cancel",
    description: "Request cancellation of the running pipeline.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "tailor_job",
    description: "Generate or refresh a job's tailored resume content.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", minLength: 1 },
        force: { type: "boolean", default: false },
        fields: {
          type: "array",
          items: {
            type: "string",
            enum: ["summary", "headline", "skills", "projects"],
          },
        },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "generate_job_pdf",
    description: "Generate the final tailored PDF for a job.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", minLength: 1 },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "watchlist_list_sources",
    description: "List the watchlist sources selected for the workspace.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "watchlist_set_sources",
    description: "Replace the workspace's watchlist source selection.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        selections: {
          type: "array",
          items: {
            type: "object",
            properties: {
              catalogSourceId: { type: ["string", "null"] },
              sourceType: { type: "string", minLength: 1, maxLength: 120 },
              label: { type: ["string", "null"] },
              careersUrl: { type: "string", format: "uri" },
            },
            required: ["sourceType", "careersUrl"],
            additionalProperties: false,
          },
        },
      },
      required: ["selections"],
      additionalProperties: false,
    },
  },
  {
    name: "get_settings",
    description:
      "Read the effective workspace settings (secret values are redacted).",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "update_settings",
    description:
      "Update workspace settings. Unknown keys are ignored; non-admins may only change search settings, and admin-only keys stay admin-only.",
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        input: {
          type: "object",
          description:
            "Settings keyed by setting name. Unknown keys are ignored; non-admins may only change search settings.",
          additionalProperties: true,
        },
      },
      required: ["input"],
      additionalProperties: false,
    },
  },
  {
    name: "get_profile",
    description:
      "Read the workspace owner's resume profile used for tailoring.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object",
      properties: {
        forceRefresh: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
  },
];

export const MCP_TOOL_NAMES: string[] = MCP_TOOLS.map((tool) => tool.name);
