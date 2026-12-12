import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServer, stopServer } from "./test-utils";

const AUTH_ENV = {
  BASIC_AUTH_USER: "admin",
  BASIC_AUTH_PASSWORD: "secret",
  JWT_SECRET: "an-explicit-jwt-secret-with-at-least-32-chars",
  JOBOPS_TEST_AUTH_BYPASS: "0",
};

async function login(baseUrl: string, username: string, password: string) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  expect(res.status).toBe(200);
  return body.data.token as string;
}

function authHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

describe.sequential("MCP token routes", () => {
  let server: Server;
  let baseUrl: string;
  let closeDb: () => void;
  let tempDir: string;

  beforeEach(async () => {
    ({ server, baseUrl, closeDb, tempDir } = await startServer({
      env: AUTH_ENV,
    }));
  });

  afterEach(async () => {
    await stopServer({ server, closeDb, tempDir });
  });

  async function createSecondUser(adminToken: string) {
    const res = await fetch(`${baseUrl}/api/workspaces/users`, {
      method: "POST",
      headers: authHeaders(adminToken),
      body: JSON.stringify({
        username: "adam",
        displayName: "Adam",
        password: "adam-secret",
      }),
    });
    expect(res.status).toBe(201);
    return login(baseUrl, "adam", "adam-secret");
  }

  it("requires authentication", async () => {
    const res = await fetch(`${baseUrl}/api/mcp/tokens`);
    expect(res.status).toBe(401);
  });

  it("creates, lists and revokes tokens without ever leaking the hash", async () => {
    const adminToken = await login(baseUrl, "admin", "secret");

    const createRes = await fetch(`${baseUrl}/api/mcp/tokens`, {
      method: "POST",
      headers: authHeaders(adminToken),
      body: JSON.stringify({ name: "Claude desktop" }),
    });
    const createBody = await createRes.json();
    expect(createRes.status).toBe(201);
    expect(createBody.ok).toBe(true);
    expect(createBody.meta.requestId).toBeTruthy();
    expect(createBody.data.token).toMatch(/^jobops_/);
    expect(createBody.data.prefix).toHaveLength(8);
    expect(createBody.data.name).toBe("Claude desktop");
    expect(createBody.data).not.toHaveProperty("tokenHash");

    const listRes = await fetch(`${baseUrl}/api/mcp/tokens`, {
      headers: authHeaders(adminToken),
    });
    const listBody = await listRes.json();
    expect(listRes.status).toBe(200);
    expect(listBody.data.tokens).toHaveLength(1);
    expect(listBody.data.tokens[0].id).toBe(createBody.data.id);
    expect(listBody.data.tokens[0].revokedAt).toBeNull();
    expect(listBody.data.tokens[0]).not.toHaveProperty("token");

    const deleteRes = await fetch(
      `${baseUrl}/api/mcp/tokens/${createBody.data.id}`,
      { method: "DELETE", headers: authHeaders(adminToken) },
    );
    const deleteBody = await deleteRes.json();
    expect(deleteRes.status).toBe(200);
    expect(deleteBody.data).toEqual({ revoked: true });

    const afterRes = await fetch(`${baseUrl}/api/mcp/tokens`, {
      headers: authHeaders(adminToken),
    });
    const afterBody = await afterRes.json();
    expect(afterBody.data.tokens[0].revokedAt).toBeTruthy();
  });

  it("validates the token name", async () => {
    const adminToken = await login(baseUrl, "admin", "secret");
    const res = await fetch(`${baseUrl}/api/mcp/tokens`, {
      method: "POST",
      headers: authHeaders(adminToken),
      body: JSON.stringify({ name: "   " }),
    });
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("INVALID_REQUEST");
  });

  it("hides and refuses tokens owned by another user", async () => {
    const adminToken = await login(baseUrl, "admin", "secret");
    const adamToken = await createSecondUser(adminToken);

    const createRes = await fetch(`${baseUrl}/api/mcp/tokens`, {
      method: "POST",
      headers: authHeaders(adminToken),
      body: JSON.stringify({ name: "Admin agent" }),
    });
    const createBody = await createRes.json();
    expect(createRes.status).toBe(201);

    const adamList = await fetch(`${baseUrl}/api/mcp/tokens`, {
      headers: authHeaders(adamToken),
    }).then((res) => res.json());
    expect(adamList.data.tokens).toHaveLength(0);

    const foreignDelete = await fetch(
      `${baseUrl}/api/mcp/tokens/${createBody.data.id}`,
      { method: "DELETE", headers: authHeaders(adamToken) },
    );
    expect(foreignDelete.status).toBe(404);
  });
});
