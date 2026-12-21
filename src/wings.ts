import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { resolveExecutable } from "./providers/index.ts";
import type { RunRole, WorkerChunkKind } from "./types.ts";

export interface PlankRunner {
  command: string;
  prefixArgs: string[];
  resolvedPath: string;
}

export interface WingsRuntimeInfo {
  hasWingsCli: boolean;
  wingsBin: string | null;
  hasWingsPortal: boolean;
  wingsPortalBin: string | null;
  wingsPortalViaWings: boolean;
  hasPlankCli: boolean;
  plankRunner: PlankRunner | null;
}

export interface WingsRuntimeDetectOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  resolveBin?: (cmd: string) => string | null;
}

function defaultPlankFallbackPaths(cwd?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const paths: string[] = [];
  if (cwd) {
    paths.push(path.join(cwd, "node_modules", ".bin", "plank"));
  }
  const home = env.HOME || os.homedir();
  paths.push(
    path.join(home, "Repos", "plank", "dist", "cli.js"),
    path.join(home, "Repos", "plank", "prototype", "runtime", "cli.js"),
    path.join(home, "Repos", "plank", "prototype", "runtime", "index.js"),
  );
  return Array.from(new Set(paths));
}

function isRegularExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function detectWingsPortal(
  wingsBin: string | null,
  resolveBin: (cmd: string) => string | null = resolveExecutable,
  env: NodeJS.ProcessEnv = process.env,
): { available: boolean; bin: string | null; viaWings: boolean } {
  const override = env.TIO_WINGS_PORTAL_BIN?.trim();
  if (override && isRegularExistingFile(override)) {
    return { available: true, bin: override, viaWings: false };
  }

  const direct = resolveBin("wings-portal");
  if (direct) {
    return { available: true, bin: direct, viaWings: false };
  }

  if (!wingsBin) {
    return { available: false, bin: null, viaWings: false };
  }

  try {
    const res = spawnSync(wingsBin, ["--which", "portal", "--json"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      env,
    });
    if (res.status === 0 && res.stdout) {
      const parsed = JSON.parse(res.stdout.trim()) as {
        path?: string | null;
        resolved?: string | null;
        kind?: string | null;
        found?: boolean;
      };
      const resolved =
        (typeof parsed.path === "string" && parsed.path) ||
        (typeof parsed.resolved === "string" && parsed.resolved) ||
        null;
      if (resolved || parsed.found === true || parsed.kind === "builtin") {
        return { available: true, bin: resolved ?? wingsBin, viaWings: true };
      }
    }
  } catch {
    // Portal subcommand unavailable
  }

  return { available: false, bin: null, viaWings: false };
}

export function detectPlankRunner(
  cwd?: string,
  resolveBin: (cmd: string) => string | null = resolveExecutable,
  env: NodeJS.ProcessEnv = process.env,
): PlankRunner | null {
  const override = env.TIO_PLANK_BIN?.trim();
  if (override && isRegularExistingFile(override)) {
    if (override.endsWith(".js") || override.endsWith(".mjs") || override.endsWith(".ts")) {
      return { command: process.execPath, prefixArgs: [override], resolvedPath: override };
    }
    return { command: override, prefixArgs: [], resolvedPath: override };
  }

  const onPath = resolveBin("plank");
  if (onPath) {
    return { command: onPath, prefixArgs: [], resolvedPath: onPath };
  }

  for (const candidate of defaultPlankFallbackPaths(cwd, env)) {
    if (!isRegularExistingFile(candidate)) continue;
    if (candidate.endsWith(".js") || candidate.endsWith(".mjs") || candidate.endsWith(".ts")) {
      return { command: process.execPath, prefixArgs: [candidate], resolvedPath: candidate };
    }
    return { command: candidate, prefixArgs: [], resolvedPath: candidate };
  }

  return null;
}

export function detectWingsRuntime(
  cwd?: string,
  options?: WingsRuntimeDetectOptions,
): WingsRuntimeInfo {
  const env = options?.env ?? process.env;
  const resolveBin = options?.resolveBin ?? resolveExecutable;
  const effectiveCwd = options?.cwd ?? cwd;

  const overrideWings = env.TIO_WINGS_BIN?.trim();
  const wingsBin =
    overrideWings && isRegularExistingFile(overrideWings)
      ? overrideWings
      : resolveBin("wings");

  const portal = detectWingsPortal(wingsBin, resolveBin, env);
  const plankRunner = detectPlankRunner(effectiveCwd, resolveBin, env);

  return {
    hasWingsCli: Boolean(wingsBin),
    wingsBin,
    hasWingsPortal: portal.available,
    wingsPortalBin: portal.bin,
    wingsPortalViaWings: portal.viaWings,
    hasPlankCli: Boolean(plankRunner),
    plankRunner,
  };
}

