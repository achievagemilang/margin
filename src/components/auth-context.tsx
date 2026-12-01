"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

const STORAGE_TOKEN_KEY = "margin_admin_token_v1";
const STORAGE_WORKSPACE_KEY = "margin_workspace_id_v1";
const WORKSPACE_REGEX = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export type AccessMode = "public" | "admin";

export interface AuthContextValue {
  mode: AccessMode;
  isAdmin: boolean;
  workspaceId: string;
  isVerifying: boolean;
  authError: string | null;
  authNotice: string | null;
  clearAuthNotice: () => void;
  enableAdmin: (token: string, workspaceId?: string) => Promise<boolean>;
  switchWorkspace: (workspaceId: string) => Promise<boolean>;
  switchToPublic: () => void;
  getAuthHeaders: () => Record<string, string>;
  apiFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function verifyAdminWithServer(
  token: string,
  workspaceId: string,
): Promise<{ ok: boolean; error?: string }> {
  const trimmedToken = token.trim();
  const trimmedWorkspace = workspaceId.trim() || "default";

  if (!trimmedToken) {
    return { ok: false, error: "Enter a MARGIN_ADMIN_TOKEN to activate Admin mode." };
  }
  if (!WORKSPACE_REGEX.test(trimmedWorkspace)) {
    return {
      ok: false,
      error: "Workspace ID must start with a-z/0-9 and use only lowercase letters, numbers, - or _.",
    };
  }

  try {
    // Fail-closed verification: GET /api/audit-logs requires valid admin auth
    // (403 missing token, 401 invalid token, 200 verified admin).
    const response = await fetch("/api/audit-logs?limit=1", {
      method: "GET",
      headers: {
        "x-margin-admin-token": trimmedToken,
        "x-margin-workspace": trimmedWorkspace,
      },
      cache: "no-store",
    });

    if (response.status === 200) {
      return { ok: true };
    }

    let message = `Verification failed (HTTP ${response.status}).`;
    try {
      const body = (await response.json()) as { error?: { message?: string } };
      if (body.error?.message) {
        message = body.error.message;
      }
    } catch {
      // Non-JSON error body
    }
    return { ok: false, error: message };
  } catch {
    return { ok: false, error: "Network error while verifying admin token." };
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<AccessMode>("public");
  const [adminToken, setAdminToken] = useState<string>("");
  const [workspaceId, setWorkspaceId] = useState<string>("default");
  const [isVerifying, setIsVerifying] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const clearSessionToPublic = useCallback((notice?: string) => {
    try {
      sessionStorage.removeItem(STORAGE_TOKEN_KEY);
      sessionStorage.removeItem(STORAGE_WORKSPACE_KEY);
    } catch {
      // sessionStorage unavailable
    }
    setMode("public");
    setAdminToken("");
    setWorkspaceId("default");
    setAuthError(null);
    if (notice) {
      setAuthNotice(notice);
    }
  }, []);

  // Re-verify any token stored in sessionStorage on mount (never trusting unverified storage)
  useEffect(() => {
    let storedToken = "";
    let storedWorkspace = "default";
    try {
      storedToken = sessionStorage.getItem(STORAGE_TOKEN_KEY) ?? "";
      storedWorkspace = sessionStorage.getItem(STORAGE_WORKSPACE_KEY) ?? "default";
    } catch {
      return;
    }

    if (!storedToken) {
      return;
    }

    let cancelled = false;
    void verifyAdminWithServer(storedToken, storedWorkspace).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        setAdminToken(storedToken);
        setWorkspaceId(storedWorkspace);
        setMode("admin");
        setAuthError(null);
      } else {
        clearSessionToPublic("Stored admin session expired or was invalid; reverted to Public mode.");
      }
    });

    return () => {
      cancelled = true;
    };
  }, [clearSessionToPublic]);

  const enableAdmin = useCallback(
    async (token: string, requestedWorkspace = "default"): Promise<boolean> => {
      const normalizedWorkspace = requestedWorkspace.trim() || "default";
      setIsVerifying(true);
      setAuthError(null);
      setAuthNotice(null);

      const verification = await verifyAdminWithServer(token, normalizedWorkspace);
      setIsVerifying(false);

      if (!verification.ok) {
        setAuthError(verification.error ?? "Invalid admin token.");
        return false;
      }

      const trimmedToken = token.trim();
      try {
        sessionStorage.setItem(STORAGE_TOKEN_KEY, trimmedToken);
        sessionStorage.setItem(STORAGE_WORKSPACE_KEY, normalizedWorkspace);
      } catch {
        // Keep in client memory if sessionStorage is restricted
      }

      setAdminToken(trimmedToken);
      setWorkspaceId(normalizedWorkspace);
      setMode("admin");
      setAuthError(null);
      return true;
    },
    [],
  );

  const switchWorkspace = useCallback(
    async (nextWorkspace: string): Promise<boolean> => {
      if (mode !== "admin" || !adminToken) {
        setAuthError("Admin authentication is required to switch workspaces.");
        return false;
      }
      return enableAdmin(adminToken, nextWorkspace);
    },
    [adminToken, enableAdmin, mode],
  );

  const switchToPublic = useCallback(() => {
    clearSessionToPublic();
    setAuthNotice(null);
  }, [clearSessionToPublic]);

  const clearAuthNotice = useCallback(() => {
    setAuthNotice(null);
  }, []);

  const getAuthHeaders = useCallback((): Record<string, string> => {
    if (mode !== "admin" || !adminToken) {
      return {};
    }
    return {
      "x-margin-admin-token": adminToken,
      "x-margin-workspace": workspaceId,
    };
  }, [adminToken, mode, workspaceId]);

  const apiFetch = useCallback(
    async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
      const headers = new Headers(init.headers);
      if (mode === "admin" && adminToken) {
        headers.set("x-margin-admin-token", adminToken);
        headers.set("x-margin-workspace", workspaceId);
      }

      const response = await fetch(input, {
        ...init,
        headers,
      });

      if (response.status === 401 && mode === "admin") {
        clearSessionToPublic("Admin token rejected (401); session cleared and reverted to Public mode.");
      }

      return response;
    },
    [adminToken, clearSessionToPublic, mode, workspaceId],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      mode,
      isAdmin: mode === "admin",
      workspaceId,
      isVerifying,
      authError,
      authNotice,
      clearAuthNotice,
      enableAdmin,
      switchWorkspace,
      switchToPublic,
      getAuthHeaders,
      apiFetch,
    }),
    [
      authError,
      authNotice,
      clearAuthNotice,
      enableAdmin,
      getAuthHeaders,
      apiFetch,
      isVerifying,
      mode,
      switchToPublic,
      switchWorkspace,
      workspaceId,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside <AuthProvider>.");
  }
  return ctx;
}
