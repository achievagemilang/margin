"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from "react";

import type { AccessLevel, SourceType } from "@/lib/retrieval";

import { useAuth } from "../auth-context";
import { StatusBadge, toneForStatus } from "../ui/status-badge";

const MAX_PDF_BYTES = 4 * 1024 * 1024;
const ACTIVE_STATUSES = new Set(["PENDING", "FETCHING", "CHUNKING", "EMBEDDING"]);

type UploadTab = "markdown" | "pdf" | "youtube";

interface SourceRow {
  id: string;
  workspace_id: string;
  access_level: AccessLevel;
  title: string;
  source_type: SourceType;
  source_url: string | null;
  content_hash: string;
  status: "PENDING" | "FETCHING" | "CHUNKING" | "EMBEDDING" | "INDEXED" | "FAILED";
  chunks_total: number;
  chunks_embedded: number;
  chunks_skipped: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export function LibraryWorkspace() {
  const { isAdmin, workspaceId, apiFetch } = useAuth();

  const [sources, setSources] = useState<SourceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [filterType, setFilterType] = useState<"" | SourceType>("");
  const [filterStatus, setFilterStatus] = useState<string>("");

  // Upload form state
  const [activeTab, setActiveTab] = useState<UploadTab>("markdown");
  const [editingSource, setEditingSource] = useState<SourceRow | null>(null);
  const [title, setTitle] = useState("");
  const [accessLevel, setAccessLevel] = useState<AccessLevel>("public");
  const [markdownContent, setMarkdownContent] = useState("");
  const [markdownSourceUrl, setMarkdownSourceUrl] = useState("");
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [youtubeUrl, setYoutubeUrl] = useState("");
  const [youtubeTranscript, setYoutubeTranscript] = useState("");

  const [submitting, setSubmitting] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const mdInputRef = useRef<HTMLInputElement | null>(null);

  const effectiveAccessLevel: AccessLevel = isAdmin ? accessLevel : "public";

  const fetchSources = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const params = new URLSearchParams({ limit: "100" });
        if (filterType) params.set("source_type", filterType);
        if (filterStatus) params.set("status", filterStatus);

        const response = await apiFetch(`/api/sources?${params.toString()}`, {
          cache: "no-store",
        });
        const body = (await response.json()) as {
          sources?: SourceRow[];
          error?: { message?: string };
        };
        if (!response.ok) {
          setListError(body.error?.message ?? `Failed to load sources (HTTP ${response.status}).`);
          return;
        }
        setSources(body.sources ?? []);
        setListError(null);
      } catch {
        setListError("Network error while loading sources.");
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [apiFetch, filterStatus, filterType],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const params = new URLSearchParams({ limit: "100" });
        if (filterType) params.set("source_type", filterType);
        if (filterStatus) params.set("status", filterStatus);

        const response = await apiFetch(`/api/sources?${params.toString()}`, {
          cache: "no-store",
        });
        const body = (await response.json()) as {
          sources?: SourceRow[];
          error?: { message?: string };
        };
        if (cancelled) return;
        if (!response.ok) {
          setListError(body.error?.message ?? `Failed to load sources (HTTP ${response.status}).`);
          return;
        }
        setSources(body.sources ?? []);
        setListError(null);
      } catch {
        if (!cancelled) {
          setListError("Network error while loading sources.");
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiFetch, filterStatus, filterType, isAdmin, workspaceId]);

  const hasActiveJobs = useMemo(
    () => sources.some((s) => ACTIVE_STATUSES.has(s.status)),
    [sources],
  );

