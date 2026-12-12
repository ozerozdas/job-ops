/**
 * MCP tool handlers for job tailoring and final PDF generation.
 *
 * These mirror `api/routes/jobs/documents.ts`: the same summarize/PDF pipeline
 * calls, the same demo-mode simulations, and the same error mapping
 * (`badRequest` for tailoring failures, `appErrorFromPipelineFailure` for PDF
 * failures). Tenant/user scoping comes from the request context that the MCP
 * server installs around every tool call.
 */

import { badRequest } from "@infra/errors";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  appErrorFromPipelineFailure,
  hydrateJobPdfFreshness,
  queueTailoringAutoPdfRegenerationIfNeeded,
  requireJob,
} from "@server/api/routes/jobs/shared";
import { isDemoMode } from "@server/config/demo";
import { generateFinalPdf, summarizeJob } from "@server/pipeline/index";
import {
  simulateGeneratePdf,
  simulateSummarizeJob,
} from "@server/services/demo-simulator";
import { z } from "zod";
import type { McpToolHandler } from "./tools";

// Mirrors `tailoringGenerateFields` in api/routes/jobs/documents.ts.
const TAILORING_GENERATE_FIELDS = [
  "summary",
  "headline",
  "skills",
  "projects",
] as const;

const jobIdSchema = z.string().trim().min(1).max(255);

const tailorJobInputSchema = z.object({
  job_id: jobIdSchema,
  force: z.boolean().default(false),
  fields: z.array(z.enum(TAILORING_GENERATE_FIELDS)).optional(),
});

const generateJobPdfInputSchema = z.object({
  job_id: jobIdSchema,
});

function textResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data ?? null) }],
  };
}

const tailorJob: McpToolHandler = async (args) => {
  const input = tailorJobInputSchema.parse(args ?? {});

  if (isDemoMode()) {
    const result = await simulateSummarizeJob(input.job_id, {
      force: input.force,
      fields: input.fields,
    });
    if (!result.success) {
      throw badRequest(result.error ?? "Failed to summarize the job");
    }
    const job = await requireJob(input.job_id);
    return textResult({
      ...(await hydrateJobPdfFreshness(job)),
      simulated: true,
    });
  }

  const previousJob = await requireJob(input.job_id);
  const result = await summarizeJob(input.job_id, {
    force: input.force,
    fields: input.fields,
  });
  if (!result.success) {
    throw badRequest(result.error ?? "Failed to summarize the job");
  }

  const job = await requireJob(input.job_id);
  const hydrated = await hydrateJobPdfFreshness(job);
  // Mirrors POST /api/jobs/:id/summarize: refresh stale auto-generated PDFs.
  queueTailoringAutoPdfRegenerationIfNeeded(previousJob, job, "POST /mcp");
  return textResult(hydrated);
};

const generateJobPdf: McpToolHandler = async (args) => {
  const input = generateJobPdfInputSchema.parse(args ?? {});

  if (isDemoMode()) {
    const result = await simulateGeneratePdf(input.job_id);
    if (!result.success) {
      throw badRequest(result.error ?? "Failed to generate a resume PDF");
    }
    const job = await requireJob(input.job_id);
    return textResult({
      ...(await hydrateJobPdfFreshness(job)),
      simulated: true,
    });
  }

  const result = await generateFinalPdf(input.job_id, {
    requestOrigin: null,
    analyticsOrigin: "generate_pdf",
  });
  if (!result.success) {
    throw appErrorFromPipelineFailure(
      result,
      "Failed to generate a resume PDF",
    );
  }

  const job = await requireJob(input.job_id);
  return textResult(await hydrateJobPdfFreshness(job));
};

export const TAILORING_TOOL_HANDLERS: Record<string, McpToolHandler> = {
  tailor_job: tailorJob,
  generate_job_pdf: generateJobPdf,
};
