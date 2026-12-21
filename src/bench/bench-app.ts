import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { revertKnobsFile } from "../knobs.ts";
import { ansi, fitLine, RESET, truncateAnsi, visibleLength, wrapPlainText } from "../tui/ansi.ts";
import {
  BenchBridgeClient,
  type BenchCommand,
  type BenchSurfaceSpec,
  type CompareRunSnapshot,
  type EvalBenchReport,
  sendBenchEvent,
} from "./bridge.ts";
import {
  BENCH_THEME,
  buildCommentModalCard,
  buildNotesModalCard,
  buildSendModalCard,
  compositeOverlayCard,
  formatStyledRowWithGutter,
  renderBenchFooter,
  renderHelpModalCard,
} from "./chrome.ts";
import {
  extractDiffExcerpt,
  loadGitUnifiedDiff,
  type ParsedDiff,
  parseUnifiedDiff,
} from "./diff.ts";
import {
  type BenchImageEntry,
  canPreparePngForKitty,
  encodeKittyImageSequence,
  fitImageToCells,
  formatImageFileSize,
  KITTY_CLEAR_ALL,
  loadBenchImageEntry,
  preparePngForKitty,
  resolveBenchImages,
  supportsKittyGraphics,
} from "./image.ts";
import {
  discoverMarkdownFiles,
  type DocViewMode,
  extractSourceExcerpt,
  type MarkdownFileEntry,
  type ParsedDocument,
  readBoundedTextFile,
  renderMarkdownDocument,
} from "./markdown.ts";
import {
  addAnnotationToBatch,
  createReviewBatch,
  formatReviewBatch,
  type MessageFormat,
  nextMessageFormat,
  type ReviewBatch,
  type SourceExcerpt,
} from "./review.ts";
import {
  adjustKnobItem,
  formatEvalFixPrompt,
  type KnobsDeckState,
  loadKnobsDeck,
  saveKnobsDeck,
  setKnobStringValue,
} from "./surfaces.ts";

interface DocTabState {
  kind: "doc";
  id: string;
  title: string;
  cwd: string;
  filePath?: string;
  relPath: string;
  rawContent: string;
  mtimeMs: number;
  viewMode: DocViewMode;
  showLineNumbers: boolean;
  parsed: ParsedDocument;
  cursorRow: number;
  scrollTop: number;
  selection: { startLine: number; endLine: number } | null;
  searchQuery: string;
  searchMatches: number[];
}

interface DiffTabState {
  kind: "diff";
  id: string;
  title: string;
  cwd: string;
  ref?: string;
  runId?: string;
  runBranch?: string;
  rawDiff: string;
  parsed: ParsedDiff;
  showLineNumbers: boolean;
  cursorRow: number;
  scrollTop: number;
  selectionRows: { startRow: number; endRow: number } | null;
  searchQuery: string;
  searchMatches: number[];
}

interface CompareTabState {
  kind: "compare";
  id: string;
  title: string;
  runs: CompareRunSnapshot[];
  focusedCol: number;
  scrollOffset: number;
}

interface KnobsTabState {
  kind: "knobs";
  id: string;
  title: string;
  cwd: string;
  explicitPath?: string;
  deck: KnobsDeckState | null;
  error?: string;
  selectedIndex: number;
}

interface EvalTabState {
  kind: "eval";
  id: string;
  title: string;
  report: EvalBenchReport;
  selectedIndex: number;
  pinnedIds: Set<string>;
}

interface ImageTabState {
  kind: "image";
  id: string;
  title: string;
  cwd: string;
  filePath?: string;
  explicitPaths?: string[];
  images: BenchImageEntry[];
  currentIndex: number;
  baselineIndex: number | null;
  splitCompare: boolean;
  error?: string;
}

export type BenchTab =
  | DocTabState
  | DiffTabState
  | CompareTabState
  | KnobsTabState
  | EvalTabState
  | ImageTabState;

type BenchModal =
  | "none"
  | "comment"
  | "send"
  | "notes"
  | "toc"
  | "browser"
  | "diff_files"
  | "knob_edit"
  | "eval_note"
  | "help";

export function renderBenchTabBar(params: {
  tabs: ReadonlyArray<{ kind: BenchTab["kind"]; title: string }>;
  activeIndex: number;
  noteCount: number;
  rightMeta: string;
  cols: number;
}): string[] {
  const { tabs, activeIndex, noteCount, rightMeta, cols } = params;
  const tabStr =
    tabs.length === 0
      ? `${BENCH_THEME.muted}ready${RESET}`
      : tabs
          .map((t, idx) => {
            const shortTitle =
              t.title.length > 20 ? `${t.title.slice(0, 19)}…` : t.title;
            const label = `${idx + 1} ${t.kind}:${shortTitle}`;
            return idx === activeIndex
              ? `${BENCH_THEME.cursorBg}${BENCH_THEME.title} ${label} ${RESET}`
              : `${BENCH_THEME.muted}${label}${RESET}`;
          })
          .join(`  `);

  const noteBadge =
    noteCount > 0
      ? `  ${BENCH_THEME.sand}◆ ${noteCount}${RESET}`
      : "";
  const left = `  ${BENCH_THEME.accent}tio bench${RESET} ${BENCH_THEME.subtle}·${RESET} ${tabStr}${noteBadge}`;
  const right = `${BENCH_THEME.muted}${rightMeta}${RESET}  `;
  const gap = Math.max(1, cols - visibleLength(left) - visibleLength(right));
  const row = truncateAnsi(`${left}${" ".repeat(gap)}${right}`, cols);
  const divider = `${BENCH_THEME.border}${"─".repeat(Math.max(1, cols))}${RESET}`;
  return [row, divider];
}

export function renderCompareColumns(params: {
  runs: readonly CompareRunSnapshot[];
  focusedCol: number;
  scrollOffset: number;
  cols: number;
  height: number;
}): string[] {
  const { runs, focusedCol, scrollOffset, cols, height } = params;
  if (runs.length === 0) {
    return [
      "",
      `   ${BENCH_THEME.muted}No runs to compare yet. Launch parallel runs with /spawn or ask tio for two studies.${RESET}`,
    ];
  }

  const pair = runs.slice(0, 2);
  if (pair.length === 1 || cols < 64) {
    const active = pair[Math.min(focusedCol, pair.length - 1)];
    return renderSingleCompareColumn(active, cols - 4, true, scrollOffset, height).map(
      (l) => `  ${l}`,
    );
  }

  const colW = Math.max(26, Math.floor((cols - 5) / 2));
  const leftLines = renderSingleCompareColumn(pair[0], colW, focusedCol === 0, scrollOffset, height);
  const rightLines = renderSingleCompareColumn(pair[1], colW, focusedCol === 1, scrollOffset, height);
  const rows: string[] = [];
  for (let i = 0; i < height; i++) {
    const l = fitLine(leftLines[i] ?? "", colW);
    const r = fitLine(rightLines[i] ?? "", colW);
    rows.push(truncateAnsi(` ${l} ${BENCH_THEME.border}│${RESET} ${r}`, cols));
  }
  return rows;
}

function renderSingleCompareColumn(
  run: CompareRunSnapshot,
  width: number,
  focused: boolean,
  scrollOffset: number,
  height: number,
): string[] {
  const accent = focused ? BENCH_THEME.sand : BENCH_THEME.muted;
  const header = `${focused ? `${BENCH_THEME.sand}›${RESET} ` : "  "}${BENCH_THEME.title}${run.id}${RESET} ${BENCH_THEME.accent}${run.provider}${RESET}${run.role ? ` ${BENCH_THEME.muted}[${run.role}]${RESET}` : ""} ${BENCH_THEME.muted}· ${run.status} · ${run.elapsed}${RESET}`;
  const sub = `  ${BENCH_THEME.text}${run.name}${RESET}${run.branch ? ` ${BENCH_THEME.subtle}(${run.branch})${RESET}` : ""}`;
  const diffLine = `  ${accent}${run.diffStat}${RESET}`;
  const divider = `${focused ? BENCH_THEME.borderFocus : BENCH_THEME.border}${"─".repeat(Math.max(8, width))}${RESET}`;

  const body: string[] = [];
  if (run.changedFiles.length > 0) {
    body.push(`${BENCH_THEME.muted}Changed files (${run.changedFiles.length}):${RESET}`);
    for (const f of run.changedFiles.slice(0, 10)) {
      body.push(`  ${BENCH_THEME.sage}${f}${RESET}`);
    }
    body.push("");
  }
  body.push(`${BENCH_THEME.muted}Summary:${RESET}`);
  for (const rawLine of run.summary.split(/\r?\n/)) {
    for (const wrapped of wrapPlainText(rawLine, Math.max(12, width - 2))) {
      body.push(`  ${BENCH_THEME.text}${wrapped}${RESET}`);
    }
  }

  const headerRows = [header, sub, diffLine, divider];
  const avail = Math.max(2, height - headerRows.length);
  const clamped = Math.max(0, Math.min(scrollOffset, Math.max(0, body.length - avail)));
  return [...headerRows, ...body.slice(clamped, clamped + avail)].map((l) =>
    truncateAnsi(l, width),
  );
}

export function renderKnobsRows(params: {
  deck: KnobsDeckState | null;
  error?: string;
  selectedIndex: number;
  cols: number;
  height: number;
}): string[] {
  const { deck, error, selectedIndex, cols, height } = params;
  if (!deck) {
    return [
      "",
      `   ${BENCH_THEME.rose}${error || "No knobs.values.json found in workspace."}${RESET}`,
    ];
  }
  if (deck.items.length === 0) {
    return ["", `   ${BENCH_THEME.muted}${deck.relPath} has no editable controls.${RESET}`];
  }

  const lines: string[] = [
    `  ${BENCH_THEME.muted}${deck.relPath}${deck.dirty ? ` ${BENCH_THEME.sand}● unsaved${RESET}` : ""}${RESET}`,
    "",
  ];

  const maxRows = Math.max(4, height - 2);
  const idx = Math.max(0, Math.min(selectedIndex, deck.items.length - 1));
  const start = idx >= maxRows ? idx - maxRows + 1 : 0;
  const slice = deck.items.slice(start, start + maxRows);

  for (let i = 0; i < slice.length; i++) {
    const item = slice[i];
    const sel = start + i === idx;
    const ptr = sel ? `${BENCH_THEME.sand}›${RESET}` : " ";
    const keyCol = sel
      ? `${BENCH_THEME.title}${item.key.padEnd(24)}${RESET}`
      : `${BENCH_THEME.text}${item.key.padEnd(24)}${RESET}`;

    let valStr: string;
    if (item.type === "boolean") {
      valStr = item.value
        ? `${BENCH_THEME.sage}● on ${RESET}`
        : `${BENCH_THEME.muted}○ off${RESET}`;
    } else if (item.type === "number") {
      valStr = sel
        ? `${BENCH_THEME.subtle}◀${RESET} ${BENCH_THEME.sand}${String(item.value).padStart(6)}${RESET} ${BENCH_THEME.subtle}▶${RESET}`
        : `  ${BENCH_THEME.text}${String(item.value).padStart(6)}${RESET}  `;
    } else {
      valStr = `${BENCH_THEME.accent}${JSON.stringify(item.value)}${RESET}`;
    }

    const changed = JSON.stringify(item.baseline) !== JSON.stringify(item.value);
    const delta = changed
      ? `  ${BENCH_THEME.sand}(was ${JSON.stringify(item.baseline)})${RESET}`
      : "";
    const row = `  ${ptr} ${keyCol}  ${valStr}${delta}`;
    lines.push(
      sel ? `${BENCH_THEME.cursorBg}${fitLine(row, cols)}${RESET}` : truncateAnsi(row, cols),
    );
  }
  return lines;
}

