import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { buildWorkerEnv, PROVIDERS } from "../providers/index.ts";
import { sanitizeTerminalText } from "../tui/ansi.ts";
import type {
  TioConfig,
  WorkerChunkKind,
  WorkerRecord,
  WorkerSpawnRequest,
  WorkerStatus,
} from "../types.ts";
import {
  cleanWingsRun,
  detectWingsRuntime,
  isGitRepo,
  launchWingsRun,
  mapRoleToWingsWorkflow,
  readWingsRunResult,
  readWingsRunShow,
  stopWingsRun,
  streamWingsRunLogs,
} from "../wings.ts";

export { buildWorkerEnv };

export function isTerminalStatus(status: WorkerStatus): boolean {
  return status === "completed" || status === "failed" || status === "killed";
}

export interface SimulatedWorkerHandle {
  readonly record: WorkerRecord;
  log(kind: WorkerChunkKind, text: string): void;
  complete(finalOutput?: string): void;
  fail(error: string): void;
}

export class WorkerManager extends EventEmitter {
  private readonly config: TioConfig;
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly wingsBins = new Map<string, string>();
  private readonly simKillHandlers = new Map<string, () => void>();
  private readonly textBuffers = new Map<string, string[]>();
  private readonly logSeqs = new Map<string, number>();
  private readonly finalizedIds = new Set<string>();
  private readonly killRequested = new Set<string>();
  private readonly killTimers = new Map<string, NodeJS.Timeout>();
  private nextId = 1;

  constructor(config: TioConfig) {
    super();
    this.config = config;
  }

  public list(): WorkerRecord[] {
    return Array.from(this.workers.values());
  }

  public get(id: string): WorkerRecord | undefined {
    return this.workers.get(id) ?? this.workers.get(id.toUpperCase());
  }

  private resolveId(id: string): string {
    if (this.workers.has(id)) return id;
    const upper = id.toUpperCase();
    if (this.workers.has(upper)) return upper;
    return id;
  }

  public runningCount(): number {
    let count = 0;
    for (const w of this.workers.values()) {
      if (!isTerminalStatus(w.status)) count++;
    }
    return count;
  }

  public spawn(req: WorkerSpawnRequest): WorkerRecord {
    const running = this.runningCount();
    if (running >= this.config.workers.maxConcurrent) {
      throw new Error(
        `Run concurrency limit reached (${running}/${this.config.workers.maxConcurrent}). Wait for or stop an active run first.`,
      );
    }

    const adapter = PROVIDERS[req.provider];
    if (!adapter) {
      throw new Error(`Unknown provider: ${req.provider}`);
    }

    const providerCfg = this.config.providers[req.provider];
    if (providerCfg.enabled === false) {
      throw new Error(
        `Provider "${req.provider}" is currently excluded in your tio config. Run /setup to re-enable it.`,
      );
    }
    const effectiveReq: WorkerSpawnRequest = {
      ...req,
      permissionMode: req.permissionMode ?? this.config.workers.defaultPermissionMode,
      cwd: req.cwd ? path.resolve(this.config.cwd, req.cwd) : this.config.cwd,
    };

    let useWingsBin: string | null = null;
    let fallbackNote: string | undefined;
    if (effectiveReq.isolated || effectiveReq.crossFamily) {
      const runtime = detectWingsRuntime(effectiveReq.cwd);
      if (runtime.wingsBin && isGitRepo(effectiveReq.cwd!)) {
        useWingsBin = runtime.wingsBin;
      } else {
        const modeLabel = effectiveReq.isolated ? "isolated worktree" : "cross-family";
        const reason = !runtime.wingsBin
          ? "wings CLI is not installed on PATH"
          : `"${effectiveReq.cwd}" is not a git repository`;
        if (!effectiveReq.allowFallback) {
          throw new Error(
            `Cannot start ${modeLabel} run: ${reason}. Pass allow_fallback: true to run directly in the shared workspace instead.`,
          );
        }
        fallbackNote = `${reason}; fell back to direct runner without worktree isolation${effectiveReq.crossFamily ? " or cross-family routing" : ""}.`;
      }
    }

    const id = `R${this.nextId++}`;
    const shortPrompt = req.prompt.replace(/\s+/g, " ").trim().slice(0, 36);
    const name = req.name?.trim() || shortPrompt || `${req.provider}-${id}`;

    if (useWingsBin) {
      return this.spawnViaWings(id, name, effectiveReq, useWingsBin);
    }

    const invocation = adapter.buildInvocation(effectiveReq, providerCfg);

    const record: WorkerRecord = {
      id,
      name,
      role: req.role,
      provider: req.provider,
      model: req.model || providerCfg.defaultModel,
      prompt: req.prompt,
      cwd: effectiveReq.cwd!,
      command: invocation.command,
      args: invocation.args,
      status: "starting",
      backend: "direct",
      ...(fallbackNote ? { fallbackNote } : {}),
      startedAt: Date.now(),
      logs: [],
      finalOutput: "",
    };

    this.workers.set(id, record);
    this.textBuffers.set(id, []);
    if (fallbackNote) {
      this.appendLog(record, "system", fallbackNote);
    }

    const env = buildWorkerEnv(adapter, providerCfg);

    let child: ChildProcess;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: record.cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.failWorker(record, `Failed to spawn ${invocation.command}: ${msg}`);
      return record;
    }

