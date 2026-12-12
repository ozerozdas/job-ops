import * as usersRepo from "@server/repositories/users";
import type { Request } from "express";
import { findTokenByHash, hashApiToken } from "./tokens";

export const MCP_TOKEN_AUTH_PREFIX = "jobops_";

export type McpAuthContext = {
  userId: string;
  tenantId: string;
  username: string;
  isSystemAdmin: boolean;
  tokenId: string;
};

function readBearerToken(req: Request): string | null {
  const header = req.header("authorization")?.trim() ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) return null;
  const rawToken = header.slice("bearer ".length).trim();
  if (!rawToken.startsWith(MCP_TOKEN_AUTH_PREFIX)) return null;
  return rawToken;
}

/**
 * Resolves a personal MCP API token into a request auth context.
 *
 * Returns null for missing/malformed headers, unknown tokens, revoked or
 * expired tokens, and disabled users. Never logs or echoes the token.
 */
export async function resolveTokenAuth(
  req: Request,
): Promise<McpAuthContext | null> {
  const rawToken = readBearerToken(req);
  if (!rawToken) return null;

  const tokenRow = await findTokenByHash(hashApiToken(rawToken));
  if (!tokenRow) return null;

  const user = await usersRepo.getUserById(tokenRow.userId);
  if (!user || user.isDisabled) return null;
  // A token is bound to the workspace it was issued in; a user who moved
  // workspaces must mint a new token rather than inherit the old scope.
  if (user.workspaceId !== tokenRow.tenantId) return null;

  return {
    userId: user.id,
    tenantId: tokenRow.tenantId,
    username: user.username,
    isSystemAdmin: user.isSystemAdmin,
    tokenId: tokenRow.id,
  };
}
