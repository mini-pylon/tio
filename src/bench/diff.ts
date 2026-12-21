import { spawnSync } from "node:child_process";
import { ansi, RESET, sanitizeTerminalText, wrapPlainText } from "../tui/ansi.ts";
import { BENCH_THEME } from "./chrome.ts";
import type { SourceExcerpt } from "./review.ts";

export type DiffRowKind = "file" | "hunk" | "add" | "del" | "context" | "meta";

export interface DiffFileSummary {
  path: string;
  added: number;
  removed: number;
  firstRow: number;
}

export interface RenderedDiffRow {
  styled: string;
  plain: string;
  rawDiffLine: string;
  documentPath: string;
  sourceLine: number;
  hunkHeader?: string;
  hunkStartRow: number;
  hunkEndRow: number;
  kind: DiffRowKind;
}

export interface ParsedDiff {
  files: DiffFileSummary[];
  rows: RenderedDiffRow[];
  totalAdded: number;
  totalRemoved: number;
}

export function loadGitUnifiedDiff(
  cwd: string,
  ref?: string,
): { ok: true; diffText: string; label: string } | { ok: false; error: string } {
  const cleanRef = ref?.trim();
  const runGit = (args: string[]) =>
    spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 8000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });

  const inside = runGit(["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0) {
    return {
      ok: false,
      error: `Not a git repository: ${cwd}`,
    };
  }

  if (cleanRef) {
    const res = runGit(["diff", "--no-color", "-U3", cleanRef]);
    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code;
      return {
        ok: false,
        error:
          code === "ENOBUFS"
            ? `git diff ${cleanRef} exceeded the 8 MB display limit.`
            : `git diff ${cleanRef} failed: ${res.error.message}`,
      };
    }
    if (res.status !== 0) {
      return {
        ok: false,
        error: res.stderr.trim() || `git diff ${cleanRef} failed`,
      };
    }
    return {
      ok: true,
      diffText: res.stdout,
      label: `diff ${cleanRef}`,
    };
  }

  // Try diff against HEAD (captures both staged + unstaged edits cleanly)
  const headCheck = runGit(["rev-parse", "--verify", "HEAD"]);
  if (headCheck.status === 0) {
    const res = runGit(["diff", "--no-color", "-U3", "HEAD"]);
    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code;
      return {
        ok: false,
        error:
          code === "ENOBUFS"
            ? "git diff HEAD exceeded the 8 MB display limit — try passing a narrower ref."
            : `git diff HEAD failed: ${res.error.message}`,
      };
    }
    if (res.status === 0) {
      return {
        ok: true,
        diffText: res.stdout,
        label: "working tree vs HEAD",
      };
    }
    return {
      ok: false,
      error: res.stderr.trim() || "git diff HEAD failed",
    };
  }

  // Fallback for unborn repo (staged + unstaged)
  const staged = runGit(["diff", "--no-color", "-U3", "--cached"]);
  const unstaged = runGit(["diff", "--no-color", "-U3"]);
  if (staged.error || unstaged.error) {
    const err = (staged.error ?? unstaged.error) as NodeJS.ErrnoException;
    return {
      ok: false,
      error:
        err.code === "ENOBUFS"
          ? "Working tree diff exceeded the 8 MB display limit."
          : `git diff failed: ${err.message}`,
    };
  }
  return {
    ok: true,
    diffText: [staged.stdout, unstaged.stdout].filter(Boolean).join("\n"),
    label: "working tree",
  };
}