export function isGitRepo(cwd: string): boolean {
  try {
    if (fs.existsSync(path.join(cwd, ".git"))) {
      return true;
    }
    const res = spawnSync("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return res.status === 0 && res.stdout.trim() === "true";
  } catch {
    return false;
  }
}

export function mapRoleToWingsWorkflow(role?: RunRole): string {
  switch (role) {
    case "study":
      return "study";
    case "sketch":
      return "sketch";
    case "critique":
      return "critique";
    case "polish":
      return "polish";
    case "research":
      return "critique";
    case "build":
    default:
      return "build";
  }
}

export interface WingsRunDispatchArgsOptions {
  cwd: string;
  workflow: string;
  briefPath: string;
  author?: string;
  driver?: string;
  base?: string;
  ref?: string;
}

export function buildWingsRunArgs(options: WingsRunDispatchArgsOptions): string[] {
  const args = [
    "run",
    "--repo",
    options.cwd,
    "--workflow",
    options.workflow,
  ];
  if (options.author) {
    args.push("--author", options.author);
  }
  if (options.driver) {
    args.push("--driver", options.driver);
  }
  if (options.base) {
    args.push("--base", options.base);
  }
  if (options.ref) {
    args.push("--ref", options.ref);
  }
  args.push("--json", options.briefPath);
  return args;
}

export function parseWingsDispatchOutput(stdout: string): { runId: string } | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        run_id?: unknown;
        id?: unknown;
        run?: { run_id?: unknown };
      };
      const id =
        (typeof parsed.run_id === "string" && parsed.run_id) ||
        (typeof parsed.id === "string" && parsed.id) ||
        (typeof parsed.run?.run_id === "string" && parsed.run.run_id) ||
        null;
      if (id) return { runId: id.trim() };
    } catch {
      // Fall through to plain-text parsing
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  if (last && /^[A-Za-z0-9._-]+$/.test(last)) {
    return { runId: last };
  }
  return null;
}

export interface WingsLogEvent {
  seq?: number;
  kind: WorkerChunkKind;
  text: string;
}

function classifyStreamText(stream: string | undefined, text: string): WorkerChunkKind {
  if (stream === "stderr") return "stderr";
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as { type?: string };
      if (obj.type === "system") return "system";
      if (obj.type === "result") return "result";
      if (obj.type === "error") return "error";
    } catch {
      // treat as text
    }
  }
  return "text";
}

function extractEventsFromPage(page: unknown, out: WingsLogEvent[]): void {
  if (!page || typeof page !== "object") return;
  const rec = page as Record<string, unknown>;
  if (Array.isArray(rec.events)) {
    for (const item of rec.events) {
      if (!item || typeof item !== "object") continue;
      const ev = item as Record<string, unknown>;
      const text = typeof ev.text === "string" ? ev.text : "";
      if (!text) continue;
      const stream = typeof ev.stream === "string" ? ev.stream : undefined;
      const seq = typeof ev.seq === "number" ? ev.seq : undefined;
      out.push({ seq, kind: classifyStreamText(stream, text), text });
    }
    return;
  }
  if (typeof rec.text === "string" && rec.text) {
    const stream = typeof rec.stream === "string" ? rec.stream : undefined;
    const seq = typeof rec.seq === "number" ? rec.seq : undefined;
    out.push({ seq, kind: classifyStreamText(stream, rec.text), text: rec.text });
  }
}

export function parseWingsLogsOutput(raw: string): WingsLogEvent[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const events: WingsLogEvent[] = [];

  // Try whole-document JSON first (`wings run logs <id> --follow --json`)
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) extractEventsFromPage(item, events);
        return events;
      }
      if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.logs)) {
          for (const page of obj.logs) extractEventsFromPage(page, events);
          return events;
        }
        if (obj.logs && typeof obj.logs === "object") {
          extractEventsFromPage(obj.logs, events);
          return events;
        }
        extractEventsFromPage(obj, events);
        if (events.length > 0) return events;
      }
    } catch {
      // Fall through to NDJSON / line-by-line parsing
    }
  }

  for (const line of trimmed.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("{")) {
      try {
        const obj = JSON.parse(t) as Record<string, unknown>;
        const before = events.length;
        if (obj.logs) {
          if (Array.isArray(obj.logs)) {
            for (const page of obj.logs) extractEventsFromPage(page, events);
          } else {
            extractEventsFromPage(obj.logs, events);
          }
        } else {
          extractEventsFromPage(obj, events);
        }
        if (events.length > before) continue;
      } catch {
        // treat as plain line
      }
    }
    events.push({ kind: "text", text: line });
  }

  return events;
}

export interface WingsRunShow {
  runId: string;
  state: string;
  worktreePath?: string;
  branch?: string;
  cli?: string;
  model?: string;
  closingNote?: string;
  failReason?: string;
}

