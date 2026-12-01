import { createHash } from "node:crypto";

export interface MarkdownChunk {
  chunkIndex: number;
  locator: string;
  content: string;
  /** Heading-enriched text (`locator + "\n\n" + content`) to pass into `embedDocument()`. */
  embedText: string;
  /** Deterministic SHA-256 hex digest of normalized `locator + "\n" + content`. */
  contentHash: string;
  tokenEstimate: number;
}

export interface MarkdownChunkerOptions {
  documentTitle?: string;
  maxTokens?: number;
  overlapTokens?: number;
}

const DEFAULT_MAX_TOKENS = 500;
const DEFAULT_OVERLAP_TOKENS = 50;
const CHARS_PER_TOKEN = 4;

function normalizeText(raw: string): string {
  return raw.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function computeChunkHash(locator: string, content: string): string {
  return createHash("sha256")
    .update(`${normalizeText(locator)}\n${normalizeText(content)}`, "utf8")
    .digest("hex");
}

interface Section {
  locator: string;
  lines: string[];
}

function isFenceLine(line: string): { marker: string; length: number } | null {
  const match = line.match(/^\s*(`{3,}|~{3,})/);
  if (!match) return null;
  const fence = match[1];
  return { marker: fence[0], length: fence.length };
}

function isTableLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length >= 2;
}

function splitIntoSections(markdown: string, documentTitle?: string): Section[] {
  const lines = markdown.split("\n");
  const sections: Section[] = [];

  let h1 = documentTitle ? normalizeText(documentTitle) : "";
  let h2 = "";
  let h3 = "";
  let currentLines: string[] = [];
  let inFence: { marker: string; length: number } | null = null;

  const buildLocator = (): string => {
    const parts = [h1, h2, h3].filter(Boolean);
    return parts.length > 0 ? parts.join(" > ") : "Document";
  };

  const flushSection = () => {
    const body = currentLines.join("\n").trim();
    if (body.length > 0) {
      sections.push({ locator: buildLocator(), lines: body.split("\n") });
    }
    currentLines = [];
  };

  for (const line of lines) {
    const fence = isFenceLine(line);
    if (fence) {
      if (!inFence) {
        inFence = fence;
      } else if (fence.marker === inFence.marker && fence.length >= inFence.length) {
        inFence = null;
      }
      currentLines.push(line);
      continue;
    }

    if (!inFence) {
      const h1Match = line.match(/^#\s+(.+?)\s*#*$/);
      if (h1Match) {
        flushSection();
        h1 = normalizeText(h1Match[1]);
        h2 = "";
        h3 = "";
        continue;
      }

      const h2Match = line.match(/^##\s+(.+?)\s*#*$/);
      if (h2Match) {
        flushSection();
        h2 = `## ${normalizeText(h2Match[1])}`;
        h3 = "";
        continue;
      }

      const h3Match = line.match(/^###\s+(.+?)\s*#*$/);
      if (h3Match) {
        flushSection();
        h3 = `### ${normalizeText(h3Match[1])}`;
        continue;
      }
    }

    currentLines.push(line);
  }

  flushSection();
  return sections;
}

/**
 * Splits a section's lines into atomic Markdown blocks, keeping fenced code blocks
 * and Markdown tables intact so downstream packing does not cleave them unless they
 * individually exceed the chunk token budget.
 */
function parseAtomicBlocks(lines: string[]): string[] {
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    // Skip leading blank lines
    if (lines[i].trim() === "") {
      i += 1;
      continue;
    }

    // 1. Fenced code block
    const fenceStart = isFenceLine(lines[i]);
    if (fenceStart) {
      const codeLines: string[] = [lines[i]];
      i += 1;
      while (i < lines.length) {
        codeLines.push(lines[i]);
        const fenceEnd = isFenceLine(lines[i]);
        i += 1;
        if (fenceEnd && fenceEnd.marker === fenceStart.marker && fenceEnd.length >= fenceStart.length) {
          break;
        }
      }
      blocks.push(codeLines.join("\n").trim());
      continue;
    }

    // 2. Markdown table block
    if (isTableLine(lines[i])) {
      const tableLines: string[] = [];
      while (i < lines.length && isTableLine(lines[i])) {
        tableLines.push(lines[i]);
        i += 1;
      }
      blocks.push(tableLines.join("\n").trim());
      continue;
    }

    // 3. Regular paragraph / list block (terminated by blank line, fence, or table)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !isFenceLine(lines[i]) &&
      !isTableLine(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const paragraph = paraLines.join("\n").trim();
    if (paragraph.length > 0) {
      blocks.push(paragraph);
    }
  }

  return blocks;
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

function splitOversizedBlock(block: string, maxChars: number, overlapChars: number): string[] {
  if (block.length <= maxChars) {
    return [block];
  }

  const parts: string[] = [];
  const lines = block.split("\n");
  let buffer = "";

  const pushBuffer = () => {
    const trimmed = buffer.trim();
    if (trimmed) parts.push(trimmed);
  };

  for (const line of lines) {
    if (line.length > maxChars) {
      // Flush current buffer first
      pushBuffer();
      buffer = "";

      // Split long single line on word boundaries
      let cursor = 0;
      const step = Math.max(1, maxChars - overlapChars);
      while (cursor < line.length) {
        let end = Math.min(line.length, cursor + maxChars);
        if (end < line.length) {
          const lastSpace = line.lastIndexOf(" ", end);
          if (lastSpace > cursor + Math.floor(maxChars * 0.5)) {
            end = lastSpace;
          }
        }
        const piece = line.slice(cursor, end).trim();
        if (piece) parts.push(piece);
        if (end >= line.length) break;
        cursor = Math.max(end - overlapChars, cursor + step);
      }
      continue;
    }

    const candidate = buffer ? `${buffer}\n${line}` : line;
    if (candidate.length <= maxChars) {
      buffer = candidate;
    } else {
      pushBuffer();
      const overlap = tailOverlap(buffer, overlapChars);
      buffer = overlap && `${overlap}\n${line}`.length <= maxChars ? `${overlap}\n${line}` : line;
    }
  }

  pushBuffer();
  return parts;
}

function packBlocks(blocks: string[], maxTokens: number, overlapTokens: number): string[] {
  const maxChars = maxTokens * CHARS_PER_TOKEN;
  const overlapChars = overlapTokens * CHARS_PER_TOKEN;
  const rawChunks: string[] = [];

  let current = "";

  for (const block of blocks) {
    if (block.length > maxChars) {
      if (current.trim()) {
        rawChunks.push(current.trim());
        current = "";
      }
      const pieces = splitOversizedBlock(block, maxChars, overlapChars);
      rawChunks.push(...pieces);
      continue;
    }

    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      const finalized = current.trim();
      if (finalized) {
        rawChunks.push(finalized);
      }
      const overlap = tailOverlap(finalized, overlapChars);
      // Avoid duplicating fences/tables inside overlap prefixes
      const isStructuredBlock = isFenceLine(block) !== null || isTableLine(block);
      const canOverlap =
        !isStructuredBlock &&
        overlap.length > 0 &&
        !overlap.includes("```") &&
        `${overlap}\n\n${block}`.length <= maxChars;
      current = canOverlap ? `${overlap}\n\n${block}` : block;
    }
  }

  if (current.trim()) {
    rawChunks.push(current.trim());
  }

  return rawChunks;
}

/**
 * Heading-aware Markdown chunker (`##`/`###`, ~500-token cap, ~50-token overlap).
 * Preserves fenced code blocks and tables whole whenever they fit within the cap,
 * normalizes text (NFC, LF), computes deterministic SHA-256 `(locator, content)` hashes,
 * and deduplicates identical chunks within a document before upsert.
 */
export function chunkMarkdown(
  markdown: string,
  options: MarkdownChunkerOptions = {},
): MarkdownChunk[] {
  const normalized = normalizeText(markdown);
  if (!normalized) {
    return [];
  }

  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const overlapTokens = Math.min(options.overlapTokens ?? DEFAULT_OVERLAP_TOKENS, Math.floor(maxTokens / 2));

  const sections = splitIntoSections(normalized, options.documentTitle);
  const seenHashes = new Set<string>();
  const chunks: MarkdownChunk[] = [];

  for (const section of sections) {
    const atomicBlocks = parseAtomicBlocks(section.lines);
    const packed = packBlocks(atomicBlocks, maxTokens, overlapTokens);

    for (const rawContent of packed) {
      const content = normalizeText(rawContent);
      if (!content) continue;

      const contentHash = computeChunkHash(section.locator, content);
      if (seenHashes.has(contentHash)) {
        continue;
      }
      seenHashes.add(contentHash);

      const embedText = `${section.locator}\n\n${content}`;
      chunks.push({
        chunkIndex: chunks.length,
        locator: section.locator,
        content,
        embedText,
        contentHash,
        tokenEstimate: estimateTokens(content),
      });
    }
  }

  return chunks;
}
