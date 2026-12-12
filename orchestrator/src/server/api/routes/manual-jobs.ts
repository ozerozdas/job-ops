import { AppError, toAppError } from "@infra/errors";
import { fail, ok } from "@infra/http";
import { importManualJob } from "@server/services/manual-job-import";
import { inferManualJobDetails } from "@server/services/manualJob";
import { fetchManualJobPage } from "@server/services/manualJobPage";
import { type Request, type Response, Router } from "express";
import { JSDOM, VirtualConsole } from "jsdom";
import { z } from "zod";

export const manualJobsRouter = Router();

const manualJobFetchSchema = z.object({
  url: z.string().trim().url().max(2000),
});

const manualJobInferenceSchema = z.object({
  jobDescription: z.string().trim().min(1).max(60000),
});

const manualJobImportSchema = z.object({
  skipTailoring: z.boolean().optional(),
  job: z.object({
    source: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[a-z0-9][a-z0-9:_-]*$/i)
      .optional(),
    sourceJobId: z.string().trim().max(500).optional(),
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
  }),
});

const BLOCKED_AUTOFETCH_HOSTS: Array<{
  label: string;
  match: (hostname: string) => boolean;
}> = [
  {
    label: "LinkedIn",
    match: (hostname) =>
      hostname === "linkedin.com" || hostname.endsWith(".linkedin.com"),
  },
  {
    label: "Indeed",
    match: (hostname) =>
      hostname === "indeed.com" || hostname.includes("indeed."),
  },
];

function getHostname(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function getBlockedAutofetchLabel(url: string): string | null {
  const hostname = getHostname(url);
  if (!hostname) return null;
  const blocked = BLOCKED_AUTOFETCH_HOSTS.find((entry) =>
    entry.match(hostname),
  );
  return blocked?.label ?? null;
}

/**
 * POST /api/manual-jobs/fetch - Fetch and extract job content from a URL
 */
manualJobsRouter.post("/fetch", async (req: Request, res: Response) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const input = manualJobFetchSchema.parse(req.body ?? {});
    const blockedLabel = getBlockedAutofetchLabel(input.url);
    if (blockedLabel) {
      return fail(
        res,
        new AppError({
          status: 422,
          code: "UNPROCESSABLE_ENTITY",
          message: `Auto-fetch is not supported for ${blockedLabel} links. Paste the job description manually.`,
        }),
      );
    }

    const html = await fetchManualJobPage(input.url, controller.signal);
    const dom = new JSDOM(html, { virtualConsole: new VirtualConsole() });
    const document = dom.window.document;

    // Extract page title (often contains job title)
    const pageTitle =
      document.querySelector("title")?.textContent?.trim() || "";

    // Extract meta description
    const metaDescription =
      document
        .querySelector('meta[name="description"]')
        ?.getAttribute("content")
        ?.trim() || "";

    // Extract Open Graph data
    const ogTitle =
      document
        .querySelector('meta[property="og:title"]')
        ?.getAttribute("content")
        ?.trim() || "";
    const ogDescription =
      document
        .querySelector('meta[property="og:description"]')
        ?.getAttribute("content")
        ?.trim() || "";
    const ogSiteName =
      document
        .querySelector('meta[property="og:site-name"]')
        ?.getAttribute("content")
        ?.trim() || "";

    // Remove non-content elements
    const elementsToRemove = document.querySelectorAll(
      "script, style, nav, header, footer, aside, iframe, noscript, " +
        '[role="navigation"], [role="banner"], [role="contentinfo"], ' +
        ".nav, .navbar, .header, .footer, .sidebar, .menu, .cookie, .popup, .modal, .ad, .advertisement",
    );
    elementsToRemove.forEach((el) => {
      el.remove();
    });

    // Try to find the main job content area
    const mainContent =
      document.querySelector(
        'main, [role="main"], article, ' +
          ".job-description, .job-details, .job-content, .vacancy-description, " +
          "#job-description, #job-details, #job-content, " +
          '[class*="job-desc"], [class*="jobDesc"], [class*="vacancy"], [class*="posting"]',
      ) || document.body;

    // Get text content
    let textContent = mainContent?.textContent || "";

    // Clean up whitespace
    textContent = textContent
      .replace(/[\t ]+/g, " ")
      .replace(/\n\s*\n/g, "\n\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    // Build enriched content with extracted metadata
    let enrichedContent = "";
    if (pageTitle) enrichedContent += `Page Title: ${pageTitle}\n`;
    if (ogTitle && ogTitle !== pageTitle)
      enrichedContent += `Job Title: ${ogTitle}\n`;
    if (ogSiteName) enrichedContent += `Company/Site: ${ogSiteName}\n`;
    if (ogDescription) enrichedContent += `Summary: ${ogDescription}\n`;
    if (metaDescription && metaDescription !== ogDescription)
      enrichedContent += `Description: ${metaDescription}\n`;
    if (enrichedContent) enrichedContent += "\n---\n\n";
    enrichedContent += textContent;

    // Limit to reasonable size
    if (enrichedContent.length > 50000) {
      enrichedContent = enrichedContent.substring(0, 50000);
    }

    ok(res, {
      content: enrichedContent,
      url: input.url,
    });
  } catch (error) {
    fail(res, toAppError(error));
  } finally {
    clearTimeout(timeout);
  }
});

/**
 * POST /api/manual-jobs/infer - Infer job details from a pasted description
 */
manualJobsRouter.post("/infer", async (req: Request, res: Response) => {
  try {
    const input = manualJobInferenceSchema.parse(req.body ?? {});
    const result = await inferManualJobDetails(input.jobDescription);

    ok(res, {
      job: result.job,
      warning: result.warning ?? null,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return fail(res, toAppError(error));
    }
    fail(res, toAppError(error));
  }
});

/**
 * POST /api/manual-jobs/import - Import a manually curated job into the DB
 */
manualJobsRouter.post("/import", async (req: Request, res: Response) => {
  try {
    const input = manualJobImportSchema.parse(req.body ?? {});
    const scoringJob = await importManualJob({
      job: input.job,
      skipTailoring: input.skipTailoring,
      logContext: { route: "POST /api/manual-jobs/import" },
    });
    ok(res, scoringJob);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return fail(res, toAppError(error));
    }
    fail(res, toAppError(error));
  }
});
