/**
 * MCP tool handlers for the job pipeline.
 *
 * These mirror `api/routes/pipeline.ts`: the same service calls, validation
 * order, conflict semantics and cancel cleanup. Tenant/user scoping comes from
 * the request context that the MCP server installs around every tool call.
 */

import { badRequest, conflict, serviceUnavailable } from "@infra/errors";
import { logger } from "@infra/logger";
import { runWithRequestContext } from "@infra/request-context";
import { sanitizeUnknown } from "@infra/sanitize";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isDemoMode } from "@server/config/demo";
import {
  type ExtractorRegistry,
  getExtractorRegistry,
} from "@server/extractors/registry";
import {
  getPipelineStatus,
  getProgress,
  requestPipelineCancel,
  runPipeline,
} from "@server/pipeline/index";
import * as pipelineRepo from "@server/repositories/pipeline";
import { simulatePipelineRun } from "@server/services/demo-simulator";
import { closeHiringCafeBrowser } from "@server/services/hiring-cafe-browser";
import { reserveHostedUsage } from "@server/services/hosted-usage";
import { ensurePipelineSearchTerms } from "@server/services/pipeline-search-terms";
import { getPrivateDataScope } from "@server/tenancy/private-scope";
import { PIPELINE_EXTRACTOR_SOURCE_IDS } from "@shared/extractors";
import {
  createLocationIntent,
  planLocationSources,
} from "@shared/location-intelligence.js";
import {
  LOCATION_MATCH_STRICTNESS_VALUES,
  LOCATION_SEARCH_SCOPE_VALUES,
} from "@shared/location-preferences.js";
import {
  MAX_PIPELINE_RUN_BUDGET,
  normalizePipelineRunBudget,
} from "@shared/types";
import { z } from "zod";
import type { McpToolHandler } from "./tools";

const MCP_ROUTE = "POST /mcp";
const WORKPLACE_TYPE_VALUES = ["remote", "hybrid", "onsite"] as const;

const pipelineSourceSchema = z.enum(
  PIPELINE_EXTRACTOR_SOURCE_IDS as [
    (typeof PIPELINE_EXTRACTOR_SOURCE_IDS)[number],
    ...(typeof PIPELINE_EXTRACTOR_SOURCE_IDS)[number][],
  ],
);

const pipelineRunBudgetSchema = z
  .number()
  .int()
  .max(MAX_PIPELINE_RUN_BUDGET)
  .transform(normalizePipelineRunBudget);

// Mirrors `runPipelineSchema` in api/routes/pipeline.ts.
const runPipelineInputSchema = z.object({
  topN: z.number().min(1).max(50).optional(),
  minSuitabilityScore: z.number().min(0).max(100).optional(),
  sources: z.array(pipelineSourceSchema).min(1).optional(),
  runBudget: pipelineRunBudgetSchema.optional(),
  searchTerms: z.array(z.string().trim().min(1)).optional(),
  scoringInstructions: z.string().trim().max(4000).optional(),
  country: z.string().trim().optional(),
  cityLocations: z.array(z.string().trim().min(1)).optional(),
  proximity: z
    .object({
      latitude: z.number().finite().min(-90).max(90),
      longitude: z.number().finite().min(-180).max(180),
      radiusMiles: z.number().int().min(1).max(200),
    })
    .nullable()
    .optional(),
  workplaceTypes: z
    .array(z.enum(WORKPLACE_TYPE_VALUES))
    .min(1)
    .max(3)
    .optional(),
  searchScope: z.enum(LOCATION_SEARCH_SCOPE_VALUES).optional(),
  matchStrictness: z.enum(LOCATION_MATCH_STRICTNESS_VALUES).optional(),
  watchlistSelectedSourceIds: z.array(z.string().min(1).max(128)).optional(),
});

function textResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data ?? null) }],
  };
}

const pipelineStatus: McpToolHandler = async () => {
  const { isRunning } = getPipelineStatus();
  const lastRun = await pipelineRepo.getLatestPipelineRun();
  return textResult({
    isRunning,
    lastRun,
    nextScheduledRun: null,
    progress: getProgress(),
  });
};

