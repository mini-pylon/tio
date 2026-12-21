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
  extractDiffExcerpt,
  loadGitUnifiedDiff,
  type ParsedDiff,
  parseUnifiedDiff,
} from "./diff.ts";
import {
  addAnnotationToBatch,
  createReviewBatch,
  formatReviewBatch,
  type MessageFormat,
  nextMessageFormat,
  type ReviewBatch,
  type SourceExcerpt,
} from "./review.ts";

export type DiffModalKind = "none" | "comment" | "send" | "notes" | "files" | "help";

export interface DiffBenchOptions {
  cwd: string;
  ref?: string;
  runId?: string;
  runBranch?: string;
  socketPath?: string;
  stdoutMode?: boolean;
}

export class DiffBenchApp {
  private readonly cwd: string;
  private readonly ref?: string;
  private readonly runId?: string;
  private readonly runBranch?: string;
  private readonly socketPath?: string;
  private readonly stdoutMode: boolean;

  private rawDiff = "";
  private diffLabel = "working tree";
  private parsed: ParsedDiff = { files: [], rows: [], totalAdded: 0, totalRemoved: 0 };

  private showLineNumbers = true;
  private cols = process.stdout.columns || 100;
  private rows = process.stdout.rows || 30;
  private cursorRow = 0;
  private scrollTop = 0;
  private selectionRows: { startRow: number; endRow: number } | null = null;

  private batch: ReviewBatch = createReviewBatch("diff");
  private format: MessageFormat = "structured";
  private autoSubmit = true;

  private modal: DiffModalKind = "none";
  private modalIndex = 0;
  private commentExcerpt: SourceExcerpt | null = null;
  private commentText = "";
  private commentCursor = 0;
  private editingAnnotationId: number | null = null;

  private searchActive = false;
  private searchQuery = "";
  private searchMatches: number[] = [];

  private notice: { text: string; tone: "info" | "ok" | "warn" } | null = null;
  private noticeTimer: NodeJS.Timeout | null = null;
  private exiting = false;

  private get outStream(): NodeJS.WriteStream {
    return this.stdoutMode ? process.stderr : process.stdout;
  }

  constructor(options: DiffBenchOptions) {
    this.cwd = path.resolve(options.cwd);
    this.ref = options.ref;
    this.runId = options.runId;
    this.runBranch = options.runBranch;
    this.socketPath = options.socketPath;
    this.stdoutMode = Boolean(options.stdoutMode);
    this.reloadDiff(false);
  }

  public start(): void {
    const out = this.outStream;
    this.cols = out.columns || 100;
    this.rows = out.rows || 30;
    this.reflowDiff();

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf8");
    }

    out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");

    process.stdin.on("data", this.onData);
    out.on("resize", this.onResize);
    process.on("SIGINT", this.onSignal);
    process.on("SIGTERM", this.onSignal);
    process.on("SIGHUP", this.onSignal);
    process.on("uncaughtException", this.onFatalError);
    process.on("unhandledRejection", this.onFatalError);