export function renderEvalRows(params: {
  report: EvalBenchReport;
  selectedIndex: number;
  pinnedIds: ReadonlySet<string>;
  cols: number;
  height: number;
}): string[] {
  const { report, selectedIndex, pinnedIds, cols, height } = params;
  const summaryLine = `  ${BENCH_THEME.title}${report.targetLabel}${RESET}  ${BENCH_THEME.muted}· ${report.outcomeLabel} · ${report.passingChecks}/${report.totalChecks} passed · ${report.findings.length} findings · ${report.screenshotPaths.length} screenshots${RESET}`;
  const lines: string[] = [truncateAnsi(summaryLine, cols), ""];

  if (report.findings.length === 0) {
    lines.push(`  ${BENCH_THEME.sage}✓ All visual eval checks passed cleanly.${RESET}`);
    return lines;
  }

  const maxItems = Math.max(3, Math.floor((height - 2) / 2));
  const idx = Math.max(0, Math.min(selectedIndex, report.findings.length - 1));
  const start = idx >= maxItems ? idx - maxItems + 1 : 0;
  const slice = report.findings.slice(start, start + maxItems);

  for (let i = 0; i < slice.length; i++) {
    const f = slice[i];
    const sel = start + i === idx;
    const pinned = pinnedIds.has(f.id);
    const ptr = sel ? `${BENCH_THEME.sand}›${RESET}` : " ";
    const pinMark = pinned ? `${BENCH_THEME.sand}◆${RESET}` : `${BENCH_THEME.subtle}○${RESET}`;
    const badgeColor =
      f.status === "fail" || f.outcome === "regression"
        ? BENCH_THEME.rose
        : f.status === "pass"
          ? BENCH_THEME.sage
          : BENCH_THEME.sand;
    const badge = `${badgeColor}[${f.severity || f.status}]${RESET}`;
    const head = `  ${ptr} ${pinMark} ${badge} ${sel ? BENCH_THEME.title : BENCH_THEME.text}${f.title}${RESET} ${BENCH_THEME.subtle}(${f.identity})${RESET}`;
    lines.push(
      sel ? `${BENCH_THEME.cursorBg}${fitLine(head, cols)}${RESET}` : truncateAnsi(head, cols),
    );
    if (f.details.trim()) {
      lines.push(truncateAnsi(`       ${BENCH_THEME.muted}${f.details.trim()}${RESET}`, cols));
    }
  }
  return lines;
}

export function renderImageStageLines(params: {
  images: readonly BenchImageEntry[];
  currentIndex: number;
  baselineIndex: number | null;
  splitCompare: boolean;
  noteCountForCurrent: number;
  kittyEnabled: boolean;
  error?: string;
  cols: number;
  height: number;
}): {
  lines: string[];
  placements: Array<{
    entry: BenchImageEntry;
    imageId: number;
    row: number;
    col: number;
    cols: number;
    rows: number;
  }>;
} {
  const {
    images,
    currentIndex,
    baselineIndex,
    splitCompare,
    noteCountForCurrent,
    kittyEnabled,
    error,
    cols,
    height,
  } = params;

  if (images.length === 0) {
    return {
      lines: [
        "",
        truncateAnsi(
          `   ${BENCH_THEME.rose}${error || "No images found. Open via /image <file|dir|glob>."}${RESET}`,
          cols,
        ),
      ],
      placements: [],
    };
  }

  const idx = Math.max(0, Math.min(currentIndex, images.length - 1));
  const current = images[idx];
  const dims =
    current.width && current.height ? `${current.width}×${current.height}` : "image";
  const noteBadge =
    noteCountForCurrent > 0
      ? `  ${BENCH_THEME.sand}◆ ${noteCountForCurrent} note${noteCountForCurrent === 1 ? "" : "s"}${RESET}`
      : "";
  const baseBadge =
    baselineIndex === idx ? `  ${BENCH_THEME.accent}[BASE]${RESET}` : "";

  const headerLine = `  ${BENCH_THEME.sand}${idx + 1}/${images.length}${RESET}  ${BENCH_THEME.title}${current.relPath}${RESET}  ${BENCH_THEME.muted}${dims} · ${formatImageFileSize(current.bytes)}${RESET}${baseBadge}${noteBadge}`;

  let stripLine = "";
  if (images.length > 1) {
    const pills = images.slice(0, 8).map((img, i) => {
      const name = img.basename.length > 16 ? `${img.basename.slice(0, 15)}…` : img.basename;
      const mark = i === baselineIndex ? "B:" : "";
      return i === idx
        ? `${BENCH_THEME.cursorBg}${BENCH_THEME.title} ${mark}${name} ${RESET}`
        : `${BENCH_THEME.muted}${mark}${name}${RESET}`;
    });
    const extra = images.length > 8 ? ` ${BENCH_THEME.subtle}+${images.length - 8}${RESET}` : "";
    stripLine = `  ${pills.join("  ")}${extra}`;
  }

  const lines: string[] = [truncateAnsi(headerLine, cols)];
  if (stripLine) lines.push(truncateAnsi(stripLine, cols));
  lines.push(`${BENCH_THEME.border}${"─".repeat(Math.max(1, cols))}${RESET}`);

  const stageTopOffset = lines.length;
  const stageRows = Math.max(3, height - stageTopOffset);
  const termStartRow = 3 + stageTopOffset;
  const placements: Array<{
    entry: BenchImageEntry;
    imageId: number;
    row: number;
    col: number;
    cols: number;
    rows: number;
  }> = [];

  const canSplit = splitCompare && images.length >= 2 && cols >= 56;
  if (canSplit) {
    const leftIdx =
      baselineIndex !== null && baselineIndex !== idx
        ? baselineIndex
        : idx === 0
          ? 1
          : idx - 1;
    const leftImg = images[leftIdx];
    const rightImg = current;
    const halfCols = Math.max(20, Math.floor((cols - 5) / 2));

    const leftLabel = `${BENCH_THEME.accent}${baselineIndex === leftIdx ? "BASE" : "PREV"}${RESET} ${BENCH_THEME.text}${leftImg.basename}${RESET}`;
    const rightLabel = `${BENCH_THEME.sand}CURR${RESET} ${BENCH_THEME.title}${rightImg.basename}${RESET}`;
    lines.push(
      truncateAnsi(
        `  ${fitLine(leftLabel, halfCols)} ${BENCH_THEME.border}│${RESET} ${fitLine(rightLabel, halfCols)}`,
        cols,
      ),
    );

    const imgRowsAvail = Math.max(2, stageRows - 1);
    const canRenderBoth =
      kittyEnabled &&
      canPreparePngForKitty(leftImg) &&
      canPreparePngForKitty(rightImg);
    if (canRenderBoth) {
      const fitL = fitImageToCells(leftImg.width, leftImg.height, halfCols - 2, imgRowsAvail);
      const fitR = fitImageToCells(rightImg.width, rightImg.height, halfCols - 2, imgRowsAvail);
      const colL = 3 + Math.max(0, Math.floor((halfCols - 2 - fitL.cols) / 2));
      const colR = 4 + halfCols + Math.max(0, Math.floor((halfCols - 2 - fitR.cols) / 2));
      const rowL = termStartRow + 1 + Math.max(0, Math.floor((imgRowsAvail - fitL.rows) / 2));
      const rowR = termStartRow + 1 + Math.max(0, Math.floor((imgRowsAvail - fitR.rows) / 2));
      placements.push(
        { entry: leftImg, imageId: 101, row: rowL, col: colL, cols: fitL.cols, rows: fitL.rows },
        { entry: rightImg, imageId: 102, row: rowR, col: colR, cols: fitR.cols, rows: fitR.rows },
      );
      for (let i = 0; i < imgRowsAvail; i++) {
        lines.push(`${" ".repeat(halfCols + 2)}${BENCH_THEME.border}│${RESET}`);
      }
    } else {
      const reason = kittyEnabled
        ? "Inline PNG conversion unavailable on this platform for one or both images — press o to open externally, or c to annotate"
        : "Kitty Graphics not detected — press o to open in system viewer, or c to annotate";
      lines.push(
        truncateAnsi(`  ${BENCH_THEME.muted}(${reason})${RESET}`, cols),
      );
    }
    return { lines, placements };
  }

  const canRenderSingle = kittyEnabled && canPreparePngForKitty(current);
  if (canRenderSingle) {
    const availCols = Math.max(12, cols - 4);
    const fit = fitImageToCells(current.width, current.height, availCols, stageRows);
    const col = 3 + Math.max(0, Math.floor((availCols - fit.cols) / 2));
    const row = termStartRow + Math.max(0, Math.floor((stageRows - fit.rows) / 2));
    placements.push({
      entry: current,
      imageId: 100,
      row,
      col,
      cols: fit.cols,
      rows: fit.rows,
    });
    for (let i = 0; i < stageRows; i++) lines.push("");
  } else {
    const mid = Math.max(1, Math.floor(stageRows / 2) - 2);
    for (let i = 0; i < mid; i++) lines.push("");
    lines.push(truncateAnsi(`   ${BENCH_THEME.title}${current.basename}${RESET}  ${BENCH_THEME.muted}(${dims} · ${formatImageFileSize(current.bytes)})${RESET}`, cols));
    lines.push(truncateAnsi(`   ${BENCH_THEME.muted}${current.filePath}${RESET}`, cols));
    lines.push("");
    const hint = kittyEnabled
      ? "Inline preview requires PNG (or macOS sips conversion for JPEG/WebP). Press o to open externally or Enter to annotate."
      : "Inline preview uses Kitty Graphics (Rex / Kitty / Ghostty). Press o to open externally or Enter to annotate.";
    lines.push(truncateAnsi(`   ${BENCH_THEME.muted}${hint}${RESET}`, cols));
  }

  return { lines, placements };
}

export interface BenchAppOptions {
  cwd: string;
  bridgeDir?: string;
  initialSurface?: BenchSurfaceSpec;
}

/**
 * Persistent, multi-surface second-pane workbench hosted beside `tio`.
 * Receives live `BenchCommand`s from `tio` (both operator slash commands and
 * agent `bench_open` calls) and dispatches structured reviews & actions back.
 */
export class BenchApp {
  private readonly cwd: string;
  private readonly bridgeDir?: string;
  private bridgeClient: BenchBridgeClient | null = null;

  private tabs: BenchTab[] = [];
  private activeTabIdx = 0;

  private cols = process.stdout.columns || 100;
  private rows = process.stdout.rows || 30;

  private batch: ReviewBatch = createReviewBatch("");
  private format: MessageFormat = "structured";
  private autoSubmit = true;

  private modal: BenchModal = "none";
  private modalIndex = 0;
  private commentExcerpt: SourceExcerpt | null = null;
  private commentText = "";
  private commentCursor = 0;
  private editingAnnotationId: number | null = null;

  private browserFiles: MarkdownFileEntry[] = [];
  private browserSort: "name" | "modified" = "name";
  private browserFilter = "";
  private searchActive = false;

