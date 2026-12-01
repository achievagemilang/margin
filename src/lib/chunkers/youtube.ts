import { computeChunkHash, estimateTokens } from "./markdown";

export interface TranscriptCue {
  startSeconds: number;
  text: string;
}

export interface YoutubeChunkMetadata {
  startSeconds?: number;
  endSeconds?: number;
  timestampParam?: string;
}

export interface YoutubeChunk {
  chunkIndex: number;
  locator: string;
  content: string;
  embedText: string;
  contentHash: string;
  tokenEstimate: number;
  metadata: YoutubeChunkMetadata;
}

export interface YoutubeChunkerInput {
  transcript?: string;
  sourceUrl?: string;
  documentTitle?: string;
  windowSeconds?: number;
  maxTokens?: number;
  overlapTokens?: number;
  captionFetchTimeoutMs?: number;
}

export class YoutubeTranscriptError extends Error {
  readonly code: "YOUTUBE_TRANSCRIPT_UNAVAILABLE" | "INVALID_YOUTUBE_INPUT";

  constructor(code: "YOUTUBE_TRANSCRIPT_UNAVAILABLE" | "INVALID_YOUTUBE_INPUT", message: string) {
    super(message);
    this.name = "YoutubeTranscriptError";
    this.code = code;
  }
}

const DEFAULT_WINDOW_SECONDS = 120;
const DEFAULT_MAX_TOKENS = 500;
const DEFAULT_OVERLAP_TOKENS = 50;
const CHARS_PER_TOKEN = 4;
const DEFAULT_CAPTION_TIMEOUT_MS = 8_000;
const VIDEO_ID_REGEX = /^[A-Za-z0-9_-]{11}$/;

function normalizeText(raw: string): string {
  return raw.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

export function formatTimestamp(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function parseTimestampToSeconds(raw: string): number | null {
  const parts = raw.split(":").map((part) => Number(part));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  if (parts.length === 2) {
    const [minutes, seconds] = parts;
    if (seconds >= 60) return null;
    return minutes * 60 + seconds;
  }
  if (parts.length === 3) {
    const [hours, minutes, seconds] = parts;
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3600 + minutes * 60 + seconds;
  }
  return null;
}

export function extractYoutubeVideoId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");

    if (host === "youtu.be") {
      const candidate = parsed.pathname.split("/").filter(Boolean)[0] ?? "";
      return VIDEO_ID_REGEX.test(candidate) ? candidate : null;
    }

    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      if (parsed.pathname === "/watch") {
        const v = parsed.searchParams.get("v") ?? "";
        return VIDEO_ID_REGEX.test(v) ? v : null;
      }
      const segments = parsed.pathname.split("/").filter(Boolean);
      if (
        segments.length >= 2 &&
        (segments[0] === "embed" || segments[0] === "shorts" || segments[0] === "live")
      ) {
        return VIDEO_ID_REGEX.test(segments[1]) ? segments[1] : null;
      }
    }

    return null;
  } catch {
    return null;
  }
}

