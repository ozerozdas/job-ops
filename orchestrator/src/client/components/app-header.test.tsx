import { logout } from "@client/api";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type React from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppHeader } from "./app-header";
import { AppModeContext } from "./layout";
import { NAV_LINKS } from "./navigation";

vi.mock("@client/api", () => ({
  getAppStatus: vi.fn(async () => ({ appMode: "local" })),
  logout: vi.fn(async () => undefined),
}));

vi.mock("../hooks/useVersionCheck", () => ({
  useVersionCheck: () => ({
    version: "v0.0.0-test",
    updateAvailable: false,
    latestVersion: null,
  }),
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuItem: ({
    children,
    onSelect,
  }: {
    children: React.ReactNode;
    onSelect?: (event: unknown) => void;
  }) => (
    <button type="button" onClick={() => onSelect?.({})}>
      {children}
    </button>
  ),
  DropdownMenuLabel: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  DropdownMenuSeparator: () => <div />,
}));

const renderHeader = (
  initialEntry = "/overview",
  appMode: "local" | "hosted" = "local",
) =>
  render(
    <AppModeContext.Provider value={{ appMode, isPending: false }}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <AppHeader />
      </MemoryRouter>
    </AppModeContext.Provider>,
  );

describe("AppHeader", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("renders the full navigation in the header", () => {
    renderHeader();
    for (const { label } of NAV_LINKS) {
      expect(screen.getByRole("link", { name: label })).toBeInTheDocument();
    }
  });

  it("marks the active route with aria-current", () => {
    renderHeader("/jobs/ready");
    expect(screen.getByRole("link", { name: "Jobs" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "Overview" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("hides Tracking Inbox in hosted mode", () => {
    renderHeader("/overview", "hosted");
    expect(screen.queryByRole("link", { name: "Tracking Inbox" })).toBeNull();
  });

  it("signs out from the account menu", async () => {
    renderHeader();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => {
      expect(vi.mocked(logout)).toHaveBeenCalled();
    });
  });
});
