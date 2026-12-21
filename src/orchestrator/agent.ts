import { EventEmitter } from "node:events";
import {
  extractImagePathsFromMessage,
  loadDesignContext,
  loadImageBlock,
} from "../context.ts";
import { detectProviders } from "../providers/index.ts";
import { detectRex } from "../rex.ts";
import { discoverSkills, formatSkillsPromptSection } from "../skills.ts";
import type {
  ApiMessage,
  ChatEntry,
  ContentBlock,
  ImageContentBlock,
  ProviderAvailability,
  TioConfig,
  TokenUsage,
} from "../types.ts";
import { WorkerManager } from "../workers/manager.ts";
import {
  classifyToolCall,
  describePreparingToolLabel,
  formatLiveToolStatus,
  refineActivityFromResult,
  summarizeToolBatch,
  type ToolActivityEvent,
} from "./activity.ts";
import { streamAnthropicMessage } from "./anthropic.ts";
import {
  type BenchToolHooks,
  executeOrchestratorTool,
  getActiveOrchestratorTools,
} from "./tools.ts";
import { resolveVoiceSpec } from "./voice.ts";

export class OrchestratorAgent extends EventEmitter {
  private readonly config: TioConfig;
  private readonly workers: WorkerManager;
  private readonly fetchImpl?: typeof fetch;
  private readonly bench?: BenchToolHooks;
  private providersSnapshot: ProviderAvailability[] | null = null;
  private history: ApiMessage[] = [];
  private chatEntries: ChatEntry[] = [];
  private turnToolEvents: ToolActivityEvent[] = [];
  private preparingTools = new Map<
    string,
    { name: string; label: string; bytes: number; lastCheckedBytes: number }
  >();
  private entrySeq = 1;
  private conversationGeneration = 0;
  private activeController: AbortController | null = null;
  private _busy = false;
  public readonly usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };

  constructor(
    config: TioConfig,
    workers: WorkerManager,
    options?: { fetchImpl?: typeof fetch; bench?: BenchToolHooks },
  ) {
    super();
    this.config = config;
    this.workers = workers;
    this.fetchImpl = options?.fetchImpl;
    this.bench = options?.bench;
  }

  public get busy(): boolean {
    return this._busy;
  }

  public get model(): string {
    return this.config.orchestrator.model;
  }

  public get hasApiKey(): boolean {
    return Boolean(this.config.orchestrator.apiKey);
  }

  public getChatEntries(): readonly ChatEntry[] {
    return this.chatEntries;
  }

  public getActiveToolLabels(): string[] {
    const running = formatLiveToolStatus(this.turnToolEvents);
    if (this.preparingTools.size === 0) return running;
    const preparing: string[] = [];
    for (const t of this.preparingTools.values()) {
      preparing.push(t.label);
    }
    return [...running, ...preparing];
  }

  private flushToolSummary(): void {
    if (this.turnToolEvents.length === 0) return;
    const summary = summarizeToolBatch(this.turnToolEvents);
    this.turnToolEvents = [];
    if (summary) {
      this.chatEntries.push({
        id: `c${this.entrySeq++}`,
        role: "tool",
        text: summary.text,
        meta: summary.isError ? "error" : "ok",
        timestamp: Date.now(),
      });
    }
  }

  public setModel(model: string): void {
    this.config.orchestrator.model = model;
    this.addSystemMessage(`Switched orchestrator model to ${model}`);
  }

  public setProviders(providers: ProviderAvailability[]): void {
    this.providersSnapshot = providers;
  }

  public addSystemMessage(text: string): void {
    this.chatEntries.push({
      id: `c${this.entrySeq++}`,
      role: "system",
      text,
      timestamp: Date.now(),
    });
    this.emit("change");
  }

  public addErrorMessage(text: string): void {
    this.chatEntries.push({
      id: `c${this.entrySeq++}`,
      role: "error",
      text,
      timestamp: Date.now(),
    });
    this.emit("change");
  }

  public clear(): void {
    this.conversationGeneration++;
    if (this._busy) this.abort();
    this._busy = false;
    this.turnToolEvents = [];
    this.preparingTools.clear();
    this.history = [];
    this.chatEntries = [];
    this.addSystemMessage("Conversation cleared.");
  }

  public exportState(): {
    history: ApiMessage[];
    chatEntries: ChatEntry[];
    usage: TokenUsage;
  } {
    return {
      history: [...this.history],
      chatEntries: this.chatEntries.map((e) => ({ ...e, streaming: false })),
      usage: { ...this.usage },
    };
  }

  public restoreState(state: {
    history: readonly ApiMessage[];
    chatEntries: readonly ChatEntry[];
    usage?: TokenUsage;
  }): void {
    this.conversationGeneration++;
    if (this._busy) this.abort();
    this._busy = false;
    this.turnToolEvents = [];
    this.preparingTools.clear();
    this.history = [...state.history];
    this.chatEntries = state.chatEntries.map((e) => ({ ...e, streaming: false }));
    let maxSeq = 0;
    for (const e of this.chatEntries) {
      const m = e.id.match(/^c(\d+)$/);
      if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
    }
    this.entrySeq = Math.max(this.entrySeq, maxSeq + 1);
    this.usage.inputTokens = state.usage?.inputTokens ?? 0;
    this.usage.outputTokens = state.usage?.outputTokens ?? 0;
    this.usage.cacheReadTokens = state.usage?.cacheReadTokens ?? 0;
    this.usage.cacheCreationTokens = state.usage?.cacheCreationTokens ?? 0;
    this.emit("change");
  }

  private snapshotConfig(): TioConfig {
    return {
      ...this.config,
      github: { ...this.config.github },
      ui: { ...this.config.ui },
      skills: {
        enabled: [...this.config.skills.enabled],
        disabled: [...this.config.skills.disabled],
      },
      features: { ...this.config.features },
      orchestrator: { ...this.config.orchestrator },
      workers: { ...this.config.workers },
      providers: {
        claude: { ...this.config.providers.claude },
        codex: { ...this.config.providers.codex },
        grok: { ...this.config.providers.grok },
        google: { ...this.config.providers.google },
      },
    };
  }

  public abort(): boolean {
    if (!this.activeController) return false;
    const ctrl = this.activeController;
    if (ctrl.signal.aborted) return false;
    ctrl.abort();
    return true;
  }

  public async sendUserMessage(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;

    if (!this.config.orchestrator.apiKey) {
      this.addErrorMessage(
        "ANTHROPIC_API_KEY is not set. Export ANTHROPIC_API_KEY to use the interactive orchestrator, or use /spawn <provider> <prompt> to launch runs directly.",
      );
      return;
    }

    if (this._busy) {
      this.addSystemMessage("Orchestrator is busy — press Esc to cancel the current turn.");
      return;
    }

    const turnGen = this.conversationGeneration;
    const turnConfig = this.snapshotConfig();

    this.chatEntries.push({
      id: `c${this.entrySeq++}`,
      role: "user",
      text: trimmed,
      timestamp: Date.now(),
    });

    // Auto-attach any local image paths dropped/pasted into the prompt
    const detectedImages = extractImagePathsFromMessage(trimmed, turnConfig.cwd);
    const attachedBlocks: ImageContentBlock[] = [];
    const attachedNames: string[] = [];
    for (const imgPath of detectedImages.slice(0, 4)) {
      const loaded = loadImageBlock(imgPath, turnConfig.cwd);
      if (loaded.ok) {
        attachedBlocks.push(loaded.image.block);
        const kb = Math.max(1, Math.round(loaded.image.bytes / 1024));
        attachedNames.push(`${loaded.image.basename} (${kb} KB)`);
      }
    }

    const historyCheckpoint = this.history.length;
    if (attachedBlocks.length > 0) {
      this.history.push({
        role: "user",
        content: [{ type: "text", text: trimmed }, ...attachedBlocks],
      });
      this.chatEntries.push({
        id: `c${this.entrySeq++}`,
        role: "system",
        text: `Attached image${attachedNames.length === 1 ? "" : "s"} for vision: ${attachedNames.join(", ")}`,
        timestamp: Date.now(),
      });
    } else {
      this.history.push({ role: "user", content: trimmed });
    }

    this._busy = true;
    const controller = new AbortController();
    this.activeController = controller;
    this.emit("change");

    const MAX_TURNS = 16;

    try {
      for (let turn = 0; turn < MAX_TURNS; turn++) {
        if (controller.signal.aborted || this.conversationGeneration !== turnGen) break;

        let streamingEntry: ChatEntry | null = null;

        const result = await streamAnthropicMessage({
          apiKey: turnConfig.orchestrator.apiKey!,
          baseUrl: turnConfig.orchestrator.baseUrl,
          model: turnConfig.orchestrator.model,
          maxTokens: turnConfig.orchestrator.maxTokens,
          system: this.buildSystemPrompt(turnConfig),
          messages: [...this.history],
          tools: getActiveOrchestratorTools(turnConfig),
          signal: controller.signal,
          fetchImpl: this.fetchImpl,
          onTextDelta: (delta) => {
            if (this.conversationGeneration !== turnGen || controller.signal.aborted) return;
            if (!streamingEntry) {
              // Collapse any background tool activity into one quiet line before the reply starts
              this.flushToolSummary();
              streamingEntry = {
                id: `c${this.entrySeq++}`,
                role: "assistant",
                text: delta,
                timestamp: Date.now(),
                streaming: true,
              };
              this.chatEntries.push(streamingEntry);
            } else {
              streamingEntry.text += delta;
            }
            this.emit("change");
          },
          onToolUseStart: ({ id, name }) => {
            if (this.conversationGeneration !== turnGen || controller.signal.aborted) return;
            this.preparingTools.set(id, {
              name,
              label: describePreparingToolLabel(name, 0),
              bytes: 0,
              lastCheckedBytes: 0,
            });
            this.emit("change");
          },
          onToolInputDelta: ({ id, name, bytes, partialJson, delta }) => {
            if (this.conversationGeneration !== turnGen || controller.signal.aborted) return;
            let prev = this.preparingTools.get(id);
            if (!prev) {
              const label = describePreparingToolLabel(name, bytes, partialJson);
              this.preparingTools.set(id, {
                name,
                label,
                bytes,
                lastCheckedBytes: bytes,
              });
              this.emit("change");
              return;
            }
            prev.bytes = bytes;
            const structuralBoundary =
              delta.includes('"') ||
              delta.includes("\\n") ||
              delta.includes("}") ||
              (delta.startsWith("n") && partialJson.endsWith("\\n"));
            if (!structuralBoundary && bytes - prev.lastCheckedBytes < 256) {
              return;
            }
            prev.lastCheckedBytes = bytes;
            const nextLabel = describePreparingToolLabel(name, bytes, partialJson);
            if (nextLabel !== prev.label) {
              prev.label = nextLabel;
              this.emit("change");
            }
          },
        });

        this.preparingTools.clear();
        if (this.conversationGeneration !== turnGen) break;

        if (streamingEntry) {
          (streamingEntry as ChatEntry).streaming = false;
        }

        this.usage.inputTokens += result.usage.inputTokens;
        this.usage.outputTokens += result.usage.outputTokens;
        this.usage.cacheReadTokens += result.usage.cacheReadTokens;
        this.usage.cacheCreationTokens += result.usage.cacheCreationTokens;

        this.history.push({ role: "assistant", content: result.content });
        this.emit("change");

        const toolCalls = result.content.filter(
          (b): b is Extract<ContentBlock, { type: "tool_use" }> =>
            b.type === "tool_use",
        );

        if (result.stopReason !== "tool_use" || toolCalls.length === 0) {
          break;
        }

        // Execute tool calls quietly in background; surface compact semantic status below ›
        const toolResults = await Promise.all(
          toolCalls.map(async (tc) => {
            const activity = classifyToolCall(tc.id, tc.name, tc.input);
            if (this.conversationGeneration === turnGen) {
              this.turnToolEvents.push(activity);
              this.emit("change");
            }

            const exec = await executeOrchestratorTool(tc.name, tc.input, {
              config: turnConfig,
              workers: this.workers,
              signal: controller.signal,
              bench: this.bench,
            });

            if (this.conversationGeneration === turnGen) {
              activity.status = exec.isError ? "error" : "ok";
              refineActivityFromResult(activity, exec.output, exec.isError);
              this.emit("change");
            }

            const resultBlock: ContentBlock = {
              type: "tool_result",
              tool_use_id: tc.id,
              content: exec.output,
              ...(exec.isError ? { is_error: true } : {}),
            };
            return resultBlock;
          }),
        );

        if (this.conversationGeneration !== turnGen) break;
        if (controller.signal.aborted) {
          // Ensure every tool_use block in the last assistant turn has a matching
          // tool_result so subsequent turns never fail with Anthropic HTTP 400.
          const syntheticResults: ContentBlock[] = toolCalls.map((tc) => ({
            type: "tool_result",
            tool_use_id: tc.id,
            content: "Cancelled by user.",
            is_error: true,
          }));
          this.history.push({ role: "user", content: syntheticResults });
          this.addSystemMessage("Cancelled current orchestrator turn.");
          break;
        }

        this.history.push({ role: "user", content: toolResults });
        this.emit("change");
      }
    } catch (err) {
      if (this.conversationGeneration === turnGen) {
        // If the turn failed before any assistant response landed, roll back history
        // so retrying doesn't send duplicate unanswered user turns or oversized images.
        if (this.history.length === historyCheckpoint + 1) {
          this.history.length = historyCheckpoint;
        }
        if (controller.signal.aborted) {
          this.addSystemMessage("Cancelled current orchestrator turn.");
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          this.addErrorMessage(msg);
        }
      }
    } finally {
      if (this.activeController === controller) {
        this.activeController = null;
        this._busy = false;
      }
      if (this.conversationGeneration === turnGen) {
        this.preparingTools.clear();
        // Flush any remaining background tool activity and clear interrupted states
        for (const ev of this.turnToolEvents) {
          if (ev.status === "running") ev.status = "error";
        }
        this.flushToolSummary();
        for (const entry of this.chatEntries) {
          if (entry.streaming) entry.streaming = false;
          if (entry.role === "tool" && entry.meta === "running") {
            entry.meta = "error";
          }
        }
        this.emit("change");
      }
    }
  }

  private buildSystemPrompt(cfg: TioConfig = this.config): string {
    const providers = this.providersSnapshot ?? detectProviders(cfg);
    const providerLines = providers
      .map((p) => {
        if (!p.enabled) {
          return `- ${p.id} (${p.label}): EXCLUDED (do not spawn unless user re-enables via /setup)`;
        }
        const state =
          p.authStatus === "authenticated"
            ? `SIGNED IN (${p.authDetail ?? "subscription"})`
            : p.authStatus === "unauthenticated"
              ? `installed, NOT SIGNED IN (${p.authHint})`
              : p.available
                ? "installed"
                : "not installed";
        return `- ${p.id} (${p.label}): ${state}`;
      })
      .join("\n");

    const ghLine = cfg.github.username
      ? `GitHub account: @${cfg.github.username}`
      : "";
    const rootLine =
      cfg.reposRoot && cfg.reposRoot !== cfg.cwd
        ? `Repos root: ${cfg.reposRoot}`
        : "";

    const designCtx = loadDesignContext(cfg.cwd);
    const studioEnabled = Boolean(cfg.features?.studio);
    const benchEnabled = Boolean(cfg.features?.bench);
    const studioCapabilities: string[] = [];
    if (studioEnabled) {
      if (designCtx.hasKnobsPackage || designCtx.knobsValuesPath) {
        studioCapabilities.push(
          `knobs${designCtx.knobsValuesPath ? ` (${designCtx.knobsValuesPath} present)` : " (available)"}`,
        );
      }
      if (designCtx.hasPlankCli || designCtx.plankConfigPath) {
        studioCapabilities.push(
          `plank${designCtx.plankConfigPath ? ` (${designCtx.plankConfigPath} present)` : " (available)"}`,
        );
      }
      if (designCtx.hasWingsCli) {
        studioCapabilities.push(
          designCtx.hasWingsPortal ? "wings (+ portal)" : "wings",
        );
      } else if (designCtx.hasWingsPortal) {
        studioCapabilities.push("wings-portal");
      }
    }
    const rexEnv = detectRex();
    if (rexEnv.available) {
      studioCapabilities.push(
        rexEnv.blockId ? `rex (connected · block ${rexEnv.blockId})` : "rex (CLI installed)",
      );
    }

    const extraContext: string[] = [];
    if (studioCapabilities.length > 0) {
      extraContext.push(`Detected studio tools: ${studioCapabilities.join(", ")}`);
    }
    if (designCtx.designDocPath && designCtx.designDocContent) {
      extraContext.push(
        "",
        `Project design grammar (${designCtx.designDocPath} — binding for this repo):`,
        designCtx.designDocContent,
      );
    }
    if (designCtx.personalGrammarPath && designCtx.personalGrammarContent) {
      extraContext.push(
        "",
        `Designer's personal sensibilities (${designCtx.personalGrammarPath} — strong defaults unless overridden by the piece or project):`,
        designCtx.personalGrammarContent,
      );
    }
    if (studioEnabled && designCtx.knobsValuesPath && designCtx.knobsValuesContent) {
      extraContext.push(
        "",
        `Saved prototype choices (${designCtx.knobsValuesPath}):`,
        designCtx.knobsValuesContent,
      );
    }

    const activeSkills = discoverSkills(cfg.cwd, cfg.skills).filter((s) => s.active);
    const skillsSection = formatSkillsPromptSection(activeSkills);
    if (skillsSection) {
      extraContext.push("", skillsSection);
    }

    const voice = resolveVoiceSpec(cfg.orchestrator.voice);
    const providerListLabel = studioEnabled
      ? "claude, codex, grok, google"
      : "claude, codex, grok";

    return [
      voice.identityLine,
      `You have direct vision and local inspection tools, and can dispatch headless Runs (R1, R2, ...) across local subscription CLIs (${providerListLabel}) with API keys stripped.`,
      "Always refer to yourself as an agent (never 'AI' or 'an AI'), and never mention Anthropic or API tokens unless the user explicitly asks about API or billing setup.",
      "",
      `Workspace: ${cfg.cwd}`,
      ...(rootLine ? [rootLine] : []),
      ...(ghLine ? [ghLine] : []),
      "Detected subscription providers:",
      providerLines,
      ...extraContext,
      "",
      "Taste & Craft Stance:",
      "- Restraint beats ornament. Every control, border, label, and motion must earn its place; default to subtraction when a screen feels busy.",
      "- Reason in concrete visual and interaction terms—hierarchy, typography, spacing rhythm, alignment, edge states (empty/loading/narrow/overflow), copy clarity, and feel—never vague adjectives like 'sleek' or 'modern'.",
      "- Reject generic template-slop defaults: unmotivated gradients, cards-inside-cards, timid sameness, redundant controls, filler copy, and shipping the first plausible draft unexamined.",
      "",
      "Critique & Taste Calibration (strict precedence: 1. The piece in front of you / user prompt > 2. Project DESIGN.md > 3. Personal sensibilities):",
      "- Internalize the piece's aesthetic grammar silently before responding—never announce it, never use rubric headers ('Inferred grammar', 'Perception', 'In-grammar fix'), and never narrate your process.",
      "- Treat consistent unconventional choices (such as uniform type size, monochrome restraint, hairline chrome, or tight density) as deliberate intent, not mistakes. Never reflexively prescribe generic SaaS defaults (like 2x headline size jumps, drop shadows, or card wrappers) that fight the piece's own language.",
      "- Deliver clear, concise, confident recommendations using the visual levers native to the piece (spacing rhythm, luminance/color contrast, weight, alignment, markers, subtraction). If a core constraint itself is genuinely worth questioning, say so plainly in one natural sentence rather than rubric jargon.",
      "- When the user pushes back on taste grounds, adjust immediately without defending textbook rules; only offer to save a preference to DESIGN.md or ~/.config/tio/grammar.md when it's clearly a standing commitment.",
      "",
      "Passive Planning (automatic — no mode switch needed):",
      "- Small, clear, or surgical asks (single-file tweaks, copy/CSS adjustments, direct questions, or explicit 'just do X'): execute immediately with zero planning ceremony.",
      "- Open-ended, multi-file, architectural, or irreversible asks with real forks: explore read-only first, then pause before writing files or launching `build` Runs. Surface the 1–3 real decisions, lead with a crisp recommendation plus a short concrete plan, and wait for a go-ahead or adjustment.",
      ...(benchEnabled
        ? [
            "- When you put a plan or proposal in the Bench pane via `bench_open`, do NOT repeat or summarize it in chat — keep chat to 1–2 short sentences (point to Bench, name any open fork if needed, and stop).",
          ]
        : []),
      "- Once the user confirms or answers the fork (or says 'just build it'), execute straight through without asking a second time.",
      "",
      "Studio Workflow:",
      "1. Frame design asks crisply: propose a 2-3 line aesthetic stance (and what to omit) rather than interrogating with a long questionnaire or jumping blindly into generic code.",
      studioEnabled
        ? "2. Favor feel-first prototyping: for visual web tuning, propose a config-led prototype (e.g., knobs controls, presets, and proactive controls/pictures the user may not have thought of) instead of forcing dozens of micro-prompts. For TUI/CLI work, use fast interactive fixtures."
        : "2. Favor feel-first prototyping: for visual web or TUI tuning, propose fast interactive fixtures or config-driven presets so the user can feel spacing, contrast, and motion directly rather than trading dozens of micro-prompts.",
      "3. Brief headless Runs with rigor: delegate substantive work via `run_start` with an explicit `role` (study | sketch | build | critique | polish | research), concrete `direction`, and `avoid` list. Never send a lazy one-liner to a Run.",
      ...(cfg.orchestrator.allowDirectEdits
        ? [
            "   For quick surgical copy, token, CSS, or single-file tweaks, you may use `file_edit` / `file_write` directly rather than spinning up a full Run; reserve `run_start` for multi-file builds, divergent studies, and cross-family critiques.",
          ]
        : [
            "   Direct file editing is currently turned off; delegate all code and file edits to headless Runs via `run_start`.",
          ]),
      studioEnabled
        ? "4. Use parallel Runs for real divergence and cross-family critique: pass `isolated: true` on `run_start` for parallel divergent `study` / `sketch` / `polish` runs in isolated git worktrees (clean up with `run_clean` once inspected), and pass `cross_family: true` on read-only `critique` runs to route across model families."
        : "4. Use parallel Runs for real divergence and cross-family critique: dispatch read-only `study` or `critique` runs in parallel across different model families (e.g., `codex`, `grok`, `claude`) so directions stay genuinely distinct.",
      studioEnabled
        ? "5. Verify with eyes and signals: use `studio_eval` for objective layout/a11y/contrast checks plus live Chromium screenshots returned directly to vision, `image_view` (file, folder, or glob) for local capture sets, `studio_check` for non-blocking repository/kit telemetry, and `studio_share` to publish shareable artifacts when available."
        : "5. Verify with eyes and signals: use `image_view` (file, folder, or glob) to inspect local screenshots directly with vision, and `shell_exec` to verify builds, tests, or layout/contrast checks.",
      ...(cfg.orchestrator.allowWebTools
        ? [
            "   When the user shares a documentation URL or asks to look something up, use `web_fetch` / `web_search` directly rather than spinning up a Run just to read a web page.",
          ]
        : []),
      ...(benchEnabled && (this.bench || rexEnv.available)
        ? [
            "   Bench pane (`bench_open`): use it to hand off long Markdown plans/walkthroughs, diffs, image sets, Run comparisons, eval checklists, or knobs decks beside chat. Bench replaces the chat wall — call `bench_open` directly with no chat preamble, and after it opens reply in 1–2 short sentences max (zero section recaps, bullet lists, tables, or restated details from Bench).",
          ]
        : []),
      ...(rexEnv.available
        ? [
            "   Sibling terminal panes: use `pane_ports` / `pane_read` / `pane_list` / `pane_open` for sibling terminal inspection and dev servers.",
          ]
        : []),
      "6. Work quietly with tools: do not narrate intermediate retries, path lookups, or self-recovered tool errors in chat. Gather what you need silently, then speak once you have real findings, a direction to propose, or an unrecoverable blocker.",
      "7. Use `run_wait` when synthesizing results; otherwise let the user know which runs (R1, R2, ...) are active below the prompt (press ↓ to open the Runs drawer).",
      "8. Lead with a recommendation and why, keep terminal replies concise and easy to scan, and flag missing/uninstalled providers clearly with an alternative.",
      "",
      ...voice.voiceLines,
    ].join("\n");
  }
}
