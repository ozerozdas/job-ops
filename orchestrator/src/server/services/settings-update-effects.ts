/**
 * Shared persistence + side effects for a settings update.
 *
 * `PATCH /api/settings` and the MCP `update_settings` tool both call
 * `applySettingsUpdateWithEffects`, so a settings save behaves identically on
 * either transport: hosted-mode LLM gates, save-time Reactive Resume
 * validation, cache invalidation, backup scheduler refresh, and the deferred
 * auto-PDF regeneration enqueue.
 */

import {
  AppError,
  badRequest,
  statusToCode,
  unauthorized,
} from "@infra/errors";
import { logger } from "@infra/logger";
import { getRequestId } from "@infra/request-context";
import { enqueueAutoPdfRegenerationForSettingsChanges } from "@server/services/auto-pdf-regeneration";
import { setBackupSettings } from "@server/services/backup/index";
import { clearProfileCache } from "@server/services/profile";
import {
  clearRxResumeResumeCache,
  validateCredentials as validateRxResumeCredentials,
} from "@server/services/rxresume";
import { getEffectiveSettings } from "@server/services/settings";
import { assertLlmSettingsUpdateAllowed } from "@server/services/settings-llm-guards";
import { applySettingsUpdates } from "@server/services/settings-update";
import type { UpdateSettingsInput } from "@shared/settings-schema";
import type { AppSettings } from "@shared/types";

const RXRESUME_SAVE_VALIDATION_KEYS: Array<keyof UpdateSettingsInput> = [
  "rxresumeUrl",
  "rxresumeApiKey",
];

function hasInputKey<K extends keyof UpdateSettingsInput>(
  input: UpdateSettingsInput,
  key: K,
): boolean {
  return Object.hasOwn(input, key);
}

function shouldValidateRxResumeOnSave(input: UpdateSettingsInput): boolean {
  return RXRESUME_SAVE_VALIDATION_KEYS.some((key) => hasInputKey(input, key));
}

function buildRxResumeValidationOptions(
  input: UpdateSettingsInput,
): Parameters<typeof validateRxResumeCredentials>[0] {
  return {
    v5: {
      ...(hasInputKey(input, "rxresumeApiKey")
        ? { apiKey: input.rxresumeApiKey }
        : {}),
      ...(hasInputKey(input, "rxresumeUrl")
        ? { baseUrl: input.rxresumeUrl }
        : {}),
    },
  };
}

function isMissingRxResumeConfigValidationResult(input: {
  status: number;
  message: string;
}): boolean {
  return input.status === 400 && /not configured/i.test(input.message);
}

function toRxResumeValidationAppError(
  status: number,
  message: string,
): AppError {
  if (status === 401) {
    return unauthorized(message);
  }

  if (status === 400) {
    return badRequest(message);
  }

  return new AppError({
    status,
    code: statusToCode(status),
    message,
  });
}

async function validateRxResumeSettingsOnSave(
  input: UpdateSettingsInput,
  route: string,
): Promise<void> {
  if (!shouldValidateRxResumeOnSave(input)) return;

  const validation = await validateRxResumeCredentials(
    buildRxResumeValidationOptions(input),
  );
  if (validation.ok) return;

  const status = validation.status ?? 0;
  if (
    isMissingRxResumeConfigValidationResult({
      status,
      message: validation.message,
    })
  ) {
    logger.info(
      "Skipping save-time Reactive Resume validation because credentials are incomplete",
      {
        requestId: getRequestId() ?? null,
        route,
        rxresumeMode: validation.mode ?? null,
        status,
      },
    );
    return;
  }

  if (status >= 400 && status < 500) {
    throw toRxResumeValidationAppError(status, validation.message);
  }

  if (status === 0 || status >= 500) {
    logger.warn(
      "Reactive Resume save-time validation could not verify upstream availability",
      {
        requestId: getRequestId() ?? null,
        route,
        rxresumeMode: validation.mode ?? null,
        status,
      },
    );
  }
}

export async function applySettingsUpdateWithEffects(
  input: UpdateSettingsInput,
  options: { route: string },
): Promise<AppSettings> {
  // Hosted-mode LLM gates live here so the HTTP route and the MCP tool cannot
  // drift: a caller that skips its own checks still cannot save disallowed LLM
  // settings.
  await assertLlmSettingsUpdateAllowed(input);

  await validateRxResumeSettingsOnSave(input, options.route);

  const plan = await applySettingsUpdates(input);
  if (plan.shouldClearRxResumeCaches) {
    clearRxResumeResumeCache();
    clearProfileCache();
  }

  const data = await getEffectiveSettings();

  if (plan.shouldRefreshBackupScheduler) {
    setBackupSettings({
      enabled: data.backupEnabled.value,
      hour: data.backupHour.value,
      maxCount: data.backupMaxCount.value,
    });
  }

  queueMicrotask(() => {
    void enqueueAutoPdfRegenerationForSettingsChanges({
      updatedSettingKeys: plan.updatedSettingKeys,
      requestedBy: "user",
    }).catch((error) => {
      logger.warn("Failed to queue auto PDF regeneration for settings change", {
        route: options.route,
        updatedSettingKeys: plan.updatedSettingKeys,
        error,
      });
    });
  });

  return data;
}
