/**
 * MCP tool handlers for the watchlist source selection.
 *
 * These mirror `api/routes/watchlist.ts`: the same shared selection helpers
 * (`services/watchlist-selections.ts`) so catalog hydration and validation are
 * identical on both transports. Tenant/user scoping comes from the request
 * context that the MCP server installs around every tool call.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as watchlistRepo from "@server/repositories/watchlist";
import {
  buildWatchlistSourcesPayload,
  loadWatchlistSourcesPayload,
  prepareWatchlistSelections,
} from "@server/services/watchlist-selections";
import { MAX_WATCHLIST_SOURCES } from "@shared/types";
import { z } from "zod";
import type { McpToolHandler } from "./tools";

// Mirrors `updateWatchlistSelectionsSchema` in api/routes/watchlist.ts.
const setSourcesInputSchema = z.object({
  selections: z
    .array(
      z.object({
        catalogSourceId: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .nullable()
          .optional(),
        sourceType: z.string().trim().min(1).max(120),
        label: z.string().trim().min(1).max(200).nullable().optional(),
        careersUrl: z.string().trim().url().max(2000),
      }),
    )
    .max(MAX_WATCHLIST_SOURCES),
});

function textResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data ?? null) }],
  };
}

const watchlistListSources: McpToolHandler = async () => {
  return textResult(await loadWatchlistSourcesPayload());
};

const watchlistSetSources: McpToolHandler = async (args) => {
  const input = setSourcesInputSchema.parse(args ?? {});
  const prepared = await prepareWatchlistSelections(input);
  const selectedSources = await watchlistRepo.replaceWatchlistSelectedSources({
    selections: prepared.selections,
  });

  return textResult(
    buildWatchlistSourcesPayload(prepared.catalogSources, selectedSources),
  );
};

export const WATCHLIST_TOOL_HANDLERS: Record<string, McpToolHandler> = {
  watchlist_list_sources: watchlistListSources,
  watchlist_set_sources: watchlistSetSources,
};
