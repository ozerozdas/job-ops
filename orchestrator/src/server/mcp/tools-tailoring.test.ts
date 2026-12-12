import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startServer, stopServer } from "../api/routes/test-utils";

vi.mock("@server/services/demo-simulator", () => ({
  simulateSummarizeJob: vi.fn(),
  simulateGeneratePdf: vi.fn(),
}));

const AUTH_ENV = {
  BASIC_AUTH_USER: "admin",
  BASIC_AUTH_PASSWORD: "secret",
  JWT_SECRET: "an-explicit-jwt-secret-with-at-least-32-chars",
  JOBOPS_TEST_AUTH_BYPASS: "0",
};

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
};

type Job = {
  id: string;
  title: string;
  pdfFreshness?: string;
};

type RpcResponse = {
  jsonrpc: string;
  id: number | null;
  result?: {
    content?: Array<{ type: string; text: string }>;
  };
  error?: {
    code: number;
    message: string;
    data?: { error_code?: string; message?: string };
  };
};

describe.sequential("MCP tailoring tools", () => {
  let server: Server;
  let baseUrl: string;
  let closeDb: () => void;
  let tempDir: string;
  let adminToken: string;
  let apiToken: string;
  let job: Job;
  let nextRpcId = 1;

  beforeEach(async () => {
    ({ server, baseUrl, closeDb, tempDir } = await startServer({
      env: AUTH_ENV,
    }));

    adminToken = await login("admin", "secret");
    apiToken = await createToken(adminToken, "tailoring agent");
    job = await importManualJob(adminToken, "Backend Engineer");
  });

  afterEach(async () => {
    await stopServer({ server, closeDb, tempDir });
  });

  async function login(username: string, password: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    return body.data.token as string;
  }

  async function createToken(jwt: string, name: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/mcp/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    return body.data.token as string;
  }

  async function importManualJob(
    jwt: string,
    title: string,
    pathSuffix = title.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  ): Promise<Job> {
    const res = await fetch(`${baseUrl}/api/manual-jobs/import`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        skipTailoring: true,
        job: {
          title,
          employer: "Acme",
          jobUrl: `https://example.com/jobs/${pathSuffix}`,
          jobDescription: "Build reliable backend services.",
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    return body.data as Job;
  }

  async function callTool(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<RpcResponse> {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextRpcId++,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as RpcResponse;
  }

  async function toolData<T>(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const body = await callTool(token, name, args);
    expect(body.error).toBeUndefined();
    const text = body.result?.content?.[0]?.text;
    expect(typeof text).toBe("string");
    return JSON.parse(text as string) as T;
  }

  async function toolErrorCode(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<string | undefined> {
    const body = await callTool(token, name, args);
    expect(body.result).toBeUndefined();
    expect(body.error).toBeDefined();
    return body.error?.data?.error_code;
  }

  it("tailor_job summarizes the job and returns the hydrated job", async () => {
    const { summarizeJob } = await import("@server/pipeline/index");
    vi.mocked(summarizeJob).mockClear();

    const result = await toolData<Job & { simulated?: boolean }>(
      apiToken,
      "tailor_job",
      { job_id: job.id, force: true, fields: ["summary"] },
    );

    expect(result.id).toBe(job.id);
    expect(result.pdfFreshness).toBe("missing");
    expect(result.simulated).toBeUndefined();
    expect(summarizeJob).toHaveBeenCalledWith(job.id, {
      force: true,
      fields: ["summary"],
    });
  });

  it("tailor_job maps summarization failures to invalid_request", async () => {
    const { summarizeJob } = await import("@server/pipeline/index");
    vi.mocked(summarizeJob).mockResolvedValueOnce({
      success: false,
      error: "LLM provider is unavailable",
    });

    const body = await callTool(apiToken, "tailor_job", { job_id: job.id });

    expect(body.result).toBeUndefined();
    expect(body.error?.data?.error_code).toBe("invalid_request");
    expect(body.error?.data?.message).toContain("LLM provider is unavailable");
  });

  it("generate_job_pdf generates the PDF with no request origin", async () => {
    const { generateFinalPdf } = await import("@server/pipeline/index");
    vi.mocked(generateFinalPdf).mockClear();

    const result = await toolData<Job>(apiToken, "generate_job_pdf", {
      job_id: job.id,
    });

    expect(result.id).toBe(job.id);
    expect(result.pdfFreshness).toBe("missing");
    expect(generateFinalPdf).toHaveBeenCalledWith(job.id, {
      requestOrigin: null,
      analyticsOrigin: "generate_pdf",
    });
  });

  it("generate_job_pdf maps pipeline error codes to AppErrors", async () => {
    const { generateFinalPdf } = await import("@server/pipeline/index");
    vi.mocked(generateFinalPdf).mockResolvedValueOnce({
      success: false,
      error: "PDF regeneration is already in progress for this job.",
      errorCode: "CONFLICT",
    });

    expect(
      await toolErrorCode(apiToken, "generate_job_pdf", { job_id: job.id }),
    ).toBe("conflict");
  });

  it("simulates tailoring and PDF generation in demo mode", async () => {
    const { summarizeJob, generateFinalPdf } = await import(
      "@server/pipeline/index"
    );
    const { simulateGeneratePdf, simulateSummarizeJob } = await import(
      "@server/services/demo-simulator"
    );
    vi.mocked(summarizeJob).mockClear();
    vi.mocked(generateFinalPdf).mockClear();
    vi.mocked(simulateSummarizeJob).mockResolvedValue({ success: true });
    vi.mocked(simulateGeneratePdf).mockResolvedValue({ success: true });
    process.env.DEMO_MODE = "true";

    const tailored = await toolData<Job & { simulated: boolean }>(
      apiToken,
      "tailor_job",
      { job_id: job.id, force: true, fields: ["summary"] },
    );
    expect(tailored.simulated).toBe(true);
    expect(simulateSummarizeJob).toHaveBeenCalledWith(job.id, {
      force: true,
      fields: ["summary"],
    });

    const pdf = await toolData<Job & { simulated: boolean }>(
      apiToken,
      "generate_job_pdf",
      { job_id: job.id },
    );
    expect(pdf.simulated).toBe(true);
    expect(simulateGeneratePdf).toHaveBeenCalledWith(job.id);

    expect(summarizeJob).not.toHaveBeenCalled();
    expect(generateFinalPdf).not.toHaveBeenCalled();
  });

  it("keeps tailoring isolated between tenants", async () => {
    const usersRepo = await import("@server/repositories/users");
    await usersRepo.createPrivateWorkspaceUser({
      username: "tailoring-other",
      password: "other-secret",
    });

    const otherJwt = await login("tailoring-other", "other-secret");
    const otherToken = await createToken(otherJwt, "other tailoring agent");

    expect(
      await toolErrorCode(otherToken, "tailor_job", { job_id: job.id }),
    ).toBe("not_found");
    expect(
      await toolErrorCode(otherToken, "generate_job_pdf", { job_id: job.id }),
    ).toBe("not_found");

    const ownResult = await toolData<Job>(apiToken, "tailor_job", {
      job_id: job.id,
    });
    expect(ownResult.id).toBe(job.id);
  });
});
