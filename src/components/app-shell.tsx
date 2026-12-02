"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import { useAuth } from "./auth-context";

const NAV_ITEMS = [
  { href: "/", label: "Ask", subtitle: "Cited Q&A" },
  { href: "/library", label: "Library", subtitle: "Ingestion & Archive" },
  { href: "/eval", label: "Eval Lab", subtitle: "Traces & Golden Eval" },
] as const;

const WORKSPACE_PRESETS = ["default", "eval"] as const;

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const {
    isAdmin,
    workspaceId,
    isVerifying,
    authError,
    authNotice,
    clearAuthNotice,
    enableAdmin,
    switchWorkspace,
    switchToPublic,
  } = useAuth();

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [workspaceInput, setWorkspaceInput] = useState(workspaceId);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!popoverOpen) return;
    function handleOutsideClick(event: MouseEvent) {
      if (popoverRef.current && !popoverRef.current.contains(event.target as Node)) {
        setPopoverOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setPopoverOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [popoverOpen]);

  async function handleAdminSubmit(event: FormEvent) {
    event.preventDefault();
    if (isAdmin && !tokenInput.trim()) {
      const ok = await switchWorkspace(workspaceInput);
      if (ok) {
        setPopoverOpen(false);
      }
      return;
    }

    const ok = await enableAdmin(tokenInput, workspaceInput);
    if (ok) {
      setTokenInput("");
      setPopoverOpen(false);
    }
  }

  return (
    <div className="min-h-screen flex flex-col bg-[#FAF9F6] text-stone-900">
      <header className="sticky top-0 z-30 border-b border-stone-200 bg-[#FAF9F6]/95 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6">
          {/* Editorial Wordmark */}
          <div className="flex items-center gap-6">
            <Link
              href="/"
              className="flex items-center gap-2.5 text-stone-900 transition-opacity hover:opacity-80"
            >
              <Image
                src="/margin-icon.png"
                alt="Margin logo"
                width={26}
                height={26}
                className="h-6.5 w-6.5 rounded-md shadow-xs"
                priority
              />
              <span className="flex items-baseline gap-2">
                <span className="text-lg font-semibold tracking-tight">Margin</span>
                <span className="hidden rounded border border-stone-300 bg-stone-100 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-stone-600 sm:inline-block">
                  FDE Edition
                </span>
              </span>
            </Link>

            {/* Primary Navigation */}
            <nav aria-label="Primary" className="flex items-center gap-1">
              {NAV_ITEMS.map((item) => {
                const isActive =
                  item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={isActive ? "page" : undefined}
                    className={`relative px-3 py-1.5 text-sm font-medium transition-colors rounded-md ${
                      isActive
                        ? "bg-stone-900 text-stone-50"
                        : "text-stone-600 hover:bg-stone-200/70 hover:text-stone-900"
                    }`}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </nav>
          </div>

          {/* Compact Access Mode Toggle & Popover */}
          <div className="relative" ref={popoverRef}>
            <button
              type="button"
              onClick={() => {
                if (!popoverOpen) {
                  setWorkspaceInput(workspaceId);
                }
                setPopoverOpen((prev) => !prev);
              }}
              aria-expanded={popoverOpen}
              aria-haspopup="dialog"
              className={`inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                isAdmin
                  ? "border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100"
                  : "border-stone-300 bg-white text-stone-700 hover:bg-stone-100"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  isAdmin ? "bg-emerald-600" : "bg-stone-400"
                }`}
              />
              <span>{isAdmin ? "Admin" : "Public"}</span>
              <span className="font-mono text-[11px] text-stone-500">
                · {workspaceId}
              </span>
            </button>

            {popoverOpen && (
              <div
                role="dialog"
                aria-label="Access Mode & Workspace Switcher"
                className="absolute right-0 mt-2 w-80 rounded-lg border border-stone-200 bg-white p-4 shadow-lg"
              >
                <div className="flex items-center justify-between border-b border-stone-100 pb-2.5">
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wider text-stone-900">
                      Access Mode
                    </p>
                    <p className="mt-0.5 text-[11px] text-stone-500">
                      {isAdmin
                        ? "Private docs, HITL approvals, deletes & eval runs unlocked."
                        : "Public read-only ACL on default workspace."}
                    </p>
                  </div>
                </div>

                {/* Mode Tabs */}
                <div className="mt-3 grid grid-cols-2 gap-1 rounded-md bg-stone-100 p-1">
                  <button
                    type="button"
                    onClick={() => {
                      switchToPublic();
                      setTokenInput("");
                    }}
                    className={`rounded px-2 py-1 text-xs font-medium transition-colors cursor-pointer ${
                      !isAdmin
                        ? "bg-white text-stone-900 shadow-xs"
                        : "text-stone-600 hover:text-stone-900"
                    }`}
                  >
                    Public
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      // Focus stays inside popover for token entry
                    }}
                    className={`rounded px-2 py-1 text-xs font-medium transition-colors cursor-pointer ${
                      isAdmin
                        ? "bg-emerald-700 text-white shadow-xs"
                        : "text-stone-600 hover:text-stone-900"
                    }`}
                  >
                    Admin
                  </button>
                </div>

                <form onSubmit={handleAdminSubmit} className="mt-3 space-y-3">
                  <div>
                    <label
                      htmlFor="margin-admin-token"
                      className="block text-[11px] font-medium text-stone-700"
                    >
                      MARGIN_ADMIN_TOKEN
                    </label>
                    <input
                      id="margin-admin-token"
                      type="password"
                      autoComplete="off"
                      value={tokenInput}
                      onChange={(e) => setTokenInput(e.target.value)}
                      placeholder={isAdmin ? "Verified in sessionStorage (leave blank to keep)" : "Paste admin token..."}
                      className="mt-1 w-full rounded-md border border-stone-300 bg-[#FAF9F6] px-2.5 py-1.5 font-mono text-xs text-stone-900 placeholder:text-stone-400 focus:border-stone-900 focus:outline-none"
                    />
                    <p className="mt-1 text-[10px] text-stone-500">
                      Verified fail-closed via <code className="text-stone-700">GET /api/audit-logs</code>; stored in sessionStorage only.
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="margin-workspace-id"
                      className="block text-[11px] font-medium text-stone-700"
                    >
                      Workspace ID (Admin)
                    </label>
                    <div className="mt-1 flex gap-1.5">
                      {WORKSPACE_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setWorkspaceInput(preset)}
                          className={`rounded border px-2 py-0.5 font-mono text-[11px] transition-colors cursor-pointer ${
                            workspaceInput === preset
                              ? "border-stone-900 bg-stone-900 text-white"
                              : "border-stone-200 bg-stone-50 text-stone-600 hover:border-stone-300"
                          }`}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                    <input
                      id="margin-workspace-id"
                      type="text"
                      value={workspaceInput}
                      onChange={(e) => setWorkspaceInput(e.target.value)}
                      placeholder="default"
                      className="mt-1.5 w-full rounded-md border border-stone-300 bg-[#FAF9F6] px-2.5 py-1.5 font-mono text-xs text-stone-900 focus:border-stone-900 focus:outline-none"
                    />
                  </div>

                  {authError && (
                    <div
                      role="alert"
                      className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-2 text-xs text-rose-800"
                    >
                      {authError}
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-1">
                    {isAdmin ? (
                      <button
                        type="button"
                        onClick={() => {
                          switchToPublic();
                          setPopoverOpen(false);
                        }}
                        className="rounded-md border border-stone-300 px-2.5 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100 cursor-pointer"
                      >
                        Exit Admin
                      </button>
                    ) : (
                      <span className="text-[11px] text-stone-400">ACL: [&apos;public&apos;]</span>
                    )}

                    <button
                      type="submit"
                      disabled={isVerifying}
                      className="rounded-md bg-stone-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-stone-800 disabled:opacity-50 cursor-pointer"
                    >
                      {isVerifying
                        ? "Verifying..."
                        : isAdmin
                          ? "Update Workspace"
                          : "Verify & Enable Admin"}
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        </div>
      </header>

      {authNotice && (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
          <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 sm:px-2">
            <span>{authNotice}</span>
            <button
              type="button"
              onClick={clearAuthNotice}
              className="font-mono text-[11px] underline hover:no-underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6">{children}</main>
    </div>
  );
}
