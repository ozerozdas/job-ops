/**
 * MCP tool handlers for jobs and job notes.
 *
 * Each handler validates its input with zod, then calls the same repository
 * and service functions the web routes use. Tenant/user scoping comes from the
 * request context that the MCP server installs around every tool call.
 */

import { AppError, notFound } from "@infra/errors";
import { logger } from "@infra/logger";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  hydrateJobPdfFreshness,
  toJobListItem,
} from "@server/api/routes/jobs/shared";
import { processJob } from "@server/pipeline/index";
import * as jobsRepo from "@server/repositories/jobs";
import {
  stageEventMetadataSchema,
  transitionStage,
} from "@server/services/applicationTracking";
import {
  APPLICATION_OUTCOMES,
  APPLICATION_STAGES,
  type Job,
} from "@shared/types";
import { z } from "zod";
import type { McpToolHandler } from "./tools";

// Mirrors `JobStatus` in @shared/types; kept local because the catalog never
// imports runtime values from this module (it would create a module cycle).
const JOB_STATUS_VALUES = [
  "discovered",
  "processing",
  "ready",
  "applied",
  "in_progress",
  "skipped",
  "expired",
] as const;

const jobIdSchema = z.string().trim().min(1).max(255);

const listJobsInputSchema = z.object({
  status: z.enum(JOB_STATUS_VALUES).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
});

const getJobInputSchema = z.object({
  job_id: jobIdSchema,
});

const updateJobStatusInputSchema = z.object({
  job_id: jobIdSchema,
  status: z.enum(JOB_STATUS_VALUES),
});

const setOutcomeInputSchema = z.object({
  job_id: jobIdSchema,
  outcome: z.enum(APPLICATION_OUTCOMES).nullable(),
  closed_at: z.number().int().nullable().optional(),
});

const recordStageInputSchema = z.object({
  job_id: jobIdSchema,
  to_stage: z.enum([...APPLICATION_STAGES, "no_change"]),
  occurred_at: z.number().int().nullable().optional(),
  metadata: stageEventMetadataSchema.nullable().optional(),
  outcome: z.enum(APPLICATION_OUTCOMES).nullable().optional(),
});

const addManualJobInputSchema = z.object({
  title: z.string().trim().min(1).max(500),
  employer: z.string().trim().min(1).max(500),
  jobUrl: z.string().trim().url().max(2000),
  applicationLink: z.string().trim().url().max(2000).optional(),
  location: z.string().trim().max(200).optional(),
  salary: z.string().trim().max(200).optional(),
  deadline: z.string().trim().max(100).optional(),
  jobDescription: z.string().trim().min(1).max(40000),
  jobType: z.string().trim().max(200).optional(),
  jobLevel: z.string().trim().max(200).optional(),
  jobFunction: z.string().trim().max(200).optional(),
  disciplines: z.string().trim().max(200).optional(),
  degreeRequired: z.string().trim().max(200).optional(),
  starting: z.string().trim().max(200).optional(),
  autoTailor: z.boolean().default(false),
});

const listNotesInputSchema = z.object({
  job_id: jobIdSchema,
});

const addNoteInputSchema = z.object({
  job_id: jobIdSchema,
  title: z.string().trim().min(1).max(120),
  content: z.string().trim().min(1).max(20000),
});

const updateNoteInputSchema = z.object({
  job_id: jobIdSchema,
  note_id: z.string().trim().min(1).max(255),
  title: z.string().trim().min(1).max(120),
  content: z.string().trim().min(1).max(20000),
});

function textResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data ?? null) }],
  };
}

async function requireJob(jobId: string): Promise<Job> {
  const job = await jobsRepo.getJobById(jobId);
  if (!job) {
    throw notFound("Job not found");
  }
  return job;
}

const jobsList: McpToolHandler = async (args) => {
  const input = listJobsInputSchema.parse(args ?? {});
  const [jobs, byStatus] = await Promise.all([
    jobsRepo.getJobListItems(input.status ? [input.status] : undefined),
    jobsRepo.getJobStats(),
  ]);

  const total = jobs.length;
  const page = jobs
    .slice(input.offset, input.offset + input.limit)
    .map(toJobListItem);

  return textResult({
    jobs: page,
    total,
    limit: input.limit,
    offset: input.offset,
    hasMore: input.offset + page.length < total,
    byStatus,
  });
};

