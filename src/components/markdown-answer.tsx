"use client";

import { Fragment, type ReactNode } from "react";

export interface MarkdownAnswerProps {
  content: string;
  validCitationNumbers?: ReadonlySet<number>;
  activeCitationIndex?: number | null;
  onSelectCitation?: (index: number) => void;
}

function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Renders inline Markdown tokens strictly as React elements (never `dangerouslySetInnerHTML`).
 * Inline `code` spans are tokenized first so `[1]` inside code stays literal code.
 */
function renderInline(
  text: string,
  options: {
    validCitationNumbers?: ReadonlySet<number>;
    activeCitationIndex?: number | null;
    onSelectCitation?: (index: number) => void;
    keyPrefix: string;
  },
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Order matters: inline code first (prevents [n] conversion inside code),
  // then markdown links, bold, italic, and numeric citation chips [1]
  const tokenRegex =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(\[(\d+)\])/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = `${options.keyPrefix}-${partIdx++}`;

    if (match[1]) {
      // Inline code — never convert [n] inside code
      const codeBody = match[1].slice(1, -1);
      nodes.push(
        <code
          key={key}
          className="rounded border border-stone-200 bg-stone-100 px-1 py-0.5 font-mono text-[0.85em] text-stone-800"
        >
          {codeBody}
        </code>,
      );
    } else if (match[2]) {
      // Markdown link [label](url) — strictly http: or https: only
      const label = match[3];
      const href = match[4];
      if (isSafeHttpUrl(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="underline decoration-stone-400 underline-offset-2 hover:text-stone-950 hover:decoration-stone-900"
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(<Fragment key={key}>{label}</Fragment>);
      }
    } else if (match[5]) {
      // Bold
      nodes.push(
        <strong key={key} className="font-semibold text-stone-950">
          {renderInline(match[6], { ...options, keyPrefix: `${key}-b` })}
        </strong>,
      );
    } else if (match[7]) {
      // Italic
      nodes.push(
        <em key={key} className="italic">
          {renderInline(match[8], { ...options, keyPrefix: `${key}-i` })}
        </em>,
      );
    } else if (match[9]) {
      // Citation chip [n]
      const citationNum = Number(match[10]);
      const isKnown =
        !options.validCitationNumbers || options.validCitationNumbers.has(citationNum);

      if (isKnown && options.onSelectCitation) {
        const isActive = options.activeCitationIndex === citationNum;
        nodes.push(
          <button
            key={key}
            type="button"
            onClick={() => options.onSelectCitation?.(citationNum)}
            aria-label={`Inspect citation ${citationNum}`}
            className={`mx-0.5 inline-flex items-center rounded border px-1 py-0 font-mono text-[11px] font-medium leading-4 align-baseline transition-colors cursor-pointer ${
              isActive
                ? "border-stone-900 bg-stone-900 text-white"
                : "border-emerald-300 bg-emerald-50 text-emerald-900 hover:border-emerald-500 hover:bg-emerald-100"
            }`}
          >
            [{citationNum}]
          </button>,
        );
      } else {
        nodes.push(
          <span
            key={key}
            className="mx-0.5 inline-flex items-center rounded border border-stone-200 bg-stone-100 px-1 font-mono text-[11px] text-stone-600"
          >
            [{citationNum}]
          </span>,
        );
      }
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  return /^\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/**
 * Zero-dependency, XSS-safe React Markdown renderer with code-safe inline `[n]` citation chips.
 */
export function MarkdownAnswer({
  content,
  validCitationNumbers,
  activeCitationIndex,
  onSelectCitation,
}: MarkdownAnswerProps) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  const inlineOpts = {
    validCitationNumbers,
    activeCitationIndex,
    onSelectCitation,
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. Fenced code block (strictly literal — never convert [n] inside code)
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) {
        i += 1; // consume closing ```
      }
      blocks.push(
        <div
          key={`block-${blockKey++}`}
          className="my-3 overflow-x-auto rounded-md border border-stone-200 bg-stone-900 text-stone-100"
        >
          {lang && (
            <div className="border-b border-stone-800 px-3 py-1 font-mono text-[10px] uppercase tracking-wider text-stone-400">
              {lang}
            </div>
          )}
          <pre className="p-3 font-mono text-xs leading-relaxed">
            <code>{codeLines.join("\n")}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // 2. Heading
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2];
      const key = `block-${blockKey++}`;
      const rendered = renderInline(headingText, { ...inlineOpts, keyPrefix: key });
      if (level === 1) {
        blocks.push(
          <h2 key={key} className="mt-4 mb-2 text-lg font-semibold tracking-tight text-stone-950">
            {rendered}
          </h2>,
        );
      } else if (level === 2) {
        blocks.push(
          <h3 key={key} className="mt-4 mb-1.5 text-base font-semibold tracking-tight text-stone-950">
            {rendered}
          </h3>,
        );
      } else {
        blocks.push(
          <h4 key={key} className="mt-3 mb-1 text-sm font-semibold text-stone-900">
            {rendered}
          </h4>,
        );
      }
      i += 1;
      continue;
    }

    // 3. Simple pipe table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim().length > 0) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const key = `block-${blockKey++}`;
      blocks.push(
        <div key={key} className="my-3 overflow-x-auto rounded-md border border-stone-200">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="bg-stone-100/80 border-b border-stone-200">
              <tr>
                {headers.map((cell, idx) => (
                  <th key={`${key}-h-${idx}`} className="px-3 py-2 font-semibold text-stone-800">
                    {renderInline(cell, { ...inlineOpts, keyPrefix: `${key}-h-${idx}` })}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100 bg-white">
              {rows.map((row, rIdx) => (
                <tr key={`${key}-r-${rIdx}`}>
                  {headers.map((_, cIdx) => (
                    <td key={`${key}-r-${rIdx}-c-${cIdx}`} className="px-3 py-2 text-stone-700">
                      {renderInline(row[cIdx] ?? "", {
                        ...inlineOpts,
                        keyPrefix: `${key}-r-${rIdx}-c-${cIdx}`,
                      })}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // 4. Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const key = `block-${blockKey++}`;
      blocks.push(
        <blockquote
          key={key}
          className="my-3 border-l-2 border-stone-300 pl-3 text-sm italic text-stone-700"
        >
          {renderInline(quoteLines.join(" "), { ...inlineOpts, keyPrefix: key })}
        </blockquote>,
      );
      continue;
    }

    // 5. Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      const key = `block-${blockKey++}`;
      blocks.push(
        <ul key={key} className="my-2 list-disc space-y-1.5 pl-5 text-sm leading-6 text-stone-800">
          {items.map((item, idx) => (
            <li key={`${key}-li-${idx}`}>
              {renderInline(item, { ...inlineOpts, keyPrefix: `${key}-li-${idx}` })}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // 6. Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      const key = `block-${blockKey++}`;
      blocks.push(
        <ol
          key={key}
          className="my-2 list-decimal space-y-1.5 pl-5 text-sm leading-6 text-stone-800"
        >
          {items.map((item, idx) => (
            <li key={`${key}-oli-${idx}`}>
              {renderInline(item, { ...inlineOpts, keyPrefix: `${key}-oli-${idx}` })}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // 7. Paragraph (accumulate consecutive plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim().length > 0 &&
      !lines[i].trim().startsWith("```") &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith(">") &&
      !/^[-*+]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    const key = `block-${blockKey++}`;
    blocks.push(
      <p key={key} className="my-2.5 text-sm leading-7 text-stone-800">
        {renderInline(paraLines.join(" "), { ...inlineOpts, keyPrefix: key })}
      </p>,
    );
  }

  return <div className="space-y-1">{blocks}</div>;
}