    this.render();
  }

  public stop(exitCode = 0): void {
    if (this.exiting) return;
    this.exiting = true;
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
    console.error("tio diff-bench fatal error:", err);
    process.exit(1);
  };

  private onResize = (): void => {
    this.cols = this.outStream.columns || 100;
    this.rows = this.outStream.rows || 30;
    this.reflowDiff();
    this.render();
  };

  private contentWidth(): number {
    const gutterW = this.showLineNumbers ? 9 : 4;
    return Math.max(24, this.cols - gutterW);
  }

  private viewportHeight(): number {
    return Math.max(4, this.rows - 4);
  }

  private reloadDiff(announce = true): void {
    const res = loadGitUnifiedDiff(this.cwd, this.ref);
    if (!res.ok) {
      this.rawDiff = "";
      this.diffLabel = this.runId ? `${this.runId}` : path.basename(this.cwd);
      this.parsed = { files: [], rows: [], totalAdded: 0, totalRemoved: 0 };
      this.setNotice(res.error, "warn");
      return;
    }
    this.rawDiff = res.diffText;
    this.diffLabel = this.runId
      ? `${this.runId}${this.runBranch ? ` (${this.runBranch})` : ""}`
      : res.label;
    this.reflowDiff();
    if (this.parsed.files.length > 0 && this.batch.primaryDocument === "diff") {
      this.batch.primaryDocument = this.parsed.files[0].path;
    }
    if (announce) {
      this.setNotice(
        `Refreshed diff (${this.parsed.files.length} file${this.parsed.files.length === 1 ? "" : "s"})`,
        "info",
      );
    }
  }

  private reflowDiff(): void {
    this.parsed = parseUnifiedDiff(this.rawDiff, this.contentWidth());
    this.cursorRow = Math.max(
      0,
      Math.min(this.cursorRow, Math.max(0, this.parsed.rows.length - 1)),
    );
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
      this.cursorRow =
        this.searchMatches.find((r) => r > this.cursorRow) ?? this.searchMatches[0];
    } else {
      this.cursorRow =
        [...this.searchMatches].reverse().find((r) => r < this.cursorRow) ??
        this.searchMatches[this.searchMatches.length - 1];
    }
    this.ensureCursorVisible();
  }

  private jumpKind(kind: "hunk" | "file", dir: 1 | -1): void {
    const indices: number[] = [];
    for (let i = 0; i < this.parsed.rows.length; i++) {
      if (this.parsed.rows[i].kind === kind) indices.push(i);
    }
    if (indices.length === 0) return;
    if (dir > 0) {
      this.cursorRow = indices.find((r) => r > this.cursorRow) ?? indices[0];
    } else {
      this.cursorRow =
        [...indices].reverse().find((r) => r < this.cursorRow) ??
        indices[indices.length - 1];
    }
    this.ensureCursorVisible();
  }

  private isRowAnnotated(rowIdx: number): boolean {
    const row = this.parsed.rows[rowIdx];
    if (!row || row.kind === "file" || row.kind === "meta") return false;
    return this.batch.annotations.some(
      (a) =>
        a.documentPath === row.documentPath &&
        row.sourceLine >= a.startLine &&
        row.sourceLine <= a.endLine,
    );
  }

  private expandSelectionToHunk(): void {
    const row = this.parsed.rows[this.cursorRow];
    if (!row) return;
    if (!this.selectionRows) {
      this.selectionRows = { startRow: this.cursorRow, endRow: this.cursorRow };
    } else if (
      this.selectionRows.startRow > row.hunkStartRow ||
      this.selectionRows.endRow < row.hunkEndRow
    ) {
      this.selectionRows = {
        startRow: row.hunkStartRow,
        endRow: row.hunkEndRow,
      };
    } else {
      this.selectionRows = null;
    }
  }

  private openCommentForSelection(): void {
    const lo = this.selectionRows ? this.selectionRows.startRow : this.cursorRow;
    const hi = this.selectionRows ? this.selectionRows.endRow : this.cursorRow;
    const excerpt = extractDiffExcerpt(this.parsed, lo, hi);
    if (!excerpt) return;
    this.commentExcerpt = excerpt;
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
      this.setNotice("Stage at least one review note first (Enter on a diff line).", "warn");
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
      source: "diff",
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
    this.selectionRows = null;
    this.setNotice(
      (autoSubmitOverride ?? this.autoSubmit)
        ? `Sent ${count} diff note${count === 1 ? "" : "s"} to tio`
        : `Staged ${count} diff note${count === 1 ? "" : "s"} as draft in tio`,
      "ok",
    );
    this.render();
  }

  private async dispatchRunAction(action: "accept_run" | "clean_run"): Promise<void> {
    if (!this.runId || !this.socketPath) {
      this.setNotice("Run actions require opening /diff on an isolated Run (e.g. /diff R1).", "warn");
      return;
    }
    const res = await sendBenchEvent(this.socketPath, {
      type: "action",
      source: "diff",
      action,
      payload: {
        runId: this.runId,
        worktreePath: this.cwd,
        branch: this.runBranch,
      },
    });
    if (!res.ok) {
      this.setNotice(`Action failed: ${res.error}`, "warn");
    } else {
      this.setNotice(
        action === "accept_run"
          ? `Asked tio to integrate ${this.runId}`
          : `Asked tio to clean up ${this.runId} worktree`,
        "ok",
      );
    }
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
      this.selectionRows = null;
      void this.dispatchReview(single, true);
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
    this.selectionRows = null;
    this.setNotice(
      `Staged diff note (${this.batch.annotations.length} total — s preview · S send)`,
      "ok",
    );
  }

  private moveCursor(delta: number, extendSelection = false): void {
    if (this.parsed.rows.length === 0) return;
    const prev = this.cursorRow;
    this.cursorRow = Math.max(
      0,
      Math.min(this.parsed.rows.length - 1, this.cursorRow + delta),
    );
    if (extendSelection) {
      if (!this.selectionRows) {
        this.selectionRows = {
          startRow: Math.min(prev, this.cursorRow),
          endRow: Math.max(prev, this.cursorRow),
        };
      } else {
        this.selectionRows = {
          startRow: Math.min(this.selectionRows.startRow, this.cursorRow),
          endRow: Math.max(this.selectionRows.endRow, this.cursorRow),
        };
      }
    }
    this.ensureCursorVisible();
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
          if (base === 64) this.moveCursor(-3, false);
          else if (base === 65) this.moveCursor(3, false);
          else if (base === 0 && y >= 3 && y <= this.rows - 2) {
            const clicked = this.scrollTop + (y - 3);
            if (clicked >= 0 && clicked < this.parsed.rows.length) {
              const same = clicked === this.cursorRow;
              this.cursorRow = clicked;
              if (same) this.expandSelectionToHunk();
              else this.selectionRows = { startRow: clicked, endRow: clicked };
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

    if (this.modal === "comment") this.handleCommentInput(data);
    else if (this.modal === "send") this.handleSendInput(data);
    else if (this.modal === "notes") this.handleNotesInput(data);
    else if (this.modal === "files") this.handleFilesInput(data);
    else if (this.modal === "help") {
      if (data === "\x1b" || data === "?" || data === "q" || data === "\r") {
        this.modal = "none";
      }
    } else if (this.searchActive) this.handleSearchInput(data);
    else this.handleMainInput(data);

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
          this.selectionRows = null;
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
      if (code === 4 || ch === " ") {
        this.moveCursor(Math.max(4, Math.floor(this.viewportHeight() / 2)));
      } else if (code === 21) {
        this.moveCursor(-Math.max(4, Math.floor(this.viewportHeight() / 2)));
      } else if (code === 9) {
        this.expandSelectionToHunk();
      } else if (code === 13) {
        if (!this.selectionRows) {
          this.selectionRows = { startRow: this.cursorRow, endRow: this.cursorRow };
        } else {
          this.openCommentForSelection();
        }
      } else if (ch === "c") {
        this.openCommentForSelection();
      } else if (ch === "j") this.moveCursor(1, false);
      else if (ch === "k") this.moveCursor(-1, false);
      else if (ch === "J") this.moveCursor(1, true);
      else if (ch === "K") this.moveCursor(-1, true);
      else if (ch === "]") this.jumpKind("hunk", 1);
      else if (ch === "[") this.jumpKind("hunk", -1);
      else if (ch === "}") this.jumpKind("file", 1);
      else if (ch === "{") this.jumpKind("file", -1);
      else if (ch === "g") {
        this.cursorRow = 0;
        this.ensureCursorVisible();
      } else if (ch === "G") {
        this.cursorRow = Math.max(0, this.parsed.rows.length - 1);
        this.ensureCursorVisible();
      } else if (ch === "L") {
        this.showLineNumbers = !this.showLineNumbers;
        this.reflowDiff();
      } else if (ch === "a") {
        this.modalIndex = 0;
        this.modal = "notes";
      } else if (ch === "f") {
        this.modalIndex = 0;
        this.modal = "files";
      } else if (ch === "s") {
        if (this.batch.annotations.length === 0) {
          this.setNotice("Stage at least one note first (Enter on a diff line).", "warn");
        } else {
          this.modal = "send";
        }
      } else if (ch === "S") {
        void this.dispatchReview(this.batch);
      } else if (ch === "A" && this.runId) {
        void this.dispatchRunAction("accept_run");
      } else if (ch === "X" && this.runId) {
        void this.dispatchRunAction("clean_run");
      } else if (ch === "r") {
        this.reloadDiff(true);
      } else if (ch === "/") {
        this.searchActive = true;
        this.searchQuery = "";
        this.searchMatches = [];
      } else if (ch === "n") this.jumpSearch(1);
      else if (ch === "N") this.jumpSearch(-1);
      else if (ch === "?") this.modal = "help";

      i++;
    }
  }

  private handleCommentInput(data: string): void {
    let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (ch === "\x1b") {
        const rest = data.slice(i);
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
        this.saveCommentFromModal(false);
        return;
      }
      if (code === 10) {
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
      const idx = this.parsed.rows.findIndex(
        (r) => r.documentPath === chosen.documentPath && r.sourceLine >= chosen.startLine,
      );
      if (idx >= 0) {
        this.cursorRow = idx;
        this.ensureCursorVisible();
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
    }
  }

  private handleFilesInput(data: string): void {
    const list = this.parsed.files;
    if (data === "\x1b" || data === "q" || data === "f") {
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
    if (data === "\r") {
      const chosen = list[this.modalIndex];
      if (chosen) {
        this.cursorRow = chosen.firstRow;
        this.ensureCursorVisible();
      }
      this.modal = "none";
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
    const statMeta =
      this.parsed.files.length > 0
        ? `${this.parsed.files.length} file${this.parsed.files.length === 1 ? "" : "s"} · +${this.parsed.totalAdded} -${this.parsed.totalRemoved}`
        : "clean";

    const header = renderBenchHeader({
      toolLabel: "tio diff",
      title: this.diffLabel,
      noteCount: this.batch.annotations.length,
      rightMeta: statMeta,
      cols: this.cols,
    });

    const matchSet = new Set(this.searchMatches);
    const body: string[] = [];
    if (this.parsed.rows.length === 0) {
      body.push("");
      body.push(`   ${BENCH_THEME.muted}No diff changes in ${this.cwd} (press r to refresh).${RESET}`);
      while (body.length < vp) body.push("");
    } else {
      for (let i = 0; i < vp; i++) {
        const rIdx = this.scrollTop + i;
        const row = this.parsed.rows[rIdx];
        if (!row) {
          body.push("");
          continue;
        }
        const isSelected = Boolean(
          this.selectionRows &&
            rIdx >= this.selectionRows.startRow &&
            rIdx <= this.selectionRows.endRow,
        );
        body.push(
          formatStyledRowWithGutter({
            styledContent: row.styled,
            plainContent: row.plain,
            sourceLine: row.sourceLine,
            showLineNumbers: this.showLineNumbers && row.kind !== "file" && row.kind !== "meta",
            isAnnotated: this.isRowAnnotated(rIdx),
            isCursor: rIdx === this.cursorRow,
            isSelected,
            isSearchMatch: matchSet.has(rIdx),
            cols: this.cols,
          }),
        );
      }
    }

    const runHints = this.runId ? " · A accept · X clean" : "";
    const hints = this.selectionRows
      ? "Enter comment · Tab whole hunk · Esc clear"
      : `Enter select/comment · Tab hunk · [/] hunks · f files · a notes · s send${runHints} · ? help`;

    const footer = renderBenchFooter({
      hints,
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
    } else if (this.modal === "files") {
      const innerW = Math.max(32, Math.min(this.cols - 8, 72));
      const files = this.parsed.files;
      const maxItems = Math.max(4, Math.min(12, this.rows - 10));
      const idx = Math.max(0, Math.min(this.modalIndex, Math.max(0, files.length - 1)));
      const start = idx >= maxItems ? idx - maxItems + 1 : 0;
      const bodyLines =
        files.length === 0
          ? [`${BENCH_THEME.muted}No changed files.${RESET}`]
          : files.slice(start, start + maxItems).map((f, i) => {
              const sel = start + i === idx;
              const ptr = sel ? `${BENCH_THEME.sand}›${RESET}` : " ";
              const stats = `${BENCH_THEME.sage}+${f.added}${RESET} ${BENCH_THEME.rose}-${f.removed}${RESET}`;
              const line = `${ptr} ${BENCH_THEME.text}${f.path}${RESET}  ${stats}`;
              return sel
                ? `${BENCH_THEME.cursorBg}${fitLine(line, innerW)}${RESET}`
                : truncateAnsi(line, innerW);
            });
      frameLines = compositeOverlayCard(frameLines, this.cols, this.rows, {
        title: `Changed Files (${files.length})`,
        subtitle: this.diffLabel,
        bodyLines,
        footerHint: "↑↓ select · Enter jump · Esc close",
      }).lines;
    } else if (this.modal === "help") {
      const extra: Array<[string, string]> = [
        ["] / [", "Jump to next / previous hunk"],
        ["} / {", "Jump to next / previous file"],
        ["f / L / r", "Changed files list · Line numbers · Refresh git diff"],
      ];
      if (this.runId) {
        extra.push(["A / X", `Accept ${this.runId} changes · Clean ${this.runId} worktree`]);
      }
      const card = renderHelpModalCard("tio diff", extra);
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
