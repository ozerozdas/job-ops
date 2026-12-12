import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServer, stopServer } from "../api/routes/test-utils";

const AUTH_ENV = {
  BASIC_AUTH_USER: "admin",
  BASIC_AUTH_PASSWORD: "secret",
  JWT_SECRET: "an-explicit-jwt-secret-with-at-least-32-chars",
  JOBOPS_TEST_AUTH_BYPASS: "0",
};

const EXPECTED_TOOL_NAMES = [
  "jobs_list",
  "jobs_get",
  "jobs_update_status",
  "jobs_set_outcome",
  "jobs_record_stage",
  "jobs_add_manual",
  "jobs_list_notes",
  "jobs_add_note",
  "jobs_update_note",
  "pipeline_status",
  "pipeline_run",
  "pipeline_cancel",
  "tailor_job",
  "generate_job_pdf",
  "watchlist_list_sources",
  "watchlist_set_sources",
  "get_settings",
  "update_settings",
  "get_profile",
];

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
};

type RpcResponse = {
  jsonrpc: string;
  id: number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

type McpToken = {
  id: string;
  token: string;
  prefix: string;
  createdAt: string;
};

describe.sequential("Private MCP server", () => {
  let server: Server;
  let baseUrl: string;
  let closeDb: () => void;
  let tempDir: string;
  let adminToken: string;
  let apiToken: McpToken;

  beforeEach(async () => {
    ({ server, baseUrl, closeDb, tempDir } = await startServer({
      env: AUTH_ENV,
    }));

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "secret" }),
    });
    const loginBody = await loginRes.json();
    expect(loginRes.status).toBe(200);
    adminToken = loginBody.data.token as string;

    apiToken = await createToken("MCP test agent");
  });

  afterEach(async () => {
    await stopServer({ server, closeDb, tempDir });
  });

  async function createToken(name: string): Promise<McpToken> {
    const res = await fetch(`${baseUrl}/api/mcp/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name }),
    });
    const body = await res.json();
    expect(res.status).toBe(201);
    return body.data as McpToken;
  }

  function callMcp(
    token: string | null,
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Response> {
    return fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
  }

  async function initialize(token: string | null): Promise<Response> {
    return callMcp(token, 1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "jobops-test", version: "1.0.0" },
    });
  }

  it("rejects missing and invalid tokens with 401", async () => {
    const missing = await initialize(null);
    expect(missing.status).toBe(401);
    const missingBody = (await missing.json()) as RpcResponse;
    expect(missingBody.error?.message).toBe("Unauthorized.");

    const invalid = await initialize("jobops_not-a-real-token");
    expect(invalid.status).toBe(401);

    const jwtInsteadOfToken = await initialize(adminToken);
    expect(jwtInsteadOfToken.status).toBe(401);
  });

  it("initializes and lists the full tool catalog", async () => {
    const initRes = await initialize(apiToken.token);
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as RpcResponse;
    expect(initBody.result?.serverInfo).toEqual({
      name: "jobops-mcp",
      version: "0.1.0",
    });
    expect(initBody.result?.capabilities).toMatchObject({ tools: {} });

    const listRes = await callMcp(apiToken.token, 2, "tools/list");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as RpcResponse;
    const tools = listBody.result?.tools as
      | Array<{ name: string; inputSchema?: { type?: string } }>
      | undefined;
    expect(tools?.map((tool) => tool.name)).toEqual(EXPECTED_TOOL_NAMES);
    expect(tools?.every((tool) => tool.inputSchema?.type === "object")).toBe(
      true,
    );

    const listed = await fetch(`${baseUrl}/api/mcp/tokens`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    }).then((res) => res.json());
    expect(listed.data.tokens[0].lastUsedAt).toBeTruthy();
  });

  it("serves the public manifest and rejects non-POST requests", async () => {
    const manifestRes = await fetch(`${baseUrl}/.well-known/jobops-mcp.json`);
    expect(manifestRes.status).toBe(200);
    const manifest = await manifestRes.json();
    expect(manifest.mcp_endpoint).toBe(`${baseUrl}/mcp`);
    expect(manifest.tools).toEqual(EXPECTED_TOOL_NAMES);
    expect(manifest.auth).toEqual({ required: true, type: "bearer" });

    const getRes = await fetch(`${baseUrl}/mcp`);
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");
  });

  it("stops accepting revoked tokens", async () => {
    const second = await createToken("Revocable agent");

    const before = await initialize(second.token);
    expect(before.status).toBe(200);

    const revokeRes = await fetch(`${baseUrl}/api/mcp/tokens/${second.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(revokeRes.status).toBe(200);

    const after = await initialize(second.token);
    expect(after.status).toBe(401);
  });
});