export function parseWingsShowOutput(stdout: string): WingsRunShow | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as {
      run?: Record<string, unknown>;
    };
    const run = parsed.run ?? (parsed as unknown as Record<string, unknown>);
    if (!run || typeof run !== "object") return null;
    const runId = typeof run.run_id === "string" ? run.run_id : "";
    const state = typeof run.state === "string" ? run.state : "unknown";
    const worktreePath =
      typeof run.worktree === "string" && run.worktree ? run.worktree : undefined;
    const branch =
      typeof run.branch === "string" && run.branch ? run.branch : undefined;
    const admission =
      run.admission && typeof run.admission === "object"
        ? (run.admission as Record<string, unknown>)
        : undefined;
    const choice =
      admission?.choice && typeof admission.choice === "object"
        ? (admission.choice as Record<string, unknown>)
        : undefined;
    const cli = typeof choice?.cli === "string" ? choice.cli : undefined;
    const model = typeof choice?.model === "string" ? choice.model : undefined;
    const outputs =
      run.outputs && typeof run.outputs === "object"
        ? (run.outputs as Record<string, unknown>)
        : undefined;
    const closingNote =
      typeof outputs?.closing_note === "string" && outputs.closing_note
        ? outputs.closing_note
        : undefined;
    const lifecycle = Array.isArray(run.lifecycle) ? run.lifecycle : [];
    const lastEntry = lifecycle[lifecycle.length - 1] as Record<string, unknown> | undefined;
    const failReason =
      typeof lastEntry?.reason === "string" && lastEntry.reason
        ? lastEntry.reason
        : undefined;

    return {
      runId,
      state,
      worktreePath,
      branch,
      cli,
      model,
      closingNote,
      failReason,
    };
  } catch {
    return null;
  }
}

export interface WingsRunResult {
  branch?: string;
  origin?: string;
  commits: Array<{ sha: string; subject: string }>;
  changedFiles: string[];
  closingNote?: string;
  commands: string[];
  diffSummary: string;
}

export function formatWingsDiffSummary(
  commits: Array<{ sha: string; subject: string }>,
  changedFiles: string[],
): string {
  if (commits.length === 0 && changedFiles.length === 0) {
    return "no commits (closing note only)";
  }
  const commitPart = `${commits.length} commit${commits.length === 1 ? "" : "s"}`;
  if (changedFiles.length === 0) return commitPart;
  const preview = changedFiles.slice(0, 4).join(", ");
  const extra = changedFiles.length > 4 ? ` +${changedFiles.length - 4} more` : "";
  return `${commitPart} · ${changedFiles.length} file${changedFiles.length === 1 ? "" : "s"} (${preview}${extra})`;
}

export function parseWingsResultOutput(stdout: string): WingsRunResult | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as {
      result?: Record<string, unknown>;
    };
    const res = parsed.result ?? (parsed as unknown as Record<string, unknown>);
    if (!res || typeof res !== "object") return null;

    const branch =
      typeof res.branch === "string" && res.branch ? res.branch : undefined;
    const origin =
      typeof res.origin === "string" && res.origin ? res.origin : undefined;
    const rawCommits = Array.isArray(res.commits) ? res.commits : [];
    const commits = rawCommits
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
      .map((c) => ({
        sha: typeof c.sha === "string" ? c.sha : "",
        subject: typeof c.subject === "string" ? c.subject : "",
      }))
      .filter((c) => Boolean(c.sha || c.subject));
    const changedFiles = Array.isArray(res.changed_files)
      ? res.changed_files.filter((f): f is string => typeof f === "string")
      : [];
    const closingNote =
      typeof res.closing_note === "string" && res.closing_note
        ? res.closing_note
        : undefined;
    const commands = Array.isArray(res.commands)
      ? res.commands.filter((c): c is string => typeof c === "string")
      : [];

    return {
      branch,
      origin,
      commits,
      changedFiles,
      closingNote,
      commands,
      diffSummary: formatWingsDiffSummary(commits, changedFiles),
    };
  } catch {
    return null;
  }
}

function killChildGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // fallback
    }
  }
  try {
    child.kill(sig);
  } catch {
    // ignore
  }
}

async function execCapture(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}> {
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "Aborted before start.",
      timedOut: false,
      error: "Aborted before start.",
    };
  }

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      resolve({ exitCode: 1, stdout: "", stderr: msg, timedOut: false, error: msg });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError: string | undefined;
    let settled = false;
    let forceKillTimer: NodeJS.Timeout | null = null;
    let exitDrainTimer: NodeJS.Timeout | null = null;
    const MAX_BYTES = 2 * 1024 * 1024;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // ignore
      }
      resolve({ exitCode, stdout, stderr, timedOut, error: spawnError });
    };

    const killChild = () => {
      killChildGroup(child, "SIGTERM");
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          killChildGroup(child, "SIGKILL");
          finish(null);
        }, 1500);
        forceKillTimer.unref();
      }
    };

    const onAbort = () => killChild();
    if (options.signal) {
      if (options.signal.aborted) killChild();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, options.timeoutMs)
        : null;
    timer?.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_BYTES) {
        stdout += chunk.toString("utf8").slice(0, MAX_BYTES - stdout.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_BYTES) {
        stderr += chunk.toString("utf8").slice(0, MAX_BYTES - stderr.length);
      }
    });
    child.on("error", (err) => {
      spawnError = err.message;
      stderr += err.message;
      finish(1);
    });
    child.on("exit", (code) => {
      if (!settled && !exitDrainTimer) {
        exitDrainTimer = setTimeout(() => {
          killChildGroup(child, "SIGKILL");
          finish(code);
        }, 300);
        exitDrainTimer.unref();
      }
    });
    child.on("close", (code) => finish(code));
  });
}

