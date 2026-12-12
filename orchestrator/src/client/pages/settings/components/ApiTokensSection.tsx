// Imported from the module directly (not the barrel) so pages that mock
// "@client/api" with an explicit export list don't break this section.
import * as clientApi from "@client/api/mcp-tokens";

type CreatedMcpApiToken = clientApi.CreatedMcpApiToken;
type McpApiToken = clientApi.McpApiToken;

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type React from "react";
import { useState } from "react";
import { toast } from "sonner";
import { showErrorToast } from "@/client/lib/error-toast";
import { queryKeys } from "@/client/lib/queryKeys";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type ApiTokensApi = {
  createMcpToken: typeof clientApi.createMcpToken;
  listMcpTokens: typeof clientApi.listMcpTokens;
  revokeMcpToken: typeof clientApi.revokeMcpToken;
};

type ApiTokensSectionProps = {
  api?: ApiTokensApi;
};

const COPY_FEEDBACK_MS = 2000;

const defaultApiTokensApi: ApiTokensApi = {
  createMcpToken: clientApi.createMcpToken,
  listMcpTokens: clientApi.listMcpTokens,
  revokeMcpToken: clientApi.revokeMcpToken,
};

function formatTimestamp(value: string | null): string {
  if (!value) return "Never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function describeToken(token: McpApiToken): string {
  const parts = [
    `Created ${formatTimestamp(token.createdAt)}`,
    `Last used ${formatTimestamp(token.lastUsedAt)}`,
    `Expires ${formatTimestamp(token.expiresAt)}`,
  ];
  return parts.join(" · ");
}

export const ApiTokensSection: React.FC<ApiTokensSectionProps> = ({
  api = defaultApiTokensApi,
}) => {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [createdToken, setCreatedToken] = useState<CreatedMcpApiToken | null>(
    null,
  );
  const [hasCopied, setHasCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const tokensQuery = useQuery({
    queryKey: queryKeys.mcp.tokens(),
    queryFn: api.listMcpTokens,
    retry: false,
  });

  const createMutation = useMutation({
    mutationFn: (tokenName: string) => api.createMcpToken({ name: tokenName }),
    onSuccess: async (created) => {
      setCreatedToken(created);
      setHasCopied(false);
      setCopyError(null);
      setName("");
      await queryClient.invalidateQueries({
        queryKey: queryKeys.mcp.tokens(),
      });
      toast.success("API token created");
    },
    onError: (error) => {
      showErrorToast(error, "Failed to create API token");
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (id: string) => api.revokeMcpToken(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.mcp.tokens(),
      });
      toast.success("API token revoked");
    },
    onError: (error) => {
      showErrorToast(error, "Failed to revoke API token");
    },
  });

  const handleCreate = () => {
    const tokenName = name.trim();
    if (!tokenName) return;
    createMutation.mutate(tokenName);
  };

  const copyToken = async () => {
    if (!createdToken) return;
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      setCopyError("Copy is not available in this browser.");
      return;
    }

    try {
      await navigator.clipboard.writeText(createdToken.token);
      setCopyError(null);
      setHasCopied(true);
      window.setTimeout(() => setHasCopied(false), COPY_FEEDBACK_MS);
    } catch {
      setCopyError("Failed to copy the token.");
    }
  };

  const tokens = tokensQuery.data?.tokens ?? [];

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="text-sm font-semibold">API &amp; MCP tokens</div>
        <p className="text-sm text-muted-foreground">
          Personal tokens let an AI agent call this workspace through the MCP
          endpoint at <code>/mcp</code>. Each token acts as you, can read and
          write workspace data, and can be revoked at any time.
        </p>
      </div>

      <div className="space-y-2">
        <label className="text-sm font-medium" htmlFor="mcp-token-name">
          New token name
        </label>
        <div className="flex flex-wrap gap-2">
          <Input
            id="mcp-token-name"
            className="max-w-sm"
            placeholder="e.g. Claude Desktop"
            maxLength={80}
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                handleCreate();
              }
            }}
          />
          <Button
            type="button"
            onClick={handleCreate}
            disabled={!name.trim() || createMutation.isPending}
          >
            Create token
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          The token is shown once after creation. Copy it then; it cannot be
          recovered later.
        </p>
      </div>

      {createdToken ? (
        <output className="block space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
          <div className="text-sm font-medium">Copy this token now</div>
          <p className="text-xs text-muted-foreground">
            This is the only time JobOps shows the full token. Treat it like a
            password and store it in your agent's configuration.
          </p>
          <code className="block break-all rounded bg-background/60 p-2 font-mono text-xs">
            {createdToken.token}
          </code>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={copyToken}
            >
              {hasCopied ? "Copied" : "Copy token"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setCreatedToken(null);
                setHasCopied(false);
                setCopyError(null);
              }}
            >
              Done
            </Button>
          </div>
          {copyError ? (
            <p className="text-xs text-destructive" role="alert">
              {copyError}
            </p>
          ) : null}
        </output>
      ) : null}

      <div className="space-y-3">
        <div className="text-sm font-semibold">Your tokens</div>

        {tokensQuery.isLoading ? (
          <p className="text-sm text-muted-foreground">Loading tokens…</p>
        ) : tokens.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No API tokens yet. Create one above and add it to your MCP client.
          </p>
        ) : (
          <div className="divide-y divide-border rounded-md border border-border">
            {tokens.map((token) => (
              <div
                className="flex flex-wrap items-center justify-between gap-3 p-3"
                key={token.id}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium">
                      {token.name}
                    </span>
                    {token.revokedAt ? (
                      <Badge variant="secondary">Revoked</Badge>
                    ) : null}
                  </div>
                  <div className="font-mono text-xs text-muted-foreground">
                    jobops_{token.prefix}…
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {describeToken(token)}
                  </div>
                </div>
                {token.revokedAt ? null : (
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={revokeMutation.isPending}
                      >
                        Revoke
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>
                          Revoke “{token.name}”?
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                          Any agent using this token loses access immediately.
                          This cannot be undone.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() => revokeMutation.mutate(token.id)}
                        >
                          Revoke token
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
