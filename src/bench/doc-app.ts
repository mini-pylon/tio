import fs from "node:fs";
import path from "node:path";
import { fitLine, RESET, truncateAnsi } from "../tui/ansi.ts";
import { sendBenchEvent } from "./bridge.ts";
import {
  BENCH_THEME,
  buildCommentModalCard,
  buildNotesModalCard,
  buildSendModalCard,
  compositeOverlayCard,
  formatStyledRowWithGutter,
  renderBenchFooter,
  renderBenchHeader,
  renderHelpModalCard,
} from "./chrome.ts";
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

export type DocModalKind =
  | "none"
  | "comment"
  | "send"
  | "notes"
  | "toc"
  | "browser"
  | "help";

export interface DocReviewerOptions {
  cwd: string;
  initialFile?: string;
  initialLine?: number;
  socketPath?: string;
  stdoutMode?: boolean;
}

export class DocReviewerApp {
  private readonly cwd: string;
  private readonly socketPath?: string;
  private readonly stdoutMode: boolean;

  private filePath: string | null = null;
  private relPath = "";
  private rawContent = "";
  private fileMtimeMs = 0;

  private viewMode: DocViewMode = "rendered";
  private showLineNumbers = false;
  private cols = process.stdout.columns || 100;
  private rows = process.stdout.rows || 30;
  private parsed: ParsedDocument = { rawLines: [], rows: [], toc: [] };

  private cursorRow = 0;
  private scrollTop = 0;
  private selection: { startLine: number; endLine: number } | null = null;

  private batch: ReviewBatch = createReviewBatch("");
  private format: MessageFormat = "structured";
  private autoSubmit = true;

  private modal: DocModalKind = "none";
  private modalIndex = 0;
  private commentExcerpt: SourceExcerpt | null = null;
  private commentText = "";
  private commentCursor = 0;
  private editingAnnotationId: number | null = null;

  private searchActive = false;
  private searchQuery = "";
  private searchMatches: number[] = [];

  private browserFiles: MarkdownFileEntry[] = [];
  private browserSort: "name" | "modified" = "name";
  private browserFilter = "";
  private backStack: Array<{ filePath: string; sourceLine: number }> = [];

  private notice: { text: string; tone: "info" | "ok" | "warn" } | null = null;
  private noticeTimer: NodeJS.Timeout | null = null;
  private watchTimer: NodeJS.Timeout | null = null;
  private exiting = false;

  private get outStream(): NodeJS.WriteStream {
    return this.stdoutMode ? process.stderr : process.stdout;
  }

