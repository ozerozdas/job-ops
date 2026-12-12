/**
 * Private MCP server (Streamable HTTP) wiring.
 *
 * The endpoint performs its own opaque-token auth (see auth.ts) and then runs
 * every tool call inside the token owner's request context, so downstream
 * repositories and services resolve the right tenant/user.
 */

import { AppError } from "@infra/errors";
import { logger } from "@infra/logger";
import { getRequestId, runWithRequestContext } from "@infra/request-context";
import { resolveRequestOrigin } from "@infra/request-origin";
import { sanitizeUnknown } from "@infra/sanitize";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import type { Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { type McpAuthContext, resolveTokenAuth } from "./auth";
import { touchApiTokenLastUsed } from "./tokens";
import { MCP_TOOL_HANDLERS, MCP_TOOLS } from "./tools";

export const MCP_SERVER_NAME = "jobops-mcp";
export const MCP_SERVER_VERSION = "0.1.0";
export const MCP_ENDPOINT_PATH = "/mcp";
export const MCP_MANIFEST_PATH = "/.well-known/jobops-mcp.json";

const MCP_ERROR_CODE = -32000;
// JSON-RPC providers signal rate limiting with -32029 (same as ojcp.ts).
const MCP_RATE_LIMITED_CODE = -32029;
const MCP_RATE_LIMIT_WINDOW_MS = 60_000;
export const MCP_RATE_LIMIT_MAX_REQUESTS = 60;
const MCP_RATE_LIMIT_MAX_BUCKETS = 10_000;
const MCP_ROUTE = "POST /mcp";

type RateLimitBucket = {
  count: number;
  resetAt: number;
};

/**
 * Fixed-window per-IP request counters for the MCP endpoint.
 *
 * The map is process-global, but it only holds IP addresses and counters, not
 * tenant data, so it is safe to share across workspaces.
 */
const rateLimitBuckets = new Map<string, RateLimitBucket>();

function pruneRateLimitBuckets(now: number): void {
  for (const [ip, bucket] of rateLimitBuckets) {
    if (bucket.resetAt <= now) rateLimitBuckets.delete(ip);
  }
  // Everything left is fresh. Drop the counters rather than grow without
  // bound under a flood of unique IPs; the next window starts clean.
  if (rateLimitBuckets.size >= MCP_RATE_LIMIT_MAX_BUCKETS) {
    rateLimitBuckets.clear();
  }
}

/**
 * Records one request for `ip` and returns true when the caller is over the
 * limit for the current window.
 */
function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const bucket = rateLimitBuckets.get(ip);

  if (bucket && bucket.resetAt > now) {
    bucket.count += 1;
    return bucket.count > MCP_RATE_LIMIT_MAX_REQUESTS;
  }

  if (!bucket && rateLimitBuckets.size >= MCP_RATE_LIMIT_MAX_BUCKETS) {
    pruneRateLimitBuckets(now);
  }
  rateLimitBuckets.set(ip, {
    count: 1,
    resetAt: now + MCP_RATE_LIMIT_WINDOW_MS,
  });
  return false;
}

export function __resetMcpRateLimitsForTests(): void {
  rateLimitBuckets.clear();
}

function mcpError(
  errorCode: string,
  message: string,
  details?: unknown,
): McpError {
  return new McpError(MCP_ERROR_CODE, message, {
    error_code: errorCode,
    message,
    ...(details === undefined ? {} : { details: sanitizeUnknown(details) }),
  });
}

function isZodError(error: unknown): error is z.ZodError {
  return (
    error instanceof z.ZodError ||
    (error instanceof Error && error.name === "ZodError")
  );
}

function toToolError(error: unknown, toolName: string): McpError {
  if (error instanceof McpError) return error;
  if (error instanceof AppError) {
    return mcpError(error.code.toLowerCase(), error.message, error.details);
  }
  if (isZodError(error)) {
    return mcpError(
      "invalid_request",
      error.issues[0]?.message ?? "Invalid tool input.",
      error.flatten(),
    );
  }

  logger.error("MCP tool failed", {
    route: MCP_ROUTE,
    tool: toolName,
    requestId: getRequestId(),
    error: sanitizeUnknown(error),
  });
  return mcpError("provider_error", "JobOps could not complete the request.");
}

export function createMcpServer(auth: McpAuthContext): Server {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: MCP_TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const handler = MCP_TOOL_HANDLERS[toolName];
    if (!handler) {
      throw mcpError(
        "tool_not_implemented",
        `Tool "${toolName}" is not available yet.`,
      );
    }

    try {
      return await runWithRequestContext(
        {
          userId: auth.userId,
          tenantId: auth.tenantId,
          username: auth.username,
          isSystemAdmin: auth.isSystemAdmin,
        },
        () => handler(request.params.arguments, auth),
      );
    } catch (error) {
      throw toToolError(error, toolName);
    }
  });

  return server;
}

function sendJsonRpcError(
  res: Response,
  status: number,
  message: string,
  code: number = MCP_ERROR_CODE,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

export const privateMcpHandler: RequestHandler = async (req, res) => {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJsonRpcError(res, 405, "Method not allowed.");
    return;
  }

  if (isRateLimited(req.ip ?? "unknown")) {
    logger.warn("MCP request rate limited", {
      route: MCP_ROUTE,
      requestId: getRequestId(),
    });
    res.setHeader(
      "Retry-After",
      String(Math.ceil(MCP_RATE_LIMIT_WINDOW_MS / 1000)),
    );
    sendJsonRpcError(
      res,
      429,
      "Too many requests. Try again shortly.",
      MCP_RATE_LIMITED_CODE,
    );
    return;
  }

  let auth: McpAuthContext | null;
  try {
    auth = await resolveTokenAuth(req);
  } catch (error) {
    logger.error("MCP token auth failed", {
      route: MCP_ROUTE,
      requestId: getRequestId(),
      error: sanitizeUnknown(error),
    });
    sendJsonRpcError(res, 500, "Internal server error.");
    return;
  }

  if (!auth) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="jobops-mcp"');
    sendJsonRpcError(res, 401, "Unauthorized.");
    return;
  }

  const server = createMcpServer(auth);
  try {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);

    try {
      await touchApiTokenLastUsed(auth.tokenId);
    } catch (error) {
      logger.warn("MCP token lastUsedAt update failed", {
        route: MCP_ROUTE,
        requestId: getRequestId(),
        error: sanitizeUnknown(error),
      });
    }
  } catch (error) {
    logger.error("MCP request failed", {
      route: MCP_ROUTE,
      requestId: getRequestId(),
      error: sanitizeUnknown(error),
    });
    if (!res.headersSent) {
      sendJsonRpcError(res, 500, "Internal server error.");
    }
  } finally {
    await server.close();
  }
};

export function createMcpManifest(req: Request) {
  const origin = resolveRequestOrigin(req);
  return {
    mcp_endpoint: origin ? `${origin}${MCP_ENDPOINT_PATH}` : MCP_ENDPOINT_PATH,
    tools: MCP_TOOLS.map((tool) => tool.name),
    auth: { required: true, type: "bearer" },
  };
}

export const privateMcpManifestHandler: RequestHandler = (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.json(createMcpManifest(req));
};