export async function launchWingsRun(options: {
  wingsBin: string;
  cwd: string;
  workflow: string;
  brief: string;
  author?: string;
  driver?: string;
  base?: string;
  ref?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<
  | { ok: true; runId: string; briefDir: string; briefPath: string; args: string[] }
  | { ok: false; error: string }
> {
  const briefDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-wings-brief-"));
  const briefPath = path.join(briefDir, "brief.md");
  fs.writeFileSync(briefPath, options.brief, "utf8");

  const args = buildWingsRunArgs({
    cwd: options.cwd,
    workflow: options.workflow,
    briefPath,
    author: options.author,
    driver: options.driver,
    base: options.base,
    ref: options.ref,
  });

  const res = await execCapture(options.wingsBin, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: 30_000,
  });

  if (res.exitCode !== 0) {
    fs.rmSync(briefDir, { recursive: true, force: true });
    const errText = (res.stderr || res.stdout || `wings run exited with code ${res.exitCode}`).trim();
    return { ok: false, error: errText };
  }

  const parsed = parseWingsDispatchOutput(res.stdout);
  if (!parsed) {
    fs.rmSync(briefDir, { recursive: true, force: true });
    return {
      ok: false,
      error: `Could not parse run ID from wings run output: ${res.stdout.trim() || "(empty)"}`,
    };
  }

  return { ok: true, runId: parsed.runId, briefDir, briefPath, args };
}

export function streamWingsRunLogs(options: {
  wingsBin: string;
  runId: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onEvent: (ev: WingsLogEvent) => void;
  onStderr?: (line: string) => void;
  onClose: (code: number | null, signal: NodeJS.Signals | null) => void;
}): ChildProcess {
  const child = spawn(
    options.wingsBin,
    ["run", "logs", options.runId, "--follow", "--json"],
    {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const MAX_RAW_BYTES = 1024 * 1024;
  let rawStdout = "";
  let emittedCount = 0;
  let closed = false;

  const finishOnce = (code: number | null, signal: NodeJS.Signals | null) => {
    if (closed) return;
    closed = true;
    // If stdout was a single multi-line JSON document printed on completion, flush parsed events now.
    if (emittedCount === 0 && rawStdout.trim()) {
      for (const ev of parseWingsLogsOutput(rawStdout)) {
        options.onEvent(ev);
      }
    }
    options.onClose(code, signal);
  };

  if (child.stdout) {
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (emittedCount === 0 && rawStdout.length < MAX_RAW_BYTES) {
        rawStdout += `${line}\n`;
      }
      const trimmed = line.trim();
      if (!trimmed) return;
      // If the binary emits complete JSON objects line-by-line (NDJSON), stream them immediately.
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        const parsed = parseWingsLogsOutput(trimmed);
        if (parsed.length > 0) {
          rawStdout = "";
          for (const ev of parsed) {
            emittedCount++;
            options.onEvent(ev);
          }
        }
      }
    });
  }

  if (child.stderr) {
    const rlErr = readline.createInterface({ input: child.stderr });
    rlErr.on("line", (line) => {
      if (line.trim()) options.onStderr?.(line);
    });
  }

  child.on("error", (err) => {
    options.onStderr?.(err.message);
    finishOnce(1, null);
  });

  child.on("close", (code, signal) => finishOnce(code, signal));

  return child;
}

