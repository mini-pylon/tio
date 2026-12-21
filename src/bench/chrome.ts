import {
  ansi,
  fitLine,
  RESET,
  stripAnsi,
  truncateAnsi,
  visibleLength,
  wrapPlainText,
} from "../tui/ansi.ts";
import {
  formatLabel,
  formatLineLabel,
  formatReviewBatch,
  type MessageFormat,
  type ReviewAnnotation,
  type ReviewBatch,
  type SourceExcerpt,
} from "./review.ts";

/**
 * Shared tio Bench visual tokens (e-ink-dark matte charcoal + warm sand selection,
 * designed to inherit the terminal canvas cleanly alongside tio).
 */
export const BENCH_THEME = {
  border: "\x1b[38;2;72;72;72m",
  borderFocus: "\x1b[38;2;163;177;196m",
  title: "\x1b[1m\x1b[38;2;232;232;232m",
  text: "\x1b[38;2;204;204;204m",
  muted: "\x1b[38;2;118;118;118m",
  subtle: "\x1b[38;2;92;92;92m",
  accent: "\x1b[38;2;163;177;196m",
  sand: "\x1b[38;2;191;180;143m",
  sage: "\x1b[38;2;147;163;143m",
  rose: "\x1b[38;2;184;138;138m",
  surfaceBg: "\x1b[48;2;28;28;32m",
  cursorBg: "\x1b[48;2;38;40;46m",
  selectBg: "\x1b[48;2;191;180;143m",
  selectFg: "\x1b[38;2;24;24;28m",
  annotatedBg: "\x1b[48;2;42;40;34m",
  searchBg: "\x1b[48;2;209;199;162m",
  searchFg: "\x1b[38;2;24;24;28m",
} as const;

export function renderBenchHeader(params: {
  toolLabel: string;
  title: string;
  modeTag?: string;
  noteCount: number;
  rightMeta: string;
  cols: number;
}): string[] {
  const { toolLabel, title, modeTag, noteCount, rightMeta, cols } = params;
  const noteBadge =
    noteCount > 0
      ? `  ${BENCH_THEME.sand}◆ ${noteCount} note${noteCount === 1 ? "" : "s"}${RESET}`
      : "";
  const modeBadge = modeTag
    ? `  ${BENCH_THEME.muted}[${modeTag}]${RESET}`
    : "";
  const left = `  ${BENCH_THEME.accent}${toolLabel}${RESET} ${BENCH_THEME.subtle}·${RESET} ${BENCH_THEME.title}${title}${RESET}${modeBadge}${noteBadge}`;
  const right = `${BENCH_THEME.muted}${rightMeta}${RESET}  `;
  const gap = Math.max(1, cols - visibleLength(left) - visibleLength(right));
  const row = truncateAnsi(`${left}${" ".repeat(gap)}${right}`, cols);
  const divider = `${BENCH_THEME.border}${"─".repeat(Math.max(1, cols))}${RESET}`;
  return [row, divider];
}

export function renderBenchFooter(params: {
  hints: string;
  notice?: { text: string; tone?: "info" | "ok" | "warn" } | null;
  searchBar?: string | null;
  cols: number;
}): string[] {
  const { hints, notice, searchBar, cols } = params;
  const divider = `${BENCH_THEME.border}${"─".repeat(Math.max(1, cols))}${RESET}`;
  let line: string;
  if (searchBar !== null && searchBar !== undefined) {
    line = `  ${BENCH_THEME.sand}/${RESET} ${BENCH_THEME.title}${searchBar}${RESET}`;
  } else if (notice) {
    const color =
      notice.tone === "ok"
        ? BENCH_THEME.sage
        : notice.tone === "warn"
          ? BENCH_THEME.rose
          : BENCH_THEME.sand;
    line = `  ${color}${notice.text}${RESET}`;
  } else {
    line = `  ${BENCH_THEME.muted}${hints}${RESET}`;
  }
  return [divider, truncateAnsi(line, cols)];
}

/**
 * Composites a centered matte card overlay onto an existing full-screen frame.
 */
