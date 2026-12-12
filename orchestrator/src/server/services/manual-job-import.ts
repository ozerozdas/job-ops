/**
 * Shared manual-job import composition.
 *
 * `POST /api/manual-jobs/import` and the MCP `jobs_add_manual` tool must apply
 * the same duplicate check, tailoring setting, and background suitability
 * scoring, so the whole import is kept here rather than duplicated per surface.
 */

import { AppError, conflict, notFound } from "@infra/errors";
import { logger } from "@infra/logger";
import { processJob } from "@server/pipeline/index";
import * as jobsRepo from "@server/repositories/jobs";
import { getSetting } from "@server/repositories/settings";
import { getProfile } from "@server/services/profile";
import { scoreJobSuitability } from "@server/services/scorer";
import { settingsRegistry } from "@shared/settings-registry";
import type { Job } from "@shared/types";

export type ManualJobImportPayload = {
  source?: string;
  sourceJobId?: string;
  title: string;
  employer: string;
  jobUrl: string;
  applicationLink?: string;
  location?: string;
  salary?: string;
  deadline?: string;
  jobDescription: string;
  jobType?: string;
  jobLevel?: string;
  jobFunction?: string;
  disciplines?: string;
  degreeRequired?: string;
  starting?: string;
};

export type ManualJobImportOptions = {
  /** Explicit override; when omitted the `autoTailorOnManualImport` setting wins. */
  skipTailoring?: boolean;
  /** Extra fields for warning logs (e.g. the calling route or tool). */
  logContext?: Record<string, unknown>;
};

const cleanOptional = (value?: string | null) => {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

async function resolveSkipTailoring(
  explicit: boolean | undefined,
): Promise<boolean> {
  if (typeof explicit === "boolean") return explicit;
  const raw = await getSetting("autoTailorOnManualImport");
  const parsed = settingsRegistry.autoTailorOnManualImport.parse(
    raw ?? undefined,
  );
  const autoTailor =
    parsed ?? settingsRegistry.autoTailorOnManualImport.default();
  return !autoTailor;
}

/**
 * Score the imported job in the background so the caller can return as soon as
 * the job reaches `processing`. Failures still move the job to `ready` without
 * a suitability score, matching the historical import behavior.
 */
function scheduleSuitabilityScoring(
  job: Job,
  logContext: Record<string, unknown>,
): void {
  void (async () => {
    try {
      const rawProfile = await getProfile();
      if (
        !rawProfile ||
        typeof rawProfile !== "object" ||
        Array.isArray(rawProfile)
      ) {
        throw new Error("Invalid resume profile format");
      }
      const profile = rawProfile as Record<string, unknown>;
      const {
        score,
        reason,
        jobBrief,
        jobUpdates = {},
      } = await scoreJobSuitability(job, profile);
      await jobsRepo.updateJob(job.id, {
        ...jobUpdates,
        status: "ready",
        suitabilityScore: score,
        suitabilityReason: reason,
        jobBrief,
      });
    } catch (error) {
      logger.warn("Manual job scoring failed", {
        ...logContext,
        jobId: job.id,
        error,
      });
      await jobsRepo.updateJob(job.id, { status: "ready" });
    }
  })().catch((error) => {
    logger.warn("Manual job scoring task failed to start", {
      ...logContext,
      jobId: job.id,
      error,
    });
  });
}

/**
 * Import a manually curated job.
 *
 * Returns the job in its post-import state: `discovered` when tailoring is
 * skipped, otherwise `processing` while suitability scoring runs in the
 * background.
 */
export async function importManualJob(
  input: { job: ManualJobImportPayload } & ManualJobImportOptions,
): Promise<Job> {
  const job = input.job;
  const logContext = input.logContext ?? {};
  const source = cleanOptional(job.source) ?? "manual";
  const sourceJobId = cleanOptional(job.sourceJobId);

  if (sourceJobId) {
    const existingJob = await jobsRepo.getJobBySourceJobId(source, sourceJobId);
    if (existingJob) {
      throw conflict("This job is already in your workspace.");
    }
  }

  const createdJob = await jobsRepo.createJob({
    source,
    sourceJobId: sourceJobId ?? undefined,
    title: job.title.trim(),
    employer: job.employer.trim(),
    jobUrl: job.jobUrl.trim(),
    applicationLink: cleanOptional(job.applicationLink) ?? undefined,
    location: cleanOptional(job.location) ?? undefined,
    salary: cleanOptional(job.salary) ?? undefined,
    deadline: cleanOptional(job.deadline) ?? undefined,
    jobDescription: job.jobDescription.trim(),
    jobType: cleanOptional(job.jobType) ?? undefined,
    jobLevel: cleanOptional(job.jobLevel) ?? undefined,
    jobFunction: cleanOptional(job.jobFunction) ?? undefined,
    disciplines: cleanOptional(job.disciplines) ?? undefined,
    degreeRequired: cleanOptional(job.degreeRequired) ?? undefined,
    starting: cleanOptional(job.starting) ?? undefined,
  });

  const skipTailoring = await resolveSkipTailoring(input.skipTailoring);
  if (skipTailoring) {
    return createdJob;
  }

  const processResult = await processJob(createdJob.id, {
    analyticsOrigin: "manual_job_create",
  });
  if (!processResult.success) {
    logger.warn("Manual job auto-processing failed", {
      ...logContext,
      jobId: createdJob.id,
      error: processResult.error ?? "Unknown error",
    });
    throw new AppError({
      status: 502,
      code: "UPSTREAM_ERROR",
      message:
        processResult.error ||
        "Imported job but failed to move it to ready automatically",
      details: { jobId: createdJob.id },
    });
  }

  const processedJob = await jobsRepo.getJobById(createdJob.id);
  if (!processedJob) {
    throw notFound("Job not found");
  }

  const scoringJob = await jobsRepo.updateJob(processedJob.id, {
    status: "processing",
  });
  if (!scoringJob) {
    throw notFound("Job not found");
  }

  scheduleSuitabilityScoring(processedJob, logContext);
  return scoringJob;
}