  // Live poll every 2s while any source is in an active ingestion stage
  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = setInterval(() => {
      void fetchSources(true);
    }, 2000);
    return () => clearInterval(timer);
  }, [fetchSources, hasActiveJobs]);

  function resetForm() {
    setEditingSource(null);
    setTitle("");
    setMarkdownContent("");
    setMarkdownSourceUrl("");
    setPdfFile(null);
    setPdfError(null);
    setYoutubeUrl("");
    setYoutubeTranscript("");
    setUploadError(null);
    if (pdfInputRef.current) pdfInputRef.current.value = "";
    if (mdInputRef.current) mdInputRef.current.value = "";
  }

  function handleSelectPdf(file: File | null) {
    setPdfError(null);
    if (!file) {
      setPdfFile(null);
      return;
    }
    if (file.size === 0) {
      setPdfFile(null);
      setPdfError("Selected PDF file is empty.");
      return;
    }
    if (file.size > MAX_PDF_BYTES) {
      const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
      setPdfFile(null);
      setPdfError(`PDF exceeds the 4 MB upload cap (${sizeMb} MB selected). Choose a smaller file.`);
      return;
    }
    setPdfFile(file);
    if (!title.trim()) {
      setTitle(file.name.replace(/\.pdf$/i, ""));
    }
  }

  async function handleMarkdownFilePick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setMarkdownContent(text);
    if (!title.trim()) {
      setTitle(file.name.replace(/\.(md|markdown|txt)$/i, ""));
    }
  }

  async function handleMarkdownDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    const file = event.dataTransfer.files?.[0];
    if (!file) return;
    const text = await file.text();
    setMarkdownContent(text);
    if (!title.trim()) {
      setTitle(file.name.replace(/\.(md|markdown|txt)$/i, ""));
    }
  }

  function handleStartReupload(source: SourceRow) {
    if (source.source_type === "github") return;
    setEditingSource(source);
    setActiveTab(source.source_type);
    setTitle(source.title);
    setAccessLevel(isAdmin ? source.access_level : "public");
    setMarkdownSourceUrl(source.source_type === "markdown" ? (source.source_url ?? "") : "");
    setYoutubeUrl(source.source_type === "youtube" ? (source.source_url ?? "") : "");
    setUploadError(null);
    setUploadSuccess(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setUploadError(null);
    setUploadSuccess(null);

    const effectiveAccess: AccessLevel = isAdmin ? accessLevel : "public";

    if (activeTab === "pdf") {
      if (!pdfFile) {
        setPdfError("Please select a PDF file (max 4 MB).");
        return;
      }
      if (pdfFile.size > MAX_PDF_BYTES) {
        setPdfError("PDF exceeds the 4 MB upload cap.");
        return;
      }
    } else if (activeTab === "markdown") {
      if (!title.trim() || !markdownContent.trim()) {
        setUploadError("Both title and Markdown content are required.");
        return;
      }
    } else if (activeTab === "youtube") {
      if (!title.trim()) {
        setUploadError("A title is required for YouTube sources.");
        return;
      }
      if (!youtubeUrl.trim() && !youtubeTranscript.trim()) {
        setUploadError("Provide a YouTube URL and/or paste a transcript.");
        return;
      }
    }

    setSubmitting(true);
    try {
      let response: Response;

      if (activeTab === "pdf" && pdfFile) {
        const formData = new FormData();
        formData.set("source_type", "pdf");
        formData.set("title", title.trim() || pdfFile.name.replace(/\.pdf$/i, ""));
        formData.set("access_level", effectiveAccess);
        if (editingSource) formData.set("source_id", editingSource.id);
        formData.set("file", pdfFile);

        response = await apiFetch("/api/sources", {
          method: "POST",
          body: formData,
        });
      } else if (activeTab === "markdown") {
        response = await apiFetch("/api/sources", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(editingSource ? { source_id: editingSource.id } : {}),
            title: title.trim(),
            source_type: "markdown",
            access_level: effectiveAccess,
            content: markdownContent,
            ...(markdownSourceUrl.trim() ? { source_url: markdownSourceUrl.trim() } : {}),
          }),
        });
      } else {
        response = await apiFetch("/api/sources", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(editingSource ? { source_id: editingSource.id } : {}),
            title: title.trim(),
            source_type: "youtube",
            access_level: effectiveAccess,
            ...(youtubeUrl.trim() ? { source_url: youtubeUrl.trim() } : {}),
            ...(youtubeTranscript.trim() ? { transcript: youtubeTranscript.trim() } : {}),
          }),
        });
      }

      const body = (await response.json()) as {
        source?: SourceRow;
        error?: { message?: string };
      };

      if (!response.ok || !body.source) {
        setUploadError(body.error?.message ?? `Upload failed (HTTP ${response.status}).`);
        return;
      }

      setUploadSuccess(
        editingSource
          ? `Re-ingestion queued for "${body.source.title}". Watching SHA-256 diff status live…`
          : `Ingestion queued for "${body.source.title}". Live status polling active…`,
      );
      resetForm();
      await fetchSources(true);
    } catch {
      setUploadError("Network error while submitting source.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(source: SourceRow) {
    if (!isAdmin) return;
    setDeletingId(source.id);
    setListError(null);
    try {
      const response = await apiFetch(`/api/sources/${source.id}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        const body = (await response.json()) as { error?: { message?: string } };
        setListError(body.error?.message ?? `Delete failed (HTTP ${response.status}).`);
        return;
      }
      setSources((prev) => prev.filter((s) => s.id !== source.id));
    } catch {
      setListError("Network error while deleting source.");
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-stone-200 pb-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-stone-950">
            Knowledge Library &amp; Ingestion
          </h1>
          <p className="mt-1 text-sm text-stone-600">
            Ingest Markdown, PDF (≤ 4 MB), or YouTube transcripts with idempotent SHA-256 chunk
            diffing and live Upstash Workflow status tracking.
          </p>
        </div>
        <div className="flex items-center gap-2 font-mono text-xs text-stone-500">
          {hasActiveJobs && <StatusBadge label="Live Polling (2s)" tone="amber" />}
          <span className="rounded border border-stone-200 bg-white px-2 py-0.5 text-stone-800">
            workspace: {workspaceId}
          </span>
        </div>
      </div>

      {/* Upload Panel */}
      <section className="rounded-lg border border-stone-200 bg-white p-5 shadow-xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-100 pb-3">
          {/* 3 Source Type Tabs */}
          <div className="flex items-center gap-1 rounded-md border border-stone-200 bg-[#FAF9F6] p-0.5">
            {(
              [
                { id: "markdown", label: "Markdown" },
                { id: "pdf", label: "PDF (≤ 4 MB)" },
                { id: "youtube", label: "YouTube" },
              ] as const
            ).map((tab) => {
              const disabled = Boolean(editingSource && editingSource.source_type !== tab.id);
              return (
                <button
                  key={tab.id}
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    setActiveTab(tab.id);
                    setUploadError(null);
                    setPdfError(null);
                  }}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                    activeTab === tab.id
                      ? "bg-stone-900 text-white"
                      : "text-stone-600 hover:text-stone-900"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {/* Access Level Toggle */}
          <div className="flex items-center gap-2">
            <span className="font-mono text-[11px] uppercase tracking-wider text-stone-500">
              Access
            </span>
            <div className="flex items-center gap-1 rounded-md border border-stone-200 bg-[#FAF9F6] p-0.5">
              <button
                type="button"
                onClick={() => setAccessLevel("public")}
                className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer ${
                  effectiveAccessLevel === "public"
                    ? "bg-white text-stone-900 shadow-xs border border-stone-200"
                    : "text-stone-500 hover:text-stone-900"
                }`}
              >
                public
              </button>
              <button
                type="button"
                disabled={!isAdmin}
                title={isAdmin ? "Mark source private (Admin ACL only)" : "Admin mode required for private sources"}
                onClick={() => setAccessLevel("private")}
                className={`rounded px-2.5 py-1 text-xs font-medium cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${
                  effectiveAccessLevel === "private"
                    ? "bg-amber-600 text-white shadow-xs"
                    : "text-stone-500 hover:text-stone-900"
                }`}
              >
                private
              </button>
            </div>
            {!isAdmin && (
              <span className="text-[11px] text-stone-400">(Admin for private)</span>
            )}
          </div>
        </div>

        {editingSource && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
            <span>
              Re-uploading <strong>{editingSource.title}</strong> ({editingSource.id.slice(0, 8)}…)
              — unchanged chunks will be skipped via SHA-256 with 0 embedding calls.
            </span>
            <button
              type="button"
              onClick={resetForm}
              className="font-mono text-[11px] underline hover:no-underline cursor-pointer"
            >
              Cancel Update
            </button>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Shared Title */}
          <div>
            <label htmlFor="source-title" className="block text-xs font-medium text-stone-700">
              Document Title
            </label>
            <input
              id="source-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={
                activeTab === "markdown"
                  ? "e.g., Margin Deployment & Rollback Runbook"
                  : activeTab === "pdf"
                    ? "Auto-filled from PDF filename (editable)"
                    : "e.g., Pgvector HNSW Architecture Walkthrough"
              }
              className="mt-1 w-full rounded-md border border-stone-200 bg-[#FAF9F6] px-3 py-2 text-sm text-stone-900 focus:border-stone-900 focus:bg-white focus:outline-none"
            />
          </div>

          {/* Tab 1: Markdown */}
          {activeTab === "markdown" && (
            <div className="space-y-3">
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={handleMarkdownDrop}
                className="rounded-md border border-dashed border-stone-300 bg-[#FAF9F6] p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-stone-600">
                    Paste Markdown below or drop a <code className="text-stone-800">.md</code> file
                  </span>
                  <label className="rounded border border-stone-300 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100 cursor-pointer">
                    Load .md file
                    <input
                      ref={mdInputRef}
                      type="file"
                      accept=".md,.markdown,.txt,text/markdown,text/plain"
                      onChange={handleMarkdownFilePick}
                      className="sr-only"
                    />
                  </label>
                </div>
                <textarea
                  rows={7}
                  value={markdownContent}
                  onChange={(e) => setMarkdownContent(e.target.value)}
                  placeholder={"# Document Title\n\n## Section One\nPaste Markdown content here..."}
                  className="mt-2.5 w-full rounded-md border border-stone-200 bg-white px-3 py-2 font-mono text-xs leading-relaxed text-stone-900 focus:border-stone-900 focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="markdown-source-url"
                  className="block text-xs font-medium text-stone-700"
                >
                  Optional Reference URL
                </label>
                <input
                  id="markdown-source-url"
                  type="url"
                  value={markdownSourceUrl}
                  onChange={(e) => setMarkdownSourceUrl(e.target.value)}
                  placeholder="https://github.com/org/repo/blob/main/docs/runbook.md"
                  className="mt-1 w-full rounded-md border border-stone-200 bg-[#FAF9F6] px-3 py-1.5 font-mono text-xs text-stone-900 focus:border-stone-900 focus:bg-white focus:outline-none"
                />
              </div>
            </div>
          )}

          {/* Tab 2: PDF */}
          {activeTab === "pdf" && (
            <div className="space-y-2">
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  handleSelectPdf(e.dataTransfer.files?.[0] ?? null);
                }}
                className="flex flex-col items-center justify-center rounded-md border border-dashed border-stone-300 bg-[#FAF9F6] px-4 py-8 text-center"
              >
                <p className="text-sm font-medium text-stone-800">
                  {pdfFile ? pdfFile.name : "Drop a PDF file here or browse"}
                </p>
                <p className="mt-1 font-mono text-[11px] text-stone-500">
                  {pdfFile
                    ? `${(pdfFile.size / (1024 * 1024)).toFixed(2)} MB · Ready to extract page-by-page with unpdf`
                    : "Maximum file size: 4 MB (enforced client & server side)"}
                </p>
                <label className="mt-3 rounded-md border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-800 hover:bg-stone-100 cursor-pointer">
                  Choose PDF File
                  <input
                    ref={pdfInputRef}
                    type="file"
                    accept=".pdf,application/pdf"
                    onChange={(e) => handleSelectPdf(e.target.files?.[0] ?? null)}
                    className="sr-only"
                  />
                </label>
              </div>
              {pdfError && (
                <div
                  role="alert"
                  className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900"
                >
                  {pdfError}
                </div>
              )}
            </div>
          )}

          {/* Tab 3: YouTube */}
          {activeTab === "youtube" && (
            <div className="space-y-3">
              <div>
                <label htmlFor="youtube-url" className="block text-xs font-medium text-stone-700">
                  YouTube Video URL
                </label>
                <input
                  id="youtube-url"
                  type="url"
                  value={youtubeUrl}
                  onChange={(e) => setYoutubeUrl(e.target.value)}
                  placeholder="https://www.youtube.com/watch?v=..."
                  className="mt-1 w-full rounded-md border border-stone-200 bg-[#FAF9F6] px-3 py-2 font-mono text-xs text-stone-900 focus:border-stone-900 focus:bg-white focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="youtube-transcript"
                  className="block text-xs font-medium text-stone-700"
                >
                  Transcript Paste (First-Class · Supports <code className="text-stone-800">MM:SS</code> Timestamps)
                </label>
                <textarea
                  id="youtube-transcript"
                  rows={6}
                  value={youtubeTranscript}
                  onChange={(e) => setYoutubeTranscript(e.target.value)}
                  placeholder={"00:00 Welcome to the architecture review...\n01:24 Here we configure hnsw.iterative_scan..."}
                  className="mt-1 w-full rounded-md border border-stone-200 bg-[#FAF9F6] px-3 py-2 font-mono text-xs leading-relaxed text-stone-900 focus:border-stone-900 focus:bg-white focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-stone-500">
                  Pasting a transcript guarantees reliable ingestion even if YouTube captions are disabled or blocked on serverless IPs, and preserves timestamp deep links (&amp;t=&lt;seconds&gt;s).
                </p>
              </div>
            </div>
          )}

          {uploadError && (
            <div
              role="alert"
              className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900"
            >
              {uploadError}
            </div>
          )}

          {uploadSuccess && (
            <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
              {uploadSuccess}
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="submit"
              disabled={submitting}
              className="rounded-md bg-stone-900 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-stone-800 disabled:opacity-50 cursor-pointer"
            >
              {submitting
                ? "Enqueueing…"
                : editingSource
                  ? "Re-upload & Diff Chunks"
                  : "Ingest Source"}
            </button>
          </div>
        </form>
      </section>

      {/* Sources Archive Table */}
      <section className="rounded-lg border border-stone-200 bg-white shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 px-4 py-3">
          <div>
            <h2 className="font-mono text-xs font-semibold uppercase tracking-wider text-stone-800">
              Indexed Archive ({sources.length})
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by source type"
              value={filterType}
              onChange={(e) => setFilterType(e.target.value as "" | SourceType)}
              className="rounded-md border border-stone-200 bg-[#FAF9F6] px-2 py-1 text-xs text-stone-700"
            >
              <option value="">All types</option>
              <option value="markdown">markdown</option>
              <option value="pdf">pdf</option>
              <option value="youtube">youtube</option>
              <option value="github">github</option>
            </select>

            <select
              aria-label="Filter by status"
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
              className="rounded-md border border-stone-200 bg-[#FAF9F6] px-2 py-1 text-xs text-stone-700"
            >
              <option value="">All statuses</option>
              <option value="INDEXED">INDEXED</option>
              <option value="PENDING">PENDING</option>
              <option value="EMBEDDING">EMBEDDING</option>
              <option value="FAILED">FAILED</option>
            </select>

            <button
              type="button"
              onClick={() => void fetchSources(false)}
              className="rounded-md border border-stone-200 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100 cursor-pointer"
            >
              Refresh
            </button>
          </div>
        </div>

        {listError && (
          <div className="border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-900">
            {listError}
          </div>
        )}

        {loading ? (
          <div className="p-6 text-xs text-stone-500">Loading workspace sources…</div>
        ) : sources.length === 0 ? (
          <div className="p-6 text-xs text-stone-500">
            No sources found in workspace <code className="text-stone-700">{workspaceId}</code>.
            Upload a Markdown, PDF, or YouTube document above to begin indexing.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="border-b border-stone-200 bg-[#FAF9F6] font-mono text-[10px] uppercase tracking-wider text-stone-500">
                <tr>
                  <th className="px-4 py-2.5">Source</th>
                  <th className="px-3 py-2.5">Type</th>
                  <th className="px-3 py-2.5">ACL</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="px-3 py-2.5 text-right">Chunks (Tot / Emb / Skip)</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {sources.map((src) => (
                  <tr key={src.id} className="hover:bg-stone-50/70">
                    <td className="px-4 py-3">
                      <p className="font-medium text-stone-950">{src.title}</p>
                      <p className="mt-0.5 font-mono text-[10px] text-stone-400">
                        {src.id.slice(0, 8)}… · updated {new Date(src.updated_at).toLocaleString()}
                      </p>
                      {src.error_message && (
                        <p className="mt-1 rounded border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] text-rose-800">
                          {src.error_message}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-3">
                      <StatusBadge label={src.source_type} tone="stone" />
                    </td>
                    <td className="px-3 py-3">
                      <StatusBadge
                        label={src.access_level}
                        tone={src.access_level === "private" ? "amber" : "emerald"}
                      />
                    </td>
                    <td className="px-3 py-3">
                      <StatusBadge label={src.status} tone={toneForStatus(src.status)} />
                    </td>
                    <td className="px-3 py-3 text-right font-mono tabular-nums text-stone-700">
                      <span>{src.chunks_total}</span>
                      <span className="text-stone-300"> / </span>
                      <span className="text-stone-900">{src.chunks_embedded}</span>
                      <span className="text-stone-300"> / </span>
                      <span
                        className={
                          src.chunks_skipped > 0
                            ? "font-semibold text-emerald-800"
                            : "text-stone-500"
                        }
                      >
                        {src.chunks_skipped}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        {src.source_type !== "github" && (
                          <button
                            type="button"
                            onClick={() => handleStartReupload(src)}
                            className="rounded border border-stone-200 bg-white px-2 py-1 text-[11px] font-medium text-stone-700 hover:border-stone-400 hover:bg-stone-50 cursor-pointer"
                          >
                            Re-upload
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={!isAdmin || deletingId === src.id}
                          title={isAdmin ? "Delete source & chunks" : "Admin mode required to delete"}
                          onClick={() => void handleDelete(src)}
                          className="rounded border border-rose-200 bg-white px-2 py-1 text-[11px] font-medium text-rose-800 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                        >
                          {deletingId === src.id ? "…" : "Delete"}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
