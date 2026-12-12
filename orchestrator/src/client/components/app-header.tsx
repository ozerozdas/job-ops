/**
 * Global application header: persistent navigation shown on every
 * authenticated route. Wide viewports render the full menu inline; narrower
 * viewports keep the same menu behind the header's hamburger sheet.
 */

import { logout } from "@client/api";
import { ExternalLink, LogOut, Menu, UserRound } from "lucide-react";
import React, { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { useVersionCheck } from "../hooks/useVersionCheck";
import {
  loadRememberedAuthUsers,
  type RememberedAuthUser,
} from "../lib/remembered-auth-users";
import { AppModeContext } from "./layout";
import { isNavActive, NAV_LINKS } from "./navigation";
import { Tip } from "./Tip";

const RELEASES_URL = "https://github.com/DaKheera47/job-ops/releases";

const buildSignInPath = (username: string, nextPath: string): string => {
  const params = new URLSearchParams();
  params.set("user", username);
  if (
    nextPath &&
    nextPath !== "/sign-in" &&
    !nextPath.startsWith("/sign-in?")
  ) {
    params.set("next", nextPath);
  }
  return `/sign-in?${params.toString()}`;
};

interface AccountDropdownProps {
  rememberedUsers: RememberedAuthUser[];
  trigger: "icon" | "full";
  onRememberedUserClick: (username: string) => void;
  onSignOut: () => void;
}

const AccountDropdown: React.FC<AccountDropdownProps> = ({
  rememberedUsers,
  trigger,
  onRememberedUserClick,
  onSignOut,
}) => (
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      {trigger === "icon" ? (
        <Button type="button" variant="ghost" size="icon" className="h-8 w-8">
          <UserRound className="h-4 w-4" />
          <span className="sr-only">Account</span>
        </Button>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 w-full justify-start gap-2 px-2 text-xs"
        >
          <UserRound className="h-3.5 w-3.5" />
          <span>Account</span>
        </Button>
      )}
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-56">
      <DropdownMenuLabel>Remembered</DropdownMenuLabel>
      {rememberedUsers.length > 0 ? (
        rememberedUsers.map((user) => (
          <DropdownMenuItem
            key={user.username}
            onSelect={() => onRememberedUserClick(user.username)}
            className="flex min-w-0 items-start gap-2"
          >
            <UserRound className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0">
              <span className="block truncate font-medium">
                {user.displayName ?? user.username}
              </span>
              {user.displayName ? (
                <span className="block truncate text-xs text-muted-foreground">
                  {user.username}
                </span>
              ) : null}
            </span>
          </DropdownMenuItem>
        ))
      ) : (
        <DropdownMenuItem disabled>
          Sign in once to remember a username here.
        </DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => onSignOut()} className="gap-2">
        <LogOut className="h-3.5 w-3.5" />
        <span>Sign out</span>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
);

export const AppHeader: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const [navOpen, setNavOpen] = useState(false);
  const [rememberedUsers, setRememberedUsers] = useState<RememberedAuthUser[]>(
    () => loadRememberedAuthUsers(),
  );
  const { version, updateAvailable } = useVersionCheck();
  const { appMode } = React.useContext(AppModeContext);
  const navLinks =
    appMode === "hosted"
      ? NAV_LINKS.filter(({ to }) => to !== "/tracking-inbox")
      : NAV_LINKS;

  useEffect(() => {
    if (navOpen) {
      setRememberedUsers(loadRememberedAuthUsers());
    }
  }, [navOpen]);

  const handleNavClick = (to: string, activePaths?: string[]) => {
    setNavOpen(false);
    if (isNavActive(location.pathname, to, activePaths)) {
      return;
    }
    setTimeout(() => navigate(to), 150);
  };

  const handleRememberedUserClick = async (username: string) => {
    setNavOpen(false);
    await logout({ redirect: false });
    navigate(buildSignInPath(username, location.pathname), { replace: true });
  };

  const handleSignOut = async () => {
    setNavOpen(false);
    await logout();
  };

  return (
    <header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/60">
      <div className="container mx-auto flex h-14 items-center gap-3 px-4">
        <Link
          to="/overview"
          className="flex shrink-0 items-center gap-2 text-sm font-semibold tracking-tight text-foreground transition-opacity hover:opacity-80"
        >
          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-[10px] font-bold text-primary-foreground">
            J
          </span>
          JobOps
        </Link>

        <nav
          aria-label="Primary"
          className="hidden min-w-0 flex-1 items-center gap-0.5 overflow-x-auto xl:flex [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {navLinks.map(({ to, label, activePaths }) => {
            const isActive = isNavActive(location.pathname, to, activePaths);
            return (
              <Link
                key={to}
                to={to}
                aria-current={isActive ? "page" : undefined}
                className={cn(
                  "flex shrink-0 items-center whitespace-nowrap rounded-lg px-2.5 py-1.5 text-sm font-medium transition-colors",
                  isActive
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-accent-foreground",
                )}
              >
                {label}
              </Link>
            );
          })}
        </nav>

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <a
            href={RELEASES_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hidden items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground xl:flex"
          >
            <span className="truncate">Version {version}</span>
            {updateAvailable && (
              <Tip asChild content={<p>Update available</p>}>
                <span className="h-2 w-2 cursor-pointer rounded-full bg-emerald-500" />
              </Tip>
            )}
          </a>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() =>
              window.open("/docs", "_blank", "noopener,noreferrer")
            }
            className="hidden h-8 gap-1.5 px-2 text-xs xl:inline-flex"
          >
            <span>Docs</span>
            <ExternalLink className="h-3.5 w-3.5" />
          </Button>

          <AccountDropdown
            rememberedUsers={rememberedUsers}
            trigger="icon"
            onRememberedUserClick={(username) =>
              void handleRememberedUserClick(username)
            }
            onSignOut={() => void handleSignOut()}
          />

          <Sheet open={navOpen} onOpenChange={setNavOpen}>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon" className="xl:hidden">
                <Menu className="h-5 w-5" />
                <span className="sr-only">Open navigation menu</span>
              </Button>
            </SheetTrigger>
            <SheetContent side="left" className="w-64 flex flex-col">
              <SheetHeader>
                <SheetTitle>JobOps</SheetTitle>
              </SheetHeader>
              <nav className="mt-6 flex flex-col gap-2">
                {navLinks.map(({ to, label, icon: NavIcon, activePaths }) => (
                  <button
                    key={to}
                    type="button"
                    onClick={() => handleNavClick(to, activePaths)}
                    className={cn(
                      "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors hover:bg-accent hover:text-accent-foreground text-left",
                      isNavActive(location.pathname, to, activePaths)
                        ? "bg-accent text-accent-foreground"
                        : "text-muted-foreground",
                    )}
                  >
                    <NavIcon className="h-4 w-4" />
                    {label}
                  </button>
                ))}
              </nav>
              <div className="mt-auto space-y-4 pt-6 pb-2">
                <div className="space-y-2 border-t border-border/60 pt-4">
                  <AccountDropdown
                    rememberedUsers={rememberedUsers}
                    trigger="full"
                    onRememberedUserClick={(username) =>
                      void handleRememberedUserClick(username)
                    }
                    onSignOut={() => void handleSignOut()}
                  />
                </div>
                <div className="flex flex-col items-start gap-2">
                  <a
                    href={RELEASES_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <span className="truncate">Version {version}</span>
                    {updateAvailable && (
                      <Tip asChild content={<p>Update available</p>}>
                        <span className="h-2 w-2 shrink-0 cursor-pointer rounded-full bg-emerald-500" />
                      </Tip>
                    )}
                  </a>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setNavOpen(false);
                      window.open("/docs", "_blank", "noopener,noreferrer");
                    }}
                    className="h-7 gap-1.5 px-2 text-xs"
                  >
                    <span>Documentation</span>
                    <ExternalLink className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </header>
  );
};