  private notice: { text: string; tone: "info" | "ok" | "warn" } | null = null;
  private noticeTimer: NodeJS.Timeout | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private kittyGraphicsAvailable = supportsKittyGraphics();
  private hasActiveKittyPlacements = false;
  private lastKittySignature = "";
  private exiting = false;

  constructor(options: BenchAppOptions) {
    this.cwd = path.resolve(options.cwd);
    this.bridgeDir = options.bridgeDir;
    if (options.initialSurface) {
      this.openSurface(options.initialSurface, false);
    }
  }

  public start(): void {
    this.cols = process.stdout.columns || 100;
    this.rows = process.stdout.rows || 30;
    this.reflowActiveTab();

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf8");
    }

    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");

    process.stdin.on("data", this.onData);
    process.stdout.on("resize", this.onResize);
    process.on("SIGINT", this.onSignal);
    process.on("SIGTERM", this.onSignal);
    process.on("SIGHUP", this.onSignal);
    process.on("uncaughtException", this.onFatalError);
    process.on("unhandledRejection", this.onFatalError);

    if (this.bridgeDir) {
      this.bridgeClient = new BenchBridgeClient(this.bridgeDir, (cmd) =>
        this.handleBridgeCommand(cmd),
      );
      this.bridgeClient.start();
    }

    this.watchTimer = setInterval(() => this.pollDocReload(), 600);
    this.watchTimer.unref();

