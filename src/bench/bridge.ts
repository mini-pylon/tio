import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MessageFormat } from "./review.ts";

export type BenchSource = "doc" | "diff" | "compare" | "knobs" | "eval" | "image" | "bench";

export interface CompareRunSnapshot {
  id: string;
  name: string;
  provider: string;
  role?: string;
  status: string;
  branch?: string;
  worktreePath?: string;
  cwd: string;
  elapsed: string;
  diffStat: string;
  changedFiles: string[];
  summary: string;
}

export interface EvalBenchFinding {
  id: string;
  identity: string;
  status: string;
  outcome: string;
  severity: string;
  title: string;
  details: string;
}

export interface EvalBenchReport {
  runId: string;
  targetLabel: string;
  outcomeLabel: string;
  totalChecks: number;
  passingChecks: number;
  findings: EvalBenchFinding[];
  screenshotPaths: string[];
  summary: string;
  timestamp: number;
}

export type BenchSurfaceSpec =
  | {
      kind: "doc";
      id?: string;
      title?: string;
      filePath?: string;
      markdown?: string;
      cwd?: string;
      line?: number;
    }
  | {
      kind: "diff";
      id?: string;
      title?: string;
      cwd: string;
      ref?: string;
      runId?: string;
      runBranch?: string;
    }
  | {
      kind: "compare";
      id?: string;
      title?: string;
      runs: CompareRunSnapshot[];
    }
  | {
      kind: "knobs";
      id?: string;
      title?: string;
      cwd: string;
      filePath?: string;
    }
  | {
      kind: "eval";
      id?: string;
      title?: string;
      report: EvalBenchReport;
    }
  | {
      kind: "image";
      id?: string;
      title?: string;
      cwd: string;
      filePath?: string;
      paths?: string[];
      compare?: boolean;
    };

/** Events sent from the Bench Pane -> hosting `tio` session */
export type BenchEvent =
  | {
      type: "submit_review";
      source: BenchSource;
      format: MessageFormat;
      text: string;
      noteCount: number;
      documents: string[];
      /** When false, stage text into tio's composer instead of submitting immediately */
      autoSubmit?: boolean;
    }
  | {
      type: "action";
      source: BenchSource;
      action: string;
      payload?: Record<string, unknown>;
    };

/** Commands pushed from `tio` (agent or slash commands) -> running Bench Pane */
export type BenchCommand =
  | {
      type: "open_surface";
      spec: BenchSurfaceSpec;
      toast?: string;
    }
  | {
      type: "toast";
      text: string;
      tone?: "info" | "ok" | "warn";
    }
  | {
      type: "close";
    };

export function defaultBenchBridgePath(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tio-bench-"));
}

