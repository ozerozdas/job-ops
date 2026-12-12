/**
 * Token management for the private MCP server.
 *
 * These routes are protected by the normal JWT auth guard and scoped to the
 * caller's tenant/user via the request context.
 */

import { badRequest, notFound, unauthorized } from "@infra/errors";
import { asyncRoute, fail, ok } from "@infra/http";
import { logger } from "@infra/logger";
import {
  createApiToken,
  listApiTokens,
  revokeApiToken,
} from "@server/mcp/tokens";
import type { PrivateDataScope } from "@server/tenancy/private-scope";
import { getPrivateDataScope } from "@server/tenancy/private-scope";
import { type Request, type Response, Router } from "express";
import { z } from "zod";

export const mcpTokensRouter = Router();

export const MAX_TOKEN_NAME_LENGTH = 80;

const createTokenSchema = z.object({
  name: z.string().trim().min(1).max(MAX_TOKEN_NAME_LENGTH),
});

const tokenParamsSchema = z.object({
  id: z.string().trim().min(1).max(255),
});

function requireTokenScope(): PrivateDataScope & { userId: string } {
  const scope = getPrivateDataScope();
  if (!scope.userId) {
    throw unauthorized("Authentication required");
  }
  return { ...scope, userId: scope.userId };
}

mcpTokensRouter.post(
  "/tokens",
  asyncRoute(async (req: Request, res: Response) => {
    const scope = requireTokenScope();
    const parsed = createTokenSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return fail(
        res,
        badRequest("Invalid token payload", parsed.error.flatten()),
      );
    }

    const created = await createApiToken({
      tenantId: scope.tenantId,
      userId: scope.userId,
      name: parsed.data.name,
    });

    logger.info("MCP API token created", {
      route: "POST /api/mcp/tokens",
      tokenId: created.record.id,
    });

    return ok(
      res,
      {
        id: created.record.id,
        name: created.record.name,
        token: created.token,
        prefix: created.record.prefix,
        createdAt: created.record.createdAt,
        expiresAt: created.record.expiresAt,
      },
      201,
    );
  }),
);

mcpTokensRouter.get(
  "/tokens",
  asyncRoute(async (_req: Request, res: Response) => {
    const scope = requireTokenScope();
    const tokens = await listApiTokens({
      tenantId: scope.tenantId,
      userId: scope.userId,
    });
    return ok(res, { tokens });
  }),
);

mcpTokensRouter.delete(
  "/tokens/:id",
  asyncRoute(async (req: Request, res: Response) => {
    const scope = requireTokenScope();
    const parsed = tokenParamsSchema.safeParse(req.params);
    if (!parsed.success) {
      return fail(res, badRequest("Invalid token id", parsed.error.flatten()));
    }

    const revoked = await revokeApiToken({
      id: parsed.data.id,
      tenantId: scope.tenantId,
      userId: scope.userId,
    });
    if (!revoked) {
      return fail(res, notFound("Token not found"));
    }

    logger.info("MCP API token revoked", {
      route: "DELETE /api/mcp/tokens/:id",
      tokenId: revoked.id,
    });

    return ok(res, { revoked: true });
  }),
);