export async function readWingsRunShow(
  wingsBin: string,
  runId: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<WingsRunShow | null> {
  const res = await execCapture(wingsBin, ["run", "show", runId, "--json"], {
    cwd,
    env,
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) return null;
  return parseWingsShowOutput(res.stdout);
}

export async function readWingsRunResult(
  wingsBin: string,
  runId: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<WingsRunResult | null> {
  const res = await execCapture(wingsBin, ["run", "result", runId, "--json"], {
    cwd,
    env,
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) return null;
  return parseWingsResultOutput(res.stdout);
}

export async function stopWingsRun(
  wingsBin: string,
  runId: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; output: string }> {
  const res = await execCapture(wingsBin, ["run", "stop", runId, "--json"], {
    cwd,
    env,
    timeoutMs: 15_000,
  });
  return {
    ok: res.exitCode === 0,
    output: (res.stdout || res.stderr).trim(),
  };
}

export async function cleanWingsRun(
  wingsBin: string,
  runId: string,
  options: { cwd?: string; force?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<{ ok: boolean; output: string }> {
  const args = ["run", "clean", runId];
  if (options.force) args.push("--force");
  const res = await execCapture(wingsBin, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: 15_000,
  });
  return {
    ok: res.exitCode === 0,
    output: (res.stdout || res.stderr || (res.exitCode === 0 ? `Cleaned worktree for ${runId}.` : `Failed to clean ${runId}.`)).trim(),
  };
}

// ---------------------------------------------------------------------------
// wings checks run --json
// ---------------------------------------------------------------------------

export interface WingsCheckItem {
  name: string;
  kind: string;
  status: string;
  exit: number | null;
  jobId: string | null;
  reason: string | null;
  note: string | null;
}

export interface WingsChecksResult {
  ok: boolean;
  passed: boolean;
  exitCode: number | null;
  results: WingsCheckItem[];
  summary: string;
  error?: string;
}

export function parseWingsChecksOutput(
  stdout: string,
  exitCode: number | null,
): WingsChecksResult {
  try {
    const parsed = JSON.parse(stdout.trim()) as {
      results?: Array<Record<string, unknown>>;
      passed?: boolean;
    };
    const rawResults = Array.isArray(parsed.results) ? parsed.results : [];
    const results: WingsCheckItem[] = rawResults.map((r) => ({
      name: typeof r.name === "string" ? r.name : "unknown",
      kind: typeof r.kind === "string" ? r.kind : "gate",
      status: typeof r.status === "string" ? r.status : "unknown",
      exit: typeof r.exit === "number" ? r.exit : null,
      jobId: typeof r.job_id === "string" ? r.job_id : null,
      reason: typeof r.reason === "string" ? r.reason : null,
      note: typeof r.note === "string" ? r.note : null,
    }));
    const passed =
      typeof parsed.passed === "boolean"
        ? parsed.passed
        : exitCode === 0 && results.every((r) => r.status === "pass" || r.status === "not-run");

    const passCount = results.filter((r) => r.status === "pass").length;
    const failCount = results.filter((r) => r.status === "fail" || r.status === "error").length;
    const lines = [
      `wings checks: ${passed ? "passed" : "findings"} (${passCount}/${results.length} passed${failCount > 0 ? `, ${failCount} failing` : ""})`,
      ...results.map((r) => {
        const extra = [r.reason, r.note].filter(Boolean).join(" — ");
        return `- [${r.status}] ${r.name} (${r.kind})${extra ? `: ${extra}` : ""}`;
      }),
    ];

    return {
      ok: true,
      passed,
      exitCode,
      results,
      summary: lines.join("\n"),
    };
  } catch {
    return {
      ok: false,
      passed: false,
      exitCode,
      results: [],
      summary: "",
      error: `Unable to parse wings checks JSON output: ${stdout.trim() || "(empty)"}`,
    };
  }
}

export async function runWingsChecks(options: {
  cwd: string;
  names?: string[];
  kind?: "gate" | "advisory";
  wingsBin?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<WingsChecksResult> {
  const wingsBin = options.wingsBin ?? detectWingsRuntime(options.cwd, { env: options.env }).wingsBin;
  if (!wingsBin) {
    return {
      ok: false,
      passed: false,
      exitCode: null,
      results: [],
      summary: "",
      error: "wings CLI not found on PATH.",
    };
  }

  const args = ["checks", "run"];
  if (options.names && options.names.length > 0) {
    args.push(...options.names);
  }
  if (options.kind) {
    args.push("--kind", options.kind);
  }
  args.push("--json");

  const res = await execCapture(wingsBin, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: 120_000,
    signal: options.signal,
  });

  // Exit 0 (all passed) and exit 6 (findings) both emit valid wings.checks.run/1 JSON.
  if ((res.exitCode === 0 || res.exitCode === 6) && res.stdout.trim()) {
    return parseWingsChecksOutput(res.stdout, res.exitCode);
  }

  const errText = (res.stderr || res.stdout || `wings checks run exited with code ${res.exitCode}`).trim();
  return {
    ok: false,
    passed: false,
    exitCode: res.exitCode,
    results: [],
    summary: "",
    error: errText,
  };
}

// ---------------------------------------------------------------------------
// wings portal
// ---------------------------------------------------------------------------

export interface WingsPortalResult {
  ok: boolean;
  available: boolean;
  url?: string;
  output: string;
  error?: string;
}

export function extractPortalUrl(text: string): string | undefined {
  try {
    const parsed = JSON.parse(text.trim()) as { url?: unknown; link?: unknown };
    if (typeof parsed.url === "string" && parsed.url) return parsed.url;
    if (typeof parsed.link === "string" && parsed.link) return parsed.link;
  } catch {
    // plain text
  }
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match ? match[0] : undefined;
}

export async function runWingsPortal(options: {
  cwd: string;
  action?: string;
  target?: string;
  title?: string;
  extraArgs?: string[];
  wingsBin?: string | null;
  portalBin?: string | null;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<WingsPortalResult> {
  const runtime = detectWingsRuntime(options.cwd, { env: options.env });
  const wingsBin = options.wingsBin !== undefined ? options.wingsBin : runtime.wingsBin;
  const portalBin =
    options.portalBin !== undefined
      ? options.portalBin
      : runtime.hasWingsPortal
        ? runtime.wingsPortalBin
        : null;

  if (!portalBin) {
    return {
      ok: false,
      available: false,
      output: "",
      error:
        "wings portal is not available (no wings-portal binary found on PATH or via `wings --which portal`).",
    };
  }

  const subArgs: string[] = [];
  if (options.action) subArgs.push(options.action);
  if (options.target) subArgs.push(options.target);
  if (options.title) subArgs.push("--title", options.title);
  if (options.extraArgs && options.extraArgs.length > 0) {
    subArgs.push(...options.extraArgs);
  }

  const useWingsDispatch = Boolean(wingsBin && runtime.wingsPortalViaWings && portalBin === wingsBin);
  const cmd = useWingsDispatch ? wingsBin! : portalBin;
  const args = useWingsDispatch ? ["portal", ...subArgs] : subArgs;

  const res = await execCapture(cmd, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: 60_000,
    signal: options.signal,
  });

  const combined = (res.stdout || res.stderr).trim();
  const url = extractPortalUrl(res.stdout || combined);
  if (res.exitCode !== 0) {
    return {
      ok: false,
      available: true,
      url,
      output: combined,
      error: (res.stderr || res.stdout || `wings portal exited with code ${res.exitCode}`).trim(),
    };
  }

  return {
    ok: true,
    available: true,
    url,
    output: combined || (url ? `Published: ${url}` : "wings portal completed."),
  };
}

// ---------------------------------------------------------------------------
// plank_eval (config synthesis + runner + report & screenshot parsing)
// ---------------------------------------------------------------------------

export interface PlankViewportInput {
  id: string;
  width: number;
  height: number;
}

export interface PlankTokenPairInput {
  id: string;
  foreground: string;
  background: string;
  minimum: number;
}

export interface PlankEvalConfigInput {
  url?: string;
  directory?: string;
  baselineUrl?: string;
  baselineDirectory?: string;
  routes?: string[];
  readySelector?: string;
  selectors?: string[];
  viewports?: PlankViewportInput[];
  tokenPairs?: PlankTokenPairInput[];
  caseTimeoutMs?: number;
}

function sanitizeId(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

export function synthesizePlankConfig(input: PlankEvalConfigInput): string {
  const candidateTarget = input.url
    ? { url: input.url }
    : input.directory
      ? { directory: input.directory }
      : null;

  if (!candidateTarget) {
    throw new Error("plank_eval requires either `url`, `directory`, or a repo plank.config.*.");
  }

  const hasExplicitBaseline = Boolean(input.baselineUrl || input.baselineDirectory);
  const baselineTarget = input.baselineUrl
    ? { url: input.baselineUrl }
    : input.baselineDirectory
      ? { directory: input.baselineDirectory }
      : candidateTarget;

  const routes = input.routes && input.routes.length > 0 ? input.routes : ["/"];
  const readySelector = input.readySelector?.trim() || "body";
  const seenScenarioIds = new Set<string>();
  const scenarios = routes.map((route, idx) => {
    const normalizedPath = route.startsWith("/") ? route : `/${route}`;
    const baseId = normalizedPath === "/" ? "home" : sanitizeId(normalizedPath, `route-${idx + 1}`);
    let id = baseId;
    let n = 2;
    while (seenScenarioIds.has(id)) {
      id = `${baseId}-${n++}`;
    }
    seenScenarioIds.add(id);
    return { id, path: normalizedPath, readySelector };
  });

  const viewports: PlankViewportInput[] =
    input.viewports && input.viewports.length > 0
      ? input.viewports
      : [
          { id: "desktop", width: 1440, height: 900 },
          { id: "mobile", width: 390, height: 844 },
        ];
  const seenVariantIds = new Set<string>();
  const variants = viewports.map((vp, idx) => {
    const baseId = sanitizeId(vp.id || `vp-${idx + 1}`, `vp-${idx + 1}`);
    let id = baseId;
    let n = 2;
    while (seenVariantIds.has(id)) {
      id = `${baseId}-${n++}`;
    }
    seenVariantIds.add(id);
    return {
      id,
      viewport: {
        width: Math.max(320, Math.round(vp.width)),
        height: Math.max(320, Math.round(vp.height)),
      },
    };
  });

  const evaluators: Array<Record<string, unknown>> = [
    {
      use: "layoutBounds",
      ...(input.selectors && input.selectors.length > 0
        ? { parameters: { selectors: input.selectors } }
        : {}),
    },
    { use: "axe" },
  ];

  if (input.tokenPairs && input.tokenPairs.length > 0) {
    evaluators.push({
      use: "tokenContracts",
      parameters: { pairs: input.tokenPairs },
    });
  }

  const configObj = {
    targets: {
      baseline: baselineTarget,
      candidate: candidateTarget,
    },
    scenarios,
    variants,
    evaluators,
    gate: { mode: hasExplicitBaseline ? "regressions" : "none" },
    network: { allowHosts: [] },
    caseTimeoutMs: input.caseTimeoutMs ?? 30_000,
  };

  return `export default ${JSON.stringify(configObj, null, 2)};\n`;
}

export interface PlankFindingItem {
  identity: string;
  outcome: string;
  status: string;
  severity: string;
  title: string;
  details: string;
}

export interface PlankParsedReport {
  runId: string;
  outcomeLabel: string;
  exitCode: number;
  totalChecks: number;
  passingChecks: number;
  findings: PlankFindingItem[];
  screenshotPaths: string[];
  summary: string;
}

export function parsePlankReport(reportPath: string, runDir: string): PlankParsedReport {
  const raw = JSON.parse(fs.readFileSync(reportPath, "utf8")) as {
    run?: { id?: string };
    outcome?: { exit?: number; label?: string; blocking?: string[]; incomplete?: string[] };
    cases?: Array<{
      revision?: string;
      scenario?: string;
      variant?: string;
      evaluator?: string;
      status?: string;
      error?: string;
      evidenceDir?: string;
    }>;
    checks?: Array<{
      identity?: string;
      outcome?: string;
      blocking?: boolean;
      candidate?: {
        id?: string;
        title?: string;
        status?: string;
        severity?: string;
        details?: string;
      };
      baseline?: {
        id?: string;
        title?: string;
        status?: string;
        severity?: string;
        details?: string;
      };
    }>;
  };

  const runId = raw.run?.id || path.basename(runDir);
  const outcomeLabel = raw.outcome?.label || "unknown";
  const exitCode = typeof raw.outcome?.exit === "number" ? raw.outcome.exit : 0;
  const checks = Array.isArray(raw.checks) ? raw.checks : [];

  const findings: PlankFindingItem[] = [];
  let passingChecks = 0;

  for (const ch of checks) {
    const side = ch.candidate ?? ch.baseline;
    const status = side?.status ?? "unknown";
    const outcome = ch.outcome ?? "unchanged";
    if (status === "pass" && outcome !== "regression" && outcome !== "worsened" && outcome !== "new failure") {
      passingChecks++;
      continue;
    }
    if (status === "not-tested" && outcome === "unchanged") {
      continue;
    }
    findings.push({
      identity: ch.identity ?? side?.id ?? "check",
      outcome,
      status,
      severity: side?.severity ?? "notice",
      title: side?.title ?? "",
      details: side?.details ?? "",
    });
  }

  // Locate generated screenshot.png paths (prefer candidate screenshots, deduplicated per scenario/variant).
  const cases = Array.isArray(raw.cases) ? raw.cases : [];
  const orderedCases = [
    ...cases.filter((c) => c.revision === "candidate"),
    ...cases.filter((c) => c.revision !== "candidate"),
  ];
  const seenKeys = new Set<string>();
  const screenshotPaths: string[] = [];

  for (const c of orderedCases) {
    if (!c.evidenceDir) continue;
    const shot = path.isAbsolute(c.evidenceDir)
      ? path.join(c.evidenceDir, "screenshot.png")
      : path.join(runDir, c.evidenceDir, "screenshot.png");
    if (!isRegularExistingFile(shot)) continue;
    const key = `${c.revision ?? "cand"}:${c.scenario ?? ""}:${c.variant ?? ""}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    screenshotPaths.push(shot);
  }

  const lines: string[] = [
    `plank eval (${runId}): ${outcomeLabel} — ${passingChecks}/${checks.length} checks passed, ${findings.length} finding${findings.length === 1 ? "" : "s"}`,
  ];

  const caseErrors = cases.filter((c) => c.status === "error" && c.error);
  for (const ce of caseErrors.slice(0, 5)) {
    lines.push(`- [case error] ${ce.evaluator}/${ce.scenario}/${ce.variant}: ${ce.error}`);
  }

  for (const f of findings.slice(0, 20)) {
    const desc = f.details || f.title;
    lines.push(
      `- [${f.severity}/${f.status}${f.outcome && f.outcome !== "unchanged" ? ` · ${f.outcome}` : ""}] ${f.identity}${desc ? `: ${desc}` : ""}`,
    );
  }
  if (findings.length > 20) {
    lines.push(`… +${findings.length - 20} more findings`);
  }
  if (screenshotPaths.length > 0) {
    lines.push(`Screenshots captured: ${screenshotPaths.length}`);
  }

  return {
    runId,
    outcomeLabel,
    exitCode,
    totalChecks: checks.length,
    passingChecks,
    findings,
    screenshotPaths,
    summary: lines.join("\n"),
  };
}

export function findLatestPlankReport(outDir: string): { runDir: string; reportPath: string } | null {
  try {
    const entries = fs
      .readdirSync(outDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        const dir = path.join(outDir, e.name);
        const reportPath = path.join(dir, "report.json");
        try {
          const stat = fs.statSync(reportPath);
          return stat.isFile() ? { runDir: dir, reportPath, mtimeMs: stat.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter((x): x is { runDir: string; reportPath: string; mtimeMs: number } => Boolean(x))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (entries.length === 0) return null;
    return { runDir: entries[0].runDir, reportPath: entries[0].reportPath };
  } catch {
    return null;
  }
}

export interface PlankEvalRunResult {
  ok: boolean;
  report?: PlankParsedReport;
  stdout: string;
  stderr: string;
  error?: string;
  cleanup?: () => void;
}

export async function runPlankEval(options: {
  cwd: string;
  configPath?: string;
  url?: string;
  directory?: string;
  baselineUrl?: string;
  baselineDirectory?: string;
  routes?: string[];
  readySelector?: string;
  selectors?: string[];
  viewports?: PlankViewportInput[];
  tokenPairs?: PlankTokenPairInput[];
  plankRunner?: PlankRunner;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<PlankEvalRunResult> {
  const runner =
    options.plankRunner ??
    detectWingsRuntime(options.cwd, { env: options.env }).plankRunner;
  if (!runner) {
    return {
      ok: false,
      stdout: "",
      stderr: "",
      error:
        "plank CLI not found on PATH, in node_modules/.bin, or at ~/Repos/plank/dist/cli.js.",
    };
  }

  let effectiveConfigPath: string | undefined;
  // Allocate a unique per-invocation output directory so failed or concurrent runs
  // can never return stale reports or screenshots from prior invocations.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-plank-eval-"));
  const outDir = path.join(tempDir, "runs");
  fs.mkdirSync(outDir, { recursive: true });
  const cleanup = () => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  };

  if (options.configPath) {
    effectiveConfigPath = path.resolve(options.cwd, options.configPath);
  } else if (!options.url && !options.directory) {
    for (const candidate of ["plank.config.ts", "plank.config.js", "plank.config.mjs"]) {
      const full = path.join(options.cwd, candidate);
      if (isRegularExistingFile(full)) {
        effectiveConfigPath = full;
        break;
      }
    }
    if (!effectiveConfigPath) {
      cleanup();
      return {
        ok: false,
        stdout: "",
        stderr: "",
        error:
          "No plank.config.{ts,js,mjs} found in workspace. Pass `url` or `directory` to run an ad-hoc plank evaluation.",
      };
    }
  } else {
    effectiveConfigPath = path.join(tempDir, "plank.config.mjs");
    const resolvedDir = options.directory
      ? path.resolve(options.cwd, options.directory)
      : undefined;
    const resolvedBaselineDir = options.baselineDirectory
      ? path.resolve(options.cwd, options.baselineDirectory)
      : undefined;
    const cfgText = synthesizePlankConfig({
      url: options.url,
      directory: resolvedDir,
      baselineUrl: options.baselineUrl,
      baselineDirectory: resolvedBaselineDir,
      routes: options.routes,
      readySelector: options.readySelector,
      selectors: options.selectors,
      viewports: options.viewports,
      tokenPairs: options.tokenPairs,
    });
    fs.writeFileSync(effectiveConfigPath, cfgText, "utf8");
  }

  const args = [
    ...runner.prefixArgs,
    "run",
    "--config",
    effectiveConfigPath,
    "--root",
    options.cwd,
    "--out",
    outDir,
  ];

  const res = await execCapture(runner.command, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: 120_000,
    signal: options.signal,
  });

  if (res.timedOut) {
    cleanup();
    return {
      ok: false,
      stdout: res.stdout,
      stderr: res.stderr,
      error: "plank eval timed out after 120s.",
    };
  }

  if (res.error) {
    cleanup();
    return {
      ok: false,
      stdout: res.stdout,
      stderr: res.stderr,
      error: `plank execution error: ${res.error}`,
    };
  }

  const latest = findLatestPlankReport(outDir);
  if (latest) {
    try {
      const report = parsePlankReport(latest.reportPath, latest.runDir);
      return {
        ok: true,
        report,
        stdout: res.stdout,
        stderr: res.stderr,
        cleanup,
      };
    } catch (err) {
      cleanup();
      return {
        ok: false,
        stdout: res.stdout,
        stderr: res.stderr,
        error: `Failed to parse plank report.json: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  cleanup();
  return {
    ok: false,
    stdout: res.stdout,
    stderr: res.stderr,
    error: (res.stderr || res.stdout || `plank exited with code ${res.exitCode} without writing report.json`).trim(),
  };
}
