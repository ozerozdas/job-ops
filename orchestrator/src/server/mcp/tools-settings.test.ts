import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@server/services/rxresume", () => ({
  clearRxResumeResumeCache: vi.fn(),
  listResumes: vi.fn(),
  getResume: vi.fn(),
  validateCredentials: vi.fn(),
  validateResumeSchema: vi.fn(async (data: unknown) => ({
    ok: true,
    data,
  })),
  extractProjectsFromResume: vi.fn(() => ({ mode: "v5", catalog: [] })),
  RxResumeAuthConfigError: class RxResumeAuthConfigError extends Error {},
  RxResumeRequestError: class RxResumeRequestError extends Error {
    status: number | null;
    constructor(message = "Reactive Resume request failed", status = null) {
      super(message);
      this.status = status;
    }
  },
}));

import { validateCredentials } from "@server/services/rxresume";
import { startServer, stopServer } from "../api/routes/test-utils";

const AUTH_ENV = {
  BASIC_AUTH_USER: "admin",
  BASIC_AUTH_PASSWORD: "secret",
  JWT_SECRET: "an-explicit-jwt-secret-with-at-least-32-chars",
  JOBOPS_TEST_AUTH_BYPASS: "0",
  LLM_API_KEY: "raw-secret-key",
};

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
};

type SettingsPayload = {
  searchTerms: { value: string[]; default: string[] };
  llmApiKeyHint: string | null;
  [key: string]: unknown;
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

describe.sequential("MCP settings and profile tools", () => {
  let server: Server;
  let baseUrl: string;
  let closeDb: () => void;
  let tempDir: string;
  let adminToken: string;
  let apiToken: string;
  let nextRpcId = 1;

  beforeEach(async () => {
    vi.mocked(validateCredentials).mockResolvedValue({ ok: true, mode: "v5" });
    ({ server, baseUrl, closeDb, tempDir } = await startServer({
      env: AUTH_ENV,
    }));

    adminToken = await login("admin", "secret");
    apiToken = await createToken(adminToken, "settings agent");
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

  async function createNonAdminToken(): Promise<string> {
    const createUserRes = await fetch(`${baseUrl}/api/workspaces/users`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        username: "settings-regular",
        password: "regular-secret",
      }),
    });
    expect(createUserRes.status).toBe(201);

    const regularJwt = await login("settings-regular", "regular-secret");
    return createToken(regularJwt, "regular settings agent");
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

  async function toolResult<T>(
    token: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ data: T; text: string }> {
    const body = await callTool(token, name, args);
    expect(body.error).toBeUndefined();
    const text = body.result?.content?.[0]?.text;
    expect(typeof text).toBe("string");
    return { data: JSON.parse(text as string) as T, text: text as string };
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

  it("get_settings returns effective settings without raw secrets", async () => {
    const { data, text } = await toolResult<SettingsPayload>(
      apiToken,
      "get_settings",
    );

    expect(data.searchTerms.value).toEqual(["alpha", "beta"]);
    expect(data.llmApiKeyHint).toBe("raw-");
    expect(data).not.toHaveProperty("llmApiKey");
    expect(text).not.toContain("raw-secret-key");
  });

  it("update_settings persists search settings for a non-admin token", async () => {
    const nonAdminToken = await createNonAdminToken();

    const updated = await toolResult<SettingsPayload>(
      nonAdminToken,
      "update_settings",
      {
        input: {
          searchTerms: ["backend engineer"],
          workplaceTypes: ["remote"],
        },
      },
    );

    expect(updated.data.searchTerms.value).toEqual(["backend engineer"]);

    const reread = await toolResult<SettingsPayload>(
      nonAdminToken,
      "get_settings",
    );
    expect(reread.data.searchTerms.value).toEqual(["backend engineer"]);
  });

  it("update_settings blocks admin-only keys for a non-admin token", async () => {
    const nonAdminToken = await createNonAdminToken();

    expect(
      await toolErrorCode(nonAdminToken, "update_settings", {
        input: {
          searchTerms: ["backend engineer"],
          llmApiKey: "attacker-controlled-value",
        },
      }),
    ).toBe("forbidden");

    const settings = await toolResult<SettingsPayload>(
      nonAdminToken,
      "get_settings",
    );
    expect(settings.text).not.toContain("attacker-controlled-value");
  });

  it("update_settings is blocked in demo mode", async () => {
    process.env.DEMO_MODE = "true";

    expect(
      await toolErrorCode(apiToken, "update_settings", {
        input: { searchTerms: ["demo-attempt"] },
      }),
    ).toBe("forbidden");

    const settings = await toolResult<SettingsPayload>(
      apiToken,
      "get_settings",
    );
    expect(settings.data.searchTerms.value).toEqual(["alpha", "beta"]);
  });

  it("update_settings validates Reactive Resume credentials before saving", async () => {
    vi.mocked(validateCredentials).mockResolvedValue({
      ok: false,
      mode: "v5",
      status: 401,
      message: "Reactive Resume v5 API key is invalid.",
    });

    expect(
      await toolErrorCode(apiToken, "update_settings", {
        input: { rxresumeApiKey: "invalid-key" },
      }),
    ).toBe("unauthorized");
    expect(validateCredentials).toHaveBeenCalled();

    const settings = await toolResult<SettingsPayload>(
      apiToken,
      "get_settings",
    );
    expect(settings.data.rxresumeApiKeyHint).toBeNull();
  });

  it("keeps settings isolated between tenants", async () => {
    const usersRepo = await import("@server/repositories/users");
    await usersRepo.createPrivateWorkspaceUser({
      username: "settings-other",
      password: "other-secret",
    });

    const otherJwt = await login("settings-other", "other-secret");
    const otherToken = await createToken(otherJwt, "other settings agent");

    await toolResult<SettingsPayload>(apiToken, "update_settings", {
      input: { searchTerms: ["tenant-a-only"] },
    });

    const otherSettings = await toolResult<SettingsPayload>(
      otherToken,
      "get_settings",
    );
    expect(otherSettings.data.searchTerms.value).toEqual(["alpha", "beta"]);

    const ownSettings = await toolResult<SettingsPayload>(
      apiToken,
      "get_settings",
    );
    expect(ownSettings.data.searchTerms.value).toEqual(["tenant-a-only"]);
  });

  it("get_profile returns the profile and clears the cache on forceRefresh", async () => {
    const profileService = await import("@server/services/profile");
    const { getProfile, clearProfileCache } = profileService;

    const cached = await toolResult<Record<string, unknown>>(
      apiToken,
      "get_profile",
    );
    expect(cached.data).toEqual({});
    expect(clearProfileCache).not.toHaveBeenCalled();

    const refreshed = await toolResult<Record<string, unknown>>(
      apiToken,
      "get_profile",
      { forceRefresh: true },
    );
    expect(refreshed.data).toEqual({});
    expect(clearProfileCache).toHaveBeenCalledOnce();
    expect(getProfile).toHaveBeenCalledWith(true);
  });
});