export function compositeOverlayCard(
  baseRows: string[],
  cols: number,
  rows: number,
  card: {
    title: string;
    subtitle?: string;
    bodyLines: string[];
    footerHint: string;
    maxWidth?: number;
  },
): { lines: string[]; cardTop: number; cardLeft: number; innerWidth: number } {
  const boxW = Math.max(36, Math.min(cols - 4, card.maxWidth ?? 78));
  const innerW = boxW - 4;
  const maxBodyRows = Math.max(4, rows - 8);
  const clippedBody = card.bodyLines.slice(0, maxBodyRows);

  const cardLines: string[] = [];
  const topTitle = ` ${card.title} `;
  const subText = card.subtitle ? ` ${card.subtitle} ` : "";
  const titleVis = visibleLength(topTitle) + visibleLength(subText);
  const topFill = Math.max(1, boxW - 2 - titleVis);
  cardLines.push(
    `${BENCH_THEME.borderFocus}╭─${RESET}${BENCH_THEME.title}${topTitle}${RESET}${BENCH_THEME.muted}${subText}${RESET}${BENCH_THEME.borderFocus}${"─".repeat(topFill - 1)}╮${RESET}`,
  );

  for (const raw of clippedBody) {
    const fitted = fitLine(raw, innerW);
    cardLines.push(
      `${BENCH_THEME.borderFocus}│${RESET}${BENCH_THEME.surfaceBg} ${fitted} ${RESET}${BENCH_THEME.borderFocus}│${RESET}`,
    );
  }

  const sep = `${BENCH_THEME.borderFocus}├${"─".repeat(boxW - 2)}┤${RESET}`;
  cardLines.push(sep);
  const foot = fitLine(`${BENCH_THEME.muted}${card.footerHint}${RESET}`, innerW);
  cardLines.push(
    `${BENCH_THEME.borderFocus}│${RESET}${BENCH_THEME.surfaceBg} ${foot} ${RESET}${BENCH_THEME.borderFocus}│${RESET}`,
  );
  cardLines.push(
    `${BENCH_THEME.borderFocus}╰${"─".repeat(boxW - 2)}╯${RESET}`,
  );

  const cardTop = Math.max(1, Math.floor((rows - cardLines.length) / 2));
  const cardLeft = Math.max(0, Math.floor((cols - boxW) / 2));
  const out = [...baseRows];
  while (out.length < rows) out.push("");

  for (let i = 0; i < cardLines.length; i++) {
    const r = cardTop + i;
    if (r >= 0 && r < out.length) {
      out[r] = `${" ".repeat(cardLeft)}${cardLines[i]}`;
    }
  }

  return { lines: out, cardTop, cardLeft, innerWidth: innerW };
}

export function buildCommentModalCard(params: {
  excerpt: SourceExcerpt;
  commentText: string;
  commentCursor: number;
  editingId?: number | null;
  connectedToTio: boolean;
  cols: number;
}): {
  title: string;
  subtitle: string;
  bodyLines: string[];
  footerHint: string;
} {
  const { excerpt, commentText, commentCursor, editingId, connectedToTio, cols } = params;
  const innerW = Math.max(32, Math.min(cols - 8, 74));
  const label = formatLineLabel(excerpt.startLine, excerpt.endLine);
  const subtitle = excerpt.section
    ? `${excerpt.documentPath} · ${label} · ${excerpt.section}`
    : `${excerpt.documentPath} · ${label}`;

  const bodyLines: string[] = [];
  const excerptLines = excerpt.text.split(/\r?\n/).slice(0, 4);
  for (const ex of excerptLines) {
    bodyLines.push(
      truncateAnsi(`${BENCH_THEME.accent}│${RESET} ${BENCH_THEME.muted}${ex}${RESET}`, innerW),
    );
  }
  if (excerpt.text.split(/\r?\n/).length > 4) {
    bodyLines.push(`${BENCH_THEME.subtle}│ …${RESET}`);
  }
  bodyLines.push("");

  // Show editable comment text with visible block cursor indicator
  const before = commentText.slice(0, commentCursor);
  const at = commentText[commentCursor] ?? " ";
  const after = commentText.slice(commentCursor + (commentCursor < commentText.length ? 1 : 0));
  const displayRaw = `${before}\x00CUR${at}\x00${after}`;
  const wrapped = displayRaw.split("\n").flatMap((line) => wrapPlainText(line, innerW - 2));
  const minInputRows = 3;
  for (let i = 0; i < Math.max(minInputRows, Math.min(6, wrapped.length)); i++) {
    const rawLine = wrapped[i] ?? "";
    const rendered = rawLine.replace(
      /\x00CUR([\s\S])\x00/,
      (_m, ch: string) => `${BENCH_THEME.selectBg}${BENCH_THEME.selectFg}${ch}${RESET}${BENCH_THEME.surfaceBg}`,
    );
    const prefix = i === 0 ? `${BENCH_THEME.sand}›${RESET} ` : "  ";
    bodyLines.push(`${prefix}${BENCH_THEME.text}${rendered}${RESET}`);
  }

  const instantHint = connectedToTio ? " · Alt/Ctrl+Enter send now" : "";
  return {
    title: editingId ? `Edit Note #${editingId}` : "Add Review Note",
    subtitle,
    bodyLines,
    footerHint: `Enter stage${instantHint} · Ctrl+j newline · Esc cancel`,
  };
}

