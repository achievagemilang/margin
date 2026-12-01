import type { AccessLevel, RetrievedChunk, SourceType } from "./retrieval";

const MAX_BRACKET_BUFFER_CHARS = 100;
const MAX_UUID_LIST_BUFFER_CHARS = 260;
const UUID_CITATION_ITEM_REGEX =
  /^(?:chunk:\s*)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const UUID_LIST_PARTIAL_REGEX = /^[0-9a-fA-F\-,\s:chunkCHUNK]*$/;

export interface RenderedCitation {
  index: number;
  chunkId: string;
  sourceId: string;
  sourceTitle: string;
  sourceType: SourceType;
  sourceUrl: string | null;
  accessLevel: AccessLevel;
  chunkIndex: number;
  locator: string;
  snippet: string;
  content: string;
  metadata: Record<string, unknown>;
  cosineSimilarity: number;
  ftsScore: number;
  rrfScore: number;
}

export interface CitationValidationResult {
  renderedText: string;
  citations: RenderedCitation[];
  strippedCount: number;
  validCount: number;
}

export interface CitationStreamParser {
  push(delta: string): string;
  flush(): string;
  getResult(): CitationValidationResult;
}

function buildSnippet(content: string, maxChars = 280): string {
  const collapsed = content.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Creates a stateful bracket-buffering stream parser that validates `[uuid]`,
 * `[chunk:<uuid>]`, and comma-separated `[uuid1, uuid2]` citation markers in real time.
 *
 * Guardrails:
 * - Only UUID-shaped bracket contents are treated as citations; normal Markdown brackets
 *   such as `[link text](url)` or `[NOTE]` pass through untouched (`strippedCount` unchanged).
 * - Valid chunk UUIDs remap deterministically in order of first appearance to `[1]`, `[2]`, ...
 * - Fabricated UUIDs (not in the retrieved set for this run) are stripped on the fly and counted.
 * - Bounded holdback (<= 100 chars or newline) and `flush()` guarantee no unclosed text is dropped.
 */
export function createCitationStreamParser(
  retrievedChunks: Iterable<RetrievedChunk>,
): CitationStreamParser {
  const chunkMap = new Map<string, RetrievedChunk>();
  for (const chunk of retrievedChunks) {
    chunkMap.set(chunk.id.toLowerCase(), chunk);
  }

  const assignedNumbers = new Map<string, number>();
  const orderedChunkIds: string[] = [];
  const renderedParts: string[] = [];

  let buffer: string | null = null;
  let strippedCount = 0;
  let validCount = 0;

  function resolveBracketContent(rawInside: string): string | null {
    const trimmedInside = rawInside.trim();
    if (!trimmedInside) {
      return null;
    }

    const parts = trimmedInside.split(",");
    const extractedUuids: string[] = [];

    for (const part of parts) {
      const candidate = part.trim();
      if (!candidate) {
        return null;
      }
      const match = UUID_CITATION_ITEM_REGEX.exec(candidate);
      if (!match) {
        return null;
      }
      extractedUuids.push(match[1].toLowerCase());
    }

    if (extractedUuids.length === 0) {
      return null;
    }

    const emittedNumbers = new Set<number>();
    const markers: string[] = [];

    for (const uuid of extractedUuids) {
      if (!chunkMap.has(uuid)) {
        strippedCount += 1;
        continue;
      }

      let citationNumber = assignedNumbers.get(uuid);
      if (citationNumber === undefined) {
        citationNumber = orderedChunkIds.length + 1;
        assignedNumbers.set(uuid, citationNumber);
        orderedChunkIds.push(uuid);
      }

      validCount += 1;
      if (!emittedNumbers.has(citationNumber)) {
        emittedNumbers.add(citationNumber);
        markers.push(`[${citationNumber}]`);
      }
    }

    return markers.join("");
  }

  function push(delta: string): string {
    if (!delta) {
      return "";
    }

    // Fast path: not currently buffering and delta contains no opening bracket.
    if (buffer === null && !delta.includes("[")) {
      renderedParts.push(delta);
      return delta;
    }

    let emitted = "";

    for (let i = 0; i < delta.length; i += 1) {
      const ch = delta[i];

      if (buffer === null) {
        if (ch === "[") {
          buffer = "[";
        } else {
          emitted += ch;
        }
        continue;
      }

      // Currently buffering inside a potential `[...]` citation.
      if (ch === "\n") {
        emitted += buffer + ch;
        buffer = null;
        continue;
      }

      if (ch === "[") {
        // Nested opening bracket cannot be a valid UUID citation; flush previous buffer and restart.
        emitted += buffer;
        buffer = "[";
        continue;
      }

      if (ch === "]") {
        const inner = buffer.slice(1);
        const resolved = resolveBracketContent(inner);
        if (resolved === null) {
          emitted += buffer + "]";
        } else {
          emitted += resolved;
        }
        buffer = null;
        continue;
      }

      buffer += ch;
      const limit = UUID_LIST_PARTIAL_REGEX.test(buffer.slice(1))
        ? MAX_UUID_LIST_BUFFER_CHARS
        : MAX_BRACKET_BUFFER_CHARS;
      if (buffer.length >= limit) {
        emitted += buffer;
        buffer = null;
      }
    }

    if (emitted) {
      renderedParts.push(emitted);
    }
    return emitted;
  }

  function flush(): string {
    if (buffer === null) {
      return "";
    }
    const remaining = buffer;
    buffer = null;
    renderedParts.push(remaining);
    return remaining;
  }

  function getResult(): CitationValidationResult {
    const citations: RenderedCitation[] = orderedChunkIds.map((uuid, idx) => {
      const chunk = chunkMap.get(uuid)!;
      return {
        index: idx + 1,
        chunkId: chunk.id,
        sourceId: chunk.sourceId,
        sourceTitle: chunk.sourceTitle,
        sourceType: chunk.sourceType,
        sourceUrl: chunk.sourceUrl,
        accessLevel: chunk.accessLevel,
        chunkIndex: chunk.chunkIndex,
        locator: chunk.locator,
        snippet: buildSnippet(chunk.content),
        content: chunk.content,
        metadata: chunk.metadata,
        cosineSimilarity: chunk.cosineSimilarity,
        ftsScore: chunk.ftsScore,
        rrfScore: chunk.rrfScore,
      };
    });

    return {
      renderedText: renderedParts.join(""),
      citations,
      strippedCount,
      validCount,
    };
  }

  return {
    push,
    flush,
    getResult,
  };
}

/**
 * Single-source-of-truth non-streaming citation validator backed by `createCitationStreamParser`.
 */
export function validateCitations(
  rawText: string,
  retrievedChunks: Iterable<RetrievedChunk>,
): CitationValidationResult {
  const parser = createCitationStreamParser(retrievedChunks);
  parser.push(rawText);
  parser.flush();
  return parser.getResult();
}
