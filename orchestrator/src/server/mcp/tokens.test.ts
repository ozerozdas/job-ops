import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TENANT_A = "tenant-mcp-token-a";
const TENANT_B = "tenant-mcp-token-b";
const USER_A = "user-mcp-token-a";
const USER_B = "user-mcp-token-b";

describe.sequential("MCP API tokens repository", () => {
  const originalEnv = { ...process.env };
  let tempDir = "";
  let closeDb: (() => void) | null = null;

  beforeEach(async () => {
    vi.resetModules();
    tempDir = await mkdtemp(join(tmpdir(), "job-ops-mcp-tokens-test-"));
    process.env = {
      ...originalEnv,
      DATA_DIR: tempDir,
      NODE_ENV: "test",
    };

    await import("../db/migrate");
    const dbModule = await import("../db");
    closeDb = dbModule.closeDb;

    const now = new Date().toISOString();
    await dbModule.db.insert(dbModule.schema.tenants).values([
      {
        id: TENANT_A,
        name: "Tenant A",
        slug: "tenant-a",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: TENANT_B,
        name: "Tenant B",
        slug: "tenant-b",
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await dbModule.db.insert(dbModule.schema.users).values([
      { id: USER_A, username: "mcp-user-a", createdAt: now, updatedAt: now },
      { id: USER_B, username: "mcp-user-b", createdAt: now, updatedAt: now },
    ]);
    await dbModule.db.insert(dbModule.schema.tenantMemberships).values([
      {
        id: "membership-a",
        userId: USER_A,
        tenantId: TENANT_A,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "membership-b",
        userId: USER_B,
        tenantId: TENANT_B,
        createdAt: now,
        updatedAt: now,
      },
    ]);
  });

  afterEach(async () => {
    closeDb?.();
    closeDb = null;
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
    process.env = { ...originalEnv };
  });

  it("stores only the hash and resolves the raw token back to it", async () => {
    const repo = await import("./tokens");
    const { db, schema } = await import("../db");

    const created = await repo.createApiToken({
      tenantId: TENANT_A,
      userId: USER_A,
      name: "Claude desktop",
    });

    expect(created.token.startsWith(repo.MCP_TOKEN_PREFIX)).toBe(true);
    expect(created.record.prefix).toBe(
      created.token.slice(
        repo.MCP_TOKEN_PREFIX.length,
        repo.MCP_TOKEN_PREFIX.length + repo.MCP_TOKEN_PREFIX_DISPLAY_LENGTH,
      ),
    );

    const [row] = await db.select().from(schema.mcpApiTokens);
    expect(row?.tokenHash).toBe(repo.hashApiToken(created.token));
    expect(row?.tokenHash).not.toContain(created.token);

    const found = await repo.findTokenByHash(repo.hashApiToken(created.token));
    expect(found?.id).toBe(created.record.id);

    expect(
      await repo.findTokenByHash(repo.hashApiToken("jobops_not-a-real-token")),
    ).toBeNull();

    const listed = await repo.listApiTokens({
      tenantId: TENANT_A,
      userId: USER_A,
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty("token");
    expect(listed[0]).not.toHaveProperty("tokenHash");
  });

  it("revokes tokens so they no longer authenticate", async () => {
    const repo = await import("./tokens");

    const created = await repo.createApiToken({
      tenantId: TENANT_A,
      userId: USER_A,
      name: "Cursor",
    });
    const hash = repo.hashApiToken(created.token);

    expect(await repo.findTokenByHash(hash)).not.toBeNull();

    const revoked = await repo.revokeApiToken({
      id: created.record.id,
      tenantId: TENANT_A,
      userId: USER_A,
    });
    expect(revoked?.revokedAt).toBeTruthy();
    expect(await repo.findTokenByHash(hash)).toBeNull();

    const listed = await repo.listApiTokens({
      tenantId: TENANT_A,
      userId: USER_A,
    });
    expect(listed[0]?.revokedAt).toBeTruthy();
  });

  it("rejects expired tokens", async () => {
    const repo = await import("./tokens");

    const expired = await repo.createApiToken({
      tenantId: TENANT_A,
      userId: USER_A,
      name: "Expired",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const active = await repo.createApiToken({
      tenantId: TENANT_A,
      userId: USER_A,
      name: "Active",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    expect(
      await repo.findTokenByHash(repo.hashApiToken(expired.token)),
    ).toBeNull();
    expect(
      await repo.findTokenByHash(repo.hashApiToken(active.token)),
    ).not.toBeNull();
  });

  it("scopes listings and revocation to the owning tenant and user", async () => {
    const repo = await import("./tokens");

    const tenantAToken = await repo.createApiToken({
      tenantId: TENANT_A,
      userId: USER_A,
      name: "A token",
    });
    await repo.createApiToken({
      tenantId: TENANT_B,
      userId: USER_B,
      name: "B token",
    });

    const listA = await repo.listApiTokens({
      tenantId: TENANT_A,
      userId: USER_A,
    });
    expect(listA.map((token) => token.id)).toEqual([tenantAToken.record.id]);

    const foreignRevoke = await repo.revokeApiToken({
      id: tenantAToken.record.id,
      tenantId: TENANT_B,
      userId: USER_B,
    });
    expect(foreignRevoke).toBeNull();
    expect(
      await repo.findTokenByHash(repo.hashApiToken(tenantAToken.token)),
    ).not.toBeNull();
  });
});
