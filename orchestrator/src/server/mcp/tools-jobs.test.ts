import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startServer, stopServer } from "../api/routes/test-utils";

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
  source: string;
  status: string;
  outcome: string | null;
  closedAt: number | null;
  readyAt: string | null;
  appliedAt: string | null;
};

type JobNote = {
  id: string;
  jobId: string;
  title: string;
  content: string;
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

describe.sequential("MCP jobs + notes tools", () => {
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
    apiToken = await createToken(adminToken, "jobs agent");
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

  it("jobs_list returns the workspace jobs with pagination and stats", async () => {
    await importManualJob(adminToken, "Frontend Engineer");

    const firstPage = await toolData<{
      jobs: Job[];
      total: number;
      hasMore: boolean;
      byStatus: Record<string, number>;
    }>(apiToken, "jobs_list", { limit: 1 });

    expect(firstPage.total).toBe(2);
    expect(firstPage.jobs).toHaveLength(1);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.byStatus.discovered).toBe(2);

    const secondPage = await toolData<{ jobs: Job[]; hasMore: boolean }>(
      apiToken,
      "jobs_list",
      { limit: 1, offset: 1 },
    );
    expect(secondPage.jobs).toHaveLength(1);
    expect(secondPage.jobs[0].id).not.toBe(firstPage.jobs[0].id);
    expect(secondPage.hasMore).toBe(false);

    const readyOnly = await toolData<{ jobs: Job[]; total: number }>(
      apiToken,
      "jobs_list",
      { status: "ready" },
    );
    expect(readyOnly.total).toBe(0);
  });

  it("jobs_get returns one job with pdf freshness", async () => {
    const result = await toolData<Job & { pdfFreshness: string }>(
      apiToken,
      "jobs_get",
      { job_id: job.id },
    );

    expect(result.id).toBe(job.id);
    expect(result.title).toBe("Backend Engineer");
    expect(result.pdfFreshness).toBe("missing");
  });

  it("jobs_update_status changes the job status", async () => {
    const result = await toolData<Job>(apiToken, "jobs_update_status", {
      job_id: job.id,
      status: "ready",
    });

    expect(result.status).toBe("ready");
    expect(result.readyAt).toBeTruthy();
  });

  it("jobs_set_outcome sets and clears the outcome and closed date", async () => {
    const closed = await toolData<Job>(apiToken, "jobs_set_outcome", {
      job_id: job.id,
      outcome: "rejected",
    });
    expect(closed.outcome).toBe("rejected");
    expect(typeof closed.closedAt).toBe("number");

    const reopened = await toolData<Job>(apiToken, "jobs_set_outcome", {
      job_id: job.id,
      outcome: null,
    });
    expect(reopened.outcome).toBeNull();
    expect(reopened.closedAt).toBeNull();
  });

  it("jobs_record_stage records a stage transition", async () => {
    const event = await toolData<{
      applicationId: string;
      toStage: string;
      fromStage: string | null;
    }>(apiToken, "jobs_record_stage", {
      job_id: job.id,
      to_stage: "applied",
      metadata: { eventType: "status_update", actor: "user" },
    });

    expect(event.applicationId).toBe(job.id);
    expect(event.toStage).toBe("applied");
    expect(event.fromStage).toBeNull();

    const updated = await toolData<Job>(apiToken, "jobs_get", {
      job_id: job.id,
    });
    expect(updated.status).toBe("applied");
    expect(updated.appliedAt).toBeTruthy();
  });

  it("jobs_add_manual creates a manual job", async () => {
    const created = await toolData<Job>(apiToken, "jobs_add_manual", {
      title: "Staff Platform Engineer",
      employer: "Globex",
      jobUrl: "https://example.com/jobs/staff-platform-engineer",
      jobDescription: "Own the platform.",
      autoTailor: false,
    });

    expect(created.source).toBe("manual");
    expect(created.status).toBe("discovered");
    expect(created.title).toBe("Staff Platform Engineer");
  });

  it("jobs_add_manual rejects duplicate source jobs with a conflict", async () => {
    const jobInput = {
      source: "workday:acme",
      sourceJobId: "REQ-1",
      title: "Backend Engineer",
      employer: "Acme",
      jobUrl: "https://acme.example/jobs/one",
      jobDescription: "Build services.",
      autoTailor: false,
    };

    const created = await toolData<Job>(apiToken, "jobs_add_manual", jobInput);
    expect(created.source).toBe("workday:acme");

    expect(
      await toolErrorCode(apiToken, "jobs_add_manual", {
        ...jobInput,
        jobUrl: "https://acme.example/jobs/two",
      }),
    ).toBe("conflict");
  });

  it("jobs_add_manual follows the auto-tailor setting unless autoTailor overrides it", async () => {
    const { processJob } = await import("@server/pipeline/index");
    const { setSetting } = await import("@server/repositories/settings");
    vi.mocked(processJob).mockClear();
    await setSetting("autoTailorOnManualImport", "0");

    const skipped = await toolData<Job>(apiToken, "jobs_add_manual", {
      title: "Setting Drives Tailoring",
      employer: "Acme",
      jobUrl: "https://example.com/jobs/setting-drives-tailoring",
      jobDescription: "Great role.",
    });

    expect(skipped.status).toBe("discovered");
    expect(processJob).not.toHaveBeenCalled();

    const tailored = await toolData<Job>(apiToken, "jobs_add_manual", {
      title: "Explicit Tailoring",
      employer: "Acme",
      jobUrl: "https://example.com/jobs/explicit-tailoring",
      jobDescription: "Great role.",
      autoTailor: true,
    });

    expect(tailored.status).toBe("processing");
    expect(processJob).toHaveBeenCalledWith(tailored.id, {
      analyticsOrigin: "manual_job_create",
    });
  });

  it("jobs_list_notes lists the notes attached to a job", async () => {
    await toolData<JobNote>(apiToken, "jobs_add_note", {
      job_id: job.id,
      title: "Recruiter call",
      content: "Call scheduled for Monday.",
    });

    const notes = await toolData<JobNote[]>(apiToken, "jobs_list_notes", {
      job_id: job.id,
    });

    expect(notes).toHaveLength(1);
    expect(notes[0].title).toBe("Recruiter call");
    expect(notes[0].jobId).toBe(job.id);
  });

  it("jobs_add_note creates a note", async () => {
    const note = await toolData<JobNote>(apiToken, "jobs_add_note", {
      job_id: job.id,
      title: "Follow up",
      content: "Send a follow-up email next week.",
    });

    expect(note.id).toBeTruthy();
    expect(note.jobId).toBe(job.id);
    expect(note.title).toBe("Follow up");
    expect(note.content).toBe("Send a follow-up email next week.");
  });

  it("jobs_update_note updates an existing note", async () => {
    const note = await toolData<JobNote>(apiToken, "jobs_add_note", {
      job_id: job.id,
      title: "Draft",
      content: "Draft content.",
    });

    const updated = await toolData<JobNote>(apiToken, "jobs_update_note", {
      job_id: job.id,
      note_id: note.id,
      title: "Final",
      content: "Final content.",
    });

    expect(updated.id).toBe(note.id);
    expect(updated.title).toBe("Final");
    expect(updated.content).toBe("Final content.");
  });

  it("keeps jobs and notes isolated between tenants", async () => {
    const usersRepo = await import("@server/repositories/users");
    const otherUser = await usersRepo.createPrivateWorkspaceUser({
      username: "other",
      password: "other-secret",
    });
    expect(otherUser.workspaceId).not.toBe(undefined);

    const otherJwt = await login("other", "other-secret");
    const otherToken = await createToken(otherJwt, "other agent");
    const otherJob = await importManualJob(
      otherJwt,
      "Other Tenant Role",
      "other-tenant-role",
    );

    const ownJobs = await toolData<{ jobs: Job[]; total: number }>(
      apiToken,
      "jobs_list",
    );
    expect(ownJobs.total).toBe(1);
    expect(ownJobs.jobs.map((item) => item.id)).toEqual([job.id]);

    const otherJobs = await toolData<{ jobs: Job[]; total: number }>(
      otherToken,
      "jobs_list",
    );
    expect(otherJobs.total).toBe(1);
    expect(otherJobs.jobs.map((item) => item.id)).toEqual([otherJob.id]);

    expect(
      await toolErrorCode(apiToken, "jobs_get", { job_id: otherJob.id }),
    ).toBe("not_found");
    expect(
      await toolErrorCode(apiToken, "jobs_update_status", {
        job_id: otherJob.id,
        status: "skipped",
      }),
    ).toBe("not_found");
    expect(
      await toolErrorCode(apiToken, "jobs_list_notes", {
        job_id: otherJob.id,
      }),
    ).toBe("not_found");
    expect(
      await toolErrorCode(apiToken, "jobs_add_note", {
        job_id: otherJob.id,
        title: "Cross tenant",
        content: "Should not be created.",
      }),
    ).toBe("not_found");

    const otherNotes = await toolData<JobNote[]>(
      otherToken,
      "jobs_list_notes",
      {
        job_id: otherJob.id,
      },
    );
    expect(otherNotes).toEqual([]);
  });
});