export function buildSendModalCard(params: {
  batch: ReviewBatch;
  format: MessageFormat;
  autoSubmit: boolean;
  connectedToTio: boolean;
  cols: number;
  rows: number;
}): {
  title: string;
  subtitle: string;
  bodyLines: string[];
  footerHint: string;
} {
  const { batch, format, autoSubmit, connectedToTio, cols, rows } = params;
  const innerW = Math.max(32, Math.min(cols - 8, 76));
  const formatted = formatReviewBatch(batch, format);
  const modeStr = autoSubmit ? "auto-submit" : "stage as draft";
  const targetStr = connectedToTio ? "tio" : "stdout";

  const bodyLines: string[] = [
    `${BENCH_THEME.muted}Target:${RESET} ${BENCH_THEME.sage}${targetStr}${RESET}  ${BENCH_THEME.muted}Format:${RESET} ${BENCH_THEME.sand}${formatLabel(format)}${RESET}  ${BENCH_THEME.muted}Delivery:${RESET} ${BENCH_THEME.accent}${modeStr}${RESET}`,
    "",
  ];

  const previewLines = formatted
    .split("\n")
    .flatMap((l) => wrapPlainText(l, innerW));
  const maxPrev = Math.max(4, rows - 12);
  for (const line of previewLines.slice(0, maxPrev)) {
    bodyLines.push(`${BENCH_THEME.text}${line}${RESET}`);
  }
  if (previewLines.length > maxPrev) {
    bodyLines.push(`${BENCH_THEME.muted}… +${previewLines.length - maxPrev} more lines${RESET}`);
  }

  return {
    title: `Send Review (${batch.annotations.length} note${batch.annotations.length === 1 ? "" : "s"})`,
    subtitle: formatLabel(format),
    bodyLines,
    footerHint: "Enter send · Ctrl+f format · Ctrl+e send/draft · Esc back",
  };
}

export function buildNotesModalCard(params: {
  annotations: readonly ReviewAnnotation[];
  selectedIndex: number;
  cols: number;
  rows: number;
}): {
  title: string;
  subtitle: string;
  bodyLines: string[];
  footerHint: string;
} {
  const { annotations, selectedIndex, cols, rows } = params;
  const innerW = Math.max(32, Math.min(cols - 8, 76));
  const bodyLines: string[] = [];

  if (annotations.length === 0) {
    bodyLines.push(`${BENCH_THEME.muted}No staged review notes yet. Press Enter on any line to annotate.${RESET}`);
  } else {
    const maxItems = Math.max(4, Math.min(12, rows - 10));
    const idx = Math.max(0, Math.min(selectedIndex, annotations.length - 1));
    const start = idx >= maxItems ? idx - maxItems + 1 : 0;
    const slice = annotations.slice(start, start + maxItems);
    for (let i = 0; i < slice.length; i++) {
      const ann = slice[i];
      const sel = start + i === idx;
      const ptr = sel ? `${BENCH_THEME.sand}›${RESET}` : " ";
      const loc = `${ann.documentPath}:${formatLineLabel(ann.startLine, ann.endLine)}`;
      const msg = ann.comment || "(highlighted)";
      const raw = `${ptr} ${BENCH_THEME.accent}${loc}${RESET}  ${BENCH_THEME.text}${msg}${RESET}`;
      bodyLines.push(
        sel ? `${BENCH_THEME.cursorBg}${fitLine(raw, innerW)}${RESET}` : truncateAnsi(raw, innerW),
      );
    }
  }

  return {
    title: `Review Notes (${annotations.length})`,
    subtitle: "staged across files",
    bodyLines,
    footerHint: "↑↓ select · Enter jump · e edit · d delete · D clear · s send · Esc close",
  };
}

