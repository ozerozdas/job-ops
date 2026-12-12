import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

type WatchlistSelectedSource = {
  id: string;
  catalogSourceId: string | null;
  sourceType: string;
  label: string | null;
  careersUrl: string;
  sortOrder: number;
};

type WatchlistSources = {
  catalogSources: Array<{ id: string; sourceType: string }>;
  selectedSources: WatchlistSelectedSource[];
  availableSourceTypes: Array<{ sourceType: string }>;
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

const LINEAR_SELECTION = {
  catalogSourceId: "ashby:linear",
  sourceType: "ashby",
  careersUrl: "https://jobs.ashbyhq.com/linear",
};

describe.sequential("MCP watchlist tools", () => {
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
    apiToken = await createToken(adminToken, "watchlist agent");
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

  it("watchlist_list_sources returns the catalog and no selections initially", async () => {
    const sources = await toolData<WatchlistSources>(
      apiToken,
      "watchlist_list_sources",
    );

    expect(sources.catalogSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "ashby:linear",
          sourceType: "ashby",
        }),
      ]),
    );
    expect(sources.availableSourceTypes.length).toBeGreaterThan(0);
    expect(sources.selectedSources).toEqual([]);
  });

  it("watchlist_set_sources replaces the selection and lists it back", async () => {
    const saved = await toolData<WatchlistSources>(
      apiToken,
      "watchlist_set_sources",
      { selections: [LINEAR_SELECTION] },
    );

    expect(saved.selectedSources).toHaveLength(1);
    expect(saved.selectedSources[0]).toEqual(
      expect.objectContaining({
        catalogSourceId: "ashby:linear",
        sourceType: "ashby",
        careersUrl: "https://jobs.ashbyhq.com/linear",
        sortOrder: 0,
      }),
    );

    const listed = await toolData<WatchlistSources>(
      apiToken,
      "watchlist_list_sources",
    );
    expect(listed.selectedSources.map((source) => source.id)).toEqual(
      saved.selectedSources.map((source) => source.id),
    );

    const cleared = await toolData<WatchlistSources>(
      apiToken,
      "watchlist_set_sources",
      { selections: [] },
    );
    expect(cleared.selectedSources).toEqual([]);
  });

  it("watchlist_set_sources rejects a catalog source that does not exist", async () => {
    expect(
      await toolErrorCode(apiToken, "watchlist_set_sources", {
        selections: [
          {
            catalogSourceId: "ashby:missing",
            sourceType: "ashby",
            careersUrl: "https://jobs.ashbyhq.com/missing",
          },
        ],
      }),
    ).toBe("unprocessable_entity");

    const sources = await toolData<WatchlistSources>(
      apiToken,
      "watchlist_list_sources",
    );
    expect(sources.selectedSources).toEqual([]);
  });

  it("keeps watchlist selections isolated between tenants", async () => {
    const usersRepo = await import("@server/repositories/users");
    await usersRepo.createPrivateWorkspaceUser({
      username: "watchlist-other",
      password: "other-secret",
    });

    const otherJwt = await login("watchlist-other", "other-secret");
    const otherToken = await createToken(otherJwt, "other watchlist agent");

    await toolData<WatchlistSources>(apiToken, "watchlist_set_sources", {
      selections: [LINEAR_SELECTION],
    });

    const otherSources = await toolData<WatchlistSources>(
      otherToken,
      "watchlist_list_sources",
    );
    expect(otherSources.selectedSources).toEqual([]);

    await toolData<WatchlistSources>(otherToken, "watchlist_set_sources", {
      selections: [
        {
          catalogSourceId: "ashby:notion",
          sourceType: "ashby",
          careersUrl: "https://jobs.ashbyhq.com/notion",
        },
      ],
    });

    const ownSources = await toolData<WatchlistSources>(
      apiToken,
      "watchlist_list_sources",
    );
    expect(
      ownSources.selectedSources.map((source) => source.catalogSourceId),
    ).toEqual(["ashby:linear"]);
  });
});
