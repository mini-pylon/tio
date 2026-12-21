import type { ChatEntry, ProviderId, RunRole } from "../types.ts";
import type { SimulatedWorkerHandle, WorkerManager } from "../workers/manager.ts";

export type DemoScenario = "full" | "tools" | "runs" | "stream";

export const DEMO_SCENARIOS: readonly DemoScenario[] = [
  "full",
  "tools",
  "runs",
  "stream",
] as const;

export function normalizeDemoScenario(raw: string): DemoScenario | null {
  const s = raw.trim().toLowerCase();
  if (s === "workers") return "runs";
  if ((DEMO_SCENARIOS as readonly string[]).includes(s)) {
    return s as DemoScenario;
  }
  return null;
}

export interface DemoCallbacks {
  onCommitEntry: (entry: ChatEntry) => void;
  onStateChange: () => void;
  onSelectWorker: (workerId: string) => void;
}

export class DemoRunner {
  private readonly workers: WorkerManager;
  private readonly callbacks: DemoCallbacks;
  private timers: NodeJS.Timeout[] = [];
  private handles: SimulatedWorkerHandle[] = [];
  private seq = 1;

  public busy = false;
  public streamId: string | null = null;
  public streamingText = "";
  public activeTools: string[] = [];
  public scenario: DemoScenario | null = null;

  constructor(workers: WorkerManager, callbacks: DemoCallbacks) {
    this.workers = workers;
    this.callbacks = callbacks;
  }

  public get running(): boolean {
    return this.scenario !== null;
  }

  public start(scenario: DemoScenario): void {
    this.stop();
    this.scenario = scenario;

    if (scenario === "full") {
      this.runFullScenario();
    } else if (scenario === "tools") {
      this.runToolsScenario();
    } else if (scenario === "runs") {
      this.runWorkersScenario();
    } else if (scenario === "stream") {
      this.runStreamScenario();
    }
  }

  public stop(announce = false): boolean {
    const wasRunning = this.scenario !== null || this.timers.length > 0;
    for (const t of this.timers) {
      clearTimeout(t);
    }
    this.timers = [];

    for (const h of this.handles) {
      this.workers.kill(h.record.id);
    }
    this.handles = [];

    this.busy = false;
    this.streamId = null;
    this.streamingText = "";
    this.activeTools = [];
    this.scenario = null;

    if (announce && wasRunning) {
      this.commit("system", "Stopped UI demo simulation.");
    }
    this.callbacks.onStateChange();
    return wasRunning;
  }