export function normalizeYoutubeUrl(rawUrl: string): string | null {
  const videoId = extractYoutubeVideoId(rawUrl);
  if (!videoId) return null;
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/**
 * Safely appends `?t=<seconds>s` (or `&t=<seconds>s` if query params already exist)
 * to any valid YouTube watch or share URL.
 */
export function buildYoutubeDeepLink(sourceUrl: string, startSeconds: number): string {
  const parsed = new URL(sourceUrl);
  parsed.searchParams.set("t", `${Math.max(0, Math.floor(startSeconds))}s`);
  return parsed.toString();
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Best-effort YouTube caption fetcher with strict timeout.
 * Falls back cleanly via `YoutubeTranscriptError` so callers can instruct users
 * to paste transcript text directly.
 */
export async function fetchYoutubeCaptions(
  videoUrl: string,
  timeoutMs = DEFAULT_CAPTION_TIMEOUT_MS,
): Promise<TranscriptCue[]> {
  const canonicalUrl = normalizeYoutubeUrl(videoUrl);
  if (!canonicalUrl) {
    throw new YoutubeTranscriptError(
      "INVALID_YOUTUBE_INPUT",
      "Invalid YouTube URL. Provide a valid youtube.com or youtu.be link, or paste the transcript text directly.",
    );
  }

  let html: string;
  try {
    const response = await fetch(canonicalUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; MarginSecondBrain/1.0)",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      throw new YoutubeTranscriptError(
        "YOUTUBE_TRANSCRIPT_UNAVAILABLE",
        `YouTube returned HTTP ${response.status} while fetching captions. Paste the transcript text directly as a fallback.`,
      );
    }

    html = await response.text();
  } catch (error) {
    if (error instanceof YoutubeTranscriptError) throw error;
    throw new YoutubeTranscriptError(
      "YOUTUBE_TRANSCRIPT_UNAVAILABLE",
      "Timed out or failed while fetching YouTube captions. Paste the transcript text directly as a fallback.",
    );
  }

  const tracksMatch = html.match(/"captionTracks"\s*:\s*(\[[\s\S]*?\])/);
  if (!tracksMatch) {
    throw new YoutubeTranscriptError(
      "YOUTUBE_TRANSCRIPT_UNAVAILABLE",
      "No captions were found for this YouTube video. Paste the transcript text directly as a fallback.",
    );
  }

  let tracks: Array<{ baseUrl?: string; languageCode?: string }>;
  try {
    tracks = JSON.parse(tracksMatch[1]) as Array<{ baseUrl?: string; languageCode?: string }>;
  } catch {
    throw new YoutubeTranscriptError(
      "YOUTUBE_TRANSCRIPT_UNAVAILABLE",
      "Unable to parse YouTube caption metadata. Paste the transcript text directly as a fallback.",
    );
  }

  const preferredTrack =
    tracks.find((t) => t.languageCode?.toLowerCase().startsWith("en") && t.baseUrl) ??
    tracks.find((t) => Boolean(t.baseUrl));

  if (!preferredTrack?.baseUrl) {
    throw new YoutubeTranscriptError(
      "YOUTUBE_TRANSCRIPT_UNAVAILABLE",
      "No usable caption track URL found for this YouTube video. Paste the transcript text directly.",
    );
  }

  let captionXml: string;
  try {
    const trackResp = await fetch(preferredTrack.baseUrl, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!trackResp.ok) {
      throw new YoutubeTranscriptError(
        "YOUTUBE_TRANSCRIPT_UNAVAILABLE",
        `Failed to download YouTube caption track (HTTP ${trackResp.status}). Paste the transcript text directly.`,
      );
    }
    captionXml = await trackResp.text();
  } catch (error) {
    if (error instanceof YoutubeTranscriptError) throw error;
    throw new YoutubeTranscriptError(
      "YOUTUBE_TRANSCRIPT_UNAVAILABLE",
      "Timed out downloading YouTube caption track. Paste the transcript text directly as a fallback.",
    );
  }

  const cues: TranscriptCue[] = [];
  const textTagRegex = /<text\b[^>]*\bstart="([0-9.]+)"[^>]*>([\s\S]*?)<\/text>/g;
  let match: RegExpExecArray | null = textTagRegex.exec(captionXml);
  while (match !== null) {
    const startSeconds = Math.floor(Number(match[1]));
    const text = decodeHtmlEntities(match[2]);
    if (Number.isFinite(startSeconds) && text) {
      cues.push({ startSeconds: Math.max(0, startSeconds), text });
    }
    match = textTagRegex.exec(captionXml);
  }

  if (cues.length === 0) {
    throw new YoutubeTranscriptError(
      "YOUTUBE_TRANSCRIPT_UNAVAILABLE",
      "YouTube caption track was empty. Paste the transcript text directly as a fallback.",
    );
  }

  return cues;
}

/**
 * Parses pasted transcript text in common timestamped formats:
 * - `[01:23] Text`, `[01:02:03] Text`
 * - `01:23 Text`, `01:23 - Text`
 * - YouTube copy-paste format (`0:00` on its own line followed by caption text)
 * - SRT / WebVTT cue lines (`00:01:23,000 --> 00:01:26,000`)
 *
 * Falls back to `isTimestamped: false` for plain un-timestamped transcripts.
 */