function assertSafeBridgeDir(bridgeDir: string): void {
  const stat = fs.lstatSync(bridgeDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Unsafe bench bridge path (not a real directory): ${bridgeDir}`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`Unsafe bench bridge path (owned by uid ${stat.uid}): ${bridgeDir}`);
  }
}

function inboxDir(bridgeDir: string): string {
  return path.join(bridgeDir, "inbox");
}

function outboxDir(bridgeDir: string): string {
  return path.join(bridgeDir, "outbox");
}

function heartbeatPath(bridgeDir: string): string {
  return path.join(bridgeDir, "bench.alive");
}

function writeAtomicJson(dir: string, payload: unknown): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = path.join(dir, `.${id}.tmp`);
  const finalPath = path.join(dir, `${id}.json`);
  fs.writeFileSync(tmpPath, JSON.stringify(payload), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, finalPath);
}

function drainDirectory<T>(dir: string, onItem: (item: T) => void): void {
  let files: string[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json") && !f.startsWith("."))
      .sort();
  } catch {
    return;
  }

  for (const file of files) {
    const fullPath = path.join(dir, file);
    let raw = "";
    try {
      raw = fs.readFileSync(fullPath, "utf8");
      fs.unlinkSync(fullPath);
    } catch {
      continue;
    }
    try {
      const parsed = JSON.parse(raw) as T;
      if (parsed && typeof parsed === "object") {
        onItem(parsed);
      }
    } catch {
      // skip malformed file
    }
  }
}

export function writeBenchHeartbeat(bridgeDir: string, pid = process.pid): void {
  try {
    if (!fs.existsSync(bridgeDir)) return;
    const tmp = path.join(bridgeDir, `.bench.alive.${pid}.tmp`);
    fs.writeFileSync(
      tmp,
      JSON.stringify({ pid, updatedAt: Date.now() }),
      { encoding: "utf8", mode: 0o600 },
    );
    fs.renameSync(tmp, heartbeatPath(bridgeDir));
  } catch {
    // ignore transient errors
  }
}

export function clearBenchHeartbeat(bridgeDir: string, pid = process.pid): void {
  try {
    const p = heartbeatPath(bridgeDir);
    if (!fs.existsSync(p)) return;
    const data = JSON.parse(fs.readFileSync(p, "utf8")) as { pid?: number };
    if (!data.pid || data.pid === pid) {
      fs.unlinkSync(p);
    }
  } catch {
    // ignore
  }
}

export function isBenchProcessAlive(bridgeDir: string, maxAgeMs = 4500): boolean {
  try {
    const p = heartbeatPath(bridgeDir);
    if (!fs.existsSync(p)) return false;
    const data = JSON.parse(fs.readFileSync(p, "utf8")) as {
      pid?: number;
      updatedAt?: number;
    };
    if (typeof data.pid !== "number" || typeof data.updatedAt !== "number") {
      return false;
    }
    if (Date.now() - data.updatedAt > maxAgeMs) return false;
    process.kill(data.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Bidirectional atomic-file IPC bridge hosted inside `tio`:
 * - Receives `BenchEvent`s pushed by the Bench Pane (`inbox/` and legacy root `*.json`)
 * - Pushes `BenchCommand`s (`open_surface`, `toast`, `close`) to the running Bench Pane (`outbox/`)
 * - Tracks whether a managed Bench Pane process is currently alive (`isBenchAlive()`)
 */
export class BenchBridgeServer {
  public readonly socketPath: string;
  private readonly explicitPath: boolean;
  private watchers: fs.FSWatcher[] = [];
  private pollTimer: NodeJS.Timeout | null = null;
  private started = false;
  private readonly onEvent: (ev: BenchEvent) => void;

  constructor(
    onEvent: (ev: BenchEvent) => void,
    bridgeDir?: string,
  ) {
    this.onEvent = onEvent;
    this.explicitPath = Boolean(bridgeDir);
    this.socketPath = bridgeDir ?? defaultBenchBridgePath();
  }

  public start(): Promise<string> {
    if (this.started) return Promise.resolve(this.socketPath);
    if (this.explicitPath) {
      fs.mkdirSync(this.socketPath, { recursive: true, mode: 0o700 });
    }
    assertSafeBridgeDir(this.socketPath);
    fs.mkdirSync(inboxDir(this.socketPath), { recursive: true, mode: 0o700 });
    fs.mkdirSync(outboxDir(this.socketPath), { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.socketPath, 0o700);
    } catch {
      // ignore on platforms without POSIX chmod
    }

    this.started = true;
    for (const dir of [this.socketPath, inboxDir(this.socketPath)]) {
      try {
        const w = fs.watch(dir, () => this.drain());
        w.on("error", () => {
          // ignore watcher errors when bridge dir is removed on shutdown
        });
        w.unref();
        this.watchers.push(w);
      } catch {
        // fallback poll handles delivery
      }
    }

    this.pollTimer = setInterval(() => this.drain(), 120);
    this.pollTimer.unref();
    this.drain();
    return Promise.resolve(this.socketPath);
  }

  public isBenchAlive(): boolean {
    return this.started && isBenchProcessAlive(this.socketPath);
  }

  public pushCommand(cmd: BenchCommand): { ok: true } | { ok: false; error: string } {
    if (!this.started) {
      return { ok: false, error: "Bench bridge server is not started." };
    }
    try {
      writeAtomicJson(outboxDir(this.socketPath), cmd);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public drain(): void {
    if (!this.started) return;
    const handle = (ev: BenchEvent) => {
      if (ev && typeof ev.type === "string") {
        this.onEvent(ev);
      }
    };
    drainDirectory<BenchEvent>(inboxDir(this.socketPath), handle);
    // Also drain root directory for backwards compatibility with legacy clients
    drainDirectory<BenchEvent>(this.socketPath, handle);
  }

  public stop(): void {
    const wasStarted = this.started;
    if (wasStarted && isBenchProcessAlive(this.socketPath)) {
      try {
        writeAtomicJson(outboxDir(this.socketPath), { type: "close" } satisfies BenchCommand);
      } catch {
        // ignore
      }
    }
    this.started = false;
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers = [];
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    try {
      fs.rmSync(this.socketPath, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Client-side listener run inside `bin/bench.ts` to receive `BenchCommand`s
 * pushed from `tio` and publish its liveness heartbeat.
 */
export class BenchBridgeClient {
  public readonly bridgeDir: string;
  private watcher: fs.FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly onCommand: (cmd: BenchCommand) => void;

  constructor(bridgeDir: string, onCommand: (cmd: BenchCommand) => void) {
    this.bridgeDir = bridgeDir;
    this.onCommand = onCommand;
  }

  public start(): void {
    const out = outboxDir(this.bridgeDir);
    try {
      fs.mkdirSync(out, { recursive: true, mode: 0o700 });
    } catch {
      // ignore
    }
    writeBenchHeartbeat(this.bridgeDir);
    this.heartbeatTimer = setInterval(() => writeBenchHeartbeat(this.bridgeDir), 1200);
    this.heartbeatTimer.unref();

    try {
      this.watcher = fs.watch(out, () => this.drain());
      this.watcher.on("error", () => {
        this.onCommand({ type: "close" });
      });
      this.watcher.unref();
    } catch {
      this.watcher = null;
    }

    this.pollTimer = setInterval(() => {
      if (!fs.existsSync(this.bridgeDir)) {
        this.onCommand({ type: "close" });
        return;
      }
      this.drain();
    }, 120);
    this.pollTimer.unref();
    this.drain();
  }

  public drain(): void {
    drainDirectory<BenchCommand>(outboxDir(this.bridgeDir), (cmd) => {
      if (cmd && typeof cmd.type === "string") {
        this.onCommand(cmd);
      }
    });
  }

  public stop(): void {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    clearBenchHeartbeat(this.bridgeDir);
  }
}

/**
 * Client helper used by second-pane studio tools to atomically dispatch a
 * structured event back to the hosting `tio` process.
 */
export async function sendBenchEvent(
  bridgeDir: string,
  event: BenchEvent,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    if (!fs.existsSync(bridgeDir) || !fs.statSync(bridgeDir).isDirectory()) {
      return { ok: false, error: "tio bench bridge is not active." };
    }
    const targetDir = fs.existsSync(inboxDir(bridgeDir))
      ? inboxDir(bridgeDir)
      : bridgeDir;
    writeAtomicJson(targetDir, event);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
