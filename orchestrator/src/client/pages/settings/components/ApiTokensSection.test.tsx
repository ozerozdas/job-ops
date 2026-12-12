import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ApiTokensApi, ApiTokensSection } from "./ApiTokensSection";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/client/lib/error-toast", () => ({
  showErrorToast: vi.fn(),
}));

import { showErrorToast } from "@/client/lib/error-toast";

const activeToken = {
  id: "tok-1",
  name: "Claude Desktop",
  prefix: "ab12cd34",
  createdAt: "2026-12-01T10:00:00.000Z",
  lastUsedAt: null,
  revokedAt: null,
  expiresAt: null,
};

const revokedToken = {
  id: "tok-2",
  name: "Old agent",
  prefix: "zz99yy88",
  createdAt: "2026-11-20T09:30:00.000Z",
  lastUsedAt: "2026-11-25T08:15:00.000Z",
  revokedAt: "2026-11-26T12:00:00.000Z",
  expiresAt: null,
};

function createApi(overrides: Partial<ApiTokensApi> = {}): ApiTokensApi {
  return {
    createMcpToken: vi.fn(async ({ name }) => ({
      id: "tok-3",
      name,
      token: "jobops_secret-token-value",
      prefix: "new12345",
      createdAt: "2026-12-12T00:00:00.000Z",
      expiresAt: null,
    })),
    listMcpTokens: vi.fn(async () => ({
      tokens: [activeToken, revokedToken],
    })),
    revokeMcpToken: vi.fn(async () => ({ revoked: true as const })),
    ...overrides,
  };
}

function renderSection(api: ApiTokensApi) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <ApiTokensSection api={api} />
    </QueryClientProvider>,
  );
}

describe("ApiTokensSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(navigator, {
      clipboard: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    });
  });

  it("lists tokens with their prefix and status", async () => {
    renderSection(createApi());

    expect(await screen.findByText("Claude Desktop")).toBeVisible();
    expect(screen.getByText(/jobops_ab12cd34…/)).toBeVisible();
    expect(screen.getByText(/Last used Never/)).toBeVisible();
    expect(screen.getByText("Old agent")).toBeVisible();
    expect(screen.getByText("Revoked")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Revoke" })).toHaveLength(1);
  });

  it("shows an empty state when no tokens exist", async () => {
    renderSection(
      createApi({
        listMcpTokens: vi.fn(async () => ({ tokens: [] })),
      }),
    );

    expect(await screen.findByText(/No API tokens yet/)).toBeVisible();
    expect(screen.queryByText("Revoked")).toBeNull();
  });

  it("creates a token and reveals the raw value once", async () => {
    const api = createApi();
    renderSection(api);

    fireEvent.change(await screen.findByLabelText("New token name"), {
      target: { value: "Cursor" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));

    await waitFor(() => {
      expect(api.createMcpToken).toHaveBeenCalledWith({ name: "Cursor" });
    });
    expect(await screen.findByText("jobops_secret-token-value")).toBeVisible();
    expect(
      screen.getByText(/only time JobOps shows the full token/),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Copy token" }));

    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "jobops_secret-token-value",
      );
    });
    expect(screen.getByRole("button", { name: "Copied" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("jobops_secret-token-value")).toBeNull();
  });

  it("revokes a token after confirmation", async () => {
    const api = createApi();
    renderSection(api);

    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Revoke token" }),
    );

    await waitFor(() => {
      expect(api.revokeMcpToken).toHaveBeenCalledWith("tok-1");
    });
  });

  it("reports a failed creation", async () => {
    renderSection(
      createApi({
        createMcpToken: vi.fn(async () => {
          throw new Error("Token name is required");
        }),
      }),
    );

    fireEvent.change(await screen.findByLabelText("New token name"), {
      target: { value: "Cursor" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));

    await waitFor(() => {
      expect(showErrorToast).toHaveBeenCalled();
    });
    expect(screen.queryByText(/only time JobOps shows/)).toBeNull();
  });
});
