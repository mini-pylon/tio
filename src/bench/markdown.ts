import fs from "node:fs";
import path from "node:path";
import { ansi, sanitizeTerminalText, wrapPlainText } from "../tui/ansi.ts";
import type { SourceExcerpt } from "./review.ts";

export type DocViewMode = "rendered" | "raw";

export type BlockKind =
  | "blank"
  | "heading"
  | "paragraph"
  | "list"
  | "quote"
  | "code"
  | "table"
  | "rule";

export interface RenderedDocLine {
  /** Styled ANSI text (without gutter/padding) */
  styled: string;
  /** Plain text for search & preview */
  plain: string;
  /** Exact 1-based source line range represented by this rendered row */
  startLine: number;
  endLine: number;
  /** Enclosing block range for `Tab` scope expansion */
  blockStartLine: number;
  blockEndLine: number;
  blockKind: BlockKind;
  /** Nearest preceding Markdown heading (e.g. "## Token Refresh") */
  section?: string;
}

export interface TocEntry {
  level: number;
  title: string;
  rawHeading: string;
  sourceLine: number;
  renderedRow: number;
}

export interface ParsedDocument {
  rawLines: string[];
  rows: RenderedDocLine[];
  toc: TocEntry[];
}

export interface MarkdownFileEntry {
  relPath: string;
  fullPath: string;
  mtimeMs: number;
  sizeBytes: number;
}

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  ".plank",
]);

export function discoverMarkdownFiles(
  rootDir: string,
  sortMode: "name" | "modified" = "name",
): MarkdownFileEntry[] {
  const found: MarkdownFileEntry[] = [];
  const MAX_FILES = 300;

  const walk = (dir: string, depth: number) => {
    if (found.length >= MAX_FILES || depth > 5) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_FILES) return;
      if (entry.name.startsWith(".") && entry.name !== ".tio") continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && /\.(md|mdx|markdown)$/i.test(entry.name)) {
        try {
          const stat = fs.statSync(fullPath);
          found.push({
            relPath: path.relative(rootDir, fullPath) || entry.name,
            fullPath,
            mtimeMs: stat.mtimeMs,
            sizeBytes: stat.size,
          });
        } catch {
          // ignore unreadable
        }
      }
    }
  };

  walk(rootDir, 0);

  if (sortMode === "modified") {
    return found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));
  }

  return found.sort((a, b) => {
    const aReadme = /^readme\.md$/i.test(path.basename(a.relPath)) ? 0 : 1;
    const bReadme = /^readme\.md$/i.test(path.basename(b.relPath)) ? 0 : 1;
    if (aReadme !== bReadme) return aReadme - bReadme;
    return a.relPath.localeCompare(b.relPath);
  });
}

