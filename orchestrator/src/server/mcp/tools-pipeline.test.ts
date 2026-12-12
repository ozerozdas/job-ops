import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startServer, stopServer } from "../api/routes/test-utils";

vi.mock("@server/services/demo-simulator", () => ({
  simulatePipelineRun: vi.fn(),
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

describe.sequential("MCP pipeline tools", () => {
  let server: Server;
  let baseUrl: string;
  let closeDb: () => void;
  let tempDir: string;
  let adminToken: string;
  let apiToken: string;
  let nextRpcId = 1;

  beforeEach(async () => {
    ({ server, baseUrl, closeDb, tempDir } = await startServer({
      env: AUTH_ENV,
    }));

    adminToken = await login("admin", "secret");
    apiToken = await createToken(adminToken, "pipeline agent");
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

  async function seedPipelineRun(): Promise<{
    id: string;
    workspaceId: string;
  }> {
    const usersRepo = await import("@server/repositories/users");
    const pipelineRepo = await import("@server/repositories/pipeline");
    const { runWithRequestContext } = await import("@infra/request-context");

    const adminUser = (await usersRepo.listUsers()).find(
      (user) => user.username === "admin",
    );
    if (!adminUser) throw new Error("admin user missing");

    const run = await runWithRequestContext(
      { tenantId: adminUser.workspaceId, userId: adminUser.id },
      () => pipelineRepo.createPipelineRun(),
    );
    return { id: run.id, workspaceId: adminUser.workspaceId };
  }

  it("pipeline_status returns the latest run and progress", async () => {
    const seeded = await seedPipelineRun();

    const status = await toolData<{
      isRunning: boolean;
      lastRun: { id: string; status: string } | null;
      nextScheduledRun: null;
      progress: { step: string };
    }>(apiToken, "pipeline_status");

    expect(status.isRunning).toBe(false);
    expect(status.lastRun?.id).toBe(seeded.id);
    expect(status.nextScheduledRun).toBeNull();
    expect(status.progress.step).toBe("idle");
  });

  it("pipeline_run validates input and starts the pipeline", async () => {
    const { getPipelineStatus, runPipeline } = await import(
      "@server/pipeline/index"
    );
    vi.mocked(getPipelineStatus).mockReturnValue({ isRunning: false });

    const result = await toolData<{ message: string }>(
      apiToken,
      "pipeline_run",
      {
        topN: 5,
        minSuitabilityScore: 65,
        runBudget: 150,
        searchTerms: ["backend engineer"],
        scoringInstructions: "Prefer backend API roles above GBP 60k.",
        country: "united kingdom",
        cityLocations: ["London"],
        workplaceTypes: ["remote", "hybrid"],
        searchScope: "selected_plus_remote_worldwide",
        matchStrictness: "flexible",
        sources: ["gradcracker"],
      },
    );

    expect(result.message).toBe("Search started");
    expect(runPipeline).toHaveBeenCalledWith(
      expect.objectContaining({
        topN: 5,
        minSuitabilityScore: 65,
        sources: ["gradcracker"],
        scoringInstructions: "Prefer backend API roles above GBP 60k.",
        runBudget: 300,
        locationIntent: expect.objectContaining({
          selectedCountry: "united kingdom",
          cityLocations: ["London"],
          workplaceTypes: ["remote", "hybrid"],
          searchScope: "selected_plus_remote_worldwide",
          matchStrictness: "flexible",
        }),
      }),
      expect.objectContaining({ hostedUsageReservationId: null }),
    );
  });

  it("pipeline_run simulates in demo mode instead of starting a real run", async () => {
    const { runPipeline } = await import("@server/pipeline/index");
    const { simulatePipelineRun } = await import(
      "@server/services/demo-simulator"
    );
    vi.mocked(runPipeline).mockClear();
    vi.mocked(simulatePipelineRun).mockResolvedValue({
      message: "Pipeline simulated in demo mode",
      runId: "demo-run",
      jobsDiscovered: 1,
    });
    process.env.DEMO_MODE = "true";

    const result = await toolData<{
      message: string;
      runId: string;
      jobsDiscovered: number;
      simulated: boolean;
    }>(apiToken, "pipeline_run", {
      topN: 3,
      minSuitabilityScore: 60,
      sources: ["gradcracker"],
    });

    expect(result.message).toBe("Pipeline simulated in demo mode");
    expect(result.runId).toBe("demo-run");
    expect(result.simulated).toBe(true);
    expect(simulatePipelineRun).toHaveBeenCalledWith(
      expect.objectContaining({
        topN: 3,
        minSuitabilityScore: 60,
        sources: ["gradcracker"],
      }),
    );
    expect(runPipeline).not.toHaveBeenCalled();
  });

  it("pipeline_run returns conflict when a run is already active", async () => {
    const { getPipelineStatus, runPipeline } = await import(
      "@server/pipeline/index"
    );
    vi.mocked(getPipelineStatus).mockReturnValue({ isRunning: true });
    vi.mocked(runPipeline).mockClear();

    expect(await toolErrorCode(apiToken, "pipeline_run")).toBe("conflict");
    expect(runPipeline).not.toHaveBeenCalled();
  });

  it("pipeline_run rejects sources incompatible with the location setup", async () => {
    const code = await toolErrorCode(apiToken, "pipeline_run", {
      sources: ["glassdoor"],
    });
    expect(code).toBe("invalid_request");
  });

  it("pipeline_cancel requests cancellation and closes the tenant browser", async () => {
    const { requestPipelineCancel } = await import("@server/pipeline/index");
    const { closeHiringCafeBrowser } = await import(
      "@server/services/hiring-cafe-browser"
    );
    const usersRepo = await import("@server/repositories/users");

    const adminUser = (await usersRepo.listUsers()).find(
      (user) => user.username === "admin",
    );
    if (!adminUser) throw new Error("admin user missing");

    vi.mocked(requestPipelineCancel).mockReturnValue({
      accepted: true,
      pipelineRunId: "run-123",
      alreadyRequested: false,
    });

    const result = await toolData<{
      message: string;
      pipelineRunId: string;
      alreadyRequested: boolean;
    }>(apiToken, "pipeline_cancel");

    expect(result.message).toBe("Pipeline cancellation requested");
    expect(result.pipelineRunId).toBe("run-123");
    expect(result.alreadyRequested).toBe(false);
    expect(closeHiringCafeBrowser).toHaveBeenCalledWith(adminUser.workspaceId);
  });

  it("pipeline_cancel returns conflict when nothing is running", async () => {
    const { requestPipelineCancel } = await import("@server/pipeline/index");
    vi.mocked(requestPipelineCancel).mockReturnValue({
      accepted: false,
      pipelineRunId: null,
      alreadyRequested: false,
    });

    expect(await toolErrorCode(apiToken, "pipeline_cancel")).toBe("conflict");
  });

  it("keeps pipeline runs and cancel cleanup isolated between tenants", async () => {
    const usersRepo = await import("@server/repositories/users");
    const { requestPipelineCancel } = await import("@server/pipeline/index");
    const { closeHiringCafeBrowser } = await import(
      "@server/services/hiring-cafe-browser"
    );

    const seeded = await seedPipelineRun();

    const otherUser = await usersRepo.createPrivateWorkspaceUser({
      username: "pipeline-other",
      password: "other-secret",
    });
    const otherJwt = await login("pipeline-other", "other-secret");
    const otherToken = await createToken(otherJwt, "other pipeline agent");

    const ownStatus = await toolData<{ lastRun: { id: string } | null }>(
      apiToken,
      "pipeline_status",
    );
    expect(ownStatus.lastRun?.id).toBe(seeded.id);

    const otherStatus = await toolData<{ lastRun: null }>(
      otherToken,
      "pipeline_status",
    );
    expect(otherStatus.lastRun).toBeNull();

    vi.mocked(requestPipelineCancel).mockReturnValue({
      accepted: true,
      pipelineRunId: "run-tenant",
      alreadyRequested: false,
    });
    await toolData(apiToken, "pipeline_cancel");
    await toolData(otherToken, "pipeline_cancel");

    const scopeKeys = vi
      .mocked(closeHiringCafeBrowser)
      .mock.calls.map(([scopeKey]) => scopeKey);
    expect(seeded.workspaceId).not.toBe(otherUser.workspaceId);
    expect(scopeKeys).toContain(seeded.workspaceId);
    expect(scopeKeys).toContain(otherUser.workspaceId);
  });
});