  constructor(options: DocReviewerOptions) {
    this.cwd = path.resolve(options.cwd);
    this.socketPath = options.socketPath;
    this.stdoutMode = Boolean(options.stdoutMode);

    if (options.initialFile) {
      const resolved = path.resolve(this.cwd, options.initialFile);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        this.loadFile(resolved, false, options.initialLine);
      } else if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        this.openBrowser(resolved);
      } else {
        this.openBrowser(this.cwd);
        this.setNotice(`File not found: ${options.initialFile}`, "warn");
      }
    } else {
      const files = discoverMarkdownFiles(this.cwd, "name");
      if (files.length === 1) {
        this.loadFile(files[0].fullPath, false, options.initialLine);
      } else {
        this.openBrowser(this.cwd);
        if (files.length > 0) {
          this.loadFile(files[0].fullPath, false);
          this.modal = "browser";
        }
      }
    }
  }

  public start(): void {
    const out = this.outStream;
    this.cols = out.columns || 100;
    this.rows = out.rows || 30;
    this.reflowDocument();

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf8");
    }

    // Enter alt-screen + SGR mouse wheel/click + hide cursor
    out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");

    process.stdin.on("data", this.onData);
    out.on("resize", this.onResize);
    process.on("SIGINT", this.onSignal);
    process.on("SIGTERM", this.onSignal);
    process.on("SIGHUP", this.onSignal);
    process.on("uncaughtException", this.onFatalError);
    process.on("unhandledRejection", this.onFatalError);

    // Watch file mtime for live auto-reload when tio edits the doc
    this.watchTimer = setInterval(() => this.pollFileReload(), 600);
    this.watchTimer.unref();

    this.render();
  }

  public stop(exitCode = 0): void {
    if (this.exiting) return;
    this.exiting = true;
    if (this.watchTimer) clearInterval(this.watchTimer);
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    process.stdin.off("data", this.onData);
    this.outStream.off("resize", this.onResize);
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
    this.outStream.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
    process.exit(exitCode);
  }

  private onSignal = (): void => {
    this.stop(0);
  };

  private onFatalError = (err: unknown): void => {
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    this.outStream.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
    console.error("tio doc-review fatal error:", err);
    process.exit(1);
  };

  private onResize = (): void => {
    const prevLine = this.currentSourceLine();
    this.cols = this.outStream.columns || 100;
    this.rows = this.outStream.rows || 30;
    this.reflowDocument(prevLine);
    this.render();
  };

  private contentWidth(): number {
    const gutterW = this.showLineNumbers ? 9 : 4;
    return Math.max(24, this.cols - gutterW);
  }

  private viewportHeight(): number {
    // 2 header rows + 2 footer rows
    return Math.max(4, this.rows - 4);
  }

  private currentSourceLine(): number {
    return this.parsed.rows[this.cursorRow]?.startLine ?? 1;
  }

  private loadFile(fullPath: string, pushHistory = true, targetLine?: number): void {
    if (pushHistory && this.filePath && this.filePath !== fullPath) {
      this.backStack.push({
        filePath: this.filePath,
        sourceLine: this.currentSourceLine(),
      });
    }
    const loaded = readBoundedTextFile(fullPath);
    if (!loaded.ok) {
      this.setNotice(`Could not open ${fullPath}: ${loaded.error}`, "warn");
      return;
    }
    this.rawContent = loaded.text;
    this.fileMtimeMs = loaded.mtimeMs;
    this.filePath = fullPath;
    this.relPath = path.relative(this.cwd, fullPath) || path.basename(fullPath);
    if (!this.batch.primaryDocument) {
      this.batch.primaryDocument = this.relPath;
    }
    this.selection = null;
    this.reflowDocument(targetLine ?? 1);
    if (!targetLine) {
      this.cursorRow = 0;
      this.scrollTop = 0;
    }
  }

  private pollFileReload(): void {
    if (!this.filePath || this.exiting) return;
    try {
      const stat = fs.statSync(this.filePath);
      if (stat.mtimeMs > this.fileMtimeMs) {
        const loaded = readBoundedTextFile(this.filePath);
        if (!loaded.ok) return;
        const prevLine = this.currentSourceLine();
        this.rawContent = loaded.text;
        this.fileMtimeMs = loaded.mtimeMs;
        this.reflowDocument(prevLine);
        this.setNotice(`Reloaded ${this.relPath}`, "info");
        this.render();
      }
    } catch {
      // ignore transient atomic rename gap
    }
  }

  private reflowDocument(anchorSourceLine?: number): void {
    this.parsed = renderMarkdownDocument(
      this.rawContent,
      this.contentWidth(),
      this.viewMode,
    );
    if (anchorSourceLine !== undefined && this.parsed.rows.length > 0) {
      const idx = this.parsed.rows.findIndex((r) => r.startLine >= anchorSourceLine);
      this.cursorRow = idx >= 0 ? idx : Math.max(0, this.parsed.rows.length - 1);
    } else {
      this.cursorRow = Math.max(0, Math.min(this.cursorRow, Math.max(0, this.parsed.rows.length - 1)));
    }
    this.recomputeSearchMatches();
    this.ensureCursorVisible();
  }

  private ensureCursorVisible(): void {
    const vp = this.viewportHeight();
    const maxScroll = Math.max(0, this.parsed.rows.length - vp);
    if (this.cursorRow < this.scrollTop) {
      this.scrollTop = this.cursorRow;
    } else if (this.cursorRow >= this.scrollTop + vp) {
      this.scrollTop = this.cursorRow - vp + 1;
    }
    this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxScroll));
  }

  private setNotice(text: string, tone: "info" | "ok" | "warn" = "info"): void {
    this.notice = { text, tone };
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.notice = null;
      this.noticeTimer = null;
      this.render();
    }, 2800);
    this.noticeTimer.unref();
  }

  private openBrowser(rootDir: string = this.cwd): void {
    this.browserFiles = discoverMarkdownFiles(rootDir, this.browserSort);
    this.browserFilter = "";
    this.modalIndex = 0;
    this.modal = "browser";
  }

  private filteredBrowserFiles(): MarkdownFileEntry[] {
    const q = this.browserFilter.trim().toLowerCase();
    if (!q) return this.browserFiles;
    return this.browserFiles.filter((f) => f.relPath.toLowerCase().includes(q));
  }

  private recomputeSearchMatches(): void {
    const q = this.searchQuery.trim().toLowerCase();
    if (!q) {
      this.searchMatches = [];
      return;
    }
    this.searchMatches = [];
    for (let i = 0; i < this.parsed.rows.length; i++) {
      if (this.parsed.rows[i].plain.toLowerCase().includes(q)) {
        this.searchMatches.push(i);
      }
    }
  }

  private jumpSearch(dir: 1 | -1): void {
    if (this.searchMatches.length === 0) return;
    if (dir > 0) {
      const next = this.searchMatches.find((r) => r > this.cursorRow) ?? this.searchMatches[0];
      this.cursorRow = next;
    } else {
      const prev =
        [...this.searchMatches].reverse().find((r) => r < this.cursorRow) ??
        this.searchMatches[this.searchMatches.length - 1];
      this.cursorRow = prev;
    }
    this.ensureCursorVisible();
  }

  private isLineAnnotated(lineNo: number): boolean {
    return this.batch.annotations.some(
      (a) =>
        a.documentPath === this.relPath &&
        lineNo >= a.startLine &&
        lineNo <= a.endLine,
    );
  }

  private openCommentForSelection(): void {
    if (!this.filePath) return;
    const row = this.parsed.rows[this.cursorRow];
    if (!row) return;
    const startLine = this.selection ? this.selection.startLine : row.startLine;
    const endLine = this.selection ? this.selection.endLine : row.endLine;
    this.commentExcerpt = extractSourceExcerpt(
      this.parsed,
      this.relPath,
      startLine,
      endLine,
    );
    this.commentText = "";
    this.commentCursor = 0;
    this.editingAnnotationId = null;
    this.modal = "comment";
  }

  private async dispatchReview(
    batchToSend: ReviewBatch,
    autoSubmitOverride?: boolean,
  ): Promise<void> {
    if (batchToSend.annotations.length === 0) {
      this.setNotice("No review notes staged yet (press Enter on a line to comment).", "warn");
      return;
    }
    const text = formatReviewBatch(batchToSend, this.format);
    const docs = Array.from(new Set(batchToSend.annotations.map((a) => a.documentPath)));

    if (this.stdoutMode) {
      process.stdout.write(`${text}\n`);
      this.stop(0);
      return;
    }

    if (!this.socketPath) {
      this.setNotice("Not connected to a tio session (use --stdout to pipe).", "warn");
      return;
    }

    const res = await sendBenchEvent(this.socketPath, {
      type: "submit_review",
      source: "doc",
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
    if (batchToSend === this.batch) {
      this.batch.annotations = [];
    }
    this.modal = "none";
    this.selection = null;
    this.setNotice(
      (autoSubmitOverride ?? this.autoSubmit)
        ? `Sent ${count} note${count === 1 ? "" : "s"} to tio`
        : `Staged ${count} note${count === 1 ? "" : "s"} as draft in tio`,
      "ok",
    );
    this.render();
  }

  private saveCommentFromModal(instantSend = false): void {
    if (!this.commentExcerpt) {
      this.modal = "none";
      return;
    }

    if (instantSend) {
      const single = createReviewBatch(this.commentExcerpt.documentPath);
      addAnnotationToBatch(single, this.commentExcerpt, this.commentText);
      this.modal = "none";
      this.commentExcerpt = null;
      this.selection = null;
      void this.dispatchReview(single, true);
      return;
    }

    if (this.editingAnnotationId !== null) {
      const existing = this.batch.annotations.find((a) => a.id === this.editingAnnotationId);
      if (existing) {
        existing.comment = this.commentText.trim();
      }
      this.editingAnnotationId = null;
      this.modal = "notes";
      this.setNotice("Updated note", "ok");
      return;
    }

    addAnnotationToBatch(this.batch, this.commentExcerpt, this.commentText);
    this.modal = "none";
    this.commentExcerpt = null;
    this.selection = null;
    this.setNotice(
      `Staged note (${this.batch.annotations.length} total — press s to preview or S to send)`,
      "ok",
    );
  }

  private moveCursor(delta: number, extendSelection = false): void {
    if (this.parsed.rows.length === 0) return;
    const prevRow = this.parsed.rows[this.cursorRow];
    this.cursorRow = Math.max(
      0,
      Math.min(this.parsed.rows.length - 1, this.cursorRow + delta),
    );
    const nextRow = this.parsed.rows[this.cursorRow];
    if (extendSelection && prevRow && nextRow) {
      if (!this.selection) {
        this.selection = {
          startLine: Math.min(prevRow.startLine, nextRow.startLine),
          endLine: Math.max(prevRow.endLine, nextRow.endLine),
        };
      } else {
        this.selection = {
          startLine: Math.min(this.selection.startLine, nextRow.startLine),
          endLine: Math.max(this.selection.endLine, nextRow.endLine),
        };
      }
    }
    this.ensureCursorVisible();
  }

  private expandSelectionScope(): void {
    const row = this.parsed.rows[this.cursorRow];
    if (!row) return;
    if (!this.selection) {
      this.selection = { startLine: row.startLine, endLine: row.endLine };
    } else if (
      this.selection.startLine > row.blockStartLine ||
      this.selection.endLine < row.blockEndLine
    ) {
      this.selection = {
        startLine: row.blockStartLine,
        endLine: row.blockEndLine,
      };
    } else {
      this.selection = null;
    }
  }

  private handleMouse(raw: string): string {
    return raw.replace(
      /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g,
      (_m, btnStr: string, _xStr: string, yStr: string, kind: string) => {
        if (kind !== "M") return "";
        const btn = Number(btnStr);
        const y = Number(yStr);
        const base = btn & ~(4 | 8 | 16);
        if (this.modal === "none") {
          if (base === 64) {
            this.moveCursor(-3, false);
          } else if (base === 65) {
            this.moveCursor(3, false);
          } else if (base === 0 && y >= 3 && y <= this.rows - 2) {
            const clickedRow = this.scrollTop + (y - 3);
            if (clickedRow >= 0 && clickedRow < this.parsed.rows.length) {
              const sameRow = clickedRow === this.cursorRow;
              this.cursorRow = clickedRow;
              if (sameRow) {
                this.expandSelectionScope();
              } else {
                const r = this.parsed.rows[clickedRow];
                this.selection = { startLine: r.startLine, endLine: r.endLine };
              }
            }
          }
        }
        return "";
      },
    );
  }

  private onData = (rawChunk: string): void => {
    const data = this.handleMouse(rawChunk);
    if (!data) {
      this.render();
      return;
    }

    if (this.modal === "comment") {
      this.handleCommentInput(data);
    } else if (this.modal === "send") {
      this.handleSendInput(data);
    } else if (this.modal === "notes") {
      this.handleNotesInput(data);
    } else if (this.modal === "toc") {
      this.handleTocInput(data);
    } else if (this.modal === "browser") {
      this.handleBrowserInput(data);
    } else if (this.modal === "help") {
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
    let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (ch === "\x1b") {
        const rest = data.slice(i);
        if (rest.startsWith("\x1b[1;2A")) {
          this.moveCursor(-1, true);
          i += 6;
          continue;
        }
        if (rest.startsWith("\x1b[1;2B")) {
          this.moveCursor(1, true);
          i += 6;
          continue;
        }
        if (rest.startsWith("\x1b[A") || rest.startsWith("\x1bOA")) {
          this.moveCursor(-1, false);
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[B") || rest.startsWith("\x1bOB")) {
          this.moveCursor(1, false);
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[5~")) {
          this.moveCursor(-Math.max(4, Math.floor(this.viewportHeight() / 2)));
          i += 4;
          continue;
        }
        if (rest.startsWith("\x1b[6~")) {
          this.moveCursor(Math.max(4, Math.floor(this.viewportHeight() / 2)));
          i += 4;
          continue;
        }
        if (rest === "\x1b") {
          this.selection = null;
          i++;
          continue;
        }
        const csi = rest.match(/^\x1b\[[0-9;?<>]*[A-Za-z~]/);
        i += csi ? csi[0].length : 1;
        continue;
      }

      const code = ch.charCodeAt(0);
      if (code === 3 || ch === "q") {
        this.stop(0);
        return;
      }
      if (code === 4) {
        this.moveCursor(Math.max(4, Math.floor(this.viewportHeight() / 2)));
      } else if (code === 21) {
        this.moveCursor(-Math.max(4, Math.floor(this.viewportHeight() / 2)));
      } else if (code === 9) {
        this.expandSelectionScope();
      } else if (code === 13) {
        const row = this.parsed.rows[this.cursorRow];
        if (!row) {
          i++;
          continue;
        }
        if (!this.selection) {
          this.selection = { startLine: row.startLine, endLine: row.endLine };
        } else {
          this.openCommentForSelection();
        }
      } else if (ch === "c") {
        this.openCommentForSelection();
      } else if (ch === "j") {
        this.moveCursor(1, false);
      } else if (ch === "k") {
        this.moveCursor(-1, false);
      } else if (ch === "J") {
        this.moveCursor(1, true);
      } else if (ch === "K") {
        this.moveCursor(-1, true);
      } else if (ch === " ") {
        this.moveCursor(Math.max(4, Math.floor(this.viewportHeight() / 2)));
      } else if (ch === "g") {
        this.cursorRow = 0;
        this.ensureCursorVisible();
      } else if (ch === "G") {
        this.cursorRow = Math.max(0, this.parsed.rows.length - 1);
        this.ensureCursorVisible();
      } else if (ch === "m") {
        const curLine = this.currentSourceLine();
        this.viewMode = this.viewMode === "rendered" ? "raw" : "rendered";
        this.reflowDocument(curLine);
        this.setNotice(`View: ${this.viewMode}`, "info");
      } else if (ch === "L") {
        const curLine = this.currentSourceLine();
        this.showLineNumbers = !this.showLineNumbers;
        this.reflowDocument(curLine);
      } else if (ch === "a") {
        this.modalIndex = 0;
        this.modal = "notes";
      } else if (ch === "s") {
        if (this.batch.annotations.length === 0) {
          this.setNotice("Stage at least one note first (Enter on a line).", "warn");
        } else {
          this.modal = "send";
        }
      } else if (ch === "S") {
        void this.dispatchReview(this.batch);
      } else if (ch === "t") {
        this.modalIndex = 0;
        this.modal = "toc";
      } else if (ch === "f") {
        this.openBrowser(this.cwd);
      } else if (ch === "b" || code === 127 || code === 8) {
        const prev = this.backStack.pop();
        if (prev) this.loadFile(prev.filePath, false, prev.sourceLine);
      } else if (ch === "/") {
        this.searchActive = true;
        this.searchQuery = "";
        this.searchMatches = [];
      } else if (ch === "n") {
        this.jumpSearch(1);
      } else if (ch === "N") {
        this.jumpSearch(-1);
      } else if (ch === "r") {
        if (this.filePath) {
          this.loadFile(this.filePath, false, this.currentSourceLine());
          this.setNotice(`Reloaded ${this.relPath}`, "info");
        }
      } else if (ch === "?") {
        this.modal = "help";
      }

      i++;
    }
  }

  private handleCommentInput(data: string): void {
    let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (ch === "\x1b") {
        const rest = data.slice(i);
        // Meta+Enter / Ctrl+Enter -> instant single-note send to tio!
        if (rest.startsWith("\x1b\r") || rest.startsWith("\x1b\n")) {
          this.saveCommentFromModal(true);
          return;
        }
        const instantSeq = rest.match(/^\x1b\[(?:13;(?:5|9)u|27;(?:5|9);13~)/);
        if (instantSeq) {
          this.saveCommentFromModal(true);
          return;
        }
        const shiftEnter = rest.match(/^\x1b\[(?:13;2u|27;2;13~)/);
        if (shiftEnter) {
          this.commentText =
            this.commentText.slice(0, this.commentCursor) +
            "\n" +
            this.commentText.slice(this.commentCursor);
          this.commentCursor++;
          i += shiftEnter[0].length;
          continue;
        }
        if (rest.startsWith("\x1b[D") || rest.startsWith("\x1bOD")) {
          this.commentCursor = Math.max(0, this.commentCursor - 1);
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[C") || rest.startsWith("\x1bOC")) {
          this.commentCursor = Math.min(this.commentText.length, this.commentCursor + 1);
          i += 3;
          continue;
        }
        if (rest === "\x1b") {
          this.modal = this.editingAnnotationId !== null ? "notes" : "none";
          this.editingAnnotationId = null;
          this.commentExcerpt = null;
          return;
        }
        const csi = rest.match(/^\x1b\[[0-9;?<>]*[A-Za-z~]/);
        i += csi ? csi[0].length : 1;
        continue;
      }

      const code = ch.charCodeAt(0);
      if (code === 3) {
        this.modal = "none";
        this.editingAnnotationId = null;
        return;
      }
      if (code === 13 || code === 19) {
        // Enter or Ctrl+S stages note
        this.saveCommentFromModal(false);
        return;
      }
      if (code === 10) {
        // Ctrl+J inserts newline
        this.commentText =
          this.commentText.slice(0, this.commentCursor) +
          "\n" +
          this.commentText.slice(this.commentCursor);
        this.commentCursor++;
      } else if (code === 127 || code === 8) {
        if (this.commentCursor > 0) {
          this.commentText =
            this.commentText.slice(0, this.commentCursor - 1) +
            this.commentText.slice(this.commentCursor);
          this.commentCursor--;
        }
      } else if (code >= 32) {
        this.commentText =
          this.commentText.slice(0, this.commentCursor) +
          ch +
          this.commentText.slice(this.commentCursor);
        this.commentCursor++;
      }
      i++;
    }
  }

  private handleSendInput(data: string): void {
    if (data === "\x1b" || data === "q") {
      this.modal = "none";
      return;
    }
    if (data === "\r" || data === "\x13") {
      void this.dispatchReview(this.batch);
      return;
    }
    if (data === "\x06" || data === "f") {
      this.format = nextMessageFormat(this.format);
      return;
    }
    if (data === "\x05" || data === "e") {
      this.autoSubmit = !this.autoSubmit;
      return;
    }
  }

  private handleNotesInput(data: string): void {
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
    if (data === "\r" && chosen) {
      const targetFull = path.resolve(this.cwd, chosen.documentPath);
      if (targetFull !== this.filePath && fs.existsSync(targetFull)) {
        this.loadFile(targetFull, true, chosen.startLine);
      } else {
        this.reflowDocument(chosen.startLine);
      }
      this.modal = "none";
      return;
    }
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
      return;
    }
    if (data === "d" && chosen) {
      this.batch.annotations.splice(this.modalIndex, 1);
      this.modalIndex = Math.max(0, Math.min(this.modalIndex, this.batch.annotations.length - 1));
      return;
    }
    if (data === "D") {
      this.batch.annotations = [];
      this.modalIndex = 0;
      return;
    }
    if (data === "s" && list.length > 0) {
      this.modal = "send";
      return;
    }
  }

  private handleTocInput(data: string): void {
    const toc = this.parsed.toc;
    if (data === "\x1b" || data === "q" || data === "t") {
      this.modal = "none";
      return;
    }
    if (data === "\x1b[A" || data === "k") {
      this.modalIndex = Math.max(0, this.modalIndex - 1);
      return;
    }
    if (data === "\x1b[B" || data === "j") {
      if (toc.length > 0) this.modalIndex = Math.min(toc.length - 1, this.modalIndex + 1);
      return;
    }
    if (data === "\r") {
      const item = toc[this.modalIndex];
      if (item) {
        this.cursorRow = item.renderedRow;
        this.ensureCursorVisible();
      }
      this.modal = "none";
    }
  }

  private handleBrowserInput(data: string): void {
    const filtered = this.filteredBrowserFiles();
    if (data === "\x1b") {
      if (this.browserFilter) {
        this.browserFilter = "";
        this.modalIndex = 0;
      } else if (this.filePath) {
        this.modal = "none";
      } else {
        this.stop(0);
      }
      return;
    }
    if (data === "\x03") {
      this.stop(0);
      return;
    }
    if (data === "\x1b[A") {
      this.modalIndex = Math.max(0, this.modalIndex - 1);
      return;
    }
    if (data === "\x1b[B") {
      if (filtered.length > 0) {
        this.modalIndex = Math.min(filtered.length - 1, this.modalIndex + 1);
      }
      return;
    }
    if (data === "\r") {
      const chosen = filtered[this.modalIndex];
      if (chosen) {
        this.loadFile(chosen.fullPath, true);
        this.modal = "none";
      }
      return;
    }
    if (data === "\x7f" || data === "\x08") {
      this.browserFilter = this.browserFilter.slice(0, -1);
      this.modalIndex = 0;
      return;
    }
    if (data === "\x13") {
      // Ctrl+S toggles sort mode
      this.browserSort = this.browserSort === "name" ? "modified" : "name";
      this.browserFiles = discoverMarkdownFiles(this.cwd, this.browserSort);
      this.modalIndex = 0;
      return;
    }
    if (data.length === 1 && data.charCodeAt(0) >= 32) {
      this.browserFilter += data;
      this.modalIndex = 0;
    }
  }

  private handleSearchInput(data: string): void {
    if (data === "\x1b") {
      this.searchActive = false;
      this.searchQuery = "";
      this.searchMatches = [];
      return;
    }
    if (data === "\r") {
      this.searchActive = false;
      this.jumpSearch(1);
      return;
    }
    if (data === "\x7f" || data === "\x08") {
      this.searchQuery = this.searchQuery.slice(0, -1);
      this.recomputeSearchMatches();
      return;
    }
    if (data.length === 1 && data.charCodeAt(0) >= 32) {
      this.searchQuery += data;
      this.recomputeSearchMatches();
    }
  }

  private render(): void {
    if (this.exiting) return;
    const vp = this.viewportHeight();
    const curLine = this.currentSourceLine();
    const totalLines = Math.max(1, this.parsed.rawLines.length);
    const pct = Math.min(100, Math.round((curLine / totalLines) * 100));

    const header = renderBenchHeader({
      toolLabel: "tio doc",
      title: this.relPath || "(no file)",
      modeTag: this.viewMode,
      noteCount: this.batch.annotations.length,
      rightMeta: `L${curLine}/${totalLines} · ${pct}%`,
      cols: this.cols,
    });

    const matchSet = new Set(this.searchMatches);
    const body: string[] = [];
    for (let i = 0; i < vp; i++) {
      const rIdx = this.scrollTop + i;
      const row = this.parsed.rows[rIdx];
      if (!row) {
        body.push("");
        continue;
      }
      const isSelected = Boolean(
        this.selection &&
          row.startLine >= this.selection.startLine &&
          row.endLine <= this.selection.endLine,
      );
      body.push(
        formatStyledRowWithGutter({
          styledContent: row.styled,
          plainContent: row.plain,
          sourceLine: row.startLine,
          showLineNumbers: this.showLineNumbers,
          isAnnotated: this.isLineAnnotated(row.startLine),
          isCursor: rIdx === this.cursorRow,
          isSelected,
          isSearchMatch: matchSet.has(rIdx),
          cols: this.cols,
        }),
      );
    }

    const selHint = this.selection
      ? "Enter comment · Tab expand · Esc clear"
      : "Enter select/comment · Tab block · a notes · s send · m raw · t toc · f files · ? help";

    const footer = renderBenchFooter({
      hints: selHint,
      notice: this.notice,
      searchBar: this.searchActive ? this.searchQuery : null,
      cols: this.cols,
    });

    let frameLines = [...header, ...body, ...footer];

    if (this.modal === "comment" && this.commentExcerpt) {
      const card = buildCommentModalCard({
        excerpt: this.commentExcerpt,
        commentText: this.commentText,
        commentCursor: this.commentCursor,
        editingId: this.editingAnnotationId,
        connectedToTio: Boolean(this.socketPath),
        cols: this.cols,
      });
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, card).lines;
    } else if (this.modal === "send") {
      const card = buildSendModalCard({
        batch: this.batch,
        format: this.format,
        autoSubmit: this.autoSubmit,
        connectedToTio: Boolean(this.socketPath),
        cols: this.cols,
        rows: this.rows,
      });
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, card).lines;
    } else if (this.modal === "notes") {
      const card = buildNotesModalCard({
        annotations: this.batch.annotations,
        selectedIndex: this.modalIndex,
        cols: this.cols,
        rows: this.rows,
      });
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, card).lines;
    } else if (this.modal === "toc") {
      const innerW = Math.max(32, Math.min(this.cols - 8, 68));
      const maxItems = Math.max(4, Math.min(14, this.rows - 10));
      const toc = this.parsed.toc;
      const idx = Math.max(0, Math.min(this.modalIndex, Math.max(0, toc.length - 1)));
      const start = idx >= maxItems ? idx - maxItems + 1 : 0;
      const bodyLines =
        toc.length === 0
          ? [`${BENCH_THEME.muted}No headings in this document.${RESET}`]
          : toc.slice(start, start + maxItems).map((item, i) => {
              const sel = start + i === idx;
              const indent = "  ".repeat(Math.max(0, item.level - 1));
              const ptr = sel ? `${BENCH_THEME.sand}›${RESET}` : " ";
              const line = `${ptr} ${indent}${BENCH_THEME.text}${item.title}${RESET} ${BENCH_THEME.subtle}L${item.sourceLine}${RESET}`;
              return sel
                ? `${BENCH_THEME.cursorBg}${fitLine(line, innerW)}${RESET}`
                : truncateAnsi(line, innerW);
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
      const maxItems = Math.max(4, Math.min(12, this.rows - 11));
      const idx = Math.max(0, Math.min(this.modalIndex, Math.max(0, filtered.length - 1)));
      const start = idx >= maxItems ? idx - maxItems + 1 : 0;
      const bodyLines: string[] = [
        `${BENCH_THEME.muted}Filter:${RESET} ${this.browserFilter ? `${BENCH_THEME.sand}${this.browserFilter}${RESET}` : `${BENCH_THEME.subtle}type to filter…${RESET}`}  ${BENCH_THEME.muted}Sort:${RESET} ${BENCH_THEME.accent}${this.browserSort}${RESET}`,
        "",
      ];
      if (filtered.length === 0) {
        bodyLines.push(`${BENCH_THEME.muted}No matching Markdown files.${RESET}`);
      } else {
        for (let i = 0; i < Math.min(maxItems, filtered.length - start); i++) {
          const item = filtered[start + i];
          const sel = start + i === idx;
          const ptr = sel ? `${BENCH_THEME.sand}›${RESET}` : " ";
          const kb = `${Math.max(1, Math.round(item.sizeBytes / 1024))}K`;
          const line = `${ptr} ${BENCH_THEME.text}${item.relPath}${RESET} ${BENCH_THEME.subtle}${kb}${RESET}`;
          bodyLines.push(
            sel
              ? `${BENCH_THEME.cursorBg}${fitLine(line, innerW)}${RESET}`
              : truncateAnsi(line, innerW),
          );
        }
      }
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, {
        title: `Markdown Files (${filtered.length})`,
        subtitle: path.basename(this.cwd),
        bodyLines,
        footerHint: "↑↓ select · Enter open · Ctrl+s sort · type to filter · Esc close",
      }).lines;
    } else if (this.modal === "help") {
      const card = renderHelpModalCard("tio doc", [
        ["m / L", "Toggle rendered/raw view · Toggle line numbers"],
        ["t / f / b", "Table of Contents · File browser · Back"],
        ["r", "Reload file from disk (also auto-reloads on edit)"],
      ]);
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, card).lines;
    }

    const padded = frameLines.slice(0, this.rows);
    while (padded.length < this.rows) padded.push("");

    let buf = "\x1b[?2026h\x1b[H";
    for (let r = 0; r < padded.length; r++) {
      buf += `${truncateAnsi(padded[r], this.cols)}\x1b[K`;
      if (r < padded.length - 1) buf += "\r\n";
    }
    buf += "\x1b[?2026l";
    this.outStream.write(buf);
  }
}