    this.processes.set(id, child);
    record.pid = child.pid;
    record.status = "running";
    this.appendLog(record, "system", `spawned: ${invocation.command} (${record.provider})`);
    this.emitChange(id);

    // Feed stdin if required, then always close stdin so headless CLIs don't block
    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE if process exits early
      });
      if (invocation.stdin !== undefined) {
        child.stdin.write(invocation.stdin);
      }
      child.stdin.end();
    }

    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        const chunk = adapter.parseLine(line);
        if (!chunk) return;

        if (chunk.sessionId) record.sessionId = chunk.sessionId;
        if (chunk.model && !record.model) record.model = chunk.model;

        if (chunk.text) {
          this.appendLog(record, chunk.kind, chunk.text);
        }

        if (chunk.isFinalResult && chunk.text) {
          record.finalOutput = chunk.text;
        } else if (chunk.kind === "text" && chunk.text) {
          this.textBuffers.get(id)?.push(chunk.text);
        }

        if (chunk.isError && chunk.text) {
          record.error = chunk.text;
        }

        this.emitChange(id);
      });
    }

    if (child.stderr) {
      const rlErr = readline.createInterface({ input: child.stderr });
      rlErr.on("line", (line) => {
        if (!line.trim()) return;
        this.appendLog(record, "stderr", line);
        this.emitChange(id);
      });
    }

    child.on("error", (err: NodeJS.ErrnoException) => {
      this.clearKillTimer(id);
      this.processes.delete(id);
      const hint =
        err.code === "ENOENT"
          ? `Binary "${invocation.command}" not found on PATH. ${adapter.authHint}`
          : err.message;
      this.failWorker(record, hint);
    });

    let exitDrainTimer: NodeJS.Timeout | null = null;
    const finalizeDirect = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exitDrainTimer) {
        clearTimeout(exitDrainTimer);
        exitDrainTimer = null;
      }
      this.clearKillTimer(id);
      this.processes.delete(id);
      if (this.finalizedIds.has(id)) return;
      this.finalizedIds.add(id);

      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // ignore
      }

      record.exitCode = code;
      record.signal = signal;
      record.finishedAt = Date.now();

      if (!record.finalOutput) {
        const buffered = this.textBuffers.get(id) ?? [];
        record.finalOutput = buffered.join("\n").trim();
      }

      if (
        this.killRequested.has(id) ||
        record.status === "stopping" ||
        record.status === "killed"
      ) {
        record.status = "killed";
        this.appendLog(record, "system", `terminated (${signal ?? "killed"})`);
      } else if (code === 0 && !record.error) {
        record.status = "completed";
        this.appendLog(record, "system", `completed in ${formatElapsed(record)}`);
      } else {
        record.status = "failed";
        if (!record.error) {
          const lastErr = [...record.logs]
            .reverse()
            .find((l) => l.kind === "stderr" || l.kind === "error");
          record.error = lastErr?.text || `Process exited with code ${code ?? "null"}`;
        }
        this.appendLog(record, "error", `failed (exit ${code ?? "?"}): ${record.error}`);
      }

      this.emitChange(id);
      this.emit("exit", record);
    };

    child.on("exit", (code, signal) => {
      if (this.finalizedIds.has(id) || exitDrainTimer) return;
      exitDrainTimer = setTimeout(() => {
        exitDrainTimer = null;
        if (child.pid && process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
        finalizeDirect(code, signal);
      }, 400);
      exitDrainTimer.unref();
    });

    child.on("close", (code, signal) => finalizeDirect(code, signal));

    return record;
  }

  private spawnViaWings(
    id: string,
    name: string,
    req: WorkerSpawnRequest,
    wingsBin: string,
  ): WorkerRecord {
    const workflow = mapRoleToWingsWorkflow(req.role);
    const author = req.author || (req.crossFamily ? "claude" : undefined);
    const driver = req.driver || (req.crossFamily ? "claude" : undefined);

    const record: WorkerRecord = {
      id,
      name,
      role: req.role,
      provider: req.provider,
      model: req.model,
      prompt: req.prompt,
      cwd: req.cwd!,
      command: wingsBin,
      args: ["run", "--repo", req.cwd!, "--workflow", workflow, "--json"],
      status: "starting",
      backend: "wings",
      startedAt: Date.now(),
      logs: [],
      finalOutput: "",
    };

    this.workers.set(id, record);
    this.textBuffers.set(id, []);
    this.wingsBins.set(id, wingsBin);
    this.appendLog(
      record,
      "system",
      `dispatching wings run (${workflow}${req.crossFamily ? ", cross-family" : ", isolated worktree"})...`,
    );
    this.emitChange(id);

    // Sanitize env for wings runs: strip OSC7577_TOKEN and provider API keys for
    // every provider whose useApiKey is not explicitly enabled (cross-family runs
    // may dispatch a different provider family than req.provider).
    const wingsEnv: NodeJS.ProcessEnv = { ...process.env };
    delete wingsEnv.OSC7577_TOKEN;
    for (const [pid, adapter] of Object.entries(PROVIDERS)) {
      const pCfg = this.config.providers[pid as ProviderId];
      if (!pCfg?.useApiKey) {
        for (const key of adapter.stripEnvKeys) {
          delete wingsEnv[key];
        }
      }
    }
    wingsEnv.CI = wingsEnv.CI || "1";
    wingsEnv.NO_COLOR = "1";

    void (async () => {
      let briefDirToClean: string | null = null;
      try {
        const launched = await launchWingsRun({
          wingsBin,
          cwd: record.cwd,
          workflow,
          brief: req.prompt,
          author,
          driver,
          base: req.base,
          env: wingsEnv,
        });

        if (!launched.ok) {
          if (this.killRequested.has(id) || record.status === "stopping") {
            this.finalizeKilledWorker(record, "terminated (killed before start)");
          } else if (!isTerminalStatus(record.status)) {
            this.failWorker(record, `wings run failed: ${launched.error}`);
          }
          return;
        }

        briefDirToClean = launched.briefDir;
        record.wingsRunId = launched.runId;
        record.branch = `wings/work/${launched.runId}`;
        record.args = launched.args;

        if (
          this.killRequested.has(id) ||
          record.status === "stopping" ||
          record.status === "killed"
        ) {
          fs.rmSync(launched.briefDir, { recursive: true, force: true });
          briefDirToClean = null;
          await stopWingsRun(wingsBin, launched.runId, record.cwd);
          this.finalizeKilledWorker(record, "terminated (killed)");
          return;
        }

        record.status = "running";
        this.appendLog(record, "system", `wings run ${launched.runId} (${workflow}) started`);
        this.emitChange(id);

        // Eagerly fetch initial show metadata for worktree/model details
        void readWingsRunShow(wingsBin, launched.runId, record.cwd).then((show) => {
          if (!show) return;
          if (show.worktreePath) record.worktreePath = show.worktreePath;
          if (show.branch) record.branch = show.branch;
          if (show.model) record.model = show.model;
          this.emitChange(id);
        });

        const logChild = streamWingsRunLogs({
          wingsBin,
          runId: launched.runId,
          cwd: record.cwd,
          env: wingsEnv,
          onEvent: (ev) => {
            this.appendLog(record, ev.kind, ev.text);
            if (ev.kind === "text" || ev.kind === "result") {
              this.textBuffers.get(id)?.push(ev.text);
            }
            this.emitChange(id);
          },
          onStderr: (line) => {
            this.appendLog(record, "stderr", line);
            this.emitChange(id);
          },
          onClose: (code, signal) => {
            briefDirToClean = null;
            this.clearKillTimer(id);
            this.processes.delete(id);
            try {
              fs.rmSync(launched.briefDir, { recursive: true, force: true });
            } catch {
              // ignore
            }

            void (async () => {
              if (this.finalizedIds.has(id)) return;
              const [show, res] = await Promise.all([
                readWingsRunShow(wingsBin, launched.runId, record.cwd),
                readWingsRunResult(wingsBin, launched.runId, record.cwd),
              ]);
              if (this.finalizedIds.has(id)) return;
              this.finalizedIds.add(id);

              if (show?.worktreePath) record.worktreePath = show.worktreePath;
              if (res?.branch || show?.branch) record.branch = res?.branch ?? show?.branch;
              if (show?.model) record.model = show.model;
              if (res?.diffSummary) record.diffSummary = res.diffSummary;

              const closing = res?.closingNote ?? show?.closingNote;
              if (closing) {
                record.finalOutput = closing;
              } else if (!record.finalOutput) {
                record.finalOutput = (this.textBuffers.get(id) ?? []).join("\n").trim();
              }

              record.exitCode = code;
              record.signal = signal;
              record.finishedAt = Date.now();

              if (
                this.killRequested.has(id) ||
                record.status === "stopping" ||
                record.status === "killed"
              ) {
                record.status = "killed";
                this.appendLog(record, "system", `terminated (${signal ?? "killed"})`);
              } else {
                const succeeded =
                  show?.state === "succeeded" ||
                  (show === null && code === 0 && !record.error);
                if (succeeded) {
                  record.status = "completed";
                  const meta = [record.branch, record.diffSummary].filter(Boolean).join(" · ");
                  this.appendLog(
                    record,
                    "system",
                    `completed in ${formatElapsed(record)}${meta ? ` (${meta})` : ""}`,
                  );
                } else {
                  record.status = "failed";
                  record.error =
                    record.error ||
                    (show?.failReason
                      ? `wings run ${show.state} (${show.failReason})`
                      : show?.state
                        ? `wings run ended in state "${show.state}"`
                        : `wings run exited with code ${code ?? "null"}`);
                  this.appendLog(record, "error", `failed: ${record.error}`);
                }
              }

              this.emitChange(id);
              this.emit("exit", record);
            })();
          },
        });

        this.processes.set(id, logChild);
        record.pid = logChild.pid;
        this.emitChange(id);
      } catch (err) {
        if (briefDirToClean) {
          try {
            fs.rmSync(briefDirToClean, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (this.killRequested.has(id) || record.status === "stopping") {
          this.finalizeKilledWorker(record, "terminated (killed)");
        } else if (!isTerminalStatus(record.status)) {
          this.failWorker(record, `wings run error: ${msg}`);
        }
      }
    })();

    return record;
  }

  public async cleanRun(
    idOrWingsRunId: string,
    force = false,
  ): Promise<{ ok: boolean; output: string }> {
    const record = this.get(idOrWingsRunId);
    const wingsRunId = record?.wingsRunId ?? idOrWingsRunId;
    const cwd = record?.cwd ?? this.config.cwd;
    const wingsBin =
      (record ? this.wingsBins.get(record.id) : undefined) ??
      detectWingsRuntime(cwd).wingsBin;

    if (!wingsBin) {
      return { ok: false, output: "wings CLI not found on PATH." };
    }
    if (record && record.backend !== "wings") {
      return {
        ok: false,
        output: `Run ${record.id} ran directly (not via wings); no isolated worktree to clean.`,
      };
    }

    const res = await cleanWingsRun(wingsBin, wingsRunId, { cwd, force });
    if (res.ok && record) {
      record.worktreePath = undefined;
      this.appendLog(record, "system", `cleaned worktree (${wingsRunId})`);
      this.emitChange(record.id);
    }
    return res;
  }

  /**
   * Registers an in-memory simulated worker (used by `/demo` UI fixtures)
   * that behaves identically to a real worker in drawers, inspection, and kill flows.
   */
  public createSimulated(options: {
    provider: WorkerSpawnRequest["provider"];
    name: string;
    role?: WorkerSpawnRequest["role"];
    prompt: string;
    model?: string;
    onKill?: () => void;
  }): SimulatedWorkerHandle {
    const id = `R${this.nextId++}`;
    const record: WorkerRecord = {
      id,
      name: options.name,
      role: options.role,
      provider: options.provider,
      model: options.model,
      prompt: options.prompt,
      cwd: this.config.cwd,
      command: `demo:${options.provider}`,
      args: [],
      status: "running",
      startedAt: Date.now(),
      logs: [],
      finalOutput: "",
    };

    this.workers.set(id, record);
    this.textBuffers.set(id, []);
    if (options.onKill) {
      this.simKillHandlers.set(id, options.onKill);
    }

    this.appendLog(record, "system", `simulated run started (${record.provider})`);
    this.emitChange(id);

    return {
      record,
      log: (kind, text) => {
        if (isTerminalStatus(record.status)) return;
        this.appendLog(record, kind, text);
        if (kind === "text") {
          this.textBuffers.get(id)?.push(text);
        }
        this.emitChange(id);
      },
      complete: (finalOutput) => {
        if (isTerminalStatus(record.status)) return;
        this.simKillHandlers.delete(id);
        record.status = "completed";
        record.exitCode = 0;
        record.finishedAt = Date.now();
        record.finalOutput =
          finalOutput ?? (this.textBuffers.get(id) ?? []).join("\n").trim();
        this.appendLog(record, "system", `completed in ${formatElapsed(record)}`);
        this.emitChange(id);
        this.emit("exit", record);
      },
      fail: (error) => {
        if (isTerminalStatus(record.status)) return;
        this.simKillHandlers.delete(id);
        record.exitCode = 1;
        this.failWorker(record, error);
      },
    };
  }

  public kill(id: string, options?: { graceMs?: number }): boolean {
    const resolvedId = this.resolveId(id);
    const record = this.workers.get(resolvedId);
    if (!record || isTerminalStatus(record.status) || record.status === "stopping") {
      return false;
    }

    const simKill = this.simKillHandlers.get(resolvedId);
    if (simKill) {
      this.simKillHandlers.delete(resolvedId);
      simKill();
      this.finalizeKilledWorker(record, "terminated (killed)");
      return true;
    }

    this.killRequested.add(resolvedId);
    record.status = "stopping";
    this.appendLog(record, "system", "sending SIGTERM...");
    this.emitChange(resolvedId);

    if (record.backend === "wings" && record.wingsRunId) {
      const wingsBin =
        this.wingsBins.get(resolvedId) ?? detectWingsRuntime(record.cwd).wingsBin;
      if (wingsBin) {
        void stopWingsRun(wingsBin, record.wingsRunId, record.cwd);
      }
    }

    const signalChild = (c: ChildProcess, sig: NodeJS.Signals) => {
      if (record.backend !== "wings" && c.pid && process.platform !== "win32") {
        try {
          process.kill(-c.pid, sig);
          return;
        } catch {
          // fall back to direct pid
        }
      }
      try {
        c.kill(sig);
      } catch {
        // ignore
      }
    };

    const child = this.processes.get(resolvedId);
    if (child && child.exitCode === null && child.signalCode === null) {
      const graceMs = Math.max(50, options?.graceMs ?? 3000);
      try {
        signalChild(child, "SIGTERM");
        this.clearKillTimer(resolvedId);
        const timer = setTimeout(() => {
          this.killTimers.delete(resolvedId);
          if (!this.finalizedIds.has(resolvedId)) {
            this.appendLog(record, "system", "SIGTERM ignored; sending SIGKILL...");
            this.emitChange(resolvedId);
            signalChild(child, "SIGKILL");
          }
        }, graceMs);
        timer.unref();
        this.killTimers.set(resolvedId, timer);
      } catch {
        // ignore
      }
    } else if (record.backend !== "wings") {
      // No live child handle remains; finalize immediately
      this.finalizeKilledWorker(record, "terminated (killed)");
    }
    return true;
  }

  public killAll(options?: { graceMs?: number }): number {
    let killed = 0;
    for (const w of this.workers.values()) {
      if (!isTerminalStatus(w.status) && w.status !== "stopping") {
        if (this.kill(w.id, options)) killed++;
      }
    }
    return killed;
  }

  public async killAllAndWait(timeoutMs = 1500): Promise<number> {
    const graceMs = Math.min(800, Math.max(100, Math.floor(timeoutMs * 0.5)));
    const count = this.killAll({ graceMs });
    const pending = this.list()
      .filter((w) => !isTerminalStatus(w.status))
      .map((w) => w.id);
    if (pending.length > 0) {
      await this.waitFor(pending, timeoutMs);
    }
    return count;
  }

  public async waitFor(
    ids?: string[],
    timeoutMs = 300_000,
    signal?: AbortSignal,
  ): Promise<WorkerRecord[]> {
    const targetIds =
      ids && ids.length > 0
        ? ids.map((id) => this.resolveId(id))
        : this.list()
            .filter((w) => !isTerminalStatus(w.status))
            .map((w) => w.id);

    const getTargets = () =>
      targetIds
        .map((id) => this.workers.get(id))
        .filter((w): w is WorkerRecord => Boolean(w));

    const allDone = () => getTargets().every((w) => isTerminalStatus(w.status));
    if (allDone()) return getTargets();

    return new Promise<WorkerRecord[]>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off("exit", onExit);
        signal?.removeEventListener("abort", onAbort);
        resolve(getTargets());
      };

      const onExit = () => {
        if (allDone()) finish();
      };

      const onAbort = () => finish();

      const timer = setTimeout(finish, timeoutMs);
      timer.unref();

      this.on("exit", onExit);
      if (signal) {
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  public getOutputSummary(id: string, tailLines = 80): string {
    const w = this.get(id);
    if (!w) return `Run ${id} not found.`;

    const header = [
      `Run: ${w.id} (${w.name})${w.role ? ` [${w.role}]` : ""}`,
      `Provider: ${w.provider}${w.model ? ` (${w.model})` : ""}`,
      `Status: ${w.status} | Elapsed: ${formatElapsed(w)}`,
      `CWD: ${w.cwd}`,
    ];
    if (w.backend === "wings") {
      header.push(`Backend: wings${w.wingsRunId ? ` (run ${w.wingsRunId})` : ""}`);
    }
    if (w.branch) header.push(`Branch: ${w.branch}`);
    if (w.worktreePath) header.push(`Worktree: ${w.worktreePath}`);
    if (w.diffSummary) header.push(`Diff: ${w.diffSummary}`);
    if (w.fallbackNote) header.push(`Note: ${w.fallbackNote}`);
    if (w.error) header.push(`Error: ${w.error}`);

    const sections = [header.join("\n")];

    if (w.finalOutput) {
      sections.push("--- Final Output ---\n" + w.finalOutput);
    }

    const recent = w.logs.slice(-tailLines);
    if (recent.length > 0) {
      const formatted = recent
        .map((entry) => {
          const prefix = entry.kind === "text" ? "" : `[${entry.kind}] `;
          return `${prefix}${entry.text}`;
        })
        .join("\n");
      sections.push(`--- Recent Log (${recent.length}/${w.logs.length} lines) ---\n${formatted}`);
    }

    return sections.join("\n\n");
  }

  private appendLog(record: WorkerRecord, kind: WorkerChunkKind, text: string): void {
    const lines = text.split(/\r?\n/);
    const now = Date.now();
    let seq = this.logSeqs.get(record.id) ?? 0;
    for (const line of lines) {
      if (line.length === 0 && lines.length > 1) continue;
      seq += 1;
      record.logs.push({
        seq,
        timestamp: now,
        kind,
        text: sanitizeTerminalText(line, { preserveNewlines: false }),
      });
    }
    this.logSeqs.set(record.id, seq);
    const max = this.config.workers.maxOutputLines;
    if (record.logs.length > max) {
      record.logs.splice(0, record.logs.length - max);
    }
  }

  private clearKillTimer(id: string): void {
    const timer = this.killTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.killTimers.delete(id);
    }
  }

  private finalizeKilledWorker(record: WorkerRecord, message: string): void {
    if (this.finalizedIds.has(record.id)) return;
    this.finalizedIds.add(record.id);
    this.clearKillTimer(record.id);
    record.status = "killed";
    record.finishedAt = Date.now();
    this.appendLog(record, "system", message);
    this.emitChange(record.id);
    this.emit("exit", record);
  }

  private failWorker(record: WorkerRecord, message: string): void {
    if (this.finalizedIds.has(record.id)) return;
    this.finalizedIds.add(record.id);
    this.clearKillTimer(record.id);
    record.status = "failed";
    record.error = message;
    record.finishedAt = Date.now();
    this.appendLog(record, "error", message);
    this.emitChange(record.id);
    this.emit("exit", record);
  }

  private emitChange(id: string): void {
    this.emit("change", id);
  }
}

export function formatElapsed(w: WorkerRecord): string {
  const end = w.finishedAt ?? Date.now();
  const secs = Math.max(0, Math.floor((end - w.startedAt) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m${rem}s`;
}