export function parseUnifiedDiff(rawDiff: string, width: number): ParsedDiff {
  const safeW = Math.max(24, width);
  const lines = sanitizeTerminalText(rawDiff).split("\n");
  const files: DiffFileSummary[] = [];
  const rows: RenderedDiffRow[] = [];

  let currentFile = "";
  let currentFileSummary: DiffFileSummary | null = null;
  let currentHunkHeader: string | undefined;
  let currentHunkStart = 0;
  let newLineNo = 1;
  let oldLineNo = 1;
  let totalAdded = 0;
  let totalRemoved = 0;

  const finalizeHunk = () => {
    if (currentHunkStart >= 0 && currentHunkStart < rows.length) {
      const endRow = rows.length - 1;
      for (let r = currentHunkStart; r <= endRow; r++) {
        rows[r].hunkStartRow = currentHunkStart;
        rows[r].hunkEndRow = endRow;
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];

    // File header: diff --git a/foo b/foo
    if (raw.startsWith("diff --git ")) {
      finalizeHunk();
      const m = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
      currentFile = m ? m[2] : raw.slice("diff --git ".length).trim();
      currentHunkHeader = undefined;
      if (rows.length > 0) {
        rows.push({
          styled: "",
          plain: "",
          rawDiffLine: "",
          documentPath: currentFile,
          sourceLine: 1,
          hunkStartRow: rows.length,
          hunkEndRow: rows.length,
          kind: "meta",
        });
      }
      const firstRow = rows.length;
      currentFileSummary = { path: currentFile, added: 0, removed: 0, firstRow };
      files.push(currentFileSummary);
      const barLen = Math.max(4, Math.min(safeW - currentFile.length - 6, 40));
      rows.push({
        styled: `${BENCH_THEME.borderFocus}───${RESET} ${ansi.bold(BENCH_THEME.title + currentFile + RESET)} ${BENCH_THEME.border}${"─".repeat(barLen)}${RESET}`,
        plain: currentFile,
        rawDiffLine: raw,
        documentPath: currentFile,
        sourceLine: 1,
        hunkStartRow: firstRow,
        hunkEndRow: firstRow,
        kind: "file",
      });
      currentHunkStart = rows.length;
      continue;
    }

    if (
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ") ||
      raw.startsWith("new file mode") ||
      raw.startsWith("deleted file mode") ||
      raw.startsWith("similarity index") ||
      raw.startsWith("rename from ") ||
      raw.startsWith("rename to ")
    ) {
      if (raw.startsWith("+++ b/") && !currentFile) {
        currentFile = raw.slice(6).trim();
      }
      continue;
    }

    // Hunk header: @@ -oldStart,oldCount +newStart,newCount @@ optional context
    const hunkMatch = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunkMatch) {
      finalizeHunk();
      oldLineNo = Number(hunkMatch[1]);
      newLineNo = Number(hunkMatch[2]);
      currentHunkHeader = raw.trim();
      currentHunkStart = rows.length;
      const wrapped = wrapPlainText(currentHunkHeader, safeW);
      for (const seg of wrapped) {
        rows.push({
          styled: `${BENCH_THEME.accent}${seg}${RESET}`,
          plain: seg,
          rawDiffLine: raw,
          documentPath: currentFile || "diff",
          sourceLine: newLineNo,
          hunkHeader: currentHunkHeader,
          hunkStartRow: currentHunkStart,
          hunkEndRow: currentHunkStart,
          kind: "hunk",
        });
      }
      continue;
    }

    if (!currentFile && raw.trim() === "") continue;

    if (raw.startsWith("+")) {
      const lineNo = newLineNo++;
      totalAdded++;
      if (currentFileSummary) currentFileSummary.added++;
      const wrapped = wrapPlainText(raw, safeW);
      for (const seg of wrapped) {
        rows.push({
          styled: `${BENCH_THEME.sage}${seg}${RESET}`,
          plain: seg,
          rawDiffLine: raw,
          documentPath: currentFile || "diff",
          sourceLine: lineNo,
          hunkHeader: currentHunkHeader,
          hunkStartRow: currentHunkStart,
          hunkEndRow: rows.length,
          kind: "add",
        });
      }
    } else if (raw.startsWith("-")) {
      const lineNo = oldLineNo++;
      totalRemoved++;
      if (currentFileSummary) currentFileSummary.removed++;
      const wrapped = wrapPlainText(raw, safeW);
      for (const seg of wrapped) {
        rows.push({
          styled: `${BENCH_THEME.rose}${seg}${RESET}`,
          plain: seg,
          rawDiffLine: raw,
          documentPath: currentFile || "diff",
          sourceLine: lineNo,
          hunkHeader: currentHunkHeader,
          hunkStartRow: currentHunkStart,
          hunkEndRow: rows.length,
          kind: "del",
        });
      }
    } else if (raw.startsWith(" ")) {
      const lineNo = newLineNo++;
      oldLineNo++;
      const wrapped = wrapPlainText(raw, safeW);
      for (const seg of wrapped) {
        rows.push({
          styled: `${BENCH_THEME.text}${seg}${RESET}`,
          plain: seg,
          rawDiffLine: raw,
          documentPath: currentFile || "diff",
          sourceLine: lineNo,
          hunkHeader: currentHunkHeader,
          hunkStartRow: currentHunkStart,
          hunkEndRow: rows.length,
          kind: "context",
        });
      }
    } else if (raw.startsWith("\\ No newline")) {
      rows.push({
        styled: `${BENCH_THEME.muted}${raw}${RESET}`,
        plain: raw,
        rawDiffLine: raw,
        documentPath: currentFile || "diff",
        sourceLine: Math.max(1, newLineNo - 1),
        hunkHeader: currentHunkHeader,
        hunkStartRow: currentHunkStart,
        hunkEndRow: rows.length,
        kind: "meta",
      });
    }
  }

  finalizeHunk();
  return { files, rows, totalAdded, totalRemoved };
}

export function extractDiffExcerpt(
  diff: ParsedDiff,
  startRow: number,
  endRow: number,
): SourceExcerpt | null {
  if (diff.rows.length === 0) return null;
  const lo = Math.max(0, Math.min(startRow, endRow));
  const hi = Math.min(diff.rows.length - 1, Math.max(startRow, endRow));
  const slice = diff.rows.slice(lo, hi + 1);
  if (slice.length === 0) return null;

  const anchor = slice.find((r) => r.documentPath) ?? slice[0];
  const docPath = anchor.documentPath || "diff";
  const sameFile = slice.filter((r) => r.documentPath === docPath && r.rawDiffLine);
  const chosen = sameFile.length > 0 ? sameFile : slice;

  const lineNums = chosen.map((r) => r.sourceLine).filter((n) => n > 0);
  const startLine = lineNums.length > 0 ? Math.min(...lineNums) : 1;
  const endLine = lineNums.length > 0 ? Math.max(...lineNums) : startLine;

  // Deduplicate wrapped rows sharing the same rawDiffLine sequentially
  const rawLines: string[] = [];
  for (const r of chosen) {
    if (r.rawDiffLine && rawLines[rawLines.length - 1] !== r.rawDiffLine) {
      rawLines.push(r.rawDiffLine);
    }
  }
  const text = rawLines.join("\n");
  const preview =
    rawLines
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" ")
      .slice(0, 120) || `(L${startLine})`;

  const section = chosen.find((r) => r.hunkHeader)?.hunkHeader;
  return {
    documentPath: docPath,
    startLine,
    endLine,
    text,
    preview,
    section,
  };
}
