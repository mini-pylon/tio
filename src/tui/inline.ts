import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  buildOsc7501,
  buildOsc7577Clear,
  buildOsc7577Resume,
  type Osc7501Report,
} from "../rex.ts";
import { sanitizeTerminalText, truncateAnsi } from "./ansi.ts";

export interface TerminalSize {
  cols: number;
  rows: number;
}

export interface LiveFrame {
  lines: string[];
  /**
   * 0-based row and 0-based column inside `lines` where the real terminal
   * cursor should rest. When omitted, the cursor stays hidden.
   */
  cursor?: { row: number; col: number };
}

/**
 * Full-viewport alternate-screen terminal controller:
 * - Enters the alternate screen buffer (`\x1b[?1049h`) so native terminal
 *   scrollback is disabled and never polluted.
 * - Traps mouse wheel events via SGR mouse reporting (`\x1b[?1000h\x1b[?1006h`)
 *   so scrolling stays strictly inside tio's internal viewport transcript.
 * - Repaints the entire visible viewport atomically using DEC synchronized output.
 */
export class InlineTerminal extends EventEmitter {
  private active = false;
  private suspended = false;
  private screensaver = false;
  private onResizeBound: () => void;
  private onDataBound: (chunk: Buffer) => void;

  constructor() {
    super();
    this.onResizeBound = () => {
      this.emit("resize", this.size());
    };
    this.onDataBound = (chunk: Buffer) => this.emit("input", chunk.toString("utf8"));
  }

  public size(): TerminalSize {
    return {
      cols: Math.max(40, process.stdout.columns || 100),
      rows: Math.max(12, process.stdout.rows || 30),
    };
  }

  public start(title?: string): void {
    if (this.active) return;
    this.active = true;
    this.suspended = false;

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.resume();
    process.stdin.on("data", this.onDataBound);
    process.stdout.on("resize", this.onResizeBound);

    let initSeq =
      "\x1b[?1049h" + // enter alternate screen buffer (disallows native scrollback)
      "\x1b[?2004h" + // enable bracketed paste
      "\x1b[?1004h" + // enable focus reporting
      "\x1b[?1000h\x1b[?1006h"; // trap mouse wheel/button events (SGR mode)
    if (title) {
      const safeTitle = sanitizeTerminalText(title, { preserveNewlines: false });
      initSeq += `\x1b]0;${safeTitle}\x1b\\`;
    }
    initSeq += buildOsc7501({ state: "idle", app: "tio" });
    // Clear viewport, home cursor, and use a blinking vertical line cursor (DECSCUSR 5)
    initSeq += "\x1b[2J\x1b[H\x1b[5 q";
    process.stdout.write(initSeq);
  }

  public isScreensaverActive(): boolean {
    return this.screensaver;
  }

  public enterScreensaver(): void {
    if (!this.active || this.suspended || this.screensaver) return;
    this.screensaver = true;
    // Already in alternate screen; enable any-motion mouse tracking so moving
    // the mouse in the pane wakes the centered screensaver cleanly.
    process.stdout.write("\x1b[?25l\x1b[?1003h\x1b[?1006h\x1b[2J\x1b[H");
  }

  public renderScreensaver(lines: string[]): void {
    if (!this.active || this.suspended || !this.screensaver) return;
    const { cols, rows } = this.size();
    const clamped = lines.slice(0, rows).map((l) => truncateAnsi(l, cols));
    process.stdout.write(
      `\x1b[?2026h\x1b[H\x1b[2J${clamped.join("\r\n")}\x1b[?2026l`,
    );
  }

  public exitScreensaver(): void {
    if (!this.screensaver) return;
    this.screensaver = false;
    // Disable any-motion tracking while keeping normal SGR wheel/button trapping active
    process.stdout.write("\x1b[?1003l\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[H\x1b[5 q\x1b[?25h");
  }

  public clearViewport(): void {
    if (!this.active || this.suspended) return;
    process.stdout.write("\x1b[?2026h\x1b[2J\x1b[H\x1b[?2026l");
  }

  public reportStatus(report: Osc7501Report): void {
    if (!this.active || this.suspended) return;
    process.stdout.write(buildOsc7501(report));
  }

  public reportResume(argv: string[], cwd: string): void {
    if (!this.active) return;
    const seq = buildOsc7577Resume({ argv, cwd });
    if (seq) process.stdout.write(seq);
  }