export function parseTranscriptText(rawText: string): {
  isTimestamped: boolean;
  cues: TranscriptCue[];
} {
  const normalized = normalizeText(rawText);
  if (!normalized) {
    return { isTimestamped: false, cues: [] };
  }

  const lines = normalized.split("\n");
  const cues: TranscriptCue[] = [];
  let pendingTimestamp: number | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line === "WEBVTT") continue;

    // Skip numeric SRT cue indices right before an arrow timestamp
    if (/^\d+$/.test(line) && i + 1 < lines.length && lines[i + 1].includes("-->")) {
      continue;
    }

    // SRT / WebVTT range line: 00:01:23,000 --> 00:01:26,000
    const srtMatch = line.match(/^(\d{1,2}:\d{2}(?::\d{2})?)[.,]\d{3}\s*-->/);
    if (srtMatch) {
      pendingTimestamp = parseTimestampToSeconds(srtMatch[1]);
      continue;
    }

    // Inline timestamp: [01:23] text | 01:23 - text | 01:23 text
    const inlineMatch = line.match(
      /^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?(?:\s*[-–—:]\s*|\s+)(.+)$/,
    );
    if (inlineMatch) {
      const seconds = parseTimestampToSeconds(inlineMatch[1]);
      const text = inlineMatch[2].trim();
      if (seconds !== null && text) {
        cues.push({ startSeconds: seconds, text });
        pendingTimestamp = null;
        continue;
      }
    }

    // Standalone timestamp line (YouTube's native copy-paste transcript format)
    const standaloneMatch = line.match(/^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?$/);
    if (standaloneMatch) {
      const seconds = parseTimestampToSeconds(standaloneMatch[1]);
      if (seconds !== null) {
        pendingTimestamp = seconds;
        continue;
      }
    }

    // Plain line belonging to the most recent standalone/SRT timestamp
    if (pendingTimestamp !== null) {
      cues.push({ startSeconds: pendingTimestamp, text: line });
      pendingTimestamp = null;
    } else if (cues.length > 0) {
      // Continuation line of the previous cue
      cues[cues.length - 1] = {
        ...cues[cues.length - 1],
        text: `${cues[cues.length - 1].text} ${line}`.trim(),
      };
    }
  }

  if (cues.length >= 1) {
    return { isTimestamped: true, cues };
  }

  return { isTimestamped: false, cues: [] };
}

function splitPlainTranscript(text: string, maxChars: number, overlapChars: number): string[] {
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
    if (piece) parts.push(piece);
    if (end >= text.length) break;
    cursor = Math.max(end - overlapChars, cursor + step);
  }

  return parts;
}

/**
 * Chunks a YouTube transcript (pasted text or URL-fetched captions) into ~2-minute
 * windows capped at ~500 tokens, storing clean `00:00-02:00` locators and
 * `{ startSeconds, endSeconds, timestampParam: "?t=<seconds>s" }` metadata.
 */
