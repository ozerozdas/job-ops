/**
 * MCP tool handlers for workspace settings and the resume profile.
 *
 * These mirror `api/routes/settings.ts` and `api/routes/profile.ts`: the same
 * effective-settings projection (secret values become short hints), the same
 * admin/hosted gate for writes, and the same profile cache semantics. Tenant
 * scoping comes from the request context the MCP server installs per call.
 */

import { forbidden, serviceUnavailable, toAppError } from "@infra/errors";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isDemoMode } from "@server/config/demo";
import { clearProfileCache, getProfile } from "@server/services/profile";
import { getEffectiveSettings } from "@server/services/settings";
import { canUpdateSettings } from "@server/services/settings-permissions";
import { applySettingsUpdates } from "@server/services/settings-update";
import { updateSettingsSchema } from "@shared/settings-schema";
import { z } from "zod";
import type { McpToolHandler } from "./tools";

const updateSettingsInputSchema = z.object({
  input: updateSettingsSchema,
});

const getProfileInputSchema = z.object({
  forceRefresh: z.boolean().default(false),
});

function textResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data ?? null) }],
  };
}

const getSettings: McpToolHandler = async () => {
  return textResult(await getEffectiveSettings());
};

const updateSettings: McpToolHandler = async (args) => {
  const { input } = updateSettingsInputSchema.parse(args ?? {});

  // Mirrors PATCH /api/settings: non-admins may only edit the search settings
  // whitelist, which keeps secrets such as `llmApiKey` admin-only.
  if (!canUpdateSettings(input)) {
    throw forbidden("System admin access is required");
  }
  // Mirrors PATCH /api/settings: the public demo never persists settings.
  if (isDemoMode()) {
    throw serviceUnavailable("Saving settings is disabled in the public demo.");
  }

  await applySettingsUpdates(input);
  return textResult(await getEffectiveSettings());
};

const getProfileTool: McpToolHandler = async (args) => {
  const input = getProfileInputSchema.parse(args ?? {});
  try {
    if (input.forceRefresh) {
      clearProfileCache();
    }
    return textResult(await getProfile(input.forceRefresh));
  } catch (error) {
    // Mirrors GET /api/profile so callers see the service message (e.g. the
    // base resume is not configured) instead of a generic provider error.
    throw toAppError(error);
  }
};

export const SETTINGS_TOOL_HANDLERS: Record<string, McpToolHandler> = {
  get_settings: getSettings,
  update_settings: updateSettings,
  get_profile: getProfileTool,
};
