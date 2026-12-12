/**
 * Shared watchlist source-selection helpers.
 *
 * The HTTP route (`api/routes/watchlist.ts`) and the MCP watchlist tools both
 * need the same catalog hydration and the same strict normalization rules, so
 * the logic lives here instead of being duplicated per transport.
 */

import { unprocessableEntity } from "@infra/errors";
import { listCareerBoardSources } from "@server/config/career-boards";
import * as watchlistRepo from "@server/repositories/watchlist";
import { getWatchlistSourceAdapter } from "@server/watchlist/adapters";
import {
  getWatchlistSourceTypeDescriptors,
  hydrateWatchlistSelectedSources,
} from "@server/watchlist/results";
import type {
  UpdateWatchlistSelectionsInput,
  WatchlistSelectedSource,
  WatchlistSource,
  WatchlistSourcesResponse,
} from "@shared/types";

type WatchlistSelectionInput =
  UpdateWatchlistSelectionsInput["selections"][number];

export function buildWatchlistSourcesPayload(
  catalogSources: WatchlistSource[],
  selectedSources: WatchlistSelectedSource[],
): WatchlistSourcesResponse {
  return {
    catalogSources,
    selectedSources: hydrateWatchlistSelectedSources(selectedSources),
    availableSourceTypes: getWatchlistSourceTypeDescriptors(),
  };
}

export async function loadWatchlistSourcesPayload(): Promise<WatchlistSourcesResponse> {
  const [catalogSources, selectedSources] = await Promise.all([
    listCareerBoardSources(),
    watchlistRepo.listWatchlistSelectedSources(),
  ]);
  return buildWatchlistSourcesPayload(catalogSources, selectedSources);
}

/**
 * Validates and normalizes requested watchlist selections against the career
 * board catalog and the registered source adapters.
 *
 * Throws an `UNPROCESSABLE_ENTITY` `AppError` on any invalid, duplicate or
 * unsupported selection so both transports report the same failure.
 */
export async function prepareWatchlistSelections(input: {
  selections: WatchlistSelectionInput[];
}): Promise<{
  catalogSources: WatchlistSource[];
  selections: UpdateWatchlistSelectionsInput["selections"];
}> {
  const [catalogSources, savedSources] = await Promise.all([
    listCareerBoardSources(),
    watchlistRepo.listWatchlistSelectedSources(),
  ]);
  const catalogSourcesById = new Map(
    catalogSources.map((source) => [source.id, source]),
  );
  const savedSourcesByUrl = new Map(
    savedSources.map((source) => [source.careersUrl, source]),
  );
  const normalizedSelections: UpdateWatchlistSelectionsInput["selections"] = [];
  const seenUrls = new Set<string>();

  for (const selection of input.selections) {
    const normalizedUrl = selection.careersUrl.trim();
    if (seenUrls.has(normalizedUrl)) {
      throw unprocessableEntity("Duplicate watchlist URLs are not allowed", {
        careersUrl: normalizedUrl,
      });
    }
    seenUrls.add(normalizedUrl);

    if (selection.catalogSourceId) {
      const catalogSource = catalogSourcesById.get(selection.catalogSourceId);
      if (!catalogSource) {
        throw unprocessableEntity("Selected watchlist source was not found", {
          catalogSourceId: selection.catalogSourceId,
        });
      }

      if (catalogSource.careersUrl !== normalizedUrl) {
        throw unprocessableEntity(
          "Selected watchlist source URL does not match the catalog",
          {
            catalogSourceId: selection.catalogSourceId,
            careersUrl: normalizedUrl,
          },
        );
      }

      normalizedSelections.push({
        catalogSourceId: catalogSource.id,
        sourceType: catalogSource.sourceType,
        label: catalogSource.label,
        careersUrl: catalogSource.careersUrl,
      });
      continue;
    }

    const adapter = getWatchlistSourceAdapter(selection.sourceType);
    if (!adapter) {
      throw unprocessableEntity("Unsupported watchlist source type", {
        sourceType: selection.sourceType,
      });
    }
    if (!adapter.descriptor.supportsCustomSource) {
      throw unprocessableEntity(
        "Custom sources are not supported for this source type",
        {
          sourceType: selection.sourceType,
        },
      );
    }

    const savedSource = savedSourcesByUrl.get(normalizedUrl);
    if (
      selection.sourceType === "ashby" &&
      savedSource?.sourceType === selection.sourceType &&
      savedSource.isCustom
    ) {
      normalizedSelections.push({
        catalogSourceId: null,
        sourceType: savedSource.sourceType,
        label:
          selection.label && selection.label !== normalizedUrl
            ? selection.label
            : savedSource.label,
        careersUrl: savedSource.careersUrl,
      });
      continue;
    }

    try {
      const normalized = await adapter.normalizeCustomSelection({
        label: selection.label,
        careersUrl: normalizedUrl,
      });
      normalizedSelections.push({
        catalogSourceId: null,
        sourceType: selection.sourceType,
        label: normalized.label,
        careersUrl: normalized.careersUrl,
      });
    } catch (error) {
      throw unprocessableEntity(
        `${adapter.descriptor.invalidUrlMessage}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { careersUrl: normalizedUrl },
      );
    }
  }

  if (
    new Set(normalizedSelections.map((selection) => selection.careersUrl))
      .size !== normalizedSelections.length
  ) {
    throw unprocessableEntity("Duplicate watchlist sources are not allowed");
  }

  return { catalogSources, selections: normalizedSelections };
}