async function validateSources(
  sources: readonly (typeof PIPELINE_EXTRACTOR_SOURCE_IDS)[number][],
  locationIntent: ReturnType<typeof createLocationIntent>,
): Promise<void> {
  let registry: ExtractorRegistry;
  try {
    registry = await getExtractorRegistry();
  } catch (error) {
    logger.error("Extractor registry unavailable during MCP pipeline run", {
      route: MCP_ROUTE,
      tool: "pipeline_run",
      error: sanitizeUnknown(error),
    });
    throw serviceUnavailable(
      "Extractor registry is unavailable. Try again after fixing startup errors.",
    );
  }

  const unavailableSources = sources.filter(
    (source) => !registry.manifestBySource.has(source),
  );
  if (unavailableSources.length > 0) {
    throw badRequest(
      `Requested sources are not available at runtime: ${unavailableSources.join(", ")}`,
      { unavailableSources },
    );
  }

  const sourcePlans = planLocationSources({
    intent: locationIntent,
    sources: [...sources],
    capabilitiesBySource: registry.locationCapabilitiesBySource ?? {},
  });
  if (sourcePlans.incompatibleSources.length > 0) {
    const incompatible = sourcePlans.plans
      .filter((plan) => !plan.isCompatible)
      .map((plan) => ({
        source: plan.source,
        reasons: plan.reasons,
      }));

    throw badRequest(
      "Requested sources are incompatible with the selected location setup",
      { incompatibleSources: incompatible },
    );
  }
}

const pipelineRun: McpToolHandler = async (args) => {
  const config = runPipelineInputSchema.parse(args ?? {});
  const locationIntent = createLocationIntent({
    selectedCountry: config.country,
    cityLocations: config.cityLocations,
    proximity: config.proximity,
    workplaceTypes: config.workplaceTypes,
    geoScope: config.searchScope,
    matchStrictness: config.matchStrictness,
  });

  if (config.sources && config.sources.length > 0) {
    await validateSources(config.sources, locationIntent);
  }

  // Mirrors POST /api/pipeline/run: the public demo never starts a real run.
  if (isDemoMode()) {
    const simulated = await simulatePipelineRun({
      topN: config.topN,
      minSuitabilityScore: config.minSuitabilityScore,
      sources: config.sources,
      scoringInstructions: config.scoringInstructions,
      locationIntent,
    });
    return textResult({ ...simulated, simulated: true });
  }

  if (getPipelineStatus().isRunning) {
    throw conflict("Pipeline is already running");
  }

  await ensurePipelineSearchTerms({
    requestedSearchTerms: config.searchTerms,
  });
  const pipelineUsage = await reserveHostedUsage({
    action: "pipeline_run",
  });

  // Fire and forget, exactly like the route: `runPipeline` writes its own
  // `pipelineRunId` context internally, so the tenant context must be carried
  // into the background run here.
  runWithRequestContext({}, () => {
    runPipeline(
      {
        topN: config.topN,
        minSuitabilityScore: config.minSuitabilityScore,
        sources: config.sources,
        scoringInstructions: config.scoringInstructions,
        runBudget: config.runBudget,
        locationIntent,
        watchlistSelectedSourceIds: config.watchlistSelectedSourceIds,
      },
      {
        hostedUsageReservationId: pipelineUsage.reservation?.id ?? null,
      },
    ).catch((error) => {
      logger.error("MCP background pipeline run failed", {
        route: MCP_ROUTE,
        tool: "pipeline_run",
        error: sanitizeUnknown(error),
      });
    });
  });

  return textResult({ message: "Search started" });
};

const pipelineCancel: McpToolHandler = async () => {
  const cancelResult = requestPipelineCancel();
  if (!cancelResult.accepted) {
    throw conflict("No running pipeline to cancel");
  }

  // Mirrors POST /api/pipeline/cancel: release the tenant's browser so the
  // run cannot keep the challenge session alive while cancelling.
  await closeHiringCafeBrowser(getPrivateDataScope().scopeKey);

  logger.info("Pipeline cancellation requested via MCP", {
    route: MCP_ROUTE,
    tool: "pipeline_cancel",
    status: "accepted",
    pipelineRunId: cancelResult.pipelineRunId,
    alreadyRequested: cancelResult.alreadyRequested,
  });

  return textResult({
    message: cancelResult.alreadyRequested
      ? "Pipeline cancellation already requested"
      : "Pipeline cancellation requested",
    pipelineRunId: cancelResult.pipelineRunId,
    alreadyRequested: cancelResult.alreadyRequested,
  });
};

export const PIPELINE_TOOL_HANDLERS: Record<string, McpToolHandler> = {
  pipeline_status: pipelineStatus,
  pipeline_run: pipelineRun,
  pipeline_cancel: pipelineCancel,
};
