/**
 * MCP tool handlers for workspace settings and the resume profile.
 *
 * These mirror `api/routes/settings.ts` and `api/routes/profile.ts`: the same
 * effective-settings projection (secret values become short hints), the same
 * admin/hosted gate for writes, and the same post-update side effects
 * (`services/settings-update-effects.ts`). Tenant scoping comes from the
 * request context the MCP server installs per call.
 */

import { AppError, forbidden, toAppError } from "@infra/errors";
import { logger } from "@infra/logger";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isDemoMode } from "@server/config/demo";
import { clearProfileCache, getProfile } from "@server/services/profile";
import { clearRxResumeResumeCache } from "@server/services/rxresume";
import { getEffectiveSettings } from "@server/services/settings";
import { canUpdateSettings } from "@server/services/settings-permissions";
import { applySettingsUpdateWithEffects } from "@server/services/settings-update-effects";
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

  // Mirrors PATCH /api/settings: the public demo never persists settings.
  if (isDemoMode()) {
    const blockedReason = "Saving settings is disabled in the public demo.";
    logger.info("Blocked action in demo mode", {
      route: "POST /mcp",
      tool: "update_settings",
      blockedReason,
    });
    throw new AppError({
      status: 403,
      code: "FORBIDDEN",
      message: "This action is disabled in the public demo.",
      details: { blockedReason },
    });
  }

  // Mirrors PATCH /api/settings: non-admins may only edit the search settings
  // whitelist, which keeps secrets such as `llmApiKey` admin-only. Hosted-mode
  // LLM gates (account entitlement, provider, base URL) are enforced inside
  // `applySettingsUpdateWithEffects`, shared with the HTTP route.
  if (!canUpdateSettings(input)) {
    throw forbidden("System admin access is required");
  }

  return textResult(
    await applySettingsUpdateWithEffects(input, { route: "POST /mcp" }),
  );
};

const getProfileTool: McpToolHandler = async (args) => {
  const input = getProfileInputSchema.parse(args ?? {});
  try {
    if (input.forceRefresh) {
      clearProfileCache();
      clearRxResumeResumeCache();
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
