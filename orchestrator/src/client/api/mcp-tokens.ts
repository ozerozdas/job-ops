import { fetchApi } from "./core";

export type McpApiToken = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  expiresAt: string | null;
};

/** The raw `token` value is only present in the create response. */
export type CreatedMcpApiToken = {
  id: string;
  name: string;
  token: string;
  prefix: string;
  createdAt: string;
  expiresAt: string | null;
};

export type CreateMcpTokenInput = {
  name: string;
};

export async function listMcpTokens(): Promise<{ tokens: McpApiToken[] }> {
  return fetchApi<{ tokens: McpApiToken[] }>("/mcp/tokens");
}

export async function createMcpToken(
  input: CreateMcpTokenInput,
): Promise<CreatedMcpApiToken> {
  return fetchApi<CreatedMcpApiToken>("/mcp/tokens", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function revokeMcpToken(id: string): Promise<{ revoked: true }> {
  return fetchApi<{ revoked: true }>(`/mcp/tokens/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}
