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
const MCP_ROUTE = "POST /mcp";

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
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code: MCP_ERROR_CODE, message },
    id: null,
  });
}

export const privateMcpHandler: RequestHandler = async (req, res) => {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJsonRpcError(res, 405, "Method not allowed.");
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
