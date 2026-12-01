import { extractText } from "unpdf";

import { computeChunkHash, estimateTokens } from "./markdown";

export interface PdfChunkMetadata {
  page: number;
}

export interface PdfChunk {
  chunkIndex: number;
  locator: string;
  content: string;
  embedText: string;
  contentHash: string;
  tokenEstimate: number;
  metadata: PdfChunkMetadata;
}

export interface PdfChunkerOptions {
  documentTitle?: string;
  maxTokens?: number;
  overlapTokens?: number;
}

export class UnprocessablePdfError extends Error {
  readonly code = "UNPROCESSABLE_PDF" as const;

  constructor(message: string) {
    super(message);
    this.name = "UnprocessablePdfError";
  }
}

const DEFAULT_MAX_TOKENS = 500;
const DEFAULT_OVERLAP_TOKENS = 50;
const CHARS_PER_TOKEN = 4;
const MIN_EXTRACTABLE_NON_WHITESPACE_CHARS = 10;

/**
 * unpdf 2.2+ / PDF.js 5.x references `Iterator.prototype` at module load time,
 * which is built-in on Node 22+ but undefined on Node 20.x. Expose the real
 * ECMAScript %IteratorPrototype% when missing so PDF extraction works on Node 20+.
 */
function ensureIteratorGlobal(): void {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.Iterator === "undefined") {
    const iteratorProto = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
    g.Iterator = { prototype: iteratorProto };
  }
}

function normalizePageText(raw: string): string {
  return raw
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function tailOverlap(text: string, overlapChars: number): string {
  if (overlapChars <= 0 || text.length <= overlapChars) {
    return text.trim();
  }
  const slice = text.slice(text.length - overlapChars);
  const firstBoundary = slice.search(/\s+/);
  if (firstBoundary > 0 && firstBoundary < slice.length - 1) {
    return slice.slice(firstBoundary).trim();
  }
  return slice.trim();
}

function splitLongText(text: string, maxChars: number, overlapChars: number): string[] {
  if (text.length <= maxChars) {
    return [text];
  }

  const parts: string[] = [];
  let cursor = 0;
  const step = Math.max(1, maxChars - overlapChars);

  while (cursor < text.length) {
    let end = Math.min(text.length, cursor + maxChars);
    if (end < text.length) {
      const lastSpace = text.lastIndexOf(" ", end);
      if (lastSpace > cursor + Math.floor(maxChars * 0.5)) {
        end = lastSpace;
      }
    }
    const piece = text.slice(cursor, end).trim();
    if (piece) {
      parts.push(piece);
    }
    if (end >= text.length) break;
    cursor = Math.max(end - overlapChars, cursor + step);
  }

  return parts;
}

function splitPageIntoChunks(pageText: string, maxTokens: number, overlapTokens: number): string[] {
  const maxChars = maxTokens * CHARS_PER_TOKEN;
  const overlapChars = overlapTokens * CHARS_PER_TOKEN;

  if (pageText.length <= maxChars) {
    return [pageText];
  }

  const paragraphs = pageText
    .split(/\n\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const chunks: string[] = [];
  let current = "";

  for (const para of paragraphs) {
    if (para.length > maxChars) {
      if (current.trim()) {
        chunks.push(current.trim());
        current = "";
      }
      chunks.push(...splitLongText(para, maxChars, overlapChars));
      continue;
    }

    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      const finalized = current.trim();
      if (finalized) {
        chunks.push(finalized);
      }
      const overlap = tailOverlap(finalized, overlapChars);
      current =
        overlap.length > 0 && `${overlap}\n\n${para}`.length <= maxChars
          ? `${overlap}\n\n${para}`
          : para;
    }
  }

  if (current.trim()) {
    chunks.push(current.trim());
  }

  return chunks;
}

/**
 * Extracts per-page text via `unpdf` (`mergePages: false`), assigns `Page N` locators,
 * splits oversized pages (~500 tokens, ~50-token overlap), and computes deterministic
 * SHA-256 `(locator + "\n" + content)` hashes matching `markdown.ts`.
 *
 * Throws `UnprocessablePdfError` (`UNPROCESSABLE_PDF`) on corrupt, empty, or scanned
 * image-only PDFs with no extractable text.
 */
export async function chunkPdf(
  pdfBytes: Uint8Array,
  options: PdfChunkerOptions = {},
): Promise<PdfChunk[]> {
  if (!pdfBytes || pdfBytes.byteLength === 0) {
    throw new UnprocessablePdfError("Uploaded PDF file is empty.");
  }

  let extractedPages: string[];
  try {
    ensureIteratorGlobal();
    // Copy into a fresh Uint8Array so PDF.js cannot detach a caller-owned buffer.
    const result = await extractText(new Uint8Array(pdfBytes), { mergePages: false });
    extractedPages = Array.isArray(result.text) ? result.text : [String(result.text ?? "")];
  } catch (error) {
    const detail = error instanceof Error ? error.message : "Unknown PDF parsing error";
    throw new UnprocessablePdfError(`Failed to parse PDF document: ${detail}`);
  }

  const normalizedPages = extractedPages.map((page) => normalizePageText(page ?? ""));
  const totalNonWhitespaceChars = normalizedPages.reduce(
    (sum, page) => sum + page.replace(/\s+/g, "").length,
    0,
  );

  if (totalNonWhitespaceChars < MIN_EXTRACTABLE_NON_WHITESPACE_CHARS) {
    throw new UnprocessablePdfError(
      "PDF contains no extractable text (empty or scanned image-only PDF). Please upload a text-based PDF or run OCR first.",
    );
  }

  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const overlapTokens = Math.min(
    options.overlapTokens ?? DEFAULT_OVERLAP_TOKENS,
    Math.floor(maxTokens / 2),
  );
  const titlePrefix = options.documentTitle?.normalize("NFC").trim() ?? "";

  const seenHashes = new Set<string>();
  const chunks: PdfChunk[] = [];

  for (let i = 0; i < normalizedPages.length; i += 1) {
    const pageText = normalizedPages[i];
    if (!pageText) continue;

    const pageNum = i + 1;
    const locator = titlePrefix ? `${titlePrefix} > Page ${pageNum}` : `Page ${pageNum}`;
    const pageSlices = splitPageIntoChunks(pageText, maxTokens, overlapTokens);

    for (const rawSlice of pageSlices) {
      const content = rawSlice.normalize("NFC").trim();
      if (!content) continue;

      const contentHash = computeChunkHash(locator, content);
      if (seenHashes.has(contentHash)) {
        continue;
      }
      seenHashes.add(contentHash);

      chunks.push({
        chunkIndex: chunks.length,
        locator,
        content,
        embedText: `${locator}\n\n${content}`,
        contentHash,
        tokenEstimate: estimateTokens(content),
        metadata: { page: pageNum },
      });
    }
  }

  if (chunks.length === 0) {
    throw new UnprocessablePdfError(
      "PDF produced zero non-empty text chunks after normalization.",
    );
  }

  return chunks;
}