function styleInlineMarkdown(text: string): string {
  // Style inline `code`, **bold**, *italic*, and [label](url) cleanly without raw markers
  let out = text;
  const codeChips: string[] = [];
  out = out.replace(/`([^`]+)`/g, (_m, inner: string) => {
    const idx = codeChips.length;
    codeChips.push(`\x1b[38;2;209;199;162m${inner}\x1b[0m`);
    return `\x00CODE${idx}\x00`;
  });

  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => {
    const shortUrl = url.length > 42 ? `${url.slice(0, 41)}…` : url;
    return `\x1b[38;2;162;190;190m${label}\x1b[0m \x1b[38;2;118;118;118m(${shortUrl})\x1b[0m`;
  });

  out = out.replace(/\*\*([^*\n]+)\*\*/g, (_m, inner: string) => ansi.bold(ansi.fg.brightWhite(inner)));
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,;:!?])/g, (_m, pre: string, inner: string) => {
    return `${pre}\x1b[3m${inner}\x1b[0m`;
  });

  out = out.replace(/\x00CODE(\d+)\x00/g, (_m, idxStr: string) => codeChips[Number(idxStr)] ?? "");
  return out;
}

function stripInlineMarkdownPlain(text: string): string {
  return text
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,;:!?])/g, "$1$2");
}

function styleCodeLine(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) {
    return `\x1b[38;2;118;118;118m${line}\x1b[0m`;
  }
  return `\x1b[38;2;209;199;162m${line}\x1b[0m`;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  return /^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(trimmed);
}

function parseTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

/**
 * Renders Markdown (or raw source) into display rows with exact 1-based source
 * line anchoring and block boundaries so highlights stay locked across resizes
 * and view switches (`m`).
 */
export const MAX_BENCH_DOC_BYTES = 2 * 1024 * 1024;

export function readBoundedTextFile(
  filePath: string,
  maxBytes = MAX_BENCH_DOC_BYTES,
): { ok: true; text: string; mtimeMs: number; truncated: boolean } | { ok: false; error: string } {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { ok: false, error: `"${path.basename(filePath)}" is not a regular file.` };
    }
    const fd = fs.openSync(filePath, "r");
    let buf: Buffer;
    try {
      const toRead = Math.min(stat.size, maxBytes);
      buf = Buffer.alloc(toRead);
      if (toRead > 0) {
        fs.readSync(fd, buf, 0, toRead, 0);
      }
    } finally {
      fs.closeSync(fd);
    }
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
      return { ok: false, error: `Refusing to open binary file "${path.basename(filePath)}".` };
    }
    const truncated = stat.size > maxBytes;
    const body = buf.toString("utf8");
    return {
      ok: true,
      text: truncated
        ? `${body}\n\n> [Truncated at ${Math.round(maxBytes / 1024)} KB — full file is ${Math.round(stat.size / 1024)} KB]`
        : body,
      mtimeMs: stat.mtimeMs,
      truncated,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function renderMarkdownDocument(
  rawText: string,
  width: number,
  mode: DocViewMode = "rendered",
): ParsedDocument {
  const safeWidth = Math.max(24, width);
  const rawLines = sanitizeTerminalText(rawText).split("\n");
  const rows: RenderedDocLine[] = [];
  const toc: TocEntry[] = [];

  if (mode === "raw") {
    let currentSection: string | undefined;
    for (let i = 0; i < rawLines.length; i++) {
      const lineNo = i + 1;
      const raw = rawLines[i];
      const hm = raw.match(/^(#{1,6})\s+(.+)$/);
      if (hm) {
        currentSection = raw.trim();
        toc.push({
          level: hm[1].length,
          title: hm[2].trim(),
          rawHeading: raw.trim(),
          sourceLine: lineNo,
          renderedRow: rows.length,
        });
      }
      const wrapped = wrapPlainText(raw, safeWidth);
      for (const part of wrapped) {
        const styled = hm
          ? ansi.bold(ansi.fg.brightWhite(part))
          : raw.trimStart().startsWith("```")
            ? ansi.fg.cyan(part)
            : ansi.fg.softWhite(part);
        rows.push({
          styled,
          plain: part,
          startLine: lineNo,
          endLine: lineNo,
          blockStartLine: lineNo,
          blockEndLine: lineNo,
          blockKind: raw.trim() === "" ? "blank" : hm ? "heading" : "paragraph",
          section: currentSection,
        });
      }
    }
    return { rawLines, rows, toc };
  }

  let i = 0;
  let currentSection: string | undefined;

  while (i < rawLines.length) {
    const line = rawLines[i];
    const lineNo = i + 1;

    // 1. Blank line
    if (line.trim() === "") {
      rows.push({
        styled: "",
        plain: "",
        startLine: lineNo,
        endLine: lineNo,
        blockStartLine: lineNo,
        blockEndLine: lineNo,
        blockKind: "blank",
        section: currentSection,
      });
      i++;
      continue;
    }

    // 2. Fenced code block
    const fenceMatch = line.match(/^(\s*)(```+|~~~+)(.*)$/);
    if (fenceMatch) {
      const fence = fenceMatch[2];
      const lang = fenceMatch[3].trim();
      const blockStart = lineNo;
      let endIdx = i + 1;
      while (endIdx < rawLines.length && !rawLines[endIdx].trimStart().startsWith(fence)) {
        endIdx++;
      }
      const blockEnd = Math.min(rawLines.length, endIdx + 1);
      const label = lang ? `─── ${lang} ` : "─── ";
      const barLen = Math.max(4, Math.min(safeWidth - label.length, 40));
      rows.push({
        styled: `\x1b[38;2;108;140;213m${label}${"─".repeat(barLen)}\x1b[0m`,
        plain: lang || "code",
        startLine: blockStart,
        endLine: blockStart,
        blockStartLine: blockStart,
        blockEndLine: blockEnd,
        blockKind: "code",
        section: currentSection,
      });

      for (let c = i + 1; c < Math.min(endIdx, rawLines.length); c++) {
        const codeLineNo = c + 1;
        const wrapped = wrapPlainText(rawLines[c], Math.max(16, safeWidth - 2));
        for (const seg of wrapped) {
          rows.push({
            styled: `  ${styleCodeLine(seg)}`,
            plain: seg,
            startLine: codeLineNo,
            endLine: codeLineNo,
            blockStartLine: blockStart,
            blockEndLine: blockEnd,
            blockKind: "code",
            section: currentSection,
          });
        }
      }

      i = endIdx < rawLines.length ? endIdx + 1 : rawLines.length;
      continue;
    }

    // 3. Heading
    const headMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headMatch) {
      const level = headMatch[1].length;
      const titleText = headMatch[2].trim();
      currentSection = `${headMatch[1]} ${titleText}`;
      toc.push({
        level,
        title: titleText,
        rawHeading: currentSection,
        sourceLine: lineNo,
        renderedRow: rows.length,
      });
      const prefix = level === 1 ? "" : `${headMatch[1]} `;
      const wrapped = wrapPlainText(`${prefix}${titleText}`, safeWidth);
      for (const seg of wrapped) {
        const styled =
          level === 1
            ? ansi.bold(`\x1b[38;2;238;240;245m${seg}\x1b[0m`)
            : level === 2
              ? ansi.bold(`\x1b[38;2;163;177;196m${seg}\x1b[0m`)
              : level === 3
                ? ansi.bold(`\x1b[38;2;180;180;180m${seg}\x1b[0m`)
                : `\x1b[38;2;191;180;143m${seg}\x1b[0m`;
        rows.push({
          styled,
          plain: seg,
          startLine: lineNo,
          endLine: lineNo,
          blockStartLine: lineNo,
          blockEndLine: lineNo,
          blockKind: "heading",
          section: currentSection,
        });
      }
      if (level === 1) {
        const rule = "─".repeat(Math.min(safeWidth, Math.max(12, titleText.length + 4)));
        rows.push({
          styled: `\x1b[38;2;72;72;72m${rule}\x1b[0m`,
          plain: "",
          startLine: lineNo,
          endLine: lineNo,
          blockStartLine: lineNo,
          blockEndLine: lineNo,
          blockKind: "heading",
          section: currentSection,
        });
      }
      i++;
      continue;
    }

    // 4. Horizontal rule
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      rows.push({
        styled: `\x1b[38;2;72;72;72m${"─".repeat(Math.min(safeWidth, 64))}\x1b[0m`,
        plain: "---",
        startLine: lineNo,
        endLine: lineNo,
        blockStartLine: lineNo,
        blockEndLine: lineNo,
        blockKind: "rule",
        section: currentSection,
      });
      i++;
      continue;
    }

    // 5. Markdown table
    if (
      line.includes("|") &&
      i + 1 < rawLines.length &&
      isTableSeparator(rawLines[i + 1])
    ) {
      const blockStart = lineNo;
      let endIdx = i + 2;
      while (
        endIdx < rawLines.length &&
        rawLines[endIdx].trim() !== "" &&
        rawLines[endIdx].includes("|")
      ) {
        endIdx++;
      }
      const blockEnd = endIdx;
      const headerCells = parseTableCells(rawLines[i]);
      const bodyRows: Array<{ lineNo: number; cells: string[] }> = [];
      for (let r = i + 2; r < endIdx; r++) {
        bodyRows.push({ lineNo: r + 1, cells: parseTableCells(rawLines[r]) });
      }
      const colCount = Math.max(
        headerCells.length,
        ...bodyRows.map((r) => r.cells.length),
      );
      const sepWidth = Math.max(0, (colCount - 1) * 3);
      const maxColW = Math.max(8, Math.floor((safeWidth - sepWidth) / Math.max(1, colCount)));
      const colWidths = Array.from({ length: colCount }, (_, colIdx) => {
        const longest = Math.max(
          (headerCells[colIdx] ?? "").length,
          ...bodyRows.map((r) => (r.cells[colIdx] ?? "").length),
        );
        return Math.min(maxColW, Math.max(4, longest));
      });

      const formatCells = (cells: string[], isHeader: boolean) => {
        const plainCols = colWidths.map((w, c) => {
          const text = stripInlineMarkdownPlain(cells[c] ?? "");
          return text.length > w ? `${text.slice(0, Math.max(1, w - 1))}…` : text.padEnd(w);
        });
        const plain = plainCols.join(" │ ");
        const styled = isHeader
          ? plainCols.map((c) => ansi.bold(ansi.fg.brightWhite(c))).join("\x1b[38;2;80;80;80m │ \x1b[0m")
          : plainCols.map((c) => ansi.fg.softWhite(c)).join("\x1b[38;2;80;80;80m │ \x1b[0m");
        return { plain, styled };
      };

      const hdr = formatCells(headerCells, true);
      rows.push({
        styled: hdr.styled,
        plain: hdr.plain,
        startLine: blockStart,
        endLine: blockStart,
        blockStartLine: blockStart,
        blockEndLine: blockEnd,
        blockKind: "table",
        section: currentSection,
      });
      const divPlain = colWidths.map((w) => "─".repeat(w)).join("─┼─");
      rows.push({
        styled: `\x1b[38;2;80;80;80m${divPlain}\x1b[0m`,
        plain: "",
        startLine: blockStart + 1,
        endLine: blockStart + 1,
        blockStartLine: blockStart,
        blockEndLine: blockEnd,
        blockKind: "table",
        section: currentSection,
      });
      for (const br of bodyRows) {
        const formatted = formatCells(br.cells, false);
        rows.push({
          styled: formatted.styled,
          plain: formatted.plain,
          startLine: br.lineNo,
          endLine: br.lineNo,
          blockStartLine: blockStart,
          blockEndLine: blockEnd,
          blockKind: "table",
          section: currentSection,
        });
      }

      i = endIdx;
      continue;
    }

    // 6. Blockquote
    if (/^\s*>\s?/.test(line)) {
      const blockStart = lineNo;
      let endIdx = i;
      while (endIdx < rawLines.length && /^\s*>\s?/.test(rawLines[endIdx])) {
        endIdx++;
      }
      const blockEnd = endIdx;
      for (let q = i; q < endIdx; q++) {
        const qLineNo = q + 1;
        const inner = rawLines[q].replace(/^\s*>\s?/, "");
        const wrapped = wrapPlainText(inner, Math.max(16, safeWidth - 3));
        for (const seg of wrapped) {
          rows.push({
            styled: `\x1b[38;2;108;140;213m│\x1b[0m \x1b[38;2;164;164;164m${styleInlineMarkdown(seg)}\x1b[0m`,
            plain: seg,
            startLine: qLineNo,
            endLine: qLineNo,
            blockStartLine: blockStart,
            blockEndLine: blockEnd,
            blockKind: "quote",
            section: currentSection,
          });
        }
      }
      i = endIdx;
      continue;
    }

    // 7. Bullet or numbered list block
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const blockStart = lineNo;
      let endIdx = i;
      while (
        endIdx < rawLines.length &&
        rawLines[endIdx].trim() !== "" &&
        (/^\s*(?:[-*+]|\d+\.)\s+/.test(rawLines[endIdx]) || /^\s{2,}/.test(rawLines[endIdx]))
      ) {
        endIdx++;
      }
      const blockEnd = endIdx;

      for (let l = i; l < endIdx; l++) {
        const lNo = l + 1;
        const raw = rawLines[l];
        const m = raw.match(/^(\s*)(?:([-*+])|(\d+\.))\s+(.*)$/);
        if (m) {
          const indent = " ".repeat(Math.min(6, m[1].length));
          const marker = m[2] ? "•" : m[3];
          const body = m[4];
          const prefixLen = indent.length + marker.length + 1;
          const wrapped = wrapPlainText(body, Math.max(16, safeWidth - prefixLen));
          for (let w = 0; w < wrapped.length; w++) {
            const lead =
              w === 0
                ? `${indent}\x1b[38;2;143;158;179m${marker}\x1b[0m `
                : " ".repeat(prefixLen);
            rows.push({
              styled: `${lead}${styleInlineMarkdown(wrapped[w])}`,
              plain: stripInlineMarkdownPlain(wrapped[w]),
              startLine: lNo,
              endLine: lNo,
              blockStartLine: blockStart,
              blockEndLine: blockEnd,
              blockKind: "list",
              section: currentSection,
            });
          }
        } else {
          const trimmed = raw.trim();
          const wrapped = wrapPlainText(trimmed, Math.max(16, safeWidth - 4));
          for (const seg of wrapped) {
            rows.push({
              styled: `    ${styleInlineMarkdown(seg)}`,
              plain: stripInlineMarkdownPlain(seg),
              startLine: lNo,
              endLine: lNo,
              blockStartLine: blockStart,
              blockEndLine: blockEnd,
              blockKind: "list",
              section: currentSection,
            });
          }
        }
      }
      i = endIdx;
      continue;
    }

    // 8. Paragraph block (consecutive non-special lines)
    const blockStart = lineNo;
    let endIdx = i;
    while (
      endIdx < rawLines.length &&
      rawLines[endIdx].trim() !== "" &&
      !/^#{1,6}\s+/.test(rawLines[endIdx]) &&
      !/^\s*(```+|~~~+)/.test(rawLines[endIdx]) &&
      !/^\s*>\s?/.test(rawLines[endIdx]) &&
      !/^\s*(?:[-*+]|\d+\.)\s+/.test(rawLines[endIdx]) &&
      !/^\s*(?:[-*_]\s*){3,}$/.test(rawLines[endIdx])
    ) {
      endIdx++;
    }
    const blockEnd = endIdx;
    for (let p = i; p < endIdx; p++) {
      const pNo = p + 1;
      const wrapped = wrapPlainText(rawLines[p], safeWidth);
      for (const seg of wrapped) {
        rows.push({
          styled: styleInlineMarkdown(seg),
          plain: stripInlineMarkdownPlain(seg),
          startLine: pNo,
          endLine: pNo,
          blockStartLine: blockStart,
          blockEndLine: blockEnd,
          blockKind: "paragraph",
          section: currentSection,
        });
      }
    }
    i = endIdx;
  }

  return { rawLines, rows, toc };
}

export function extractSourceExcerpt(
  doc: ParsedDocument,
  documentPath: string,
  startLine: number,
  endLine: number,
): SourceExcerpt {
  const s = Math.max(1, Math.min(startLine, endLine));
  const e = Math.min(doc.rawLines.length, Math.max(startLine, endLine));
  const slice = doc.rawLines.slice(s - 1, e);
  const text = slice.join("\n").trimEnd();
  const preview =
    slice
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" ")
      .slice(0, 120) || `(line ${s})`;

  const matchingRow = doc.rows.find((r) => r.startLine >= s && r.startLine <= e);
  return {
    documentPath,
    startLine: s,
    endLine: e,
    text,
    preview,
    section: matchingRow?.section,
  };
}