    this.render();
  }

  public stop(exitCode = 0): void {
    if (this.exiting) return;
    this.exiting = true;
    if (this.watchTimer) clearInterval(this.watchTimer);
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.bridgeClient?.stop();

    process.stdin.off("data", this.onData);
    process.stdout.off("resize", this.onResize);
    process.off("SIGINT", this.onSignal);
    process.off("SIGTERM", this.onSignal);
    process.off("SIGHUP", this.onSignal);
    process.off("uncaughtException", this.onFatalError);
    process.off("unhandledRejection", this.onFatalError);

    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    if (this.hasActiveKittyPlacements) {
      process.stdout.write(KITTY_CLEAR_ALL);
      this.hasActiveKittyPlacements = false;
    }
    process.stdout.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
    process.exit(exitCode);
  }

  private onSignal = (): void => {
    this.stop(0);
  };

  private onFatalError = (err: unknown): void => {
    this.bridgeClient?.stop();
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    if (this.hasActiveKittyPlacements) {
      process.stdout.write(KITTY_CLEAR_ALL);
      this.hasActiveKittyPlacements = false;
    }
    process.stdout.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
    console.error("tio bench fatal error:", err);
    process.exit(1);
  };

  private onResize = (): void => {
    this.cols = process.stdout.columns || 100;
    this.rows = process.stdout.rows || 30;
    this.reflowActiveTab();
    this.render();
  };

  private activeTab(): BenchTab | null {
    return this.tabs[this.activeTabIdx] ?? null;
  }

  private viewportHeight(): number {
    return Math.max(4, this.rows - 4);
  }

  private contentWidth(showLineNumbers: boolean): number {
    return Math.max(24, this.cols - (showLineNumbers ? 9 : 4));
  }

  private setNotice(text: string, tone: "info" | "ok" | "warn" = "info"): void {
    this.notice = { text, tone };
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.notice = null;
      this.noticeTimer = null;
      this.render();
    }, 3000);
    this.noticeTimer.unref();
  }

  private handleBridgeCommand(cmd: BenchCommand): void {
    if (this.exiting) return;
    if (cmd.type === "close") {
      this.stop(0);
      return;
    }
    if (cmd.type === "toast") {
      this.setNotice(cmd.text, cmd.tone ?? "info");
      this.render();
      return;
    }
    if (cmd.type === "open_surface") {
      this.openSurface(cmd.spec, true);
      if (cmd.toast) this.setNotice(cmd.toast, "info");
      this.render();
    }
  }

  public openSurface(spec: BenchSurfaceSpec, closeModal = true): void {
    if (closeModal) this.modal = "none";

    if (spec.kind === "doc") {
      const baseCwd = spec.cwd ? path.resolve(spec.cwd) : this.cwd;
      let rawContent = spec.markdown ?? "";
      let mtimeMs = 0;
      let fullPath: string | undefined;
      let relPath = spec.title || "Untitled.md";

      if (spec.filePath) {
        const resolved = path.resolve(baseCwd, spec.filePath);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          this.openFileBrowserModal(resolved);
          return;
        }
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const loaded = readBoundedTextFile(resolved);
          if (!loaded.ok) {
            this.setNotice(`Could not open ${spec.filePath}: ${loaded.error}`, "warn");
            return;
          }
          fullPath = resolved;
          relPath = path.relative(baseCwd, resolved) || path.basename(resolved);
          rawContent = loaded.text;
          mtimeMs = loaded.mtimeMs;
        } else if (!rawContent) {
          this.setNotice(`File not found: ${spec.filePath}`, "warn");
          return;
        }
      }

      const id = spec.id ?? `doc:${fullPath ?? relPath}`;
      const title = spec.title || path.basename(relPath);
      const parsed = renderMarkdownDocument(rawContent, this.contentWidth(false), "rendered");
      const targetRow =
        spec.line && parsed.rows.length > 0
          ? Math.max(0, parsed.rows.findIndex((r) => r.startLine >= spec.line!))
          : 0;

      const existingIdx = this.tabs.findIndex((t) => t.id === id);
      const nextTab: DocTabState = {
        kind: "doc",
        id,
        title,
        cwd: baseCwd,
        filePath: fullPath,
        relPath,
        rawContent,
        mtimeMs,
        viewMode: "rendered",
        showLineNumbers: false,
        parsed,
        cursorRow: targetRow,
        scrollTop: Math.max(0, targetRow - 2),
        selection: null,
        searchQuery: "",
        searchMatches: [],
      };
      if (existingIdx >= 0) {
        this.tabs[existingIdx] = nextTab;
        this.activeTabIdx = existingIdx;
      } else {
        this.tabs.push(nextTab);
        this.activeTabIdx = this.tabs.length - 1;
      }
      if (!this.batch.primaryDocument) this.batch.primaryDocument = relPath;
      return;
    }

    if (spec.kind === "diff") {
      const targetCwd = path.resolve(spec.cwd || this.cwd);
      const loaded = loadGitUnifiedDiff(targetCwd, spec.ref);
      const rawDiff = loaded.ok ? loaded.diffText : "";
      if (!loaded.ok) this.setNotice(loaded.error, "warn");
      const title =
        spec.title ||
        spec.runId ||
        spec.ref ||
        path.basename(targetCwd);
      const id = spec.id ?? `diff:${spec.runId ?? spec.ref ?? targetCwd}`;
      const parsed = parseUnifiedDiff(rawDiff, this.contentWidth(true));
      const nextTab: DiffTabState = {
        kind: "diff",
        id,
        title,
        cwd: targetCwd,
        ref: spec.ref,
        runId: spec.runId,
        runBranch: spec.runBranch,
        rawDiff,
        parsed,
        showLineNumbers: true,
        cursorRow: 0,
        scrollTop: 0,
        selectionRows: null,
        searchQuery: "",
        searchMatches: [],
      };
      const existingIdx = this.tabs.findIndex((t) => t.id === id);
      if (existingIdx >= 0) {
        this.tabs[existingIdx] = nextTab;
        this.activeTabIdx = existingIdx;
      } else {
        this.tabs.push(nextTab);
        this.activeTabIdx = this.tabs.length - 1;
      }
      return;
    }

    if (spec.kind === "compare") {
      const id = spec.id ?? `compare:${spec.runs.map((r) => r.id).join("-") || "runs"}`;
      const title =
        spec.title ||
        (spec.runs.length >= 2
          ? `${spec.runs[0].id} vs ${spec.runs[1].id}`
          : spec.runs[0]?.id ?? "runs");
      const nextTab: CompareTabState = {
        kind: "compare",
        id,
        title,
        runs: spec.runs,
        focusedCol: 0,
        scrollOffset: 0,
      };
      const existingIdx = this.tabs.findIndex((t) => t.id === id);
      if (existingIdx >= 0) {
        this.tabs[existingIdx] = nextTab;
        this.activeTabIdx = existingIdx;
      } else {
        this.tabs.push(nextTab);
        this.activeTabIdx = this.tabs.length - 1;
      }
      return;
    }

    if (spec.kind === "knobs") {
      const targetCwd = path.resolve(spec.cwd || this.cwd);
      const loaded = loadKnobsDeck(targetCwd, spec.filePath);
      const id = spec.id ?? `knobs:${spec.filePath ?? targetCwd}`;
      const nextTab: KnobsTabState = {
        kind: "knobs",
        id,
        title: spec.title || "knobs",
        cwd: targetCwd,
        explicitPath: spec.filePath,
        deck: loaded.ok ? loaded.deck : null,
        error: loaded.ok ? undefined : loaded.error,
        selectedIndex: 0,
      };
      const existingIdx = this.tabs.findIndex((t) => t.id === id);
      if (existingIdx >= 0) {
        this.tabs[existingIdx] = nextTab;
        this.activeTabIdx = existingIdx;
      } else {
        this.tabs.push(nextTab);
        this.activeTabIdx = this.tabs.length - 1;
      }
      return;
    }

    if (spec.kind === "eval") {
      const id = spec.id ?? `eval:${spec.report.runId}`;
      const nextTab: EvalTabState = {
        kind: "eval",
        id,
        title: spec.title || spec.report.targetLabel || "eval",
        report: spec.report,
        selectedIndex: 0,
        pinnedIds: new Set<string>(),
      };
      const existingIdx = this.tabs.findIndex((t) => t.id === id);
      if (existingIdx >= 0) {
        this.tabs[existingIdx] = nextTab;
        this.activeTabIdx = existingIdx;
      } else {
        this.tabs.push(nextTab);
        this.activeTabIdx = this.tabs.length - 1;
      }
      return;
    }

    if (spec.kind === "image") {
      const targetCwd = path.resolve(spec.cwd || this.cwd);
      const resolved = resolveBenchImages({
        cwd: targetCwd,
        filePath: spec.filePath,
        paths: spec.paths,
      });
      const images = resolved.ok ? resolved.images : [];
      const initialIndex = resolved.ok ? resolved.initialIndex : 0;
      const title =
        spec.title ||
        (images.length === 1
          ? images[0].basename
          : spec.filePath
            ? path.basename(spec.filePath)
            : `${images.length} shots`);
      const id = spec.id ?? `image:${spec.filePath ?? title}`;
      const nextTab: ImageTabState = {
        kind: "image",
        id,
        title,
        cwd: targetCwd,
        filePath: spec.filePath,
        explicitPaths: spec.paths ? [...spec.paths] : undefined,
        images,
        currentIndex: initialIndex,
        baselineIndex: null,
        splitCompare: Boolean(spec.compare && images.length >= 2),
        error: resolved.ok ? undefined : resolved.error,
      };
      const existingIdx = this.tabs.findIndex((t) => t.id === id);
      if (existingIdx >= 0) {
        this.tabs[existingIdx] = nextTab;
        this.activeTabIdx = existingIdx;
      } else {
        this.tabs.push(nextTab);
        this.activeTabIdx = this.tabs.length - 1;
      }
      if (!this.batch.primaryDocument && images[initialIndex]) {
        this.batch.primaryDocument = images[initialIndex].relPath;
      }
    }
  }

  private pollDocReload(): void {
    const tab = this.activeTab();
    if (!tab || this.exiting) return;
    if (tab.kind === "image") {
      const cur = tab.images[tab.currentIndex];
      if (!cur) return;
      try {
        const stat = fs.statSync(cur.filePath);
        if (stat.mtimeMs > cur.mtimeMs) {
          const updated = loadBenchImageEntry(cur.filePath, tab.cwd);
          if (updated) {
            tab.images[tab.currentIndex] = updated;
            this.lastKittySignature = "";
            this.setNotice(`Reloaded ${updated.basename}`, "info");
            this.render();
          }
        }
      } catch {
        // ignore transient write gap
      }
      return;
    }
    if (tab.kind !== "doc" || !tab.filePath) return;
    try {
      const stat = fs.statSync(tab.filePath);
      if (stat.mtimeMs > tab.mtimeMs) {
        const loaded = readBoundedTextFile(tab.filePath);
        if (!loaded.ok) return;
        const curLine = tab.parsed.rows[tab.cursorRow]?.startLine ?? 1;
        tab.rawContent = loaded.text;
        tab.mtimeMs = loaded.mtimeMs;
        this.reflowDocTab(tab, curLine);
        this.setNotice(`Reloaded ${tab.relPath}`, "info");
        this.render();
      }
    } catch {
      // ignore transient rename gap
    }
  }

  private reflowActiveTab(): void {
    const tab = this.activeTab();
    if (!tab) return;
    if (tab.kind === "doc") {
      const curLine = tab.parsed.rows[tab.cursorRow]?.startLine ?? 1;
      this.reflowDocTab(tab, curLine);
    } else if (tab.kind === "diff") {
      tab.parsed = parseUnifiedDiff(tab.rawDiff, this.contentWidth(tab.showLineNumbers));
      tab.cursorRow = Math.max(0, Math.min(tab.cursorRow, Math.max(0, tab.parsed.rows.length - 1)));
      this.ensureScrollVisible(tab);
    }
  }

  private reflowDocTab(tab: DocTabState, anchorLine?: number): void {
    tab.parsed = renderMarkdownDocument(
      tab.rawContent,
      this.contentWidth(tab.showLineNumbers),
      tab.viewMode,
    );
    if (anchorLine !== undefined && tab.parsed.rows.length > 0) {
      const idx = tab.parsed.rows.findIndex((r) => r.startLine >= anchorLine);
      tab.cursorRow = idx >= 0 ? idx : Math.max(0, tab.parsed.rows.length - 1);
    } else {
      tab.cursorRow = Math.max(0, Math.min(tab.cursorRow, Math.max(0, tab.parsed.rows.length - 1)));
    }
    this.ensureScrollVisible(tab);
  }

  private ensureScrollVisible(tab: DocTabState | DiffTabState): void {
    const vp = this.viewportHeight();
    const maxScroll = Math.max(0, tab.parsed.rows.length - vp);
    if (tab.cursorRow < tab.scrollTop) tab.scrollTop = tab.cursorRow;
    else if (tab.cursorRow >= tab.scrollTop + vp) tab.scrollTop = tab.cursorRow - vp + 1;
    tab.scrollTop = Math.max(0, Math.min(tab.scrollTop, maxScroll));
  }

  private openFileBrowserModal(dir: string = this.cwd): void {
    this.browserFiles = discoverMarkdownFiles(dir, this.browserSort);
    this.browserFilter = "";
    this.modalIndex = 0;
    this.modal = "browser";
  }

  private filteredBrowserFiles(): MarkdownFileEntry[] {
    const q = this.browserFilter.trim().toLowerCase();
    if (!q) return this.browserFiles;
    return this.browserFiles.filter((f) => f.relPath.toLowerCase().includes(q));
  }

  private async dispatchReview(
    batchToSend: ReviewBatch,
    source: "doc" | "diff" | "image",
    autoSubmitOverride?: boolean,
  ): Promise<void> {
    if (batchToSend.annotations.length === 0) {
      this.setNotice("Stage at least one review note first (Enter on a line).", "warn");
      return;
    }
    if (!this.bridgeDir) {
      this.setNotice("Not connected to a tio session.", "warn");
      return;
    }
    const text = formatReviewBatch(batchToSend, this.format);
    const docs = Array.from(new Set(batchToSend.annotations.map((a) => a.documentPath)));
    const res = await sendBenchEvent(this.bridgeDir, {
      type: "submit_review",
      source,
      format: this.format,
      text,
      noteCount: batchToSend.annotations.length,
      documents: docs,
      autoSubmit: autoSubmitOverride ?? this.autoSubmit,
    });
    if (!res.ok) {
      this.setNotice(`Send failed: ${res.error}`, "warn");
      this.render();
      return;
    }
    const count = batchToSend.annotations.length;
    if (batchToSend === this.batch) this.batch.annotations = [];
    this.modal = "none";
    this.setNotice(
      (autoSubmitOverride ?? this.autoSubmit)
        ? `Sent ${count} note${count === 1 ? "" : "s"} to tio`
        : `Staged ${count} note${count === 1 ? "" : "s"} in tio composer`,
      "ok",
    );
    this.render();
  }

  private async sendAction(
    source: "diff" | "compare" | "knobs" | "eval",
    action: string,
    payload: Record<string, unknown>,
    okMsg: string,
  ): Promise<void> {
    if (!this.bridgeDir) {
      this.setNotice("Not connected to a tio session.", "warn");
      return;
    }
    const res = await sendBenchEvent(this.bridgeDir, {
      type: "action",
      source,
      action,
      payload,
    });
    this.setNotice(res.ok ? okMsg : `Action failed: ${res.error}`, res.ok ? "ok" : "warn");
    this.render();
  }

  private saveCommentFromModal(instantSend = false): void {
    const tab = this.activeTab();
    const source: "doc" | "diff" | "image" =
      tab?.kind === "diff" ? "diff" : tab?.kind === "image" ? "image" : "doc";
    if (!this.commentExcerpt) {
      this.modal = "none";
      return;
    }
    if (instantSend) {
      const single = createReviewBatch(this.commentExcerpt.documentPath);
      addAnnotationToBatch(single, this.commentExcerpt, this.commentText);
      this.modal = "none";
      this.commentExcerpt = null;
      void this.dispatchReview(single, source, true);
      return;
    }
    if (this.editingAnnotationId !== null) {
      const existing = this.batch.annotations.find((a) => a.id === this.editingAnnotationId);
      if (existing) existing.comment = this.commentText.trim();
      this.editingAnnotationId = null;
      this.modal = "notes";
      this.setNotice("Updated note", "ok");
      return;
    }
    addAnnotationToBatch(this.batch, this.commentExcerpt, this.commentText);
    this.modal = "none";
    this.commentExcerpt = null;
    if (tab?.kind === "doc") tab.selection = null;
    if (tab?.kind === "diff") tab.selectionRows = null;
    this.setNotice(
      `Staged note (${this.batch.annotations.length} total — s preview · S send)`,
      "ok",
    );
  }

  private handleMouse(raw: string): string {
    return raw.replace(
      /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g,
      (_m, btnStr: string, _xStr: string, yStr: string, kind: string) => {
        if (kind !== "M") return "";
        const btn = Number(btnStr);
        const y = Number(yStr);
        const base = btn & ~(4 | 8 | 16);
        const tab = this.activeTab();
        if (this.modal === "none" && tab) {
          if (tab.kind === "doc" || tab.kind === "diff") {
            if (base === 64) this.moveDocOrDiffCursor(tab, -3, false);
            else if (base === 65) this.moveDocOrDiffCursor(tab, 3, false);
            else if (base === 0 && y >= 3 && y <= this.rows - 2) {
              const clicked = tab.scrollTop + (y - 3);
              if (clicked >= 0 && clicked < tab.parsed.rows.length) {
                tab.cursorRow = clicked;
                if (tab.kind === "doc") {
                  const r = tab.parsed.rows[clicked];
                  tab.selection = { startLine: r.startLine, endLine: r.endLine };
                } else {
                  tab.selectionRows = { startRow: clicked, endRow: clicked };
                }
              }
            }
          } else if (tab.kind === "compare") {
            if (base === 64) tab.scrollOffset = Math.max(0, tab.scrollOffset - 3);
            else if (base === 65) tab.scrollOffset += 3;
          } else if (tab.kind === "image" && tab.images.length > 1) {
            if (base === 64) {
              tab.currentIndex = (tab.currentIndex - 1 + tab.images.length) % tab.images.length;
            } else if (base === 65) {
              tab.currentIndex = (tab.currentIndex + 1) % tab.images.length;
            }
          }
        }
        return "";
      },
    );
  }

  private moveDocOrDiffCursor(
    tab: DocTabState | DiffTabState,
    delta: number,
    extend: boolean,
  ): void {
    if (tab.parsed.rows.length === 0) return;
    const prevIdx = tab.cursorRow;
    tab.cursorRow = Math.max(0, Math.min(tab.parsed.rows.length - 1, tab.cursorRow + delta));
    if (extend) {
      if (tab.kind === "doc") {
        const prev = tab.parsed.rows[prevIdx];
        const next = tab.parsed.rows[tab.cursorRow];
        if (prev && next) {
          tab.selection = tab.selection
            ? {
                startLine: Math.min(tab.selection.startLine, next.startLine),
                endLine: Math.max(tab.selection.endLine, next.endLine),
              }
            : {
                startLine: Math.min(prev.startLine, next.startLine),
                endLine: Math.max(prev.endLine, next.endLine),
              };
        }
      } else {
        tab.selectionRows = tab.selectionRows
          ? {
              startRow: Math.min(tab.selectionRows.startRow, tab.cursorRow),
              endRow: Math.max(tab.selectionRows.endRow, tab.cursorRow),
            }
          : {
              startRow: Math.min(prevIdx, tab.cursorRow),
              endRow: Math.max(prevIdx, tab.cursorRow),
            };
      }
    }
    this.ensureScrollVisible(tab);
  }

  private onData = (rawChunk: string): void => {
    const data = this.handleMouse(rawChunk);
    if (!data) {
      this.render();
      return;
    }

    if (this.modal === "comment") this.handleCommentModalInput(data);
    else if (this.modal === "knob_edit") this.handleKnobEditInput(data);
    else if (this.modal === "eval_note") this.handleEvalNoteInput(data);
    else if (this.modal === "send") this.handleSendModalInput(data);
    else if (this.modal === "notes") this.handleNotesModalInput(data);
    else if (this.modal === "toc") this.handleTocModalInput(data);
    else if (this.modal === "browser") this.handleBrowserModalInput(data);
    else if (this.modal === "diff_files") this.handleDiffFilesModalInput(data);
    else if (this.modal === "help") {
      if (data === "\x1b" || data === "?" || data === "q" || data === "\r") {
        this.modal = "none";
      }
    } else if (this.searchActive) {
      this.handleSearchInput(data);
    } else {
      this.handleMainInput(data);
    }

    this.render();
  };

  private handleMainInput(data: string): void {
    const tab = this.activeTab();

    // Global quit / tab switching (1-9, w close tab)
    if (data === "\x03" || data === "q") {
      this.stop(0);
      return;
    }
    if (data === "?") {
      this.modal = "help";
      return;
    }
    if (/^[1-9]$/.test(data)) {
      const targetIdx = Number(data) - 1;
      if (targetIdx < this.tabs.length) {
        this.activeTabIdx = targetIdx;
        this.reflowActiveTab();
      }
      return;
    }
    if (data === "w" && this.tabs.length > 0) {
      this.tabs.splice(this.activeTabIdx, 1);
      this.activeTabIdx = Math.max(0, Math.min(this.activeTabIdx, this.tabs.length - 1));
      this.reflowActiveTab();
      return;
    }

    // Empty Bench Home shortcuts
    if (!tab) {
      if (data === "f") this.openFileBrowserModal(this.cwd);
      else if (data === "d") this.openSurface({ kind: "diff", cwd: this.cwd });
      else if (data === "k") this.openSurface({ kind: "knobs", cwd: this.cwd });
      else if (data === "i") this.openSurface({ kind: "image", cwd: this.cwd });
      return;
    }

    if (tab.kind === "doc") {
      this.handleDocMainInput(tab, data);
    } else if (tab.kind === "diff") {
      this.handleDiffMainInput(tab, data);
    } else if (tab.kind === "compare") {
      this.handleCompareMainInput(tab, data);
    } else if (tab.kind === "knobs") {
      this.handleKnobsMainInput(tab, data);
    } else if (tab.kind === "eval") {
      this.handleEvalMainInput(tab, data);
    } else if (tab.kind === "image") {
      this.handleImageMainInput(tab, data);
    }
  }

  private handleDocMainInput(tab: DocTabState, data: string): void {
    if (data === "\x1b[1;2A" || data === "K") return this.moveDocOrDiffCursor(tab, -1, true);
    if (data === "\x1b[1;2B" || data === "J") return this.moveDocOrDiffCursor(tab, 1, true);
    if (data === "\x1b[A" || data === "\x1bOA" || data === "k") return this.moveDocOrDiffCursor(tab, -1, false);
    if (data === "\x1b[B" || data === "\x1bOB" || data === "j") return this.moveDocOrDiffCursor(tab, 1, false);
    if (data === "\x1b[5~" || data === "\x15") return this.moveDocOrDiffCursor(tab, -Math.max(4, Math.floor(this.viewportHeight() / 2)), false);
    if (data === "\x1b[6~" || data === "\x04" || data === " ") return this.moveDocOrDiffCursor(tab, Math.max(4, Math.floor(this.viewportHeight() / 2)), false);
    if (data === "\x1b") {
      tab.selection = null;
      return;
    }
    if (data === "\t") {
      const r = tab.parsed.rows[tab.cursorRow];
      if (!r) return;
      if (!tab.selection) tab.selection = { startLine: r.startLine, endLine: r.endLine };
      else if (tab.selection.startLine > r.blockStartLine || tab.selection.endLine < r.blockEndLine) {
        tab.selection = { startLine: r.blockStartLine, endLine: r.blockEndLine };
      } else tab.selection = null;
      return;
    }
    if (data === "\r" || data === "c") {
      const r = tab.parsed.rows[tab.cursorRow];
      if (!r) return;
      if (data === "\r" && !tab.selection) {
        tab.selection = { startLine: r.startLine, endLine: r.endLine };
        return;
      }
      const s = tab.selection ? tab.selection.startLine : r.startLine;
      const e = tab.selection ? tab.selection.endLine : r.endLine;
      this.commentExcerpt = extractSourceExcerpt(tab.parsed, tab.relPath, s, e);
      this.commentText = "";
      this.commentCursor = 0;
      this.editingAnnotationId = null;
      this.modal = "comment";
      return;
    }
    if (data === "g") {
      tab.cursorRow = 0;
      this.ensureScrollVisible(tab);
    } else if (data === "G") {
      tab.cursorRow = Math.max(0, tab.parsed.rows.length - 1);
      this.ensureScrollVisible(tab);
    } else if (data === "m") {
      const curLine = tab.parsed.rows[tab.cursorRow]?.startLine ?? 1;
      tab.viewMode = tab.viewMode === "rendered" ? "raw" : "rendered";
      this.reflowDocTab(tab, curLine);
      this.setNotice(`View: ${tab.viewMode}`, "info");
    } else if (data === "L") {
      const curLine = tab.parsed.rows[tab.cursorRow]?.startLine ?? 1;
      tab.showLineNumbers = !tab.showLineNumbers;
      this.reflowDocTab(tab, curLine);
    } else if (data === "t") {
      this.modalIndex = 0;
      this.modal = "toc";
    } else if (data === "f") {
      this.openFileBrowserModal(tab.cwd);
    } else if (data === "a") {
      this.modalIndex = 0;
      this.modal = "notes";
    } else if (data === "s") {
      if (this.batch.annotations.length === 0) this.setNotice("Stage at least one note first.", "warn");
      else this.modal = "send";
    } else if (data === "S") {
      void this.dispatchReview(this.batch, "doc");
    } else if (data === "/") {
      this.searchActive = true;
      tab.searchQuery = "";
      tab.searchMatches = [];
    } else if (data === "n" || data === "N") {
      this.jumpSearch(tab, data === "n" ? 1 : -1);
    } else if (data === "r" && tab.filePath) {
      const loaded = readBoundedTextFile(tab.filePath);
      if (!loaded.ok) {
        this.setNotice(`Reload failed: ${loaded.error}`, "warn");
      } else {
        const curLine = tab.parsed.rows[tab.cursorRow]?.startLine ?? 1;
        tab.rawContent = loaded.text;
        tab.mtimeMs = loaded.mtimeMs;
        this.reflowDocTab(tab, curLine);
        this.setNotice(`Reloaded ${tab.relPath}`, "info");
      }
    }
  }

  private handleDiffMainInput(tab: DiffTabState, data: string): void {
    if (data === "\x1b[1;2A" || data === "K") return this.moveDocOrDiffCursor(tab, -1, true);
    if (data === "\x1b[1;2B" || data === "J") return this.moveDocOrDiffCursor(tab, 1, true);
    if (data === "\x1b[A" || data === "\x1bOA" || data === "k") return this.moveDocOrDiffCursor(tab, -1, false);
    if (data === "\x1b[B" || data === "\x1bOB" || data === "j") return this.moveDocOrDiffCursor(tab, 1, false);
    if (data === "\x1b[5~" || data === "\x15") return this.moveDocOrDiffCursor(tab, -Math.max(4, Math.floor(this.viewportHeight() / 2)), false);
    if (data === "\x1b[6~" || data === "\x04" || data === " ") return this.moveDocOrDiffCursor(tab, Math.max(4, Math.floor(this.viewportHeight() / 2)), false);
    if (data === "\x1b") {
      tab.selectionRows = null;
      return;
    }
    if (data === "\t") {
      const r = tab.parsed.rows[tab.cursorRow];
      if (!r) return;
      if (!tab.selectionRows) tab.selectionRows = { startRow: tab.cursorRow, endRow: tab.cursorRow };
      else if (tab.selectionRows.startRow > r.hunkStartRow || tab.selectionRows.endRow < r.hunkEndRow) {
        tab.selectionRows = { startRow: r.hunkStartRow, endRow: r.hunkEndRow };
      } else tab.selectionRows = null;
      return;
    }
    if (data === "\r" || data === "c") {
      if (data === "\r" && !tab.selectionRows) {
        tab.selectionRows = { startRow: tab.cursorRow, endRow: tab.cursorRow };
        return;
      }
      const lo = tab.selectionRows ? tab.selectionRows.startRow : tab.cursorRow;
      const hi = tab.selectionRows ? tab.selectionRows.endRow : tab.cursorRow;
      const ex = extractDiffExcerpt(tab.parsed, lo, hi);
      if (!ex) return;
      this.commentExcerpt = ex;
      this.commentText = "";
      this.commentCursor = 0;
      this.editingAnnotationId = null;
      this.modal = "comment";
      return;
    }
    if (data === "]" || data === "[" || data === "}" || data === "{") {
      const targetKind = data === "]" || data === "[" ? "hunk" : "file";
      const dir = data === "]" || data === "}" ? 1 : -1;
      const matches: number[] = [];
      for (let i = 0; i < tab.parsed.rows.length; i++) {
        if (tab.parsed.rows[i].kind === targetKind) matches.push(i);
      }
      if (matches.length > 0) {
        tab.cursorRow =
          dir > 0
            ? matches.find((idx) => idx > tab.cursorRow) ?? matches[0]
            : [...matches].reverse().find((idx) => idx < tab.cursorRow) ?? matches[matches.length - 1];
        this.ensureScrollVisible(tab);
      }
      return;
    }
    if (data === "f") {
      this.modalIndex = 0;
      this.modal = "diff_files";
    } else if (data === "a") {
      this.modalIndex = 0;
      this.modal = "notes";
    } else if (data === "s") {
      if (this.batch.annotations.length === 0) this.setNotice("Stage at least one note first.", "warn");
      else this.modal = "send";
    } else if (data === "S") {
      void this.dispatchReview(this.batch, "diff");
    } else if (data === "r") {
      const loaded = loadGitUnifiedDiff(tab.cwd, tab.ref);
      if (loaded.ok) {
        tab.rawDiff = loaded.diffText;
        tab.parsed = parseUnifiedDiff(tab.rawDiff, this.contentWidth(tab.showLineNumbers));
        this.setNotice(`Refreshed diff (${tab.parsed.files.length} files)`, "info");
      } else {
        this.setNotice(loaded.error, "warn");
      }
    } else if (data === "A" && tab.runId) {
      void this.sendAction(
        "diff",
        "accept_run",
        { runId: tab.runId, worktreePath: tab.cwd, branch: tab.runBranch },
        `Asked tio to integrate ${tab.runId}`,
      );
    } else if (data === "X" && tab.runId) {
      void this.sendAction(
        "diff",
        "clean_run",
        { runId: tab.runId },
        `Asked tio to clean ${tab.runId} worktree`,
      );
    } else if (data === "/") {
      this.searchActive = true;
      tab.searchQuery = "";
      tab.searchMatches = [];
    } else if (data === "n" || data === "N") {
      this.jumpSearch(tab, data === "n" ? 1 : -1);
    }
  }

  private handleCompareMainInput(tab: CompareTabState, data: string): void {
    const count = Math.min(2, tab.runs.length);
    if (count === 0) return;
    if (data === "\t" || data === "\x1b[C" || data === "\x1b[D" || data === "h" || data === "l") {
      tab.focusedCol = (tab.focusedCol + 1) % count;
      return;
    }
    if (data === "j" || data === "\x1b[B") {
      tab.scrollOffset++;
      return;
    }
    if (data === "k" || data === "\x1b[A") {
      tab.scrollOffset = Math.max(0, tab.scrollOffset - 1);
      return;
    }
    const focused = tab.runs[tab.focusedCol];
    if (!focused) return;
    if (data === "d") {
      this.openSurface({
        kind: "diff",
        cwd: focused.worktreePath || focused.cwd,
        runId: focused.id,
        runBranch: focused.branch,
      });
    } else if (data === "A") {
      void this.sendAction(
        "compare",
        "accept_run",
        {
          runId: focused.id,
          worktreePath: focused.worktreePath || focused.cwd,
          branch: focused.branch,
        },
        `Asked tio to integrate ${focused.id}`,
      );
    } else if (data === "X") {
      void this.sendAction(
        "compare",
        "clean_run",
        { runId: focused.id },
        `Asked tio to clean ${focused.id} worktree`,
      );
    }
  }

  private handleKnobsMainInput(tab: KnobsTabState, data: string): void {
    const deck = tab.deck;
    if (!deck) {
      if (data === "r") {
        const reloaded = loadKnobsDeck(tab.cwd, tab.explicitPath);
        tab.deck = reloaded.ok ? reloaded.deck : null;
        tab.error = reloaded.ok ? undefined : reloaded.error;
      }
      return;
    }
    if (data === "j" || data === "\x1b[B") {
      tab.selectedIndex = Math.min(deck.items.length - 1, tab.selectedIndex + 1);
      return;
    }
    if (data === "k" || data === "\x1b[A") {
      tab.selectedIndex = Math.max(0, tab.selectedIndex - 1);
      return;
    }
    if (data === "\x1b[C" || data === "l" || data === "+" || data === "=") {
      adjustKnobItem(deck, tab.selectedIndex, 1, false);
      return;
    }
    if (data === "\x1b[D" || data === "h" || data === "-") {
      adjustKnobItem(deck, tab.selectedIndex, -1, false);
      return;
    }
    if (data === "L") {
      adjustKnobItem(deck, tab.selectedIndex, 1, true);
      return;
    }
    if (data === "H") {
      adjustKnobItem(deck, tab.selectedIndex, -1, true);
      return;
    }
    if (data === " ") {
      const item = deck.items[tab.selectedIndex];
      if (item?.type === "boolean") adjustKnobItem(deck, tab.selectedIndex, 1, false);
      return;
    }
    if (data === "\r") {
      const item = deck.items[tab.selectedIndex];
      if (!item) return;
      if (item.type === "boolean") {
        adjustKnobItem(deck, tab.selectedIndex, 1, false);
      } else {
        this.commentText = String(item.value);
        this.commentCursor = this.commentText.length;
        this.modal = "knob_edit";
      }
      return;
    }
    if (data === "s") {
      saveKnobsDeck(deck);
      this.setNotice(`Saved ${deck.relPath}`, "ok");
      return;
    }
    if (data === "S") {
      saveKnobsDeck(deck);
      void this.sendAction(
        "knobs",
        "apply_knobs",
        { filePath: deck.filePath },
        `Saved ${deck.relPath} & asked tio to apply`,
      );
      return;
    }
    if (data === "r") {
      const rev = revertKnobsFile(tab.cwd, tab.explicitPath);
      if (rev.ok) {
        const reloaded = loadKnobsDeck(tab.cwd, tab.explicitPath);
        tab.deck = reloaded.ok ? reloaded.deck : null;
        this.setNotice(`Reverted ${rev.relPath} to git HEAD`, "info");
      } else {
        this.setNotice(rev.error, "warn");
      }
    }
  }

  private handleEvalMainInput(tab: EvalTabState, data: string): void {
    const findings = tab.report.findings;
    if (data === "j" || data === "\x1b[B") {
      if (findings.length > 0) {
        tab.selectedIndex = Math.min(findings.length - 1, tab.selectedIndex + 1);
      }
      return;
    }
    if (data === "k" || data === "\x1b[A") {
      tab.selectedIndex = Math.max(0, tab.selectedIndex - 1);
      return;
    }
    if (data === " ") {
      const f = findings[tab.selectedIndex];
      if (!f) return;
      if (tab.pinnedIds.has(f.id)) tab.pinnedIds.delete(f.id);
      else tab.pinnedIds.add(f.id);
      return;
    }
    if (data === "\r" || data === "c") {
      if (findings.length === 0) return;
      this.commentText = "";
      this.commentCursor = 0;
      this.modal = "eval_note";
      return;
    }
    if (data === "S") {
      const picked =
        tab.pinnedIds.size > 0
          ? findings.filter((f) => tab.pinnedIds.has(f.id))
          : findings[tab.selectedIndex]
            ? [findings[tab.selectedIndex]]
            : [];
      if (picked.length === 0) return;
      const prompt = formatEvalFixPrompt(tab.report, picked);
      void this.sendAction(
        "eval",
        "fix_eval",
        { prompt },
        `Sent ${picked.length} eval finding${picked.length === 1 ? "" : "s"} to tio`,
      );
      return;
    }
    if (data === "o") {
      if (tab.report.screenshotPaths.length === 0) {
        this.setNotice("No screenshots recorded for this eval run.", "warn");
        return;
      }
      this.openSurface({
        kind: "image",
        title: `${tab.title} shots`,
        cwd: this.cwd,
        paths: tab.report.screenshotPaths,
        compare: tab.report.screenshotPaths.length >= 2,
      });
      return;
    }
    if (data === "V") {
      if (tab.report.screenshotPaths.length === 0) {
        this.setNotice("No screenshots recorded for this eval run.", "warn");
        return;
      }
      void this.sendAction(
        "eval",
        "inspect_shot",
        { paths: tab.report.screenshotPaths },
        "Asked tio to inspect eval screenshots with vision",
      );
      return;
    }
    if (data === "r") {
      void this.sendAction(
        "eval",
        "rerun_eval",
        { targetLabel: tab.report.targetLabel },
        "Asked tio to re-run studio_eval",
      );
    }
  }

  private handleImageMainInput(tab: ImageTabState, data: string): void {
    const count = tab.images.length;
    if (data === "r") {
      const resolved = resolveBenchImages({
        cwd: tab.cwd,
        filePath: tab.filePath,
        paths: tab.explicitPaths,
      });
      if (resolved.ok) {
        tab.images = resolved.images;
        tab.currentIndex = Math.min(tab.currentIndex, Math.max(0, tab.images.length - 1));
        tab.error = undefined;
        this.lastKittySignature = "";
        this.setNotice(`Reloaded ${tab.images.length} image${tab.images.length === 1 ? "" : "s"}`, "info");
      } else {
        tab.error = resolved.error;
        this.setNotice(resolved.error, "warn");
      }
      return;
    }
    if (count === 0) return;

    if (data === "\x1b[C" || data === "l" || data === "j" || data === "\x1b[B" || data === "n" || data === " ") {
      tab.currentIndex = (tab.currentIndex + 1) % count;
      return;
    }
    if (data === "\x1b[D" || data === "h" || data === "k" || data === "\x1b[A" || data === "p") {
      tab.currentIndex = (tab.currentIndex - 1 + count) % count;
      return;
    }
    if (data === "v") {
      if (count < 2) {
        this.setNotice("Need at least 2 images in set for side-by-side compare.", "warn");
        return;
      }
      tab.splitCompare = !tab.splitCompare;
      this.setNotice(tab.splitCompare ? "Side-by-side compare ON" : "Single image view", "info");
      return;
    }
    if (data === "b") {
      tab.baselineIndex = tab.baselineIndex === tab.currentIndex ? null : tab.currentIndex;
      const cur = tab.images[tab.currentIndex];
      this.setNotice(
        tab.baselineIndex !== null
          ? `Pinned ${cur.basename} as compare baseline`
          : "Cleared compare baseline",
        "info",
      );
      return;
    }
    if (data === "\r" || data === "c") {
      const cur = tab.images[tab.currentIndex];
      const dims = cur.width && cur.height ? `${cur.width}×${cur.height}` : "image";
      this.commentExcerpt = {
        documentPath: cur.relPath,
        startLine: 1,
        endLine: 1,
        text: `${cur.relPath} (${dims}, ${formatImageFileSize(cur.bytes)})`,
        preview: cur.basename,
        section: dims,
      };
      this.commentText = "";
      this.commentCursor = 0;
      this.editingAnnotationId = null;
      this.modal = "comment";
      return;
    }
    if (data === "a") {
      this.modalIndex = 0;
      this.modal = "notes";
      return;
    }
    if (data === "s") {
      if (this.batch.annotations.length === 0) {
        this.setNotice("Press Enter or c to add a visual note first.", "warn");
      } else {
        this.modal = "send";
      }
      return;
    }
    if (data === "S") {
      void this.dispatchReview(this.batch, "image");
      return;
    }
    if (data === "o") {
      const cur = tab.images[tab.currentIndex];
      const opener = process.platform === "darwin" ? "open" : "xdg-open";
      try {
        const child = spawn(opener, [cur.filePath], { detached: true, stdio: "ignore" });
        child.on("error", () => {
          this.setNotice(`Could not launch ${opener}`, "warn");
          this.render();
        });
        child.unref();
        this.setNotice(`Opened ${cur.basename} externally`, "info");
      } catch {
        this.setNotice(`Could not launch ${opener}`, "warn");
      }
    }
  }

  private handleCommentModalInput(data: string): void {
    if (data === "\x1b\r" || data === "\x1b\n" || /^\x1b\[(?:13;(?:5|9)u|27;(?:5|9);13~)/.test(data)) {
      this.saveCommentFromModal(true);
      return;
    }
    if (data === "\x1b" || data === "\x03") {
      this.modal = this.editingAnnotationId !== null ? "notes" : "none";
      this.editingAnnotationId = null;
      this.commentExcerpt = null;
      return;
    }
    if (data === "\r" || data === "\x13") {
      this.saveCommentFromModal(false);
      return;
    }
    this.editInlineText(data);
  }

  private handleKnobEditInput(data: string): void {
    const tab = this.activeTab();
    if (!tab || tab.kind !== "knobs" || !tab.deck) {
      this.modal = "none";
      return;
    }
    if (data === "\x1b" || data === "\x03") {
      this.modal = "none";
      return;
    }
    if (data === "\r") {
      const ok = setKnobStringValue(tab.deck, tab.selectedIndex, this.commentText);
      if (!ok) this.setNotice("Invalid value for this control.", "warn");
      this.modal = "none";
      return;
    }
    this.editInlineText(data, false);
  }

  private handleEvalNoteInput(data: string): void {
    const tab = this.activeTab();
    if (!tab || tab.kind !== "eval") {
      this.modal = "none";
      return;
    }
    if (data === "\x1b" || data === "\x03") {
      this.modal = "none";
      return;
    }
    if (data === "\r") {
      const findings = tab.report.findings;
      const picked =
        tab.pinnedIds.size > 0
          ? findings.filter((f) => tab.pinnedIds.has(f.id))
          : findings[tab.selectedIndex]
            ? [findings[tab.selectedIndex]]
            : [];
      const prompt = formatEvalFixPrompt(tab.report, picked, this.commentText);
      this.modal = "none";
      void this.sendAction(
        "eval",
        "fix_eval",
        { prompt },
        `Sent ${picked.length} eval finding${picked.length === 1 ? "" : "s"} to tio`,
      );
      return;
    }
    this.editInlineText(data, false);
  }

  private editInlineText(data: string, allowNewline = true): void {
    if (data === "\x1b[D" || data === "\x1bOD") {
      this.commentCursor = Math.max(0, this.commentCursor - 1);
      return;
    }
    if (data === "\x1b[C" || data === "\x1bOC") {
      this.commentCursor = Math.min(this.commentText.length, this.commentCursor + 1);
      return;
    }
    if (allowNewline && (data === "\n" || /^\x1b\[(?:13;2u|27;2;13~)/.test(data))) {
      this.commentText =
        this.commentText.slice(0, this.commentCursor) +
        "\n" +
        this.commentText.slice(this.commentCursor);
      this.commentCursor++;
      return;
    }
    if (data === "\x7f" || data === "\x08") {
      if (this.commentCursor > 0) {
        this.commentText =
          this.commentText.slice(0, this.commentCursor - 1) +
          this.commentText.slice(this.commentCursor);
        this.commentCursor--;
      }
      return;
    }
    if (data.length === 1 && data.charCodeAt(0) >= 32) {
      this.commentText =
        this.commentText.slice(0, this.commentCursor) +
        data +
        this.commentText.slice(this.commentCursor);
      this.commentCursor++;
    }
  }

  private handleSendModalInput(data: string): void {
    const tab = this.activeTab();
    const source: "doc" | "diff" | "image" =
      tab?.kind === "diff" ? "diff" : tab?.kind === "image" ? "image" : "doc";
    if (data === "\x1b" || data === "q") this.modal = "none";
    else if (data === "\r" || data === "\x13") void this.dispatchReview(this.batch, source);
    else if (data === "\x06" || data === "f") this.format = nextMessageFormat(this.format);
    else if (data === "\x05" || data === "e") this.autoSubmit = !this.autoSubmit;
  }

  private handleNotesModalInput(data: string): void {
    const list = this.batch.annotations;
    if (data === "\x1b" || data === "q" || data === "a") {
      this.modal = "none";
      return;
    }
    if (data === "\x1b[A" || data === "k") {
      this.modalIndex = Math.max(0, this.modalIndex - 1);
      return;
    }
    if (data === "\x1b[B" || data === "j") {
      if (list.length > 0) this.modalIndex = Math.min(list.length - 1, this.modalIndex + 1);
      return;
    }
    const chosen = list[this.modalIndex];
    if (data === "e" && chosen) {
      this.editingAnnotationId = chosen.id;
      this.commentExcerpt = {
        documentPath: chosen.documentPath,
        startLine: chosen.startLine,
        endLine: chosen.endLine,
        text: chosen.excerpt,
        preview: chosen.preview,
        section: chosen.section,
      };
      this.commentText = chosen.comment;
      this.commentCursor = chosen.comment.length;
      this.modal = "comment";
    } else if (data === "d" && chosen) {
      this.batch.annotations.splice(this.modalIndex, 1);
      this.modalIndex = Math.max(0, Math.min(this.modalIndex, this.batch.annotations.length - 1));
    } else if (data === "D") {
      this.batch.annotations = [];
      this.modalIndex = 0;
    } else if (data === "s" && list.length > 0) {
      this.modal = "send";
    } else if (data === "\r" && chosen) {
      const full = path.resolve(this.cwd, chosen.documentPath);
      if (fs.existsSync(full) && /\.(md|mdx|markdown)$/i.test(full)) {
        this.openSurface({ kind: "doc", filePath: full, cwd: this.cwd, line: chosen.startLine });
      }
      this.modal = "none";
    }
  }

  private handleTocModalInput(data: string): void {
    const tab = this.activeTab();
    if (!tab || tab.kind !== "doc") {
      this.modal = "none";
      return;
    }
    const toc = tab.parsed.toc;
    if (data === "\x1b" || data === "q" || data === "t") {
      this.modal = "none";
      return;
    }
    if (data === "\x1b[A" || data === "k") this.modalIndex = Math.max(0, this.modalIndex - 1);
    else if (data === "\x1b[B" || data === "j" && toc.length > 0) {
      this.modalIndex = Math.min(toc.length - 1, this.modalIndex + 1);
    } else if (data === "\r") {
      const item = toc[this.modalIndex];
      if (item) {
        tab.cursorRow = item.renderedRow;
        this.ensureScrollVisible(tab);
      }
      this.modal = "none";
    }
  }

  private handleBrowserModalInput(data: string): void {
    const filtered = this.filteredBrowserFiles();
    if (data === "\x1b") {
      if (this.browserFilter) {
        this.browserFilter = "";
        this.modalIndex = 0;
      } else {
        this.modal = "none";
      }
      return;
    }
    if (data === "\x1b[A") this.modalIndex = Math.max(0, this.modalIndex - 1);
    else if (data === "\x1b[B" && filtered.length > 0) {
      this.modalIndex = Math.min(filtered.length - 1, this.modalIndex + 1);
    } else if (data === "\r") {
      const chosen = filtered[this.modalIndex];
      if (chosen) {
        this.openSurface({ kind: "doc", filePath: chosen.fullPath, cwd: this.cwd });
      }
      this.modal = "none";
    } else if (data === "\x7f" || data === "\x08") {
      this.browserFilter = this.browserFilter.slice(0, -1);
      this.modalIndex = 0;
    } else if (data === "\x13") {
      this.browserSort = this.browserSort === "name" ? "modified" : "name";
      this.browserFiles = discoverMarkdownFiles(this.cwd, this.browserSort);
      this.modalIndex = 0;
    } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
      this.browserFilter += data;
      this.modalIndex = 0;
    }
  }

  private handleDiffFilesModalInput(data: string): void {
    const tab = this.activeTab();
    if (!tab || tab.kind !== "diff") {
      this.modal = "none";
      return;
    }
    const files = tab.parsed.files;
    if (data === "\x1b" || data === "q" || data === "f") {
      this.modal = "none";
      return;
    }
    if (data === "\x1b[A" || data === "k") this.modalIndex = Math.max(0, this.modalIndex - 1);
    else if (data === "\x1b[B" || data === "j" && files.length > 0) {
      this.modalIndex = Math.min(files.length - 1, this.modalIndex + 1);
    } else if (data === "\r") {
      const chosen = files[this.modalIndex];
      if (chosen) {
        tab.cursorRow = chosen.firstRow;
        this.ensureScrollVisible(tab);
      }
      this.modal = "none";
    }
  }

  private handleSearchInput(data: string): void {
    const tab = this.activeTab();
    if (!tab || (tab.kind !== "doc" && tab.kind !== "diff")) {
      this.searchActive = false;
      return;
    }
    if (data === "\x1b") {
      this.searchActive = false;
      tab.searchQuery = "";
      tab.searchMatches = [];
      return;
    }
    if (data === "\r") {
      this.searchActive = false;
      this.jumpSearch(tab, 1);
      return;
    }
    if (data === "\x7f" || data === "\x08") {
      tab.searchQuery = tab.searchQuery.slice(0, -1);
    } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
      tab.searchQuery += data;
    }
    const q = tab.searchQuery.trim().toLowerCase();
    tab.searchMatches = [];
    if (q) {
      for (let i = 0; i < tab.parsed.rows.length; i++) {
        if (tab.parsed.rows[i].plain.toLowerCase().includes(q)) {
          tab.searchMatches.push(i);
        }
      }
    }
  }

  private jumpSearch(tab: DocTabState | DiffTabState, dir: 1 | -1): void {
    if (tab.searchMatches.length === 0) return;
    tab.cursorRow =
      dir > 0
        ? tab.searchMatches.find((r) => r > tab.cursorRow) ?? tab.searchMatches[0]
        : [...tab.searchMatches].reverse().find((r) => r < tab.cursorRow) ??
          tab.searchMatches[tab.searchMatches.length - 1];
    this.ensureScrollVisible(tab);
  }

  private render(): void {
    if (this.exiting) return;
    const vp = this.viewportHeight();
    const tab = this.activeTab();

    let rightMeta = path.basename(this.cwd);
    let hints = "f browse docs · d git diff · i images · k knobs · ? help · q close";
    const body: string[] = [];
    let pendingKittyPlacements: Array<{
      entry: BenchImageEntry;
      imageId: number;
      row: number;
      col: number;
      cols: number;
      rows: number;
    }> = [];

    if (!tab) {
      const mid = Math.max(1, Math.floor(vp / 2) - 2);
      for (let i = 0; i < mid; i++) body.push("");
      body.push(`   ${BENCH_THEME.title}tio bench${RESET}  ${BENCH_THEME.muted}· operator surface${RESET}`);
      body.push(`   ${BENCH_THEME.muted}Waiting for agent-supplied docs, diffs, images, run comparisons, evals, or knobs.${RESET}`);
      body.push("");
      body.push(`   ${BENCH_THEME.sand}f${RESET} ${BENCH_THEME.text}browse markdown${RESET}   ${BENCH_THEME.sand}d${RESET} ${BENCH_THEME.text}git diff${RESET}   ${BENCH_THEME.sand}i${RESET} ${BENCH_THEME.text}images${RESET}   ${BENCH_THEME.sand}k${RESET} ${BENCH_THEME.text}knobs${RESET}`);
      while (body.length < vp) body.push("");
    } else if (tab.kind === "doc") {
      const curLine = tab.parsed.rows[tab.cursorRow]?.startLine ?? 1;
      const total = Math.max(1, tab.parsed.rawLines.length);
      rightMeta = `${tab.viewMode} · L${curLine}/${total}`;
      hints = tab.selection
        ? "Enter comment · Tab block · Esc clear · 1-9 tabs"
        : "Enter select · Tab block · a notes · s/S send · m raw · t toc · f files · w close";
      const matchSet = new Set(tab.searchMatches);
      for (let i = 0; i < vp; i++) {
        const rIdx = tab.scrollTop + i;
        const row = tab.parsed.rows[rIdx];
        if (!row) {
          body.push("");
          continue;
        }
        const isAnnotated = this.batch.annotations.some(
          (a) => a.documentPath === tab.relPath && row.startLine >= a.startLine && row.startLine <= a.endLine,
        );
        const isSelected = Boolean(
          tab.selection && row.startLine >= tab.selection.startLine && row.endLine <= tab.selection.endLine,
        );
        body.push(
          formatStyledRowWithGutter({
            styledContent: row.styled,
            plainContent: row.plain,
            sourceLine: row.startLine,
            showLineNumbers: tab.showLineNumbers,
            isAnnotated,
            isCursor: rIdx === tab.cursorRow,
            isSelected,
            isSearchMatch: matchSet.has(rIdx),
            cols: this.cols,
          }),
        );
      }
    } else if (tab.kind === "diff") {
      rightMeta =
        tab.parsed.files.length > 0
          ? `${tab.parsed.files.length}f · +${tab.parsed.totalAdded} -${tab.parsed.totalRemoved}`
          : "clean";
      const runTag = tab.runId ? " · A accept · X clean" : "";
      hints = tab.selectionRows
        ? "Enter comment · Tab whole hunk · Esc clear"
        : `Enter select · Tab hunk · [/] hunks · f files · s/S send${runTag} · w close`;
      const matchSet = new Set(tab.searchMatches);
      if (tab.parsed.rows.length === 0) {
        body.push("", `   ${BENCH_THEME.muted}No diff changes (r refresh).${RESET}`);
        while (body.length < vp) body.push("");
      } else {
        for (let i = 0; i < vp; i++) {
          const rIdx = tab.scrollTop + i;
          const row = tab.parsed.rows[rIdx];
          if (!row) {
            body.push("");
            continue;
          }
          const isAnnotated =
            row.kind !== "file" &&
            row.kind !== "meta" &&
            this.batch.annotations.some(
              (a) =>
                a.documentPath === row.documentPath &&
                row.sourceLine >= a.startLine &&
                row.sourceLine <= a.endLine,
            );
          const isSelected = Boolean(
            tab.selectionRows &&
              rIdx >= tab.selectionRows.startRow &&
              rIdx <= tab.selectionRows.endRow,
          );
          body.push(
            formatStyledRowWithGutter({
              styledContent: row.styled,
              plainContent: row.plain,
              sourceLine: row.sourceLine,
              showLineNumbers: tab.showLineNumbers && row.kind !== "file" && row.kind !== "meta",
              isAnnotated,
              isCursor: rIdx === tab.cursorRow,
              isSelected,
              isSearchMatch: matchSet.has(rIdx),
              cols: this.cols,
            }),
          );
        }
      }
    } else if (tab.kind === "compare") {
      rightMeta = `${tab.runs.length} runs`;
      hints = "Tab/←→ switch run · j/k scroll · d open diff · A accept · X clean · w close";
      body.push(
        ...renderCompareColumns({
          runs: tab.runs,
          focusedCol: tab.focusedCol,
          scrollOffset: tab.scrollOffset,
          cols: this.cols,
          height: vp,
        }),
      );
      while (body.length < vp) body.push("");
    } else if (tab.kind === "knobs") {
      rightMeta = tab.deck ? `${tab.deck.items.length} dials` : "knobs";
      hints = "↑↓ select · ←→ adjust · H/L coarse · Enter edit · s save · S apply in tio · r revert";
      body.push(
        ...renderKnobsRows({
          deck: tab.deck,
          error: tab.error,
          selectedIndex: tab.selectedIndex,
          cols: this.cols,
          height: vp,
        }),
      );
      while (body.length < vp) body.push("");
    } else if (tab.kind === "eval") {
      rightMeta = `${tab.report.passingChecks}/${tab.report.totalChecks} pass`;
      hints = "↑↓ select · Space pin · Enter note & fix · S quick-fix · o open shots · r re-run";
      body.push(
        ...renderEvalRows({
          report: tab.report,
          selectedIndex: tab.selectedIndex,
          pinnedIds: tab.pinnedIds,
          cols: this.cols,
          height: vp,
        }),
      );
      while (body.length < vp) body.push("");
    } else if (tab.kind === "image") {
      const cur = tab.images[tab.currentIndex];
      rightMeta = cur
        ? `${tab.currentIndex + 1}/${tab.images.length}${tab.splitCompare ? " · split" : ""}`
        : "image";
      hints =
        "←→ prev/next · v split compare · b pin baseline · Enter/c comment · s/S send · o open · w close";
      const noteCountForCurrent = cur
        ? this.batch.annotations.filter((a) => a.documentPath === cur.relPath).length
        : 0;
      const rendered = renderImageStageLines({
        images: tab.images,
        currentIndex: tab.currentIndex,
        baselineIndex: tab.baselineIndex,
        splitCompare: tab.splitCompare,
        noteCountForCurrent,
        kittyEnabled: this.kittyGraphicsAvailable && this.modal === "none",
        error: tab.error,
        cols: this.cols,
        height: vp,
      });
      body.push(...rendered.lines);
      while (body.length < vp) body.push("");
      if (this.modal === "none") {
        pendingKittyPlacements = rendered.placements;
      }
    }

    const header = renderBenchTabBar({
      tabs: this.tabs,
      activeIndex: this.activeTabIdx,
      noteCount: this.batch.annotations.length,
      rightMeta,
      cols: this.cols,
    });

    const activeSearch =
      this.searchActive && tab && (tab.kind === "doc" || tab.kind === "diff")
        ? tab.searchQuery
        : null;
    const footer = renderBenchFooter({
      hints,
      notice: this.notice,
      searchBar: activeSearch,
      cols: this.cols,
    });

    let frameLines = [...header, ...body.slice(0, vp), ...footer];

    if (this.modal === "comment" && this.commentExcerpt) {
      frameLines = compositeOverlayCard(
        frameLines,
        this.cols,
        this.rows,
        buildCommentModalCard({
          excerpt: this.commentExcerpt,
          commentText: this.commentText,
          commentCursor: this.commentCursor,
          editingId: this.editingAnnotationId,
          connectedToTio: Boolean(this.bridgeDir),
          cols: this.cols,
        }),
      ).lines;
    } else if (this.modal === "send") {
      frameLines = compositeOverlayCard(
        frameLines,
        this.cols,
        this.rows,
        buildSendModalCard({
          batch: this.batch,
          format: this.format,
          autoSubmit: this.autoSubmit,
          connectedToTio: Boolean(this.bridgeDir),
          cols: this.cols,
          rows: this.rows,
        }),
      ).lines;
    } else if (this.modal === "notes") {
      frameLines = compositeOverlayCard(
        frameLines,
        this.cols,
        this.rows,
        buildNotesModalCard({
          annotations: this.batch.annotations,
          selectedIndex: this.modalIndex,
          cols: this.cols,
          rows: this.rows,
        }),
      ).lines;
    } else if (this.modal === "knob_edit" && tab?.kind === "knobs" && tab.deck) {
      const item = tab.deck.items[tab.selectedIndex];
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, {
        title: `Edit ${item?.key ?? "knob"}`,
        subtitle: item?.type ?? "",
        bodyLines: [
          `${BENCH_THEME.sand}›${RESET} ${BENCH_THEME.title}${this.commentText}${BENCH_THEME.selectBg} ${RESET}`,
        ],
        footerHint: "Enter apply · Esc cancel",
      }).lines;
    } else if (this.modal === "eval_note") {
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, {
        title: "Send Eval Findings to tio",
        subtitle: "optional operator note",
        bodyLines: [
          `${BENCH_THEME.sand}›${RESET} ${BENCH_THEME.title}${this.commentText}${BENCH_THEME.selectBg} ${RESET}`,
        ],
        footerHint: "Enter dispatch to tio · Esc cancel",
      }).lines;
    } else if (this.modal === "toc" && tab?.kind === "doc") {
      const innerW = Math.max(32, Math.min(this.cols - 8, 68));
      const toc = tab.parsed.toc;
      const bodyLines =
        toc.length === 0
          ? [`${BENCH_THEME.muted}No headings in this document.${RESET}`]
          : toc.slice(0, 14).map((item, i) => {
              const sel = i === this.modalIndex;
              const indent = "  ".repeat(Math.max(0, item.level - 1));
              const row = `${sel ? `${BENCH_THEME.sand}›${RESET}` : " "} ${indent}${BENCH_THEME.text}${item.title}${RESET} ${BENCH_THEME.subtle}L${item.sourceLine}${RESET}`;
              return sel ? `${BENCH_THEME.cursorBg}${fitLine(row, innerW)}${RESET}` : truncateAnsi(row, innerW);
            });
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, {
        title: "Table of Contents",
        subtitle: `${toc.length} headings`,
        bodyLines,
        footerHint: "↑↓ select · Enter jump · Esc close",
      }).lines;
    } else if (this.modal === "browser") {
      const innerW = Math.max(32, Math.min(this.cols - 8, 72));
      const filtered = this.filteredBrowserFiles();
      const bodyLines: string[] = [
        `${BENCH_THEME.muted}Filter:${RESET} ${this.browserFilter ? `${BENCH_THEME.sand}${this.browserFilter}${RESET}` : `${BENCH_THEME.subtle}type to filter…${RESET}`}  ${BENCH_THEME.muted}Sort:${RESET} ${BENCH_THEME.accent}${this.browserSort}${RESET}`,
        "",
      ];
      for (let i = 0; i < Math.min(12, filtered.length); i++) {
        const sel = i === this.modalIndex;
        const row = `${sel ? `${BENCH_THEME.sand}›${RESET}` : " "} ${BENCH_THEME.text}${filtered[i].relPath}${RESET}`;
        bodyLines.push(
          sel ? `${BENCH_THEME.cursorBg}${fitLine(row, innerW)}${RESET}` : truncateAnsi(row, innerW),
        );
      }
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, {
        title: `Markdown Files (${filtered.length})`,
        subtitle: path.basename(this.cwd),
        bodyLines,
        footerHint: "↑↓ select · Enter open · Ctrl+s sort · Esc close",
      }).lines;
    } else if (this.modal === "diff_files" && tab?.kind === "diff") {
      const innerW = Math.max(32, Math.min(this.cols - 8, 72));
      const bodyLines = tab.parsed.files.slice(0, 12).map((f, i) => {
        const sel = i === this.modalIndex;
        const row = `${sel ? `${BENCH_THEME.sand}›${RESET}` : " "} ${BENCH_THEME.text}${f.path}${RESET}  ${BENCH_THEME.sage}+${f.added}${RESET} ${BENCH_THEME.rose}-${f.removed}${RESET}`;
        return sel ? `${BENCH_THEME.cursorBg}${fitLine(row, innerW)}${RESET}` : truncateAnsi(row, innerW);
      });
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, {
        title: `Changed Files (${tab.parsed.files.length})`,
        subtitle: tab.title,
        bodyLines,
        footerHint: "↑↓ select · Enter jump · Esc close",
      }).lines;
    } else if (this.modal === "help") {
      frameLines = compositeOverlayCard(
        frameLines,
        this.cols,
        this.rows,
        renderHelpModalCard("tio bench", [
          ["1-9 / w", "Switch open surface tab · Close current tab"],
          ["doc: m / t / f", "Raw toggle · Table of Contents · Markdown browser"],
          ["diff: [/] / A / X", "Jump hunks · Accept Run · Clean Run worktree"],
          ["compare: Tab / d", "Switch Run column · Open focused Run in diff tab"],
          ["knobs: ←→ / s / S", "Adjust dial · Save JSON · Save & apply in tio"],
          ["eval: Space / S / o", "Pin findings · Send to tio · Open shots in bench"],
          ["image: ←→ / v / b", "Flip captures · Split compare · Pin baseline"],
        ]),
      ).lines;
    }

    const padded = frameLines.slice(0, this.rows);
    while (padded.length < this.rows) padded.push("");

    const nextKittySig = pendingKittyPlacements
      .map((p) => `${p.imageId}:${p.entry.filePath}:${p.entry.mtimeMs}:${p.row}:${p.col}:${p.cols}:${p.rows}`)
      .join("|");

    let buf = "\x1b[?2026h";
    if (this.hasActiveKittyPlacements && nextKittySig !== this.lastKittySignature) {
      buf += KITTY_CLEAR_ALL;
      this.hasActiveKittyPlacements = false;
      this.lastKittySignature = "";
    }

    buf += "\x1b[H";
    for (let r = 0; r < padded.length; r++) {
      buf += `${truncateAnsi(padded[r], this.cols)}\x1b[K`;
      if (r < padded.length - 1) buf += "\r\n";
    }

    if (pendingKittyPlacements.length > 0 && nextKittySig !== this.lastKittySignature) {
      let placedAny = false;
      for (const p of pendingKittyPlacements) {
        const png = preparePngForKitty(p.entry);
        if (png) {
          buf += encodeKittyImageSequence(png, {
            imageId: p.imageId,
            row: p.row,
            col: p.col,
            cols: p.cols,
            rows: p.rows,
          });
          placedAny = true;
        }
      }
      if (placedAny) {
        this.hasActiveKittyPlacements = true;
        this.lastKittySignature = nextKittySig;
      }
    }

    buf += "\x1b[?2026l";
    process.stdout.write(buf);
  }
}
