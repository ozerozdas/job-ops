/**
 * Hosted-mode gates for LLM settings writes.
 *
 * Extracted so `PATCH /api/settings`, `POST /api/settings/llm-models`, and the
 * MCP `update_settings` tool apply exactly the same provider, base-URL, and
 * account-entitlement checks. The update gate runs inside
 * `applySettingsUpdateWithEffects`, so every transport that persists settings
 * inherits it.
 */

import { forbidden } from "@infra/errors";
import { getJobOpsAppConfig } from "@server/config/app-mode";
import { getCurrentAccountEntitlements } from "@server/services/account-entitlements";
import { isHostedLocalProvider } from "@server/services/llm/hosted-policy";
import { mapGlmProviderAlias } from "@shared/settings-registry";
import type { UpdateSettingsInput } from "@shared/settings-schema";

const LLM_SETTING_KEYS: Array<keyof UpdateSettingsInput> = [
  "model",
  "modelScorer",
  "modelTailoring",
  "modelProjectSelection",
  "llmProvider",
  "llmBaseUrl",
  "llmApiKey",
  "llmPurposeOverrides",
  "llmPurposeApiKeys",
];

const CLI_PROVIDERS = new Set(["codex", "gemini_cli", "claude_cli"]);

export function normalizeLlmProviderValue(
  provider: string | null | undefined,
): string | undefined {
  if (!provider) return undefined;
  const normalized = provider.trim().toLowerCase().replace(/[-.]/g, "_");
  const mapped = mapGlmProviderAlias(normalized);
  return mapped === "claude" ? "anthropic" : mapped;
}

export async function assertLlmSettingsEditable(): Promise<void> {
  if (getJobOpsAppConfig().appMode !== "hosted") return;
  if (!(await getCurrentAccountEntitlements()).userEditableLlmSettings) {
    throw forbidden("This hosted account uses the included AI provider.");
  }
}

export function assertHostedLlmProviderAllowed(
  provider: string | null | undefined,
): void {
  if (getJobOpsAppConfig().appMode !== "hosted") return;
  if (isHostedLocalProvider(provider)) {
    throw forbidden(
      "Local LLM providers are unavailable in hosted mode. Configure a supported hosted HTTPS provider.",
    );
  }
  if (CLI_PROVIDERS.has(normalizeLlmProviderValue(provider) ?? "")) {
    throw forbidden("CLI LLM providers are unavailable in hosted mode.");
  }
}

function assertHostedBaseUrlAllowed(value: string | null | undefined): void {
  if (getJobOpsAppConfig().appMode === "hosted" && value?.trim()) {
    throw forbidden(
      "Custom LLM base URLs are unavailable in hosted mode. Use a supported provider endpoint.",
    );
  }
}

export function assertHostedLlmInputAllowed(input: UpdateSettingsInput): void {
  if (getJobOpsAppConfig().appMode !== "hosted") return;
  assertHostedLlmProviderAllowed(input.llmProvider);
  for (const override of Object.values(input.llmPurposeOverrides ?? {})) {
    assertHostedLlmProviderAllowed(override?.provider);
    assertHostedBaseUrlAllowed(override?.baseUrl);
  }
  assertHostedBaseUrlAllowed(input.llmBaseUrl);
}

/**
 * Gate for a settings save. Only inputs that touch LLM settings are subject to
 * the hosted entitlement/provider/base-URL rules; everything else is left to
 * the admin permission check and schema validation.
 */
export async function assertLlmSettingsUpdateAllowed(
  input: UpdateSettingsInput,
): Promise<void> {
  if (!LLM_SETTING_KEYS.some((key) => Object.hasOwn(input, key))) return;
  await assertLlmSettingsEditable();
  assertHostedLlmInputAllowed(input);
}