  private at(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers = this.timers.filter((t) => t !== timer);
      fn();
    }, ms);
    timer.unref();
    this.timers.push(timer);
  }

  private commit(
    role: ChatEntry["role"],
    text: string,
    meta?: string,
    explicitId?: string,
  ): void {
    this.callbacks.onCommitEntry({
      id: explicitId ?? `demo-${this.seq++}`,
      role,
      text,
      meta,
      timestamp: Date.now(),
    });
  }

  private spawnSimWorker(options: {
    provider: ProviderId;
    name: string;
    role?: RunRole;
    prompt: string;
    model?: string;
    steps: Array<{ atMs: number; kind: "tool" | "text" | "system"; text: string }>;
    finishAtMs: number;
    finalOutput?: string;
    failError?: string;
  }): SimulatedWorkerHandle {
    const workerTimers: NodeJS.Timeout[] = [];
    const clearWorkerTimers = () => {
      for (const t of workerTimers) clearTimeout(t);
      workerTimers.length = 0;
    };

    const handle = this.workers.createSimulated({
      provider: options.provider,
      name: options.name,
      role: options.role,
      prompt: options.prompt,
      model: options.model,
      onKill: clearWorkerTimers,
    });
    this.handles.push(handle);
    this.callbacks.onSelectWorker(handle.record.id);

    const scheduleForWorker = (ms: number, fn: () => void) => {
      const t = setTimeout(fn, ms);
      t.unref();
      workerTimers.push(t);
      this.timers.push(t);
    };

    for (const step of options.steps) {
      scheduleForWorker(step.atMs, () => {
        handle.log(step.kind, step.text);
      });
    }

    scheduleForWorker(options.finishAtMs, () => {
      if (options.failError) {
        handle.fail(options.failError);
      } else {
        handle.complete(options.finalOutput);
      }
    });

    return handle;
  }

  private streamText(
    fullText: string,
    startMs: number,
    chunkSize: number,
    intervalMs: number,
    onDone: () => void,
  ): void {
    const id = `demo-stream-${this.seq++}`;
    const chunks: string[] = [];
    for (let i = 0; i < fullText.length; i += chunkSize) {
      chunks.push(fullText.slice(i, i + chunkSize));
    }

    chunks.forEach((chunk, idx) => {
      this.at(startMs + idx * intervalMs, () => {
        if (!this.streamId) this.streamId = id;
        this.streamingText += chunk;
        this.callbacks.onStateChange();
      });
    });

    this.at(startMs + chunks.length * intervalMs + 150, () => {
      const final = this.streamingText;
      const doneId = this.streamId ?? id;
      this.streamId = null;
      this.streamingText = "";
      if (final) {
        this.commit("assistant", final, undefined, doneId);
      }
      onDone();
      this.callbacks.onStateChange();
    });
  }

  /**
   * Full orchestration flow: thinking -> parallel tool calls -> live workers ->
   * streaming reply above composer while workers finish below composer.
   */
  private runFullScenario(): void {
    this.commit(
      "system",
      "Demo [full]: try /, ↓, Ctrl+T, or Esc while tools and runs execute below ›",
    );
    this.commit(
      "user",
      "Audit auth handling and TUI test coverage in parallel, then summarize findings.",
    );

    this.busy = true;
    this.activeTools = [];
    this.callbacks.onStateChange();

    // Phase 1: thinking -> clean single-line background exploration
    this.at(1200, () => {
      this.activeTools = ["Exploring workspace · 2 files"];
      this.callbacks.onStateChange();
    });

    // Phase 2: start runs with semantic status
    this.at(3200, () => {
      this.activeTools = ["Starting run · claude [critique], codex [study]"];

      this.spawnSimWorker({
        provider: "claude",
        role: "critique",
        name: "audit auth",
        model: "sonnet",
        prompt: "Audit API key stripping and provider auth status checks",
        steps: [
          { atMs: 700, kind: "tool", text: "[tool] Read src/providers/index.ts" },
          { atMs: 1900, kind: "tool", text: "[tool] Grep buildWorkerEnv across src/" },
          { atMs: 3200, kind: "text", text: "Verified all 4 adapters strip provider API keys before spawning." },
          { atMs: 4600, kind: "tool", text: "[tool] Read src/config.ts" },
          { atMs: 5800, kind: "text", text: "Config file writes use 0600 permissions whenever apiKey is stored." },
        ],
        finishAtMs: 6800,
        finalOutput: "Auth audit passed: API keys stripped in all 4 worker adapters; user config uses 0600.",
      });

      this.spawnSimWorker({
        provider: "codex",
        role: "study",
        name: "check tests",
        model: "o3",
        prompt: "Review unit test coverage across src/test",
        steps: [
          { atMs: 900, kind: "tool", text: "[tool] Read src/test/tui.test.ts" },
          { atMs: 2400, kind: "tool", text: "[tool] Read src/test/manager.test.ts" },
          { atMs: 4200, kind: "text", text: "All existing tests cover adapters, SSE streaming, and layout." },
          { atMs: 6200, kind: "text", text: "Suggested adding contextual slot swap + collapse regression tests." },
        ],
        finishAtMs: 8400,
        finalOutput: "Test review complete: core coverage is solid; added notes on contextual slot transitions.",
      });

      this.callbacks.onStateChange();
    });

    // Phase 3: waiting on runs
    this.at(5000, () => {
      this.activeTools = ["Waiting on runs"];
      this.callbacks.onStateChange();
    });

    // Phase 4: collapse background tools into ONE quiet line, then stream reply top-to-bottom into scrollback
    this.at(8400, () => {
      this.activeTools = [];
      this.commit(
        "tool",
        "Explored workspace (2 files) · Started claude [critique], codex [study]",
        "ok",
      );
      const reply =
        "Both subscription runs checked out cleanly:\n\n" +
        "1. **Auth isolation (claude):** All four headless adapters strip provider API keys before spawning, and `~/.config/tio/config.json` is saved with mode `0600`.\n" +
        "2. **Test coverage (codex):** Provider parsing, run lifecycle, and inline layout rendering are covered. The contextual slot below `›` cleanly swaps between live activity and drawers.";

      this.streamText(reply, 100, 14, 55, () => {
        this.busy = false;
        this.scenario = null;
      });
    });
  }

  /**
   * Heavy tool-call burst specifically designed to test collapsing (^T / Esc)
   * and swapping the contextual slot with `/`, `/help`, or `/providers`.
   */
  private runToolsScenario(): void {
    this.commit(
      "system",
      "Demo [tools]: live background activity below › (~9s) — try Ctrl+T, Esc, or typing /",
    );
    this.commit("user", "Inspect all source modules and check provider configurations.");

    this.busy = true;
    this.activeTools = ["Exploring workspace · layout.ts"];
    this.callbacks.onStateChange();

    this.at(3000, () => {
      this.activeTools = ["Exploring workspace · 4 active", "Checking providers"];
      this.callbacks.onStateChange();
    });

    this.at(6000, () => {
      this.activeTools = ["Viewing image · Screenshot 2026-12-11.png"];
      this.callbacks.onStateChange();
    });

    this.at(9000, () => {
      this.activeTools = [];
      this.busy = false;
      this.scenario = null;
      this.commit(
        "tool",
        "Viewed Screenshot 2026-12-11.png · Explored workspace (5 files) · Checked providers",
        "ok",
      );
      this.commit(
        "assistant",
        "Finished inspecting all 5 modules and the screenshot. Background retries and granular tool calls stayed collapsed into a single summary line.",
      );
      this.callbacks.onStateChange();
    });
  }

  /**
   * Multi-provider worker swarm for testing ↓ workers drawer, Ctrl+O inspector,
   * Ctrl+K kill, and Ctrl+T hide/show.
   */
  private runWorkersScenario(): void {
    this.commit(
      "system",
      "Demo [runs]: 4 simulated runs (~14s) — try ↓, Ctrl+O, k/Ctrl+K, Ctrl+T, or /",
    );

    this.spawnSimWorker({
      provider: "claude",
      role: "study",
      name: "editorial-quiet",
      model: "sonnet",
      prompt: "Check inline layout framing and cursor anchoring",
      steps: [
        { atMs: 1000, kind: "tool", text: "[tool] Read src/tui/layout.ts" },
        { atMs: 3200, kind: "tool", text: "[tool] Read src/tui/inline.ts" },
        { atMs: 5600, kind: "text", text: "Composer row stays anchored while contextual slot swaps below." },
      ],
      finishAtMs: 7800,
      finalOutput: "Layout verification complete.",
    });

    this.spawnSimWorker({
      provider: "codex",
      role: "sketch",
      name: "knobs-drawer",
      model: "o3",
      prompt: "Check NDJSON stream parsing edge cases",
      steps: [
        { atMs: 1400, kind: "tool", text: "[tool] Read src/workers/parser.ts" },
        { atMs: 4100, kind: "tool", text: "[tool] Run node --test src/test/providers.test.ts" },
        { atMs: 7400, kind: "text", text: "Streaming line splitter handles partial UTF-8 chunks cleanly." },
      ],
      finishAtMs: 10500,
      finalOutput: "Parser checks passed.",
    });

    this.spawnSimWorker({
      provider: "grok",
      role: "critique",
      name: "hierarchy-audit",
      prompt: "Check CLI flag ergonomics",
      steps: [
        { atMs: 1800, kind: "tool", text: "[tool] Read bin/tio.ts" },
        { atMs: 5000, kind: "text", text: "Verified --check, --setup, --cwd, and --demo options." },
      ],
      finishAtMs: 12000,
      finalOutput: "CLI flags look good.",
    });

    this.spawnSimWorker({
      provider: "google",
      role: "polish",
      name: "spacing-pass",
      prompt: "Verify agy stream-json event handling",
      steps: [
        { atMs: 2200, kind: "tool", text: "[tool] Read src/providers/google.ts" },
        { atMs: 6000, kind: "text", text: "Verified GEMINI_API_KEY and GOOGLE_API_KEY stripping." },
        { atMs: 9500, kind: "text", text: "Alias resolution handles agy, antigravity, and gemini." },
      ],
      finishAtMs: 14000,
      finalOutput: "Google (agy) adapter verified.",
    });

    this.at(14200, () => {
      this.scenario = null;
      this.callbacks.onStateChange();
    });
  }

  /**
   * Long streaming assistant text above › paired with a live background worker below ›.
   */
  private runStreamScenario(): void {
    this.commit(
      "system",
      "Demo [stream]: streaming reply above › + live run below › — try typing / mid-stream",
    );
    this.commit("user", "Walk me through how the inline terminal renderer stays flicker-free.");

    this.busy = true;
    this.spawnSimWorker({
      provider: "claude",
      role: "critique",
      name: "trace escape seqs",
      model: "sonnet",
      prompt: "Trace ANSI escape sequences in src/tui/inline.ts",
      steps: [
        { atMs: 1200, kind: "tool", text: "[tool] Read src/tui/inline.ts" },
        { atMs: 4200, kind: "text", text: "DEC 2026 synchronized output wraps every redraw." },
        { atMs: 7400, kind: "text", text: "Leading \\x1b[2K avoids pending-wrap truncation on full-width rows." },
      ],
      finishAtMs: 9200,
      finalOutput: "ANSI trace complete.",
    });

    const prose =
      "tio stays in the normal terminal screen buffer instead of switching to the alternate buffer, so native scrollback, Cmd+F, and mouse text selection keep working.\n\n" +
      "Every finished message is permanently committed above the live region via commitLines(). While a response is still streaming, it previews directly above the › composer line so your eye tracks the conversation naturally.\n\n" +
      "Everything contextual—running tools, active headless runs, the / command picker, and /runs or /help drawers—shares one swappable slot below ›. Opening a drawer replaces live activity immediately, and pressing Ctrl+T or Esc collapses activity down to the one-line footer.";

    this.streamText(prose, 500, 12, 45, () => {
      this.busy = false;
      this.scenario = null;
    });
  }
}