const jobsGet: McpToolHandler = async (args) => {
  const input = getJobInputSchema.parse(args ?? {});
  const job = await requireJob(input.job_id);
  return textResult(await hydrateJobPdfFreshness(job));
};

const jobsUpdateStatus: McpToolHandler = async (args) => {
  const input = updateJobStatusInputSchema.parse(args ?? {});
  const job = await jobsRepo.updateJob(input.job_id, { status: input.status });
  if (!job) {
    throw notFound("Job not found");
  }
  return textResult(job);
};

const jobsSetOutcome: McpToolHandler = async (args) => {
  const input = setOutcomeInputSchema.parse(args ?? {});
  await requireJob(input.job_id);

  // Mirrors PATCH /api/jobs/:id/outcome: closedAt is epoch seconds and is
  // cleared whenever the outcome is cleared.
  const closedAt = input.outcome
    ? (input.closed_at ?? Math.floor(Date.now() / 1000))
    : null;
  const job = await jobsRepo.updateJob(input.job_id, {
    outcome: input.outcome,
    closedAt,
  });
  if (!job) {
    throw notFound("Job not found");
  }
  return textResult(job);
};

const jobsRecordStage: McpToolHandler = async (args) => {
  const input = recordStageInputSchema.parse(args ?? {});
  await requireJob(input.job_id);

  const event = transitionStage(
    input.job_id,
    input.to_stage,
    input.occurred_at ?? undefined,
    input.metadata ?? null,
    input.outcome ?? null,
  );
  return textResult(event);
};

const jobsAddManual: McpToolHandler = async (args) => {
  const input = addManualJobInputSchema.parse(args ?? {});

  const created = await jobsRepo.createJob({
    source: "manual",
    title: input.title,
    employer: input.employer,
    jobUrl: input.jobUrl,
    applicationLink: input.applicationLink,
    location: input.location,
    salary: input.salary,
    deadline: input.deadline,
    jobDescription: input.jobDescription,
    jobType: input.jobType,
    jobLevel: input.jobLevel,
    jobFunction: input.jobFunction,
    disciplines: input.disciplines,
    degreeRequired: input.degreeRequired,
    starting: input.starting,
  });

  if (!input.autoTailor) {
    return textResult(created);
  }

  const processResult = await processJob(created.id, {
    analyticsOrigin: "manual_job_create",
  });
  if (!processResult.success) {
    logger.warn("MCP manual job auto-tailoring failed", {
      route: "POST /mcp",
      tool: "jobs_add_manual",
      jobId: created.id,
      error: processResult.error ?? "Unknown error",
    });
    throw new AppError({
      status: 502,
      code: "UPSTREAM_ERROR",
      message:
        processResult.error ||
        "Created the job but failed to run tailoring automatically.",
      details: { jobId: created.id },
    });
  }

  const processedJob = await jobsRepo.getJobById(created.id);
  return textResult(processedJob ?? created);
};

const jobsListNotes: McpToolHandler = async (args) => {
  const input = listNotesInputSchema.parse(args ?? {});
  await requireJob(input.job_id);
  return textResult(await jobsRepo.listJobNotes(input.job_id));
};

const jobsAddNote: McpToolHandler = async (args) => {
  const input = addNoteInputSchema.parse(args ?? {});
  await requireJob(input.job_id);
  const note = await jobsRepo.createJobNote({
    jobId: input.job_id,
    title: input.title,
    content: input.content,
  });
  return textResult(note);
};

const jobsUpdateNote: McpToolHandler = async (args) => {
  const input = updateNoteInputSchema.parse(args ?? {});
  await requireJob(input.job_id);
  const note = await jobsRepo.updateJobNote({
    jobId: input.job_id,
    noteId: input.note_id,
    title: input.title,
    content: input.content,
  });
  if (!note) {
    throw notFound("Job note not found");
  }
  return textResult(note);
};

export const JOB_TOOL_HANDLERS: Record<string, McpToolHandler> = {
  jobs_list: jobsList,
  jobs_get: jobsGet,
  jobs_update_status: jobsUpdateStatus,
  jobs_set_outcome: jobsSetOutcome,
  jobs_record_stage: jobsRecordStage,
  jobs_add_manual: jobsAddManual,
  jobs_list_notes: jobsListNotes,
  jobs_add_note: jobsAddNote,
  jobs_update_note: jobsUpdateNote,
};