export async function chunkYoutube(input: YoutubeChunkerInput): Promise<YoutubeChunk[]> {
  const windowSeconds = Math.max(30, input.windowSeconds ?? DEFAULT_WINDOW_SECONDS);
  const maxTokens = input.maxTokens ?? DEFAULT_MAX_TOKENS;
  const overlapTokens = Math.min(
    input.overlapTokens ?? DEFAULT_OVERLAP_TOKENS,
    Math.floor(maxTokens / 2),
  );
  const maxChars = maxTokens * CHARS_PER_TOKEN;
  const overlapChars = overlapTokens * CHARS_PER_TOKEN;
  const titlePrefix = input.documentTitle?.normalize("NFC").trim() ?? "";

  const pastedText = input.transcript ? normalizeText(input.transcript) : "";
  let cues: TranscriptCue[] = [];
  let isTimestamped = false;

  if (pastedText) {
    const parsed = parseTranscriptText(pastedText);
    isTimestamped = parsed.isTimestamped;
    cues = parsed.cues;
  } else if (input.sourceUrl) {
    cues = await fetchYoutubeCaptions(
      input.sourceUrl,
      input.captionFetchTimeoutMs ?? DEFAULT_CAPTION_TIMEOUT_MS,
    );
    isTimestamped = true;
  } else {
    throw new YoutubeTranscriptError(
      "INVALID_YOUTUBE_INPUT",
      "Provide either a YouTube URL or pasted transcript text.",
    );
  }

  const seenHashes = new Set<string>();
  const chunks: YoutubeChunk[] = [];

  if (!isTimestamped) {
    const baseLocator = titlePrefix ? `${titlePrefix} > Transcript` : "Transcript";
    const pieces = splitPlainTranscript(pastedText, maxChars, overlapChars);
    for (const rawPiece of pieces) {
      const content = rawPiece.normalize("NFC").trim();
      if (!content) continue;
      const contentHash = computeChunkHash(baseLocator, content);
      if (seenHashes.has(contentHash)) continue;
      seenHashes.add(contentHash);
      chunks.push({
        chunkIndex: chunks.length,
        locator: baseLocator,
        content,
        embedText: `${baseLocator}\n\n${content}`,
        contentHash,
        tokenEstimate: estimateTokens(content),
        metadata: {},
      });
    }
    return chunks;
  }

  // Group timestamped cues into ~windowSeconds windows, flushing early if maxChars is exceeded.
  const sortedCues = [...cues].sort((a, b) => a.startSeconds - b.startSeconds);

  let windowStart = sortedCues[0].startSeconds;
  let windowEnd = sortedCues[0].startSeconds;
  let currentLines: string[] = [];
  let currentChars = 0;

  const flushWindow = (nextCueStart?: number) => {
    const content = normalizeText(currentLines.join("\n"));
    currentLines = [];
    currentChars = 0;
    if (!content) return;

    const effectiveEnd = Math.max(
      windowEnd,
      nextCueStart !== undefined && nextCueStart > windowStart
        ? Math.min(nextCueStart, windowStart + windowSeconds)
        : windowStart + windowSeconds,
    );

    const rangeLabel = `${formatTimestamp(windowStart)}-${formatTimestamp(effectiveEnd)}`;
    const locator = titlePrefix ? `${titlePrefix} > ${rangeLabel}` : rangeLabel;
    const contentHash = computeChunkHash(locator, content);
    if (seenHashes.has(contentHash)) return;
    seenHashes.add(contentHash);

    chunks.push({
      chunkIndex: chunks.length,
      locator,
      content,
      embedText: `${locator}\n\n${content}`,
      contentHash,
      tokenEstimate: estimateTokens(content),
      metadata: {
        startSeconds: windowStart,
        endSeconds: effectiveEnd,
        timestampParam: `?t=${windowStart}s`,
      },
    });
  };

  for (const cue of sortedCues) {
    const formattedLine = `[${formatTimestamp(cue.startSeconds)}] ${cue.text}`;
    const exceedsTimeWindow =
      currentLines.length > 0 && cue.startSeconds - windowStart >= windowSeconds;
    const exceedsTokenCap =
      currentLines.length > 0 && currentChars + formattedLine.length + 1 > maxChars;

    if (exceedsTimeWindow || exceedsTokenCap) {
      flushWindow(cue.startSeconds);
      windowStart = cue.startSeconds;
      windowEnd = cue.startSeconds;
    }

    if (formattedLine.length > maxChars) {
      // Edge case: single cue exceeds maxChars; split it cleanly while keeping its startSeconds.
      const subPieces = splitPlainTranscript(formattedLine, maxChars, overlapChars);
      for (const piece of subPieces) {
        currentLines = [piece];
        currentChars = piece.length;
        windowStart = cue.startSeconds;
        windowEnd = cue.startSeconds;
        flushWindow();
      }
      continue;
    }

    currentLines.push(formattedLine);
    currentChars += formattedLine.length + 1;
    windowEnd = Math.max(windowEnd, cue.startSeconds);
  }

  flushWindow();
  return chunks;
}
