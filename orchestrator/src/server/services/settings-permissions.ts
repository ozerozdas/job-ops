/**
 * Shared authorization predicate for settings updates.
 *
 * Extracted so the HTTP route (`api/routes/settings.ts`) and the MCP
 * `update_settings` tool apply exactly the same admin/hosted rule.
 */

import { isSystemAdmin } from "@infra/request-context";
import { getJobOpsAppConfig } from "@server/config/app-mode";
import type { UpdateSettingsInput } from "@shared/settings-schema";

// These settings describe an individual search run. They are persisted in the
// settings repository for extractor compatibility, but are not server-level
// maintenance settings and must remain editable by authenticated non-admins.
export const NON_ADMIN_SEARCH_SETTING_KEYS = new Set<keyof UpdateSettingsInput>(
  [
    "searchTerms",
    "workplaceTypes",
    "locationSearchScope",
    "locationMatchStrictness",
    "locationSearchMode",
    "locationLatitude",
    "locationLongitude",
    "locationRadiusMiles",
    "jobspyResultsWanted",
    "gradcrackerMaxJobsPerTerm",
    "ukvisajobsMaxJobs",
    "adzunaMaxJobsPerTerm",
    "startupjobsMaxJobsPerTerm",
    "jobindexMaxJobsPerTerm",
    "seekMaxJobsPerTerm",
    "naukriMaxJobsPerTerm",
    "jobspyCountryIndeed",
    "searchCities",
    "jobspyLocation",
  ],
);

/**
 * True when the caller may apply the given settings input.
 *
 * Hosted installations and system admins may update every setting; everyone
 * else may only update the non-admin search settings listed above. This is the
 * gate that keeps secrets such as `llmApiKey` admin-only.
 */
export function canUpdateSettings(input: UpdateSettingsInput): boolean {
  if (getJobOpsAppConfig().appMode === "hosted" || isSystemAdmin()) return true;
  return Object.keys(input).every((key) =>
    NON_ADMIN_SEARCH_SETTING_KEYS.has(key as keyof UpdateSettingsInput),
  );
}