  public setProgramState(
    state: "idle" | "working" | "done" | "error" | "blocked",
    options?: { msg?: string; kind?: "permission" | "question" | "auth" },
  ): void {
    if (!this.active || this.suspended) return;
    process.stdout.write(
      buildOsc7501({
        state,
        app: "tio",
        kind: options?.kind,
        msg: options?.msg,
      }),
    );
  }

  public setTitle(title: string): void {
    if (!this.active || this.suspended) return;
    const safeTitle = sanitizeTerminalText(title, { preserveNewlines: false });
    process.stdout.write(`\x1b]0;${safeTitle}\x1b\\`);
  }

  /**
   * Paints the full viewport atomically at row 1..rows using DEC synchronized
   * output. Every line is truncated to `cols` and preceded by `\x1b[2K` so
   * stale characters never linger and the terminal never scrolls.
   */
  public renderLive(frame: LiveFrame): void {
    if (!this.active || this.suspended || this.screensaver) return;
    const { cols, rows } = this.size();
    const lines = frame.lines
      .slice(0, rows)
      .map((l) => truncateAnsi(l, cols));

    const padded: string[] = [];
    for (let r = 0; r < rows; r++) {
      padded.push(`\x1b[2K${lines[r] ?? ""}`);
    }

    let seq = "\x1b[?2026h\x1b[?25l\x1b[H";
    seq += padded.join("\r\n");

    if (frame.cursor) {
      const targetRow = Math.max(0, Math.min(rows - 1, frame.cursor.row));
      const targetCol = Math.max(0, Math.min(cols - 1, frame.cursor.col));
      seq += `\x1b[${targetRow + 1};${targetCol + 1}H\x1b[5 q\x1b[?25h`;
    }

    seq += "\x1b[?2026l";
    process.stdout.write(seq);
  }

  /**
   * Temporarily suspends raw alternate-screen TUI mode so an external
   * interactive CLI (login flows, banner/spinner studios) can run with full
   * TTY control, then restores alternate-screen mode cleanly.
   */
  public async runInteractiveCommand(
    command: string,
    args: string[],
    options?: { cwd?: string; env?: NodeJS.ProcessEnv },
  ): Promise<{ exitCode: number | null; error?: string }> {
    if (!this.active) {
      return { exitCode: 1, error: "Terminal not active" };
    }

    this.suspended = true;
    process.stdin.off("data", this.onDataBound);
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }

    process.stdout.write(
      "\x1b[?2026h\x1b[0m\x1b[?1003l\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?1004l\x1b[0 q\x1b[?25h\x1b[?1049l\x1b[?2026l",
    );

    let result: { exitCode: number | null; error?: string };
    try {
      result = await new Promise((resolve) => {
        const child = spawn(command, args, {
          cwd: options?.cwd ?? process.cwd(),
          env: options?.env ?? process.env,
          stdio: "inherit",
        });
        child.on("error", (err) => {
          resolve({ exitCode: 1, error: err.message });
        });
        child.on("close", (code) => {
          resolve({ exitCode: code });
        });
      });
    } finally {
      this.suspended = false;
      if (this.active) {
        if (process.stdin.isTTY) {
          try {
            process.stdin.setRawMode(true);
          } catch {
            // ignore
          }
        }
        process.stdin.resume();
        process.stdin.on("data", this.onDataBound);
        process.stdout.write(
          "\x1b[?1049h\x1b[?2004h\x1b[?1004h\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[H\x1b[5 q",
        );
      }
    }

    return result;
  }

  public stop(): void {
    if (!this.active) return;
    this.active = false;
    this.suspended = false;
    this.screensaver = false;

    process.stdin.off("data", this.onDataBound);
    process.stdout.off("resize", this.onResizeBound);

    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    process.stdin.pause();

    let cleanup = "\x1b[?2026h";
    cleanup += buildOsc7501({ state: "clear" });
    const clearResume = buildOsc7577Clear();
    if (clearResume) cleanup += clearResume;
    cleanup +=
      "\x1b[0m\x1b[?1003l\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?1004l\x1b[0 q\x1b[?25h\x1b[?1049l\x1b[?2026l";
    process.stdout.write(cleanup);
  }
}
