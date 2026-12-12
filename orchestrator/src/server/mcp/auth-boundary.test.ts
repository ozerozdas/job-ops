/**
 * HTTP-level auth boundary tests for the private MCP endpoint.
 *
 * These exercise the real Express app (auth guard, route mounting, token
 * resolution and logging) rather than calling resolveTokenAuth directly, so a
 * routing or middleware regression cannot slip past them.
 */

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

type McpToken = {
  id: string;
  token: string;
  prefix: string;
  createdAt: string;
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

type Job = {
  id: string;
  title: string;
};

let nextRpcId = 1;

describe.sequential("Private MCP auth boundary", () => {
  let server: Server;
  let baseUrl: string;
  let closeDb: () => void;
  let tempDir: string;
  let adminJwt: string;
  let apiToken: McpToken;

  beforeEach(async () => {
    ({ server, baseUrl, closeDb, tempDir } = await startServer({
      env: AUTH_ENV,
    }));

    adminJwt = await login("admin", "secret");
    apiToken = await createToken(adminJwt, "boundary agent");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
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

  async function createToken(jwt: string, name: string): Promise<McpToken> {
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
    return body.data as McpToken;
  }

  function postRpc(
    path: string,
    token: string | null,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextRpcId++,
        method,
        params,
      }),
    });
  }

  function initialize(token: string | null, path = "/mcp"): Promise<Response> {
    return postRpc(path, token, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "jobops-test", version: "1.0.0" },
    });
  }

  async function callTool(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<RpcResponse> {
    const res = await postRpc("/mcp", token, "tools/call", {
      name,
      arguments: args,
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

  async function importManualJob(
    jwt: string,
    title: string,
    pathSuffix: string,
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

  it("never leaks a raw token into logs or response bodies", async () => {
    const capture = await captureLoggerOutput();
    const unknownToken = "jobops_this-token-does-not-exist-0123456789";

    const unknownRes = await initialize(unknownToken);
    expect(unknownRes.status).toBe(401);
    const unknownBody = await unknownRes.text();
    expect(unknownBody).not.toContain(unknownToken);

    // A replayed token whose tenant does not match must also stay out of
    // logs and error bodies.
    const { createApiToken } = await import("@server/mcp/tokens");
    const usersRepo = await import("@server/repositories/users");
    const admin = await usersRepo.getUserForLogin("admin");
    expect(admin).toBeTruthy();
    const otherWorkspace = await usersRepo.createPrivateWorkspaceUser({
      username: "other-tenant",
      password: "other-tenant-secret",
    });
    const mismatched = await createApiToken({
      tenantId: otherWorkspace.workspaceId,
      userId: admin?.id as string,
      name: "mismatched workspace",
    });

    const mismatchedRes = await initialize(mismatched.token);
    expect(mismatchedRes.status).toBe(401);
    expect(await mismatchedRes.text()).not.toContain(mismatched.token);

    // A successful authenticated call touches lastUsedAt and the tool path,
    // so include it before asserting over the captured logs.
    const okBody = await callTool(apiToken.token, "jobs_list");
    expect(okBody.error).toBeUndefined();

    const logged = capture.text();
    // Proves the capture is live rather than empty.
    expect(logged).toContain("HTTP request completed");
    expect(logged).not.toContain(unknownToken);
    expect(logged).not.toContain(mismatched.token);
    expect(logged).not.toContain(apiToken.token);
  });

  it("rejects tokens whose user has been disabled", async () => {
    const usersRepo = await import("@server/repositories/users");
    const user = await usersRepo.createPrivateWorkspaceUser({
      username: "disabled-agent",
      password: "disabled-secret",
    });

    const jwt = await login("disabled-agent", "disabled-secret");
    const token = await createToken(jwt, "disabled agent");

    expect((await initialize(token.token)).status).toBe(200);

    await usersRepo.setUserDisabled(user.id, true);

    expect((await initialize(token.token)).status).toBe(401);
  });

  it("rejects a token whose user moved to another workspace", async () => {
    const { createApiToken } = await import("@server/mcp/tokens");
    const usersRepo = await import("@server/repositories/users");
    const movedUser = await usersRepo.createPrivateWorkspaceUser({
      username: "moved-agent",
      password: "moved-secret",
    });
    const destination = await usersRepo.createPrivateWorkspaceUser({
      username: "moved-destination",
      password: "moved-destination-secret",
    });

    // Simulate a token minted in the old workspace after the user moved. The
    // token row still says the old tenant, which auth.ts must reject.
    const staleToken = await createApiToken({
      tenantId: destination.workspaceId,
      userId: movedUser.id,
      name: "stale workspace token",
    });

    expect((await initialize(staleToken.token)).status).toBe(401);
  });

  it("rejects an expired token over HTTP", async () => {
    const { createApiToken } = await import("@server/mcp/tokens");
    const usersRepo = await import("@server/repositories/users");
    const admin = await usersRepo.getUserForLogin("admin");
    expect(admin).toBeTruthy();

    const expired = await createApiToken({
      tenantId: admin?.tenantId as string,
      userId: admin?.id as string,
      name: "expired agent",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    expect((await initialize(expired.token)).status).toBe(401);
  });

  it("does not reach tools through non-canonical MCP paths", async () => {
    for (const path of ["/mcp/", "/mcp/anything"]) {
      const res = await postRpc(path, apiToken.token, "tools/call", {
        name: "jobs_list",
        arguments: {},
      });
      expect([401, 404]).toContain(res.status);
      const text = await res.text();
      expect(text).not.toContain('"result"');
    }
  });

  it("keeps jobs isolated between two workspaces end to end", async () => {
    const usersRepo = await import("@server/repositories/users");
    await usersRepo.createPrivateWorkspaceUser({
      username: "tenant-b",
      password: "tenant-b-secret",
    });
    const tenantBJwt = await login("tenant-b", "tenant-b-secret");
    const tenantBToken = await createToken(tenantBJwt, "tenant b agent");

    const jobA = await importManualJob(adminJwt, "Tenant A Job", "tenant-a");
    const jobB = await importManualJob(tenantBJwt, "Tenant B Job", "tenant-b");

    const listA = await toolData<{ jobs: Job[]; total: number }>(
      apiToken.token,
      "jobs_list",
    );
    expect(listA.total).toBe(1);
    expect(listA.jobs.map((job) => job.id)).toEqual([jobA.id]);

    const listB = await toolData<{ jobs: Job[]; total: number }>(
      tenantBToken.token,
      "jobs_list",
    );
    expect(listB.total).toBe(1);
    expect(listB.jobs.map((job) => job.id)).toEqual([jobB.id]);

    const crossTenantGet = await callTool(apiToken.token, "jobs_get", {
      job_id: jobB.id,
    });
    expect(crossTenantGet.result).toBeUndefined();
    expect(crossTenantGet.error?.data?.error_code).toBe("not_found");
  });

  it("rate limits by IP before token lookup", async () => {
    const { MCP_RATE_LIMIT_MAX_REQUESTS, __resetMcpRateLimitsForTests } =
      await import("@server/mcp/handlers");
    __resetMcpRateLimitsForTests();

    // Unauthenticated requests still consume the bucket, proving the limit is
    // applied before token lookup.
    for (let i = 0; i < MCP_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      const res = await initialize(null);
      expect(res.status).toBe(401);
    }

    const limited = await initialize(null);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBeTruthy();
    const body = (await limited.json()) as RpcResponse;
    expect(body.error?.code).toBe(-32029);
    expect(body.error?.message).toBe("Too many requests. Try again shortly.");
  });

  async function captureLoggerOutput(): Promise<{ text: () => string }> {
    const { logger } = await import("@infra/logger");
    const entries: unknown[] = [];
    for (const level of ["debug", "info", "warn", "error"] as const) {
      vi.spyOn(logger, level).mockImplementation((message, meta) => {
        entries.push([level, message, meta]);
      });
    }

    // The shared logger writes JSON lines through console. Capture that as
    // well, so the assertion also holds if the app resolved a different module
    // instance than this test imported.
    for (const level of ["log", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        entries.push([level, ...args]);
      });
    }

    return {
      text: () => JSON.stringify(entries),
    };
  }
});