export function formatStyledRowWithGutter(params: {
  styledContent: string;
  plainContent: string;
  sourceLine: number;
  showLineNumbers: boolean;
  isAnnotated: boolean;
  isCursor: boolean;
  isSelected: boolean;
  isSearchMatch: boolean;
  cols: number;
}): string {
  const {
    styledContent,
    plainContent,
    sourceLine,
    showLineNumbers,
    isAnnotated,
    isCursor,
    isSelected,
    isSearchMatch,
    cols,
  } = params;

  const marker = isAnnotated
    ? `${BENCH_THEME.sand}◆${RESET}`
    : isCursor
      ? `${BENCH_THEME.accent}›${RESET}`
      : " ";
  const lineNoPart = showLineNumbers
    ? `${BENCH_THEME.subtle}${String(sourceLine).padStart(4)} ${RESET}`
    : "";
  const gutter = ` ${marker} ${lineNoPart}`;
  const gutterW = visibleLength(gutter);
  const avail = Math.max(10, cols - gutterW - 1);

  if (isSelected) {
    const clean = stripAnsi(styledContent || plainContent);
    const padded = clean.length >= avail ? clean.slice(0, avail) : clean.padEnd(avail);
    return `${gutter}${BENCH_THEME.selectBg}${BENCH_THEME.selectFg}${padded}${RESET}`;
  }

  if (isSearchMatch) {
    const clean = stripAnsi(styledContent || plainContent);
    const padded = clean.length >= avail ? clean.slice(0, avail) : clean.padEnd(avail);
    return `${gutter}${BENCH_THEME.searchBg}${BENCH_THEME.searchFg}${padded}${RESET}`;
  }

  if (isCursor) {
    return truncateAnsi(
      `${BENCH_THEME.cursorBg}${gutter}${fitLine(styledContent, avail)}${RESET}`,
      cols,
    );
  }

  if (isAnnotated) {
    return truncateAnsi(
      `${BENCH_THEME.annotatedBg}${gutter}${fitLine(styledContent, avail)}${RESET}`,
      cols,
    );
  }

  return truncateAnsi(`${gutter}${styledContent}`, cols);
}

export function renderHelpModalCard(
  toolTitle: string,
  extraBindings: Array<[string, string]> = [],
): {
  title: string;
  subtitle: string;
  bodyLines: string[];
  footerHint: string;
} {
  const rows: Array<[string, string]> = [
    ["j/k, ↑/↓", "Move cursor line"],
    ["Ctrl+d/u, Space", "Half-page scroll"],
    ["g / G", "Jump to top / bottom"],
    ["Enter", "Highlight line → Enter again to add note"],
    ["Shift+↑/↓, J/K", "Extend selection range"],
    ["Tab", "Expand selection to full block (paragraph/list/code/table)"],
    ["a", "Open staged Review Notes panel"],
    ["s / S", "Preview & send review / Quick-send to tio"],
    ["/ then n/N", "Search in document & jump matches"],
    ...extraBindings,
    ["? / q", "Toggle help / Quit"],
  ];

  const bodyLines = rows.map(
    ([key, desc]) =>
      `${BENCH_THEME.sand}${key.padEnd(18)}${RESET}${BENCH_THEME.text}${desc}${RESET}`,
  );
  return {
    title: `${toolTitle} — Keybindings`,
    subtitle: "tio bench",
    bodyLines,
    footerHint: "Esc or ? close",
  };
}
