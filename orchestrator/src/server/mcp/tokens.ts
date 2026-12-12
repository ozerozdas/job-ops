/**
 * MCP API token storage.
 *
 * Tokens are opaque high-entropy secrets shown once on creation. Only a
 * SHA-256 hash is persisted, so lookups stay an indexed exact match while a
 * leaked database row cannot be replayed.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db, schema } from "../db/index";

const { mcpApiTokens } = schema;

export const MCP_TOKEN_PREFIX = "jobops_";
export const MCP_TOKEN_PREFIX_DISPLAY_LENGTH = 8;
const MAX_TOKEN_NAME_LENGTH = 80;

export type McpApiTokenRow = typeof mcpApiTokens.$inferSelect;

export type McpApiTokenPublic = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  expiresAt: string | null;
};

export type CreateApiTokenInput = {
  tenantId: string;
  userId: string;
  name: string;
  expiresAt?: string | null;
};

function toPublicToken(row: McpApiTokenRow): McpApiTokenPublic {
  return {
    id: row.id,
    name: row.name,
    prefix: row.tokenPrefix,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    expiresAt: row.expiresAt,
  };
}

export function hashApiToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function generateApiToken(): {
  rawToken: string;
  tokenHash: string;
  tokenPrefix: string;
} {
  const secret = randomBytes(32).toString("base64url");
  const rawToken = `${MCP_TOKEN_PREFIX}${secret}`;
  return {
    rawToken,
    tokenHash: hashApiToken(rawToken),
    tokenPrefix: secret.slice(0, MCP_TOKEN_PREFIX_DISPLAY_LENGTH),
  };
}

function isExpired(expiresAt: string | null, now: Date): boolean {
  if (!expiresAt) return false;
  const expiresAtMs = Date.parse(expiresAt);
  // Fail closed on unparseable values instead of treating them as never-expiring.
  if (!Number.isFinite(expiresAtMs)) return true;
  return expiresAtMs <= now.getTime();
}

/**
 * Returns the token row for an active (not revoked, not expired) token hash.
 */
export async function findTokenByHash(
  tokenHash: string,
  now: Date = new Date(),
): Promise<McpApiTokenRow | null> {
  const [row] = await db
    .select()
    .from(mcpApiTokens)
    .where(
      and(
        eq(mcpApiTokens.tokenHash, tokenHash),
        isNull(mcpApiTokens.revokedAt),
      ),
    )
    .limit(1);

  if (!row) return null;
  if (isExpired(row.expiresAt, now)) return null;
  return row;
}

export async function createApiToken(
  input: CreateApiTokenInput,
): Promise<{ token: string; record: McpApiTokenPublic }> {
  const name = input.name.trim();
  if (!name) {
    throw new Error("Token name is required");
  }
  if (name.length > MAX_TOKEN_NAME_LENGTH) {
    throw new Error(
      `Token name must be at most ${MAX_TOKEN_NAME_LENGTH} characters`,
    );
  }

  const { rawToken, tokenHash, tokenPrefix } = generateApiToken();
  const now = new Date().toISOString();
  const id = randomUUID();

  await db.insert(mcpApiTokens).values({
    id,
    tenantId: input.tenantId,
    userId: input.userId,
    name,
    tokenHash,
    tokenPrefix,
    expiresAt: input.expiresAt ?? null,
    createdAt: now,
    updatedAt: now,
  });

  return {
    token: rawToken,
    record: {
      id,
      name,
      prefix: tokenPrefix,
      createdAt: now,
      lastUsedAt: null,
      revokedAt: null,
      expiresAt: input.expiresAt ?? null,
    },
  };
}

export async function listApiTokens(input: {
  tenantId: string;
  userId?: string | null;
}): Promise<McpApiTokenPublic[]> {
  const filters = [eq(mcpApiTokens.tenantId, input.tenantId)];
  if (input.userId) {
    filters.push(eq(mcpApiTokens.userId, input.userId));
  }

  const rows = await db
    .select()
    .from(mcpApiTokens)
    .where(and(...filters))
    .orderBy(desc(mcpApiTokens.createdAt));

  return rows.map(toPublicToken);
}

/**
 * Revokes a token owned by the tenant/user. Returns null when the token does
 * not exist for that scope. Revoking an already-revoked token is a no-op.
 */
export async function revokeApiToken(input: {
  id: string;
  tenantId: string;
  userId?: string | null;
}): Promise<McpApiTokenPublic | null> {
  const filters = [
    eq(mcpApiTokens.id, input.id),
    eq(mcpApiTokens.tenantId, input.tenantId),
  ];
  if (input.userId) {
    filters.push(eq(mcpApiTokens.userId, input.userId));
  }

  const [existing] = await db
    .select()
    .from(mcpApiTokens)
    .where(and(...filters))
    .limit(1);

  if (!existing) return null;
  if (existing.revokedAt) return toPublicToken(existing);

  const now = new Date().toISOString();
  await db
    .update(mcpApiTokens)
    .set({ revokedAt: now, updatedAt: now })
    .where(eq(mcpApiTokens.id, existing.id));

  return toPublicToken({ ...existing, revokedAt: now, updatedAt: now });
}

export async function touchApiTokenLastUsed(id: string): Promise<void> {
  await db
    .update(mcpApiTokens)
    .set({ lastUsedAt: new Date().toISOString() })
    .where(eq(mcpApiTokens.id, id));
}
