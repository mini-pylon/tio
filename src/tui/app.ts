import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalPath,
  expandHomePath,
  listReposInRoot,
  loadConfig,
  type RepoEntry,
  type SavedTioConfig,
  saveUserConfig,
} from "../config.ts";
import {
  BenchBridgeServer,
  type BenchEvent,
  type BenchSurfaceSpec,
  type EvalBenchReport,
} from "../bench/bridge.ts";
import { buildCompareRunSnapshot } from "../bench/surfaces.ts";
import { hasDesignDocInDir, resolveImageTargets } from "../context.ts";
import {
  detectDevCommand,
  formatWorkspaceLabel,
  injectPortIntoDevCommand,
  pickFreePort,
  readGitBranchFast,
} from "../dev.ts";
import {
  buildKnobsApplyPrompt,
  formatKnobsSummary,
  inspectKnobsDiff,
  revertKnobsFile,
} from "../knobs.ts";
import { visibleLength } from "./ansi.ts";
import {
  buildReviewBrief,
  buildSweepBrief,
  pickCrossFamilyProvider,
  SWEEP_LENSES,
} from "../workflows.ts";
import { detectGitHubAuth } from "../github.ts";
import { OrchestratorAgent } from "../orchestrator/agent.ts";
import {
  buildWorkerEnv,
  detectProviders,
  detectProvidersWithAuth,
  getActiveProviderIds,
  normalizeProviderAlias,
  PROVIDERS,
  resolveExecutable,
} from "../providers/index.ts";
import {
  detectRex,
  listRexSessionPortsAsync,
  openRexFloatingLayer,
  openRexSplit,
  renameRexSession,
} from "../rex.ts";
import {
  createSessionId,
  deriveSessionPreview,
  listSessions,
  loadSession,
  saveSession,
  type SessionSummary,
  writeHandoffFile,
} from "../sessions.ts";
import {
  discoverSkills,
  filterSkills,
  type SkillEntry,
  toggleSkillInConfig,
} from "../skills.ts";
import {
  type ChatEntry,
  type GitHubAuthInfo,
  PROVIDER_IDS,
  type ProviderAvailability,
  type TioConfig,
  VOICE_PRESETS,
  type WorkerLogEntry,
  type WorkerRecord,
} from "../types.ts";
import { WorkerManager } from "../workers/manager.ts";
import {
  BANNER_CONFIG,
  type BannerDesignConfig,
} from "./banner-config.ts";
import { renderEmblemLines } from "./banner.ts";
import {
  findSpinSequence,
  sampleAnimatedBannerDesign,
} from "./banner-motion.ts";
import {
  DemoRunner,
  type DemoScenario,
  normalizeDemoScenario,
} from "./demo.ts";
import {
  COMMAND_CATEGORIES,
  filterSlashCommands,
  type SlashCommandDef,
} from "./drawers.ts";
import { InlineTerminal } from "./inline.ts";
import {
  buildLiveFrame,
  computeViewportScroll,
  CONFIG_DRAWER_COUNT,
  type DrawerKind,
  formatAssistantLines,
  formatCommittedEntry,
  formatStartupBanner,
  formatWorkerCompletionLine,
  hasLiveActivity,
  layoutComposer,
} from "./layout.ts";
import {
  createOnboardingState,
  currentOnboardingStep,
  inspectWorkspacePath,
  ONBOARDING_STEPS,
  type OnboardingState,
  ORCHESTRATOR_MODEL_PRESETS,
  PERMISSION_MODES,
} from "./onboarding.ts";

const VERSION = "0.1.0";
const DEFAULT_IDLE_ANIMATION_MS = 5 * 60 * 1000; // 5 minutes of inactivity
const IDLE_SCREENSAVER_PRESETS = [0, 1, 3, 5, 10] as const;

function resolveIdleAnimationEnvOverrideMs(): number | null {
  const raw = process.env.TIO_IDLE_MS;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 500) return parsed;
  }
  return null;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * Extracts DECSET 1004 focus reporting sequences (`\x1b[I` focus-in, `\x1b[O` focus-out)
 * from raw terminal input without consuming normal keystrokes or SS3 arrow keys.
 */
export function extractFocusEvents(raw: string): {
  focusChange: boolean | null;
  rest: string;
} {
  let focusChange: boolean | null = null;
  const rest = raw.replace(/\x1b\[([IO])/g, (_match, code: string) => {
    focusChange = code === "I";
    return "";
  });
  return { focusChange, rest };
}

/**
 * Extracts SGR (`\x1b[<btn;x;yM/m`) and X10 (`\x1b[M...`) mouse packets so
 * wheel ticks scroll tio's internal viewport and raw mouse escapes never leak
 * into the composer.
 */
export function extractMouseEvents(raw: string): {
  wheelDelta: number;
  hadMouseEvent: boolean;
  rest: string;
} {
  let wheelDelta = 0;
  let hadMouseEvent = false;
  let rest = raw.replace(
    /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g,
    (_match, btnStr: string, _x: string, _y: string, kind: string) => {
      hadMouseEvent = true;
      if (kind === "M") {
        const btn = Number(btnStr);
        // Strip Shift(4), Alt(8), Ctrl(16) modifier bits to inspect base button
        const base = btn & ~(4 | 8 | 16);
        if (base === 64) wheelDelta -= 3;
        else if (base === 65) wheelDelta += 3;
      }
      return "";
    },
  );
  rest = rest.replace(/\x1b\[M([\s\S]{3})/g, (_match, bytes: string) => {
    hadMouseEvent = true;
    const b = bytes.charCodeAt(0) - 32;
    if ((b & 64) !== 0) {
      const dir = b & 3;
      if (dir === 0) wheelDelta -= 3;
      else if (dir === 1) wheelDelta += 3;
    }
    return "";
  });
  return { wheelDelta, hadMouseEvent, rest };
}

export function collectNewPopLogs(
  logs: readonly WorkerLogEntry[],
  lastWrittenSeq: number,
): { lines: string[]; lastWrittenSeq: number } {
  const lines: string[] = [];
  let maxSeq = lastWrittenSeq;
  for (let i = 0; i < logs.length; i++) {
    const entry = logs[i];
    const seq = entry.seq ?? i + 1;
    if (seq > lastWrittenSeq) {
      lines.push(entry.text);
      if (seq > maxSeq) maxSeq = seq;
    }
  }
  return { lines, lastWrittenSeq: maxSeq };
}

type TranscriptItem =
  | { kind: "banner"; design: BannerDesignConfig }
  | { kind: "chat"; blockKind: "spaced" | "tool"; entry: ChatEntry }
  | { kind: "worker"; worker: WorkerRecord };

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

export function prevGraphemeStart(text: string, cursor: number): number {
  const clamped = Math.max(0, Math.min(cursor, text.length));
  if (clamped === 0) return 0;
  let lastStart = 0;
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    if (seg.index >= clamped) break;
    lastStart = seg.index;
  }
  return lastStart;
}

export function nextGraphemeEnd(text: string, cursor: number): number {
  const clamped = Math.max(0, Math.min(cursor, text.length));
  if (clamped >= text.length) return text.length;
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    const end = seg.index + seg.segment.length;
    if (end > clamped) return end;
  }
  return text.length;
}

export function offsetForDisplayCol(rowText: string, targetCol: number): number {
  if (targetCol <= 0 || rowText.length === 0) return 0;
  let col = 0;
  let offset = 0;
  for (const seg of GRAPHEME_SEGMENTER.segment(rowText)) {
    const w = visibleLength(seg.segment);
    if (col + w > targetCol) {
      return offset;
    }
    col += w;
    offset = seg.index + seg.segment.length;
    if (col === targetCol) return offset;
  }
  return rowText.length;
}

export function moveWordLeft(text: string, cursor: number): number {
  let pos = Math.max(0, Math.min(cursor, text.length));
  while (pos > 0 && /\s/.test(text[pos - 1])) pos--;
  while (pos > 0 && !/\s/.test(text[pos - 1])) pos--;
  return pos;
}

export function moveWordRight(text: string, cursor: number): number {
  let pos = Math.max(0, Math.min(cursor, text.length));
  while (pos < text.length && /\s/.test(text[pos])) pos++;
  while (pos < text.length && !/\s/.test(text[pos])) pos++;
  return pos;
}

export function sanitizePastedText(raw: string, allowMultiline = true): string {
  const normalized = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");

  if (!allowMultiline) {
    return normalized
      .replace(/\s*\n+\s*/g, " ")
      .replace(/^\s+|\s+$/g, "");
  }

  // 1. Strip trailing spaces on each line (turns whitespace-only lines into "")
  let lines = normalized.split("\n").map((line) => line.replace(/[ \t]+$/g, ""));

  // 2. Trim leading and trailing empty lines
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return "";

  // 3. Collapse runs of 2+ empty lines down to a single blank line
  const collapsed: string[] = [];
  for (const line of lines) {
    if (line === "" && collapsed[collapsed.length - 1] === "") continue;
    collapsed.push(line);
  }
  lines = collapsed;

  // 4. Dedent common leading spaces (or uniform continuation margin from terminal copy)
  const nonEmpty = lines.filter((l) => l.length > 0);
  if (nonEmpty.length > 1) {
    const indents = nonEmpty.map((l) => (l.match(/^ */)?.[0].length ?? 0));
    const minAll = Math.min(...indents);
    if (minAll > 0) {
      lines = lines.map((l) => (l.length >= minAll ? l.slice(minAll) : l));
    } else if (indents[0] === 0) {
      // Terminal drag-selection often starts at col 0 on line 1 while lines 2..N carry
      // a uniform indent margin (e.g. 2 or 4 spaces). Strip only when every continuation
      // line shares the exact same non-zero indent so nested code stays intact.
      const rest = indents.slice(1);
      const firstRest = rest[0] ?? 0;
      if (firstRest > 0 && rest.every((n) => n === firstRest)) {
        lines = lines.map((l, idx) =>
          idx > 0 && l.length >= firstRest ? l.slice(firstRest) : l,
        );
      }
    }
  }

  return lines.join("\n");
}

export class TioApp {
  private readonly config: TioConfig;
  private readonly workers: WorkerManager;
  private readonly agent: OrchestratorAgent;
  private readonly demo: DemoRunner;
  private readonly initialDemoScenario?: DemoScenario;
  private readonly initialResumeSessionId?: string;
  private readonly term = new InlineTerminal();
  private sessionId = createSessionId();
  private sessionCreatedAt = Date.now();
  private lastAgentBusy = false;
  private providers: ProviderAvailability[];
  private githubAuth: GitHubAuthInfo = {
    ghInstalled: false,
    ghPath: null,
    status: "checking",
  };

  private committedChatIds = new Set<string>();
  private transcriptItems: TranscriptItem[] = [];
  private transcriptVersion = 0;
  private transcriptCache: {
    cols: number;
    version: number;
    lines: string[];
    itemStarts: number[];
  } | null = null;
  private lastCommittedBlock: "none" | "spaced" | "tool" | "worker" | "streaming" = "none";
  private activeStreamId: string | null = null;
  private scrollTop = 0;
  private followBottom = true;
  private streamPinnedTop: number | null = null;
  private streamPinnedItemIndex: number | null = null;
  private lastPromptItemIndex: number | null = null;
  private lastViewportHeight = 20;
  private lastTranscriptTotal = 0;
  private lastHiddenBelow = 0;
  private cachedHasDesignDoc = false;
  private cachedRexConnected = false;
  private cachedGitBranch: string | null = null;
  private cachedWorkspaceLabel = "";
  private deferredWorkerCompletions: WorkerRecord[] = [];
  private lastProgramBusy = false;
  private runStatusLastSentAt = new Map<string, number>();
  private trackedRunStatusIds = new Set<string>();
  private poppedRunLogs = new Map<string, { filePath: string; lastWrittenSeq: number }>();
  private benchBridge: BenchBridgeServer | null = null;
  private benchLaunchPendingUntil = 0;
  private lastEvalReport: EvalBenchReport | null = null;

  private inputText = "";
  private inputCursor = 0;
  private inBracketedPaste = false;
  private pasteBuffer = "";
  private promptHistory: string[] = [];
  private historyIdx = -1;
  private draftBeforeHistory = "";

  private drawer: DrawerKind = "none";
  private activityCollapsed = false;
  private onboarding: OnboardingState | null = null;
  private reposList: RepoEntry[] = [];
  private skillsList: SkillEntry[] = [];
  private skillsFilter = "";
  private sessionsList: SessionSummary[] = [];
  private drawerIndex = 0;
  private helpCategoryIndex = 0;
  private inspectScrollOffset = 0;
  private selectedWorkerId: string | null = null;

  private lastEscAt = 0;
  private escClearTimer: NodeJS.Timeout | null = null;
  private footerAlert: { text: string; tone: "info" | "warn" } | null = null;
  private footerAlertTimer: NodeJS.Timeout | null = null;
  private spinnerTick = 0;
  private spinnerTimer: NodeJS.Timeout | null = null;
  private bootBannerLive = false;
  private idleScreensaverActive = false;
  private paneFocused = true;
  private bootBannerPhase = 0;
  private bootBannerTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly idleEnvOverrideMs = resolveIdleAnimationEnvOverrideMs();
  private renderTimer: NodeJS.Timeout | null = null;
  private exiting = false;

  constructor(
    config: TioConfig,
    options?: {
      openSetup?: boolean;
      demoScenario?: DemoScenario;
      resumeSessionId?: string;
    },
  ) {
    this.config = config;
    this.workers = new WorkerManager(config);
    this.agent = new OrchestratorAgent(config, this.workers, {
      bench: {
        openSurface: (spec, toast) => this.openInBenchPane(spec, toast),
        recordEvalReport: (report) => {
          this.lastEvalReport = report;
        },
        getLastEvalReport: () => this.lastEvalReport,
      },
    });
    this.providers = detectProviders(config);
    this.initialDemoScenario = options?.demoScenario;
    this.initialResumeSessionId = options?.resumeSessionId;

    this.demo = new DemoRunner(this.workers, {
      onCommitEntry: (entry) => {
        if (entry.role === "assistant" && this.activeStreamId === entry.id) {
          this.finishActiveStream(entry);
        } else {
          this.appendChatEntry(entry);
        }
        this.syncActivity();
        this.scheduleRender(true);
      },
      onStateChange: () => {
        this.syncActivity();
        this.scheduleRender();
      },
      onSelectWorker: (workerId) => {
        if (!this.selectedWorkerId) {
          this.selectedWorkerId = workerId;
        }
      },
    });

    if (options?.demoScenario) {
      this.drawer = "none";
    } else if (options?.openSetup || !config.onboardingCompleted) {
      this.openOnboarding();
    } else if (!this.agent.hasApiKey) {
      this.drawer = "welcome";
    }
  }

  public start(): void {
    const dirName = path.basename(this.config.cwd) || this.config.cwd;
    this.term.start(`tio v${VERSION} | ${dirName}`);
    this.refreshWorkspaceSignals();
    this.emitResumeRecord();
    this.startBootBannerOrCommit();

    this.workers.on("change", (workerId: string) => {
      if (!this.selectedWorkerId) {
        this.selectedWorkerId = workerId;
      }
      const w = this.workers.get(workerId);
      if (w) {
        this.syncRunOscStatus(w);
        this.syncPoppedRunLog(w);
      }
      this.syncActivity();
      this.scheduleRender();
    });

    this.workers.on("exit", (worker: WorkerRecord) => {
      this.syncRunOscStatus(worker, true);
      this.syncPoppedRunLog(worker, true);
      if (this.activeStreamId) {
        // Don't split an active streaming assistant document in half; flush when stream ends
        this.deferredWorkerCompletions.push(worker);
      } else {
        this.appendWorkerCompletion(worker);
      }
      this.syncActivity();
      this.scheduleRender(true);
    });

    this.agent.on("change", () => {
      this.flushCommittedChat();
      const nowBusy = this.agent.busy;
      if (this.lastAgentBusy && !nowBusy) {
        this.persistCurrentSession();
      }
      this.lastAgentBusy = nowBusy;
      this.syncActivity();
      this.scheduleRender();
    });

    this.term.on("resize", () => {
      const { cols } = this.term.size();
      if (this.streamPinnedItemIndex !== null) {
        const reflowedStart = this.getTranscriptItemStartLine(this.streamPinnedItemIndex, cols);
        if (reflowedStart !== null) {
          this.streamPinnedTop = reflowedStart;
        }
      }
      this.scheduleRender(true);
    });
    this.term.on("input", (data: string) => this.handleInput(data));

    process.on("SIGINT", this.onSignal);
    process.on("SIGTERM", this.onSignal);
    process.on("uncaughtException", this.onFatalError);

    this.renderNow();
    this.resetIdleTimer();
    this.refreshProviderAuth();
    this.refreshGitHubAuth();

    if (this.initialDemoScenario) {
      this.activityCollapsed = false;
      this.demo.start(this.initialDemoScenario);
    } else if (this.initialResumeSessionId) {
      this.resumeSessionById(this.initialResumeSessionId);
    }
  }

  private currentBootBannerDesign(): BannerDesignConfig {
    if (
      this.config.ui.enableBootMotion &&
      (this.bootBannerLive || this.idleScreensaverActive)
    ) {
      const base: BannerDesignConfig = BANNER_CONFIG.motionName
        ? BANNER_CONFIG
        : { ...BANNER_CONFIG, motionName: "figure-8", motionSpeed: 1 };
      return sampleAnimatedBannerDesign(base, this.bootBannerPhase);
    }
    return BANNER_CONFIG;
  }

  private refreshWorkspaceSignals(): void {
    this.cachedHasDesignDoc = hasDesignDocInDir(this.config.cwd);
    this.cachedRexConnected = Boolean(process.env.REX_BLOCK?.trim());
    this.cachedGitBranch = readGitBranchFast(this.config.cwd);
    this.cachedWorkspaceLabel = formatWorkspaceLabel(this.config.cwd);
  }

  private startupBannerLines(design: BannerDesignConfig = BANNER_CONFIG): string[] {
    const { cols } = this.term.size();
    return formatStartupBanner({
      version: VERSION,
      cols,
      cwd: this.config.cwd,
      branch: this.cachedGitBranch,
      model: this.agent.model,
      permissionMode: this.config.workers.defaultPermissionMode,
      hasApiKey: this.agent.hasApiKey,
      providers: this.providers,
      rexConnected: this.cachedRexConnected,
      hasDesignDoc: this.cachedHasDesignDoc,
      design,
    });
  }

  private renderScreensaverFrame(): void {
    if (!this.idleScreensaverActive || this.exiting) return;
    const { cols, rows } = this.term.size();
    const pose = this.currentBootBannerDesign();
    const stageW = Math.max(18, Math.min(100, cols - 6));
    const stageH = Math.max(8, Math.min(28, rows - 4));
    const emblemLines = renderEmblemLines({
      ...pose,
      width: stageW,
      height: stageH,
      scale: 0.72,
    });
    const padLeft = " ".repeat(Math.max(0, Math.floor((cols - stageW) / 2)));
    const padTop = Math.max(0, Math.floor((rows - emblemLines.length) / 2));
    const lines: string[] = [];
    for (let i = 0; i < padTop; i++) lines.push("");
    for (const row of emblemLines) {
      lines.push(`${padLeft}${row}`);
    }
    this.term.renderScreensaver(lines);
  }

  private startBannerAnimationTimer(): void {
    this.stopBootBannerTimer();
    if (!this.config.ui.enableBootMotion) return;
    if (!this.idleScreensaverActive && !this.paneFocused) return;
    const seq = findSpinSequence(BANNER_CONFIG.motionName) ?? findSpinSequence("figure-8");
    if (!seq) return;
    const speed = BANNER_CONFIG.motionSpeed ?? 1;
    this.bootBannerTimer = setInterval(() => {
      if (this.exiting || (!this.bootBannerLive && !this.idleScreensaverActive)) return;
      this.bootBannerPhase += seq.stepSpeed * speed;
      if (this.idleScreensaverActive) {
        this.renderScreensaverFrame();
      } else {
        this.scheduleRender(true);
      }
    }, 65);
    this.bootBannerTimer.unref();
  }

  private startBootBannerOrCommit(): void {
    this.stopBootBannerTimer();
    this.stopIdleScreensaver();
    const seq = findSpinSequence(BANNER_CONFIG.motionName);
    if (
      this.config.ui.enableBootMotion &&
      seq &&
      !this.initialDemoScenario &&
      this.drawer !== "onboarding"
    ) {
      this.bootBannerLive = true;
      this.bootBannerPhase = 0;
      this.startBannerAnimationTimer();
      return;
    }
    this.bootBannerLive = false;
    this.transcriptItems.push({ kind: "banner", design: BANNER_CONFIG });
    this.transcriptVersion++;
    this.lastCommittedBlock = "spaced";
  }

  private stopBootBannerTimer(): void {
    if (this.bootBannerTimer) {
      clearInterval(this.bootBannerTimer);
      this.bootBannerTimer = null;
    }
  }

  private enterIdleScreensaver(): void {
    if (this.idleScreensaverActive || this.exiting) return;
    this.term.enterScreensaver();
    if (!this.term.isScreensaverActive()) return;
    this.idleScreensaverActive = true;
    this.renderScreensaverFrame();
    if (!this.bootBannerTimer) {
      this.startBannerAnimationTimer();
    }
  }

  private stopIdleScreensaver(): void {
    if (!this.idleScreensaverActive) return;
    this.idleScreensaverActive = false;
    this.term.exitScreensaver();
    if (!this.bootBannerLive) {
      this.stopBootBannerTimer();
    }
    this.scheduleRender(true);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resolveEffectiveIdleMs(): number {
    if (this.idleEnvOverrideMs !== null) return this.idleEnvOverrideMs;
    const mins = this.config.ui.idleScreensaverMinutes;
    if (!Number.isFinite(mins)) return DEFAULT_IDLE_ANIMATION_MS;
    if (mins <= 0) return 0;
    return mins * 60 * 1000;
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (this.exiting) return;
    const delayMs = this.resolveEffectiveIdleMs();
    if (delayMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.exiting) return;
      const busy =
        this.agent.busy || this.demo.busy || this.workers.runningCount() > 0;
      if (busy || this.drawer === "onboarding") {
        this.resetIdleTimer();
        return;
      }
      this.enterIdleScreensaver();
    }, delayMs);
    this.idleTimer.unref();
  }

  private freezeBootBanner(): void {
    this.stopIdleScreensaver();
    if (!this.bootBannerLive) return;
    this.stopBootBannerTimer();
    const design = this.currentBootBannerDesign();
    this.bootBannerLive = false;
    this.transcriptItems.push({ kind: "banner", design });
    this.transcriptVersion++;
    this.lastCommittedBlock = "spaced";
  }

  private openOnboarding(): void {
    this.freezeBootBanner();
    this.onboarding = createOnboardingState(this.config, this.githubAuth);
    this.drawer = "onboarding";
  }

  private refreshProviderAuth(): void {
    this.providers = detectProviders(this.config);
    this.agent.setProviders(this.providers);
    this.scheduleRender(true);

    void detectProvidersWithAuth(this.config, (updated) => {
      if (this.exiting) return;
      this.providers = updated;
      this.agent.setProviders(updated);
      this.scheduleRender();
    }).then((finalList) => {
      if (this.exiting) return;
      this.providers = finalList;
      this.agent.setProviders(finalList);
      this.scheduleRender(true);
    });
  }

  private refreshGitHubAuth(): void {
    void detectGitHubAuth().then((info) => {
      if (this.exiting) return;
      this.githubAuth = info;
      if (this.onboarding) {
        this.onboarding.githubAuth = info;
        if (!this.onboarding.githubUsernameInput && (info.username || info.gitUser)) {
          const detected = info.username ?? info.gitUser ?? "";
          this.onboarding.githubUsernameInput = detected;
          this.onboarding.githubUsernameCursor = detected.length;
        }
        this.scheduleRender(true);
      }
    });
  }

  public shutdown(exitCode = 0): void {
    if (this.exiting) return;
    this.exiting = true;

    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    this.stopBootBannerTimer();
    this.clearIdleTimer();
    if (this.renderTimer) clearTimeout(this.renderTimer);
    if (this.escClearTimer) clearTimeout(this.escClearTimer);
    if (this.footerAlertTimer) clearTimeout(this.footerAlertTimer);

    this.demo.stop(false);
    this.agent.abort();
    this.persistCurrentSession();
    this.benchBridge?.stop();
    this.benchBridge = null;
    this.clearAllRunOscStatuses();
    this.term.stop();

    process.off("SIGINT", this.onSignal);
    process.off("SIGTERM", this.onSignal);
    process.off("uncaughtException", this.onFatalError);

    void this.workers
      .killAllAndWait(1500)
      .catch(() => 0)
      .finally(() => {
        this.cleanupPoppedRunLogs();
        process.exit(exitCode);
      });
  }

  private onSignal = (): void => {
    this.shutdown(0);
  };

  private async runInteractiveChild(
    command: string,
    args: string[],
    options?: { cwd?: string; env?: NodeJS.ProcessEnv },
  ): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }> {
    this.clearIdleTimer();
    this.stopIdleScreensaver();
    process.off("SIGINT", this.onSignal);
    try {
      return await this.term.runInteractiveCommand(command, args, options);
    } finally {
      if (!this.exiting) {
        process.on("SIGINT", this.onSignal);
        this.resetIdleTimer();
      }
    }
  }

  private onFatalError = (err: Error): void => {
    this.benchBridge?.stop();
    this.benchBridge = null;
    this.term.stop();
    console.error("tio fatal error:", err);
    process.exit(1);
  };

  private ensureTranscriptCache(cols: number): {
    lines: string[];
    itemStarts: number[];
  } {
    if (
      this.transcriptCache &&
      this.transcriptCache.cols === cols &&
      this.transcriptCache.version === this.transcriptVersion
    ) {
      return this.transcriptCache;
    }

    const lines: string[] = [];
    const itemStarts: number[] = [];
    let prevKind: "none" | "spaced" | "tool" | "worker" = "none";

    for (const item of this.transcriptItems) {
      if (item.kind === "banner") {
        if (prevKind === "tool" || prevKind === "worker") lines.push("");
        itemStarts.push(lines.length);
        lines.push(...this.startupBannerLines(item.design));
        prevKind = "spaced";
      } else if (item.kind === "worker") {
        if (prevKind === "tool") lines.push("");
        itemStarts.push(lines.length);
        lines.push(...formatWorkerCompletionLine(item.worker, cols));
        prevKind = "worker";
      } else {
        if (
          (prevKind === "tool" || prevKind === "worker") &&
          item.blockKind !== prevKind
        ) {
          lines.push("");
        }
        itemStarts.push(lines.length);
        lines.push(...formatCommittedEntry(item.entry, cols));
        prevKind = item.blockKind;
      }
    }

    this.transcriptCache = { cols, version: this.transcriptVersion, lines, itemStarts };
    return this.transcriptCache;
  }

  private getCommittedTranscriptLines(cols: number): string[] {
    return this.ensureTranscriptCache(cols).lines;
  }

  private getTranscriptItemStartLine(itemIdx: number, cols: number): number | null {
    const cache = this.ensureTranscriptCache(cols);
    return itemIdx >= 0 && itemIdx < cache.itemStarts.length
      ? cache.itemStarts[itemIdx]
      : null;
  }

  private appendChatEntry(entry: ChatEntry): void {
    this.freezeBootBanner();
    const blockKind: "spaced" | "tool" = entry.role === "tool" ? "tool" : "spaced";
    const idx = this.transcriptItems.length;
    if (entry.role === "user") {
      this.lastPromptItemIndex = idx;
    }
    this.transcriptItems.push({ kind: "chat", blockKind, entry });
    this.transcriptVersion++;
    this.lastCommittedBlock = blockKind;
  }

  private appendWorkerCompletion(worker: WorkerRecord): void {
    this.freezeBootBanner();
    this.transcriptItems.push({ kind: "worker", worker });
    this.transcriptVersion++;
    this.lastCommittedBlock = "worker";
  }

  private flushDeferredWorkerCompletions(): void {
    if (this.deferredWorkerCompletions.length === 0) return;
    const queued = this.deferredWorkerCompletions.splice(0);
    for (const worker of queued) {
      this.appendWorkerCompletion(worker);
    }
  }

  private scrollTranscript(delta: number): void {
    const maxTop = Math.max(0, this.lastTranscriptTotal - this.lastViewportHeight);
    const currentTop =
      this.streamPinnedTop !== null
        ? this.streamPinnedTop
        : this.followBottom
          ? maxTop
          : Math.max(0, Math.min(this.scrollTop, maxTop));
    const effectiveMax = Math.max(maxTop, currentTop);
    const nextTop = Math.max(0, Math.min(effectiveMax, currentTop + delta));
    this.streamPinnedTop = null;
    this.streamPinnedItemIndex = null;
    this.scrollTop = Math.min(nextTop, maxTop);
    this.followBottom = this.scrollTop >= maxTop && this.activeStreamId === null;
  }

  private advanceStreamPage(): boolean {
    if (this.lastHiddenBelow <= 0) return false;
    const step = Math.max(4, this.lastViewportHeight - 2);
    this.scrollTranscript(step);
    return true;
  }

  private pageUpTranscript(): void {
    const step = Math.max(4, this.lastViewportHeight - 2);
    this.scrollTranscript(-step);
  }

  private syncActiveStream(
    streamId: string | null,
    fullText: string,
    cols: number,
    rows: number,
  ): string[] {
    if (!streamId || !fullText) {
      if (this.activeStreamId) {
        this.activeStreamId = null;
        this.flushDeferredWorkerCompletions();
      }
      return [];
    }

    if (this.activeStreamId !== streamId) {
      this.freezeBootBanner();
      this.activeStreamId = streamId;
      const baseLines = this.getCommittedTranscriptLines(cols);
      const leadingSep =
        this.lastCommittedBlock === "tool" || this.lastCommittedBlock === "worker" ? 1 : 0;
      const replyStartIdx = baseLines.length + leadingSep;
      const vpH = Math.max(6, this.lastViewportHeight || rows - 5);
      const current = computeViewportScroll({
        totalLines: replyStartIdx,
        viewportHeight: vpH,
        scrollTop: this.scrollTop,
        followBottom: this.followBottom,
        streamPinnedTop: this.streamPinnedTop,
      });
      const remainingBelow = current.top + vpH - replyStartIdx;
      if (remainingBelow >= 4) {
        // Enough empty rows right below the prompt: keep viewport completely still
        this.streamPinnedTop = current.top;
      } else {
        // Prompt is near the bottom of the viewport: anchor prompt near top once
        // so streaming tokens fill downward without any viewport scrolling
        const promptStart =
          this.lastPromptItemIndex !== null
            ? this.getTranscriptItemStartLine(this.lastPromptItemIndex, cols)
            : null;
        this.streamPinnedItemIndex = promptStart !== null ? this.lastPromptItemIndex : null;
        this.streamPinnedTop =
          promptStart !== null ? Math.max(0, promptStart) : Math.max(0, replyStartIdx - 2);
      }
      this.followBottom = false;
    }

    return formatAssistantLines(fullText, cols);
  }

  private finishActiveStream(entry: ChatEntry): void {
    const pinned = this.streamPinnedTop;
    this.activeStreamId = null;
    this.appendChatEntry(entry);
    this.flushDeferredWorkerCompletions();

    const { cols } = this.term.size();
    const total = this.getCommittedTranscriptLines(cols).length;
    if (pinned !== null) {
      const vpH = Math.max(4, this.lastViewportHeight);
      if (total > pinned + vpH) {
        // Overflow lines remain below viewport: keep top frozen until user scrolls / hits Space
        this.scrollTop = pinned;
        this.streamPinnedTop = null;
        this.streamPinnedItemIndex = null;
        this.followBottom = false;
      } else {
        // Entire reply fit in the open canvas: keep pinned still until next scroll or submit
        this.scrollTop = pinned;
        this.followBottom = false;
      }
    }
  }

  private flushCommittedChat(): void {
    const entries = this.agent.getChatEntries();

    for (const entry of entries) {
      if (this.committedChatIds.has(entry.id)) continue;
      if (entry.streaming) continue;
      if (entry.role === "tool" && entry.meta === "running") continue;

      this.committedChatIds.add(entry.id);

      if (entry.role === "assistant" && this.activeStreamId === entry.id) {
        this.finishActiveStream(entry);
        continue;
      }

      this.appendChatEntry(entry);
    }
  }

  private emitResumeRecord(): void {
    const cwd = path.resolve(this.config.cwd);
    const tioBin = resolveExecutable("tio");
    let argv: string[];
    if (tioBin) {
      argv = ["tio", "--cwd", cwd];
    } else if (process.argv[1]) {
      argv = [process.execPath, path.resolve(process.argv[1]), "--cwd", cwd];
    } else {
      return;
    }
    this.term.reportResume(argv, cwd);
  }

  private syncRunOscStatus(worker: WorkerRecord, force = false): void {
    const now = Date.now();
    const last = this.runStatusLastSentAt.get(worker.id) ?? 0;
    if (!force && last > 0 && now - last < 500) return;
    this.runStatusLastSentAt.set(worker.id, now);

    const statusId = `runs/${worker.id}`;
    this.trackedRunStatusIds.add(statusId);

    const state =
      worker.status === "running" ||
      worker.status === "starting" ||
      worker.status === "stopping"
        ? "working"
        : worker.status === "completed"
          ? "done"
          : "error";
    const title = `${worker.provider}${worker.role ? ` [${worker.role}]` : ""} ${worker.name}`;
    const lastLog = worker.logs[worker.logs.length - 1]?.text;
    const msg =
      lastLog ||
      worker.error ||
      (worker.status === "completed"
        ? "Completed"
        : worker.status === "killed"
          ? "Stopped"
          : "Starting…");

    this.term.reportStatus({
      id: statusId,
      state,
      title,
      msg,
    });
  }

  private clearAllRunOscStatuses(): void {
    for (const statusId of this.trackedRunStatusIds) {
      this.term.reportStatus({ id: statusId, state: "clear" });
    }
    this.trackedRunStatusIds.clear();
    this.runStatusLastSentAt.clear();
  }

  private syncPoppedRunLog(worker: WorkerRecord, ended = false): void {
    const entry = this.poppedRunLogs.get(worker.id);
    if (!entry) return;
    try {
      const { lines: fresh, lastWrittenSeq } = collectNewPopLogs(
        worker.logs,
        entry.lastWrittenSeq,
      );
      let chunk = "";
      if (fresh.length > 0) {
        chunk += `${fresh.join("\n")}\n`;
        entry.lastWrittenSeq = lastWrittenSeq;
      }
      if (ended) {
        chunk += `\n─── ${worker.id} ${worker.status} (exit ${worker.exitCode ?? "?"}) ───\n`;
      }
      if (chunk) {
        fs.appendFileSync(entry.filePath, chunk, "utf8");
      }
    } catch {
      // ignore temp log write errors
    }
  }

  private cleanupPoppedRunLogs(): void {
    for (const { filePath } of this.poppedRunLogs.values()) {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore cleanup errors
      }
    }
    this.poppedRunLogs.clear();
  }

  private popRunToRexPane(workerId?: string): boolean {
    const rex = detectRex();
    if (!rex.available) {
      this.agent.addErrorMessage("rex CLI not found on PATH — cannot open a Rex pane.");
      return false;
    }

    const list = this.workers.list();
    const target = workerId
      ? this.workers.get(workerId)
      : (this.selectedWorkerId ? this.workers.get(this.selectedWorkerId) : undefined) ??
        list[list.length - 1];

    if (!target) {
      this.agent.addErrorMessage(
        workerId ? `Run "${workerId}" not found.` : "No runs to pop out yet.",
      );
      return false;
    }

    let entry = this.poppedRunLogs.get(target.id);
    if (!entry) {
      const filePath = path.join(os.tmpdir(), `tio-run-${process.pid}-${target.id}.log`);
      const header = [
        `tio · ${target.id} (${target.provider}${target.role ? ` [${target.role}]` : ""}) — ${target.name}`,
        `cwd: ${target.cwd}`,
        "─".repeat(60),
        ...target.logs.map((l) => l.text),
      ].join("\n");
      const footer =
        target.status !== "running"
          ? `\n─── ${target.id} ${target.status} (exit ${target.exitCode ?? "?"}) ───\n`
          : "\n";
      try {
        fs.writeFileSync(filePath, `${header}${footer}`, "utf8");
      } catch (err) {
        this.agent.addErrorMessage(
          `Failed to create live log for ${target.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
      const lastLog = target.logs[target.logs.length - 1];
      entry = {
        filePath,
        lastWrittenSeq: lastLog?.seq ?? target.logs.length,
      };
      this.poppedRunLogs.set(target.id, entry);
    }

    const res = openRexSplit({
      direction: "right",
      command: ["tail", "-n", "+1", "-f", entry.filePath],
      cwd: this.config.cwd,
    });
    if (!res.ok) {
      this.agent.addErrorMessage(`Could not open Rex split: ${res.error}`);
      return false;
    }
    this.agent.addSystemMessage(`Popped ${target.id} (${target.name}) into a Rex split pane.`);
    return true;
  }

  private popSelectedWorkerToRexPane(): void {
    const list = this.workers.list();
    const targetId =
      this.drawer === "workers"
        ? list[this.drawerIndex]?.id
        : this.selectedWorkerId;
    if (!targetId) return;
    if (this.popRunToRexPane(targetId)) {
      this.drawer = "none";
    }
  }

  private popCommandToRex(mode: "split" | "float", commandStr: string): void {
    const rex = detectRex();
    if (!rex.available) {
      this.agent.addErrorMessage("rex CLI not found on PATH.");
      return;
    }

    if (mode === "split") {
      const res = openRexSplit({
        direction: "right",
        command: ["/bin/sh", "-lc", commandStr],
        cwd: this.config.cwd,
      });
      if (!res.ok) {
        this.agent.addErrorMessage(`Could not open Rex split: ${res.error}`);
        return;
      }
      this.agent.addSystemMessage(`Opened Rex split: ${commandStr}`);
      return;
    }

    const label = commandStr.slice(0, 32);
    const res = openRexFloatingLayer({
      label,
      command: ["/bin/sh", "-lc", commandStr],
      cwd: this.config.cwd,
      keepOpen: true,
    });
    if (!res.ok) {
      this.agent.addErrorMessage(`Could not open Rex floating layer: ${res.error}`);
      return;
    }
    this.agent.addSystemMessage(`Opened Rex floating layer: ${commandStr}`);
  }

  private handlePaneFocusChange(focused: boolean): void {
    if (this.paneFocused === focused) return;
    this.paneFocused = focused;
    if (!focused) {
      if (!this.idleScreensaverActive) {
        this.stopBootBannerTimer();
      }
      this.syncActivity();
      return;
    }
    if (
      this.config.ui.enableBootMotion &&
      (this.bootBannerLive || this.idleScreensaverActive) &&
      !this.bootBannerTimer
    ) {
      this.startBannerAnimationTimer();
    }
    this.syncActivity();
  }

  private syncActivity(): void {
    const busy =
      this.agent.busy || this.demo.busy || this.workers.runningCount() > 0;
    if (busy !== this.lastProgramBusy) {
      this.lastProgramBusy = busy;
      this.term.setProgramState(busy ? "working" : "idle");
      if (busy) {
        this.stopIdleScreensaver();
        this.clearIdleTimer();
      } else {
        this.resetIdleTimer();
      }
    }

    const animateSpinner = busy && this.paneFocused;
    if (animateSpinner && !this.spinnerTimer) {
      this.spinnerTimer = setInterval(() => {
        this.spinnerTick++;
        this.scheduleRender();
      }, 75);
      this.spinnerTimer.unref();
    } else if (!animateSpinner && this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  private scheduleRender(immediate = false): void {
    if (this.exiting) return;
    if (immediate) {
      if (this.renderTimer) {
        clearTimeout(this.renderTimer);
        this.renderTimer = null;
      }
      this.renderNow();
      return;
    }
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.renderNow();
    }, 33);
  }

  private renderNow(): void {
    if (this.exiting) return;
    if (this.idleScreensaverActive) {
      this.renderScreensaverFrame();
      return;
    }
    const { cols, rows } = this.term.size();
    const entries = this.agent.getChatEntries();

    const streamingEntry = [...entries]
      .reverse()
      .find((e) => e.role === "assistant" && e.streaming);

    const activeTools = [
      ...this.agent.getActiveToolLabels(),
      ...this.demo.activeTools,
    ];

    const streamId = streamingEntry?.id ?? this.demo.streamId;
    const streamingText = streamingEntry?.text || this.demo.streamingText;
    const streamingLines = this.syncActiveStream(streamId, streamingText, cols, rows);
    const orchestratorBusy = this.agent.busy || this.demo.busy;
    const escPendingCancel =
      orchestratorBusy && this.lastEscAt > 0 && Date.now() - this.lastEscAt < 1200;

    const transcriptLines = this.bootBannerLive
      ? this.startupBannerLines(this.currentBootBannerDesign())
      : this.getCommittedTranscriptLines(cols);

    const frame = buildLiveFrame({
      cols,
      rows,
      version: VERSION,
      config: this.config,
      model: this.agent.model,
      permissionMode: this.config.workers.defaultPermissionMode,
      hasApiKey: this.agent.hasApiKey,
      orchestratorBusy,
      streamingText: "",
      streamingLines,
      transcriptLines,
      transcriptScrollTop: this.scrollTop,
      followBottom: this.followBottom,
      streamPinnedTop: this.streamPinnedTop,
      activeTools,
      usage: this.agent.usage,
      providers: this.providers,
      workers: this.workers.list(),
      repos: this.reposList,
      skills: this.skillsList,
      skillsFilter: this.skillsFilter,
      sessions: this.sessionsList,
      workspaceLabel: this.cachedWorkspaceLabel,
      inputText: this.inputText,
      inputCursor: this.inputCursor,
      drawer: this.drawer,
      leadingSpacer:
        this.lastCommittedBlock === "tool" || this.lastCommittedBlock === "worker",
      activityCollapsed: this.activityCollapsed,
      escPendingCancel,
      footerAlert: this.footerAlert,
      onboarding: this.onboarding,
      drawerIndex: this.drawerIndex,
      helpCategoryIndex: this.helpCategoryIndex,
      inspectScrollOffset: this.inspectScrollOffset,
      selectedWorkerId: this.selectedWorkerId,
      spinnerTick: this.spinnerTick,
    });

    if (frame.viewportHeight !== undefined) {
      this.lastViewportHeight = frame.viewportHeight;
    }
    if (frame.totalTranscriptLines !== undefined) {
      this.lastTranscriptTotal = frame.totalTranscriptLines;
    }
    if (frame.hiddenBelow !== undefined) {
      this.lastHiddenBelow = frame.hiddenBelow;
    }

    this.term.renderLive(frame);
  }

  private syncSlashDrawer(): void {
    if (
      this.inputText.startsWith("/") &&
      !this.inputText.includes(" ") &&
      !this.inputText.includes("\n")
    ) {
      if (this.drawer !== "slash") {
        this.drawer = "slash";
        this.drawerIndex = 0;
      } else {
        const query = this.inputText.slice(1);
        const count = filterSlashCommands(query, "All", this.config.features).length;
        if (this.drawerIndex >= count) {
          this.drawerIndex = Math.max(0, count - 1);
        }
      }
    } else if (this.drawer === "slash") {
      this.drawer = "none";
      this.drawerIndex = 0;
    }
  }

  private showFooterAlert(
    text: string,
    tone: "info" | "warn" = "warn",
    durationMs = 2600,
  ): void {
    this.footerAlert = { text, tone };
    if (this.footerAlertTimer) clearTimeout(this.footerAlertTimer);
    this.footerAlertTimer = setTimeout(() => {
      this.footerAlertTimer = null;
      this.footerAlert = null;
      this.scheduleRender(true);
    }, durationMs);
    this.footerAlertTimer.unref();
  }

  private clearFooterAlert(): void {
    if (!this.footerAlert) return;
    this.footerAlert = null;
    if (this.footerAlertTimer) {
      clearTimeout(this.footerAlertTimer);
      this.footerAlertTimer = null;
    }
  }

  private openWorkersDrawer(startAtTop = false): void {
    const list = this.workers.list();
    if (list.length === 0) {
      this.showFooterAlert("no active runs", "warn");
      return;
    }
    this.clearFooterAlert();
    this.drawer = "workers";
    if (startAtTop) {
      this.drawerIndex = 0;
    } else {
      const idx = list.findIndex((w) => w.id === this.selectedWorkerId);
      this.drawerIndex = idx >= 0 ? idx : list.length - 1;
    }
    this.selectedWorkerId = list[this.drawerIndex].id;
  }

  private openInspectDrawer(workerId?: string): void {
    const list = this.workers.list();
    if (list.length === 0) {
      this.openWorkersDrawer();
      return;
    }
    if (workerId && this.workers.get(workerId)) {
      this.selectedWorkerId = workerId;
    } else if (!this.selectedWorkerId) {
      this.selectedWorkerId = list[list.length - 1].id;
    }
    this.inspectScrollOffset = 0;
    this.drawer = "inspect";
  }

  private insertPastedText(rawPasted: string): void {
    const isOnboarding = this.drawer === "onboarding" && Boolean(this.onboarding);
    const clean = sanitizePastedText(rawPasted, !isOnboarding);
    if (!clean) return;

    if (this.drawer === "onboarding" && this.onboarding) {
      const ob = this.onboarding;
      const step = currentOnboardingStep(ob);
      const insertInto = (
        keyText: "workspaceInput" | "apiKeyInput" | "githubUsernameInput",
        keyCursor: "workspaceCursor" | "apiKeyCursor" | "githubUsernameCursor",
      ) => {
        const val = ob[keyText];
        const cur = ob[keyCursor];
        ob[keyText] = val.slice(0, cur) + clean + val.slice(cur);
        ob[keyCursor] = cur + clean.length;
      };
      if (step === "workspace") insertInto("workspaceInput", "workspaceCursor");
      else if (step === "orchestrator" && ob.editingApiKey) {
        insertInto("apiKeyInput", "apiKeyCursor");
      } else if (step === "github") {
        insertInto("githubUsernameInput", "githubUsernameCursor");
      }
      return;
    }

    if (!this.isTypingMode()) return;
    if (this.drawer === "welcome") this.drawer = "none";
    this.inputText =
      this.inputText.slice(0, this.inputCursor) +
      clean +
      this.inputText.slice(this.inputCursor);
    this.inputCursor += clean.length;
    this.syncSlashDrawer();
  }

  private handleInput(rawData: string): void {
    const { focusChange, rest: withoutFocus } = extractFocusEvents(rawData);
    if (focusChange !== null) {
      this.handlePaneFocusChange(focusChange);
    }
    if (!withoutFocus) return;

    this.resetIdleTimer();
    if (this.idleScreensaverActive) {
      // Any mouse move, click, or keystroke wakes from the centered screensaver cleanly
      // without leaking mouse escape sequences or accidental chars into the composer.
      this.stopIdleScreensaver();
      return;
    }
    const { wheelDelta, rest: cleanedData } = extractMouseEvents(withoutFocus);
    if (wheelDelta !== 0) {
      if (this.drawer === "inspect") {
        this.inspectScrollOffset = Math.max(0, this.inspectScrollOffset - wheelDelta);
      } else {
        this.scrollTranscript(wheelDelta);
      }
      this.scheduleRender(true);
    }
    if (!cleanedData) return;
    this.clearFooterAlert();

    // Split stream cleanly into bracketed-paste segments vs normal keystrokes so
    // pasted newlines never trigger Enter/submit.
    let pos = 0;
    while (pos < cleanedData.length) {
      if (this.inBracketedPaste) {
        const endIdx = cleanedData.indexOf(PASTE_END, pos);
        if (endIdx === -1) {
          this.pasteBuffer += cleanedData.slice(pos);
          return;
        }
        this.pasteBuffer += cleanedData.slice(pos, endIdx);
        this.inBracketedPaste = false;
        const pasted = this.pasteBuffer;
        this.pasteBuffer = "";
        this.insertPastedText(pasted);
        pos = endIdx + PASTE_END.length;
        continue;
      }

      const startIdx = cleanedData.indexOf(PASTE_START, pos);
      const chunkEnd = startIdx === -1 ? cleanedData.length : startIdx;
      const keyChunk = cleanedData.slice(pos, chunkEnd);
      if (keyChunk.length > 0) {
        if (this.drawer === "onboarding" && this.onboarding) {
          this.handleOnboardingInput(keyChunk);
        } else {
          this.handleKeystrokes(keyChunk);
        }
      }

      if (startIdx === -1) {
        break;
      }
      this.inBracketedPaste = true;
      this.pasteBuffer = "";
      pos = startIdx + PASTE_START.length;
    }

    this.scheduleRender(true);
  }

  private handleKeystrokes(data: string): void {
    let i = 0;
    while (i < data.length) {
      const ch = data[i];

      if (ch === "\x1b") {
        const next = data[i + 1];
        if (next === undefined) {
          this.handleEscape();
          i++;
          continue;
        }

        // Option+Enter -> insert newline in multiline composer
        if (next === "\r" || next === "\n") {
          if (this.isTypingMode()) {
            this.insertNewline();
          }
          i += 2;
          continue;
        }
        // Option+Left / Option+Right / Option+Backspace / Option+Delete (ESC + key on macOS)
        if (next === "b" || next === "B") {
          if (this.isTypingMode()) {
            this.inputCursor = moveWordLeft(this.inputText, this.inputCursor);
          }
          i += 2;
          continue;
        }
        if (next === "f" || next === "F") {
          if (this.isTypingMode()) {
            this.inputCursor = moveWordRight(this.inputText, this.inputCursor);
          }
          i += 2;
          continue;
        }
        if (next === "\x7f" || next === "\x08") {
          if (this.isTypingMode() && this.inputCursor > 0) {
            const target = moveWordLeft(this.inputText, this.inputCursor);
            this.inputText =
              this.inputText.slice(0, target) + this.inputText.slice(this.inputCursor);
            this.inputCursor = target;
            this.syncSlashDrawer();
          }
          i += 2;
          continue;
        }
        if (next === "d" || next === "D") {
          if (this.isTypingMode() && this.inputCursor < this.inputText.length) {
            const target = moveWordRight(this.inputText, this.inputCursor);
            this.inputText =
              this.inputText.slice(0, this.inputCursor) + this.inputText.slice(target);
            this.syncSlashDrawer();
          }
          i += 2;
          continue;
        }

        if (next !== "[" && next !== "O") {
          this.handleEscape();
          i++;
          continue;
        }

        const rest = data.slice(i);
        // Shift+Enter / Option+Enter (CSI u / modifyOtherKeys sequences)
        const modEnter = rest.match(/^\x1b\[(?:13;(?:2|3)u|27;(?:2|3);13~)/);
        if (modEnter) {
          if (this.isTypingMode()) {
            this.insertNewline();
          }
          i += modEnter[0].length;
          continue;
        }
        // Option+Left / Ctrl+Left (CSI modifier 3 or 5) -> word jump
        const modLeft = rest.match(/^\x1b\[1;(?:3|5)D/);
        if (modLeft) {
          if (this.isTypingMode()) {
            this.inputCursor = moveWordLeft(this.inputText, this.inputCursor);
          }
          i += modLeft[0].length;
          continue;
        }
        // Option+Right / Ctrl+Right (CSI modifier 3 or 5) -> word jump
        const modRight = rest.match(/^\x1b\[1;(?:3|5)C/);
        if (modRight) {
          if (this.isTypingMode()) {
            this.inputCursor = moveWordRight(this.inputText, this.inputCursor);
          }
          i += modRight[0].length;
          continue;
        }
        // Cmd+Left (modifier 9) -> start of current line
        if (rest.startsWith("\x1b[1;9D")) {
          if (this.isTypingMode()) this.inputCursor = this.currentLineStart();
          i += 6;
          continue;
        }
        // Cmd+Right (modifier 9) -> end of current line
        if (rest.startsWith("\x1b[1;9C")) {
          if (this.isTypingMode()) this.inputCursor = this.currentLineEnd();
          i += 6;
          continue;
        }
        // Cmd+Backspace (Kitty CSI u) -> clear to start of current line
        if (rest.startsWith("\x1b[127;9u")) {
          if (this.isTypingMode()) {
            const lineStart = this.currentLineStart();
            const cutFrom =
              this.inputCursor === lineStart && lineStart > 0 ? lineStart - 1 : lineStart;
            this.inputText =
              this.inputText.slice(0, cutFrom) + this.inputText.slice(this.inputCursor);
            this.inputCursor = cutFrom;
            this.syncSlashDrawer();
          }
          i += 8;
          continue;
        }
        // Option+Delete (CSI modifier form)
        const modDel = rest.match(/^\x1b\[3;(?:3|5)~/);
        if (modDel) {
          if (this.isTypingMode() && this.inputCursor < this.inputText.length) {
            const target = moveWordRight(this.inputText, this.inputCursor);
            this.inputText =
              this.inputText.slice(0, this.inputCursor) + this.inputText.slice(target);
            this.syncSlashDrawer();
          }
          i += modDel[0].length;
          continue;
        }
        if (rest.startsWith("\x1b[A") || rest.startsWith("\x1bOA")) {
          this.handleUp();
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[B") || rest.startsWith("\x1bOB")) {
          this.handleDown();
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[C") || rest.startsWith("\x1bOC")) {
          if (this.drawer === "config") {
            this.adjustConfigItem(1);
          } else if (this.isTypingMode()) {
            this.inputCursor = nextGraphemeEnd(this.inputText, this.inputCursor);
          }
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[D") || rest.startsWith("\x1bOD")) {
          if (this.drawer === "config") {
            this.adjustConfigItem(-1);
          } else if (this.isTypingMode()) {
            this.inputCursor = prevGraphemeStart(this.inputText, this.inputCursor);
          }
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[5~")) {
          if (this.drawer === "inspect") this.inspectScrollOffset += 8;
          else this.pageUpTranscript();
          i += 4;
          continue;
        }
        if (rest.startsWith("\x1b[6~")) {
          if (this.drawer === "inspect") {
            this.inspectScrollOffset = Math.max(0, this.inspectScrollOffset - 8);
          } else {
            this.advanceStreamPage();
          }
          i += 4;
          continue;
        }
        if (rest.startsWith("\x1b[3~")) {
          if (this.isTypingMode() && this.inputCursor < this.inputText.length) {
            const end = nextGraphemeEnd(this.inputText, this.inputCursor);
            this.inputText =
              this.inputText.slice(0, this.inputCursor) +
              this.inputText.slice(end);
            this.syncSlashDrawer();
          }
          i += 4;
          continue;
        }
        if (rest.startsWith("\x1b[H") || rest.startsWith("\x1bOH")) {
          if (this.isTypingMode()) this.inputCursor = this.currentLineStart();
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[1~") || rest.startsWith("\x1b[7~")) {
          if (this.isTypingMode()) this.inputCursor = this.currentLineStart();
          i += 4;
          continue;
        }
        if (rest.startsWith("\x1b[F") || rest.startsWith("\x1bOF")) {
          if (this.isTypingMode()) this.inputCursor = this.currentLineEnd();
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[4~") || rest.startsWith("\x1b[8~")) {
          if (this.isTypingMode()) this.inputCursor = this.currentLineEnd();
          i += 4;
          continue;
        }

        const csi = rest.match(/^\x1b\[[0-9;?<>]*[A-Za-z~]/);
        if (csi) {
          i += csi[0].length;
          continue;
        }
        i++;
        continue;
      }

      const code = ch.charCodeAt(0);

      if (code === 3) {
        if (this.agent.busy || this.demo.running) {
          this.agent.abort();
          this.demo.stop(true);
        } else if (this.drawer !== "none") {
          this.drawer = "none";
        } else if (this.inputText.length > 0) {
          this.inputText = "";
          this.inputCursor = 0;
        } else {
          this.shutdown(0);
          return;
        }
        i++;
        continue;
      }

      if (code === 4) {
        if (this.inputText.length === 0) {
          this.shutdown(0);
          return;
        }
        i++;
        continue;
      }

      if (code === 20) {
        // Ctrl+T toggles the below-composer live activity panel
        if (this.drawer !== "none") {
          this.drawer = "none";
          this.activityCollapsed = false;
        } else {
          this.activityCollapsed = !this.activityCollapsed;
        }
        i++;
        continue;
      }

      if (code === 15) {
        if (this.drawer === "inspect") {
          this.drawer = "none";
        } else {
          this.openInspectDrawer();
        }
        i++;
        continue;
      }

      if (code === 9) {
        if (this.drawer === "help") {
          this.helpCategoryIndex =
            (this.helpCategoryIndex + 1) % COMMAND_CATEGORIES.length;
          this.drawerIndex = 0;
        } else if (this.drawer === "slash") {
          this.applySelectedSlashCommand(false);
        }
        i++;
        continue;
      }

      if (code === 1) {
        if (this.isTypingMode()) this.inputCursor = this.currentLineStart();
        i++;
        continue;
      }

      if (code === 5) {
        if (this.isTypingMode()) this.inputCursor = this.currentLineEnd();
        i++;
        continue;
      }

      if (code === 21) {
        if (this.isTypingMode()) {
          const lineStart = this.currentLineStart();
          const cutFrom =
            this.inputCursor === lineStart && lineStart > 0 ? lineStart - 1 : lineStart;
          this.inputText =
            this.inputText.slice(0, cutFrom) + this.inputText.slice(this.inputCursor);
          this.inputCursor = cutFrom;
          this.syncSlashDrawer();
        }
        i++;
        continue;
      }

      if (code === 23) {
        if (this.isTypingMode() && this.inputCursor > 0) {
          const target = moveWordLeft(this.inputText, this.inputCursor);
          this.inputText =
            this.inputText.slice(0, target) + this.inputText.slice(this.inputCursor);
          this.inputCursor = target;
          this.syncSlashDrawer();
        }
        i++;
        continue;
      }

      if (code === 11) {
        if (this.drawer === "workers" || this.drawer === "inspect") {
          this.killSelectedWorker();
        } else if (this.isTypingMode()) {
          const lineEnd = this.currentLineEnd();
          const cutTo =
            this.inputCursor === lineEnd && lineEnd < this.inputText.length
              ? lineEnd + 1
              : lineEnd;
          this.inputText =
            this.inputText.slice(0, this.inputCursor) + this.inputText.slice(cutTo);
          this.syncSlashDrawer();
        }
        i++;
        continue;
      }

      if (code === 10) {
        // Ctrl+J inserts a newline in the multiline composer
        if (this.isTypingMode()) {
          this.insertNewline();
        }
        i++;
        continue;
      }

      if (code === 13) {
        this.handleEnter();
        i++;
        continue;
      }

      if (code === 127 || code === 8) {
        if (this.drawer === "inspect") {
          this.openWorkersDrawer();
        } else if (this.drawer === "skills") {
          if (this.skillsFilter.length > 0) {
            this.skillsFilter = this.skillsFilter.slice(0, -1);
            this.drawerIndex = 0;
          }
        } else if (this.isTypingMode() && this.inputCursor > 0) {
          const prev = prevGraphemeStart(this.inputText, this.inputCursor);
          this.inputText =
            this.inputText.slice(0, prev) +
            this.inputText.slice(this.inputCursor);
          this.inputCursor = prev;
          this.syncSlashDrawer();
        }
        i++;
        continue;
      }

      if (code >= 32) {
        const cp = data.codePointAt(i)!;
        const unit = String.fromCodePoint(cp);
        if (this.drawer === "workers") {
          if (unit === "j") this.handleDown();
          else if (unit === "k") this.killSelectedWorker();
          else if (unit === "p") this.popSelectedWorkerToRexPane();
          else if (unit === "q") this.drawer = "none";
        } else if (this.drawer === "inspect") {
          if (unit === "j") this.inspectScrollOffset = Math.max(0, this.inspectScrollOffset - 1);
          else if (unit === "k") this.killSelectedWorker();
          else if (unit === "p") this.popSelectedWorkerToRexPane();
          else if (unit === "G") this.inspectScrollOffset = 0;
          else if (unit === "q") this.drawer = "none";
        } else if (this.drawer === "providers") {
          if (unit === "r") this.refreshProviderAuth();
          else if (unit === "q") this.drawer = "none";
        } else if (this.drawer === "repos") {
          if (unit === "j") this.handleDown();
          else if (unit === "k") this.handleUp();
          else if (unit === "q") this.drawer = "none";
        } else if (this.drawer === "skills") {
          if (unit === " ") {
            this.toggleSelectedSkill();
          } else {
            this.skillsFilter += unit;
            this.drawerIndex = 0;
          }
        } else if (this.drawer === "sessions") {
          if (unit === "j") this.handleDown();
          else if (unit === "k") this.handleUp();
          else if (unit === "q") this.drawer = "none";
        } else if (this.drawer === "config") {
          if (unit === "j") this.handleDown();
          else if (unit === "k") this.handleUp();
          else if (unit === "h") this.adjustConfigItem(-1);
          else if (unit === "l" || unit === " ") this.adjustConfigItem(1);
          else if (unit === "q") this.drawer = "none";
        } else if (this.drawer === "help") {
          if (unit === "q") this.drawer = "none";
        } else {
          if (
            unit === " " &&
            this.drawer === "none" &&
            this.inputText.length === 0 &&
            this.lastHiddenBelow > 0
          ) {
            this.advanceStreamPage();
          } else {
            if (this.drawer === "welcome") this.drawer = "none";
            this.inputText =
              this.inputText.slice(0, this.inputCursor) +
              unit +
              this.inputText.slice(this.inputCursor);
            this.inputCursor += unit.length;
            this.syncSlashDrawer();
          }
        }
        i += unit.length;
        continue;
      }

      i++;
    }

    this.scheduleRender(true);
  }

  private handleOnboardingInput(data: string): void {
    const ob = this.onboarding;
    if (!ob) return;
    ob.notice = undefined;

    const editField = (
      keyText: "workspaceInput" | "apiKeyInput" | "githubUsernameInput",
      keyCursor: "workspaceCursor" | "apiKeyCursor" | "githubUsernameCursor",
      op:
        | "left"
        | "right"
        | "wordLeft"
        | "wordRight"
        | "wordBackspace"
        | "home"
        | "end"
        | "backspace"
        | "delete"
        | "clear"
        | "insert",
      ch = "",
    ) => {
      const val = ob[keyText];
      const cur = ob[keyCursor];
      if (op === "left") ob[keyCursor] = prevGraphemeStart(val, cur);
      else if (op === "right") ob[keyCursor] = nextGraphemeEnd(val, cur);
      else if (op === "wordLeft") ob[keyCursor] = moveWordLeft(val, cur);
      else if (op === "wordRight") ob[keyCursor] = moveWordRight(val, cur);
      else if (op === "wordBackspace" && cur > 0) {
        const target = moveWordLeft(val, cur);
        ob[keyText] = val.slice(0, target) + val.slice(cur);
        ob[keyCursor] = target;
      } else if (op === "home") ob[keyCursor] = 0;
      else if (op === "end") ob[keyCursor] = val.length;
      else if (op === "clear") {
        ob[keyText] = "";
        ob[keyCursor] = 0;
      } else if (op === "backspace" && cur > 0) {
        const prev = prevGraphemeStart(val, cur);
        ob[keyText] = val.slice(0, prev) + val.slice(cur);
        ob[keyCursor] = prev;
      } else if (op === "delete" && cur < val.length) {
        const end = nextGraphemeEnd(val, cur);
        ob[keyText] = val.slice(0, cur) + val.slice(end);
      } else if (op === "insert") {
        ob[keyText] = val.slice(0, cur) + ch + val.slice(cur);
        ob[keyCursor] = cur + ch.length;
      }
    };

    const activeTextField = ():
      | ["workspaceInput" | "apiKeyInput" | "githubUsernameInput", "workspaceCursor" | "apiKeyCursor" | "githubUsernameCursor"]
      | null => {
      const step = currentOnboardingStep(ob);
      if (step === "workspace") return ["workspaceInput", "workspaceCursor"];
      if (step === "orchestrator" && ob.editingApiKey) return ["apiKeyInput", "apiKeyCursor"];
      if (step === "github") return ["githubUsernameInput", "githubUsernameCursor"];
      return null;
    };

    const advanceStep = () => {
      if (ob.stepIndex < ONBOARDING_STEPS.length - 1) {
        ob.stepIndex++;
        ob.editingApiKey = false;
      } else {
        this.completeOnboarding();
      }
    };

    const prevStep = () => {
      if (ob.stepIndex > 0) {
        ob.stepIndex--;
        ob.editingApiKey = false;
      }
    };

    let i = 0;
    while (i < data.length) {
      const step = currentOnboardingStep(ob);
      const ch = data[i];

      if (ch === "\x1b") {
        const next = data[i + 1];
        if (next === "b" || next === "B") {
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "wordLeft");
          i += 2;
          continue;
        }
        if (next === "f" || next === "F") {
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "wordRight");
          i += 2;
          continue;
        }
        if (next === "\x7f" || next === "\x08") {
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "wordBackspace");
          i += 2;
          continue;
        }
        if (next === undefined || (next !== "[" && next !== "O")) {
          // Escape
          if (step === "orchestrator" && ob.editingApiKey) {
            ob.editingApiKey = false;
          } else {
            this.drawer = "none";
            this.onboarding = null;
            this.scheduleRender(true);
            return;
          }
          i++;
          continue;
        }

        const rest = data.slice(i);
        const modLeft = rest.match(/^\x1b\[1;(?:3|5)D/);
        if (modLeft) {
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "wordLeft");
          i += modLeft[0].length;
          continue;
        }
        const modRight = rest.match(/^\x1b\[1;(?:3|5)C/);
        if (modRight) {
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "wordRight");
          i += modRight[0].length;
          continue;
        }
        if (rest.startsWith("\x1b[1;9D")) {
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "home");
          i += 6;
          continue;
        }
        if (rest.startsWith("\x1b[1;9C")) {
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "end");
          i += 6;
          continue;
        }
        if (rest.startsWith("\x1b[Z")) {
          // Shift+Tab
          prevStep();
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[A")) {
          // Up
          if (step === "orchestrator" && !ob.editingApiKey) {
            ob.orchestratorField = Math.max(0, ob.orchestratorField - 1) as 0 | 1 | 2;
          } else if (step === "providers") {
            ob.providerIndex = Math.max(0, ob.providerIndex - 1);
          }
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[B")) {
          // Down
          if (step === "orchestrator" && !ob.editingApiKey) {
            ob.orchestratorField = Math.min(2, ob.orchestratorField + 1) as 0 | 1 | 2;
          } else if (step === "providers") {
            const activeIds = getActiveProviderIds(this.config);
            ob.providerIndex = Math.min(activeIds.length - 1, ob.providerIndex + 1);
          }
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[C")) {
          // Right
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "right");
          else if (step === "orchestrator") this.cycleOnboardingOrchestratorField(ob, 1);
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[D")) {
          // Left
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "left");
          else if (step === "orchestrator") this.cycleOnboardingOrchestratorField(ob, -1);
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[3~")) {
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "delete");
          i += 4;
          continue;
        }
        if (rest.startsWith("\x1b[H") || rest.startsWith("\x1bOH")) {
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "home");
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[F") || rest.startsWith("\x1bOF")) {
          const tf = activeTextField();
          if (tf) editField(tf[0], tf[1], "end");
          i += 3;
          continue;
        }

        const csi = rest.match(/^\x1b\[[0-9;?<>]*[A-Za-z~]/);
        if (csi) {
          i += csi[0].length;
          continue;
        }
        i++;
        continue;
      }

      const code = ch.charCodeAt(0);

      if (code === 3) {
        // Ctrl+C cancels onboarding (second Ctrl+C exits tio)
        this.drawer = "none";
        this.onboarding = null;
        this.scheduleRender(true);
        return;
      }

      if (code === 9) {
        // Tab -> next step
        if (!ob.editingApiKey) {
          advanceStep();
        }
        i++;
        continue;
      }

      if (code === 12) {
        // Ctrl+L -> interactive login on GitHub step (or providers step)
        if (step === "github") {
          void this.runGitHubInteractiveLogin();
          return;
        }
        if (step === "providers") {
          void this.runSelectedProviderLogin();
          return;
        }
        i++;
        continue;
      }

      if (code === 1) {
        const tf = activeTextField();
        if (tf) editField(tf[0], tf[1], "home");
        i++;
        continue;
      }

      if (code === 5) {
        const tf = activeTextField();
        if (tf) editField(tf[0], tf[1], "end");
        i++;
        continue;
      }

      if (code === 21) {
        const tf = activeTextField();
        if (tf) editField(tf[0], tf[1], "clear");
        i++;
        continue;
      }

      if (code === 127 || code === 8) {
        const tf = activeTextField();
        if (tf) editField(tf[0], tf[1], "backspace");
        else if (step === "review") prevStep();
        i++;
        continue;
      }

      if (code === 13 || code === 10) {
        if (step === "workspace") {
          const info = inspectWorkspacePath(ob.workspaceInput);
          if (info.exists && !info.isDir) {
            ob.notice = "Please enter a directory path (not an existing file).";
            ob.noticeTone = "warn";
          } else {
            advanceStep();
          }
        } else if (step === "orchestrator") {
          if (ob.editingApiKey) {
            ob.editingApiKey = false;
          } else if (ob.orchestratorField === 0) {
            ob.editingApiKey = true;
          } else {
            advanceStep();
          }
        } else {
          advanceStep();
        }
        i++;
        continue;
      }

      if (code >= 32) {
        const tf = activeTextField();
        if (tf) {
          editField(tf[0], tf[1], "insert", ch);
        } else if (step === "orchestrator") {
          if (ch === " ") {
            if (ob.orchestratorField === 0) ob.editingApiKey = true;
            else this.cycleOnboardingOrchestratorField(ob, 1);
          }
        } else if (step === "providers") {
          const activeIds = getActiveProviderIds(this.config);
          if (ch === " ") {
            const id = activeIds[ob.providerIndex];
            if (id) ob.providerEnabled[id] = !ob.providerEnabled[id];
          } else if (ch === "l" || ch === "L") {
            void this.runSelectedProviderLogin();
            return;
          } else if (ch === "r" || ch === "R") {
            this.refreshProviderAuth();
            ob.notice = "Refreshing subscription login status...";
            ob.noticeTone = "info";
          } else if (ch === "j") {
            ob.providerIndex = Math.min(activeIds.length - 1, ob.providerIndex + 1);
          } else if (ch === "k") {
            ob.providerIndex = Math.max(0, ob.providerIndex - 1);
          }
        }
      }

      i++;
    }

    this.scheduleRender(true);
  }

  private cycleOnboardingOrchestratorField(ob: OnboardingState, delta: number): void {
    if (ob.orchestratorField === 1) {
      const idx = ORCHESTRATOR_MODEL_PRESETS.indexOf(
        ob.model as (typeof ORCHESTRATOR_MODEL_PRESETS)[number],
      );
      const next =
        (Math.max(0, idx) + delta + ORCHESTRATOR_MODEL_PRESETS.length) %
        ORCHESTRATOR_MODEL_PRESETS.length;
      ob.model = ORCHESTRATOR_MODEL_PRESETS[next];
    } else if (ob.orchestratorField === 2) {
      const idx = PERMISSION_MODES.indexOf(ob.permissionMode);
      const next =
        (Math.max(0, idx) + delta + PERMISSION_MODES.length) %
        PERMISSION_MODES.length;
      ob.permissionMode = PERMISSION_MODES[next];
    }
  }

  private async runGitHubInteractiveLogin(): Promise<void> {
    const ob = this.onboarding;
    if (!ob) return;
    if (!ob.githubAuth.ghInstalled || !ob.githubAuth.ghPath) {
      ob.notice = "gh CLI not installed. Install with `brew install gh`, or enter your username directly.";
      ob.noticeTone = "warn";
      this.scheduleRender(true);
      return;
    }

    this.term.setProgramState("blocked", {
      kind: "auth",
      msg: "Waiting for GitHub login",
    });
    const res = await this.runInteractiveChild(
      ob.githubAuth.ghPath,
      ["auth", "login"],
      { cwd: this.config.cwd },
    );
    this.term.setProgramState(this.lastProgramBusy ? "working" : "idle");

    const updated = await detectGitHubAuth();
    this.githubAuth = updated;
    if (this.onboarding) {
      this.onboarding.githubAuth = updated;
      if (updated.username) {
        this.onboarding.githubUsernameInput = updated.username;
        this.onboarding.githubUsernameCursor = updated.username.length;
        this.onboarding.notice = `Signed in to GitHub as @${updated.username}.`;
        this.onboarding.noticeTone = "ok";
      } else if (res.exitCode !== 0) {
        this.onboarding.notice = "gh auth login exited without signing in.";
        this.onboarding.noticeTone = "warn";
      }
    }
    this.scheduleRender(true);
  }

  private async runSelectedProviderLogin(): Promise<void> {
    const ob = this.onboarding;
    if (!ob) return;
    const activeIds = getActiveProviderIds(this.config);
    const id = activeIds[ob.providerIndex];
    const provider = this.providers.find((p) => p.id === id);
    if (!provider) return;

    if (!provider.available || !provider.resolvedPath) {
      ob.notice = `${provider.label} CLI ("${provider.binary}") is not installed — ${provider.installHint}`;
      ob.noticeTone = "warn";
      this.scheduleRender(true);
      return;
    }

    const adapter = PROVIDERS[id];
    const env = buildWorkerEnv(adapter, this.config.providers[id]);
    this.term.setProgramState("blocked", {
      kind: "auth",
      msg: `Waiting for ${provider.label} login`,
    });
    const res = await this.runInteractiveChild(
      provider.resolvedPath,
      adapter.loginArgs,
      { cwd: this.config.cwd, env },
    );
    this.term.setProgramState(this.lastProgramBusy ? "working" : "idle");

    const refreshed = await detectProvidersWithAuth(this.config);
    this.providers = refreshed;
    this.agent.setProviders(refreshed);

    const updatedProvider = refreshed.find((p) => p.id === id);
    if (this.onboarding) {
      if (updatedProvider?.authStatus === "authenticated") {
        this.onboarding.providerEnabled[id] = true;
        this.onboarding.notice = `Signed in to ${updatedProvider.label}${updatedProvider.authDetail ? ` (${updatedProvider.authDetail})` : ""}.`;
        this.onboarding.noticeTone = "ok";
      } else if (res.error) {
        this.onboarding.notice = `Login failed: ${res.error}`;
        this.onboarding.noticeTone = "warn";
      } else {
        this.onboarding.notice = `${provider.label} login finished (status: ${updatedProvider?.authStatus ?? "unknown"}).`;
        this.onboarding.noticeTone = "info";
      }
    }
    this.scheduleRender(true);
  }

  private completeOnboarding(): void {
    const ob = this.onboarding;
    if (!ob) return;

    const wsInfo = inspectWorkspacePath(ob.workspaceInput);
    if (!wsInfo.exists) {
      try {
        fs.mkdirSync(wsInfo.resolved, { recursive: true });
      } catch (err) {
        ob.notice = `Failed to create workspace: ${err instanceof Error ? err.message : String(err)}`;
        ob.noticeTone = "warn";
        this.scheduleRender(true);
        return;
      }
    }

    const cleanGhUser = ob.githubUsernameInput.trim().replace(/^@/, "");
    const newApiKey = ob.apiKeyInput.trim();

    // Save reposRoot; keep the session CWD-scoped unless launched directly from $HOME
    this.config.reposRoot = wsInfo.resolved;
    if (path.resolve(this.config.cwd) === path.resolve(os.homedir())) {
      this.config.cwd = wsInfo.resolved;
      this.term.setTitle(`tio v${VERSION} | ${path.basename(this.config.cwd) || this.config.cwd}`);
      this.emitResumeRecord();
    }
    this.config.onboardingCompleted = true;
    this.config.github.username = cleanGhUser || undefined;
    this.config.orchestrator.model = ob.model;
    this.config.workers.defaultPermissionMode = ob.permissionMode;

    if (newApiKey) {
      this.config.orchestrator.apiKey = newApiKey;
      this.config.orchestrator.apiKeySource = "config";
    }

    for (const id of PROVIDER_IDS) {
      this.config.providers[id].enabled = ob.providerEnabled[id];
    }

    // Persist to ~/.config/tio/config.json
    const savedPath = saveUserConfig({
      onboardingCompleted: true,
      reposRoot: wsInfo.resolved,
      github: { username: cleanGhUser || undefined },
      orchestrator: {
        ...(newApiKey ? { apiKey: newApiKey } : {}),
        model: ob.model,
      },
      workers: {
        defaultPermissionMode: ob.permissionMode,
      },
      providers: {
        claude: { enabled: ob.providerEnabled.claude },
        codex: { enabled: ob.providerEnabled.codex },
        grok: { enabled: ob.providerEnabled.grok },
        google: { enabled: ob.providerEnabled.google },
      },
    });

    // Update live provider snapshots with new enabled flags
    this.providers = this.providers.map((p) => ({
      ...p,
      enabled: ob.providerEnabled[p.id],
    }));
    this.agent.setProviders(this.providers);

    this.drawer = "none";
    this.onboarding = null;

    const enabledList = getActiveProviderIds(this.config)
      .filter((id) => ob.providerEnabled[id])
      .map((id) => (id === "google" ? "agy" : id))
      .join(", ");

    this.agent.addSystemMessage(
      `Saved setup to ${savedPath} · repos root: ${wsInfo.resolved} · session: ${this.config.cwd}${cleanGhUser ? ` · github: @${cleanGhUser}` : ""} · providers: ${enabledList || "none"}`,
    );
    this.scheduleRender(true);
  }

  private isTypingMode(): boolean {
    return (
      this.drawer === "none" ||
      this.drawer === "slash" ||
      this.drawer === "welcome"
    );
  }

  private hasActivePanelContent(): boolean {
    const entries = this.agent.getChatEntries();
    const streamingEntry = [...entries]
      .reverse()
      .find((e) => e.role === "assistant" && e.streaming);
    const activeTools = [
      ...this.agent.getActiveToolLabels(),
      ...this.demo.activeTools,
    ];
    return hasLiveActivity({
      orchestratorBusy: this.agent.busy || this.demo.busy,
      streamingText: streamingEntry?.text || this.demo.streamingText,
      activeTools,
      workers: this.workers.list(),
    });
  }

  private armEscCancel(): void {
    this.lastEscAt = Date.now();
    if (this.escClearTimer) clearTimeout(this.escClearTimer);
    if (this.footerAlertTimer) clearTimeout(this.footerAlertTimer);
    this.escClearTimer = setTimeout(() => {
      this.escClearTimer = null;
      this.scheduleRender();
    }, 1250);
    this.escClearTimer.unref();
  }

  private handleEscape(): void {
    if (this.drawer === "skills" && this.skillsFilter.length > 0) {
      this.skillsFilter = "";
      this.drawerIndex = 0;
      return;
    }
    if (this.drawer !== "none") {
      this.drawer = "none";
      return;
    }

    const busy = this.agent.busy || this.demo.running;
    const now = Date.now();

    if (!this.activityCollapsed && this.hasActivePanelContent()) {
      this.activityCollapsed = true;
      if (busy) {
        this.armEscCancel();
      }
      return;
    }

    if (busy) {
      if (now - this.lastEscAt < 1200) {
        this.agent.abort();
        this.demo.stop(true);
        this.lastEscAt = 0;
      } else {
        this.armEscCancel();
      }
    }
  }

  private currentLineStart(): number {
    const prevNl = this.inputText.lastIndexOf("\n", Math.max(0, this.inputCursor - 1));
    return prevNl === -1 ? 0 : prevNl + 1;
  }

  private currentLineEnd(): number {
    const nextNl = this.inputText.indexOf("\n", this.inputCursor);
    return nextNl === -1 ? this.inputText.length : nextNl;
  }

  private insertNewline(): void {
    if (this.drawer === "welcome") this.drawer = "none";
    this.inputText =
      this.inputText.slice(0, this.inputCursor) +
      "\n" +
      this.inputText.slice(this.inputCursor);
    this.inputCursor++;
    this.syncSlashDrawer();
  }

  private moveComposerVertical(delta: -1 | 1): boolean {
    const { cols } = this.term.size();
    const avail = Math.max(8, cols - 3);
    const comp = layoutComposer(this.inputText, this.inputCursor, avail);
    const targetRow = comp.cursorRow + delta;
    if (targetRow < 0 || targetRow >= comp.rows.length) {
      return false;
    }
    const dest = comp.rows[targetRow];
    this.inputCursor = Math.min(
      dest.end,
      dest.start + offsetForDisplayCol(dest.text, comp.cursorCol),
    );
    return true;
  }

  private handleUp(): void {
    if (
      this.drawer === "slash" ||
      this.drawer === "help" ||
      this.drawer === "repos" ||
      this.drawer === "skills" ||
      this.drawer === "sessions" ||
      this.drawer === "config"
    ) {
      this.drawerIndex = Math.max(0, this.drawerIndex - 1);
      return;
    }
    if (this.drawer === "workers") {
      const list = this.workers.list();
      if (list.length === 0 || this.drawerIndex <= 0) {
        this.drawer = "none";
        return;
      }
      this.drawerIndex = this.drawerIndex - 1;
      this.selectedWorkerId = list[this.drawerIndex]?.id ?? null;
      return;
    }
    if (this.drawer === "inspect") {
      this.inspectScrollOffset += 2;
      return;
    }

    if (this.moveComposerVertical(-1)) {
      return;
    }

    if (this.promptHistory.length === 0) return;
    if (this.historyIdx === -1) {
      this.draftBeforeHistory = this.inputText;
      this.historyIdx = this.promptHistory.length - 1;
    } else if (this.historyIdx > 0) {
      this.historyIdx--;
    }
    this.inputText = this.promptHistory[this.historyIdx] ?? "";
    this.inputCursor = this.inputText.length;
  }

  private handleDown(): void {
    if (this.drawer === "slash") {
      const query = this.inputText.slice(1).split(/\s+/)[0] ?? "";
      const count = filterSlashCommands(query, "All", this.config.features).length;
      if (count > 0) this.drawerIndex = Math.min(count - 1, this.drawerIndex + 1);
      return;
    }
    if (this.drawer === "help") {
      const cat = COMMAND_CATEGORIES[this.helpCategoryIndex % COMMAND_CATEGORIES.length];
      const count = filterSlashCommands("", cat, this.config.features).length;
      if (count > 0) this.drawerIndex = Math.min(count - 1, this.drawerIndex + 1);
      return;
    }
    if (this.drawer === "repos") {
      if (this.reposList.length > 0) {
        this.drawerIndex = Math.min(this.reposList.length - 1, this.drawerIndex + 1);
      }
      return;
    }
    if (this.drawer === "skills") {
      const count = filterSkills(this.skillsList, this.skillsFilter).length;
      if (count > 0) {
        this.drawerIndex = Math.min(count - 1, this.drawerIndex + 1);
      }
      return;
    }
    if (this.drawer === "sessions") {
      if (this.sessionsList.length > 0) {
        this.drawerIndex = Math.min(this.sessionsList.length - 1, this.drawerIndex + 1);
      }
      return;
    }
    if (this.drawer === "config") {
      this.drawerIndex = Math.min(CONFIG_DRAWER_COUNT - 1, this.drawerIndex + 1);
      return;
    }
    if (this.drawer === "workers") {
      const list = this.workers.list();
      if (list.length === 0) return;
      this.drawerIndex = Math.min(list.length - 1, this.drawerIndex + 1);
      this.selectedWorkerId = list[this.drawerIndex]?.id ?? null;
      return;
    }
    if (this.drawer === "inspect") {
      this.inspectScrollOffset = Math.max(0, this.inspectScrollOffset - 2);
      return;
    }

    if (this.moveComposerVertical(1)) {
      return;
    }

    if (this.historyIdx !== -1) {
      if (this.historyIdx < this.promptHistory.length - 1) {
        this.historyIdx++;
        this.inputText = this.promptHistory[this.historyIdx] ?? "";
      } else {
        this.historyIdx = -1;
        this.inputText = this.draftBeforeHistory;
      }
      this.inputCursor = this.inputText.length;
      return;
    }

    if (this.inputText.length === 0) {
      this.openWorkersDrawer(true);
    }
  }

  private handleEnter(): void {
    if (this.drawer === "welcome") {
      this.drawer = "none";
      return;
    }
    if (this.drawer === "slash") {
      this.applySelectedSlashCommand(true);
      return;
    }
    if (this.drawer === "help") {
      const cat = COMMAND_CATEGORIES[this.helpCategoryIndex % COMMAND_CATEGORIES.length];
      const matches = filterSlashCommands("", cat, this.config.features);
      const chosen = matches[this.drawerIndex];
      this.drawer = "none";
      if (chosen) {
        this.executePickedCommand(chosen);
      }
      return;
    }
    if (this.drawer === "workers") {
      const list = this.workers.list();
      const chosen = list[this.drawerIndex];
      if (chosen) {
        this.openInspectDrawer(chosen.id);
      } else {
        this.drawer = "none";
      }
      return;
    }
    if (this.drawer === "repos") {
      const chosen = this.reposList[this.drawerIndex];
      this.drawer = "none";
      if (chosen) {
        this.switchSessionCwd(chosen.fullPath);
      }
      return;
    }
    if (this.drawer === "skills") {
      this.toggleSelectedSkill();
      return;
    }
    if (this.drawer === "sessions") {
      const chosen = this.sessionsList[this.drawerIndex];
      this.drawer = "none";
      if (chosen) {
        this.resumeSessionById(chosen.id);
      }
      return;
    }
    if (this.drawer === "config") {
      this.adjustConfigItem(1);
      return;
    }
    if (this.drawer === "providers" || this.drawer === "inspect") {
      return;
    }

    const submitted = this.inputText;
    this.inputText = "";
    this.inputCursor = 0;
    this.historyIdx = -1;
    void this.handleSubmit(submitted);
  }

  private applySelectedSlashCommand(executeIfNoArgs: boolean): void {
    const query = this.inputText.slice(1).split(/\s+/)[0] ?? "";
    const matches = filterSlashCommands(query, "All", this.config.features);
    const chosen = matches[this.drawerIndex];
    if (!chosen) {
      const submitted = this.inputText;
      this.inputText = "";
      this.inputCursor = 0;
      this.drawer = "none";
      void this.handleSubmit(submitted);
      return;
    }

    this.drawer = "none";
    if (!executeIfNoArgs || chosen.takesArgs) {
      this.inputText = `/${chosen.name} `;
      this.inputCursor = this.inputText.length;
    } else {
      this.inputText = "";
      this.inputCursor = 0;
      this.handleSlashCommand(`/${chosen.name}`);
    }
  }

  private executePickedCommand(cmd: SlashCommandDef): void {
    if (cmd.takesArgs) {
      this.inputText = `/${cmd.name} `;
      this.inputCursor = this.inputText.length;
    } else {
      this.handleSlashCommand(`/${cmd.name}`);
    }
  }

  private killSelectedWorker(): void {
    const list = this.workers.list();
    const targetId =
      this.drawer === "workers"
        ? list[this.drawerIndex]?.id
        : this.selectedWorkerId;
    if (!targetId) return;
    const killed = this.workers.kill(targetId);
    if (killed) {
      this.agent.addSystemMessage(`Terminated run ${targetId}.`);
    }
  }

  private async handleSubmit(raw: string): Promise<void> {
    const trimmed = raw.trim();
    if (!trimmed) return;

    this.promptHistory.push(trimmed);
    if (this.promptHistory.length > 100) {
      this.promptHistory.shift();
    }

    if (trimmed.startsWith("/")) {
      this.handleSlashCommand(trimmed);
      return;
    }

    // Release scroll lock only if the viewport has no room left below the last message
    const { cols } = this.term.size();
    const total = this.getCommittedTranscriptLines(cols).length;
    if (
      this.streamPinnedTop === null ||
      this.streamPinnedTop + this.lastViewportHeight - total < 6
    ) {
      this.streamPinnedTop = null;
      this.streamPinnedItemIndex = null;
      this.followBottom = true;
    }
    this.activityCollapsed = false;
    await this.agent.sendUserMessage(trimmed);
  }

  private switchSessionCwd(targetDir: string): void {
    const resolved = path.resolve(expandHomePath(targetDir));
    try {
      if (!fs.statSync(resolved).isDirectory()) {
        this.agent.addErrorMessage(`"${resolved}" is not a directory.`);
        return;
      }
    } catch {
      this.agent.addErrorMessage(`Directory not found: ${resolved}`);
      return;
    }
    const reloaded = loadConfig({ cwd: resolved });
    this.config.cwd = resolved;
    this.config.orchestrator.maxTokens = reloaded.orchestrator.maxTokens;
    this.config.orchestrator.allowDirectEdits = reloaded.orchestrator.allowDirectEdits;
    this.config.orchestrator.allowWebTools = reloaded.orchestrator.allowWebTools;
    this.config.skills = reloaded.skills;
    this.config.workers.maxOutputLines = reloaded.workers.maxOutputLines;
    this.config.workers.maxConcurrent = reloaded.workers.maxConcurrent;
    this.config.providers = reloaded.providers;
    this.refreshWorkspaceSignals();
    const dirLabel = path.basename(resolved) || resolved;
    this.term.setTitle(`tio v${VERSION} | ${dirLabel}`);
    this.emitResumeRecord();
    if (this.cachedRexConnected) {
      renameRexSession(`tio-${dirLabel}`);
    }
    this.agent.addSystemMessage(`Switched session directory to ${resolved}`);
  }

  private persistCurrentSession(): void {
    try {
      const exported = this.agent.exportState();
      const userTurns = exported.chatEntries.filter((e) => e.role === "user").length;
      if (userTurns === 0) return;
      saveSession({
        version: 1,
        id: this.sessionId,
        cwd: this.config.cwd,
        repoName: path.basename(this.config.cwd) || this.config.cwd,
        branch: readGitBranchFast(this.config.cwd) ?? undefined,
        model: this.agent.model,
        createdAt: this.sessionCreatedAt,
        updatedAt: Date.now(),
        turnCount: userTurns,
        preview: deriveSessionPreview(exported.chatEntries),
        usage: exported.usage,
        history: exported.history,
        chatEntries: exported.chatEntries,
      });
    } catch {
      // ignore persistence errors in read-only environments
    }
  }

  private resumeSessionById(idOrLast: string): boolean {
    let targetId = idOrLast.trim();
    if (targetId === "last" || !targetId) {
      const recent = listSessions(this.config.cwd);
      if (recent.length === 0) {
        this.agent.addErrorMessage("No saved sessions found to resume.");
        return false;
      }
      targetId = recent[0].id;
    }

    const record = loadSession(targetId);
    if (!record) {
      this.agent.addErrorMessage(`Saved session "${targetId}" not found.`);
      return false;
    }

    this.demo.stop(false);
    this.stopBootBannerTimer();
    this.stopIdleScreensaver();
    this.bootBannerLive = false;
    this.committedChatIds.clear();
    this.transcriptItems = [];
    this.transcriptVersion++;
    this.transcriptCache = null;
    this.activeStreamId = null;
    this.scrollTop = 0;
    this.followBottom = true;
    this.streamPinnedTop = null;
    this.streamPinnedItemIndex = null;
    this.lastPromptItemIndex = null;
    this.lastHiddenBelow = 0;
    this.deferredWorkerCompletions = [];
    this.lastCommittedBlock = "none";

    if (
      record.cwd &&
      canonicalPath(record.cwd) !== canonicalPath(this.config.cwd) &&
      fs.existsSync(record.cwd)
    ) {
      const reloaded = loadConfig({ cwd: record.cwd });
      this.config.cwd = record.cwd;
      this.config.orchestrator.maxTokens = reloaded.orchestrator.maxTokens;
      this.config.orchestrator.allowDirectEdits = reloaded.orchestrator.allowDirectEdits;
      this.config.orchestrator.allowWebTools = reloaded.orchestrator.allowWebTools;
      this.config.skills = reloaded.skills;
      this.config.workers.maxOutputLines = reloaded.workers.maxOutputLines;
      this.config.workers.maxConcurrent = reloaded.workers.maxConcurrent;
      this.config.providers = reloaded.providers;
      this.refreshWorkspaceSignals();
      const dirLabel = path.basename(record.cwd) || record.cwd;
      this.term.setTitle(`tio v${VERSION} | ${dirLabel}`);
      this.emitResumeRecord();
    }

    this.sessionId = record.id;
    this.sessionCreatedAt = record.createdAt;
    this.term.clearViewport();
    this.transcriptItems.push({ kind: "banner", design: BANNER_CONFIG });
    this.transcriptVersion++;
    this.lastCommittedBlock = "spaced";

    this.agent.restoreState({
      history: record.history,
      chatEntries: record.chatEntries,
      usage: record.usage,
    });
    this.agent.addSystemMessage(
      `Resumed session ${record.id} (${record.turnCount} turn${record.turnCount === 1 ? "" : "s"} · ${record.repoName}${record.branch ? ` @ ${record.branch}` : ""}).`,
    );
    this.drawer = "none";
    this.scheduleRender(true);
    return true;
  }

  private openSkillsDrawer(initialFilter = ""): void {
    this.skillsList = discoverSkills(this.config.cwd, this.config.skills);
    this.skillsFilter = initialFilter;
    this.drawerIndex = 0;
    this.drawer = "skills";
    this.scheduleRender(true);
  }

  private toggleSelectedSkill(): void {
    const filtered = filterSkills(this.skillsList, this.skillsFilter);
    const chosen = filtered[this.drawerIndex];
    if (!chosen) return;
    const nextSkills = toggleSkillInConfig(chosen, this.config.skills);
    this.config.skills = nextSkills;
    chosen.active = !chosen.active;
    try {
      saveUserConfig({ skills: nextSkills });
    } catch {
      // ignore persistence errors
    }
    this.scheduleRender(true);
  }

  private async ensureBenchBridge(): Promise<string> {
    if (!this.benchBridge) {
      this.benchBridge = new BenchBridgeServer((ev) => this.handleBenchEvent(ev));
    }
    return this.benchBridge.start();
  }

  private handleBenchEvent(ev: BenchEvent): void {
    if (this.exiting) return;
    this.resetIdleTimer();
    if (this.idleScreensaverActive) {
      this.stopIdleScreensaver();
    }

    if (ev.type === "submit_review") {
      const trimmed = ev.text.trim();
      if (!trimmed) return;
      const sourceLabel =
        ev.source === "diff"
          ? "tio diff"
          : ev.source === "image"
            ? "tio image"
            : "tio doc";

      if (ev.autoSubmit === false) {
        this.drawer = "none";
        this.inputText = trimmed;
        this.inputCursor = trimmed.length;
        this.showFooterAlert(
          `Staged ${ev.noteCount} note${ev.noteCount === 1 ? "" : "s"} from ${sourceLabel} (Enter to send)`,
          "info",
          4500,
        );
        this.scheduleRender(true);
        return;
      }

      if (this.agent.busy) {
        this.inputText = trimmed;
        this.inputCursor = trimmed.length;
        this.showFooterAlert(
          `Agent busy — staged ${ev.noteCount} note${ev.noteCount === 1 ? "" : "s"} in composer`,
          "warn",
          4500,
        );
        this.scheduleRender(true);
        return;
      }

      this.drawer = "none";
      this.activityCollapsed = false;
      this.streamPinnedTop = null;
      this.streamPinnedItemIndex = null;
      this.followBottom = true;
      void this.agent.sendUserMessage(trimmed);
      this.scheduleRender(true);
      return;
    }

    if (ev.type === "action") {
      const dispatchPromptOrStage = (prompt: string, busyLabel: string) => {
        if (this.agent.busy) {
          this.inputText = prompt;
          this.inputCursor = prompt.length;
          this.showFooterAlert(busyLabel, "warn", 4500);
        } else {
          this.drawer = "none";
          this.activityCollapsed = false;
          this.streamPinnedTop = null;
          this.streamPinnedItemIndex = null;
          this.followBottom = true;
          void this.agent.sendUserMessage(prompt);
        }
        this.scheduleRender(true);
      };

      const runId =
        typeof ev.payload?.runId === "string" ? ev.payload.runId : "";
      if (ev.action === "clean_run" && runId) {
        void this.workers.cleanRun(runId).then((res) => {
          if (res.ok) {
            this.agent.addSystemMessage(`Cleaned up worktree for ${runId}.`);
          } else {
            this.agent.addErrorMessage(res.output || `Could not clean ${runId}.`);
          }
          this.scheduleRender(true);
        });
        return;
      }
      if (ev.action === "accept_run" && runId) {
        const branch =
          typeof ev.payload?.branch === "string" ? ev.payload.branch : "";
        const wt =
          typeof ev.payload?.worktreePath === "string" ? ev.payload.worktreePath : "";
        const prompt = `Integrate the changes from run ${runId}${branch ? ` (branch \`${branch}\`)` : ""}${wt ? ` in worktree \`${wt}\`` : ""} cleanly into the main workspace, verify tests pass, and let me know when it's ready to clean up.`;
        dispatchPromptOrStage(prompt, `Agent busy — staged accept ${runId} prompt in composer`);
        return;
      }
      if (ev.action === "apply_knobs") {
        const fp = typeof ev.payload?.filePath === "string" ? ev.payload.filePath : undefined;
        const inspected = inspectKnobsDiff(this.config.cwd, fp);
        if (!inspected.ok) {
          this.agent.addErrorMessage(inspected.error);
          this.scheduleRender(true);
          return;
        }
        dispatchPromptOrStage(
          buildKnobsApplyPrompt(inspected.info),
          "Agent busy — staged knobs apply prompt in composer",
        );
        return;
      }
      if (ev.action === "fix_eval") {
        const prompt = typeof ev.payload?.prompt === "string" ? ev.payload.prompt.trim() : "";
        if (prompt) {
          dispatchPromptOrStage(prompt, "Agent busy — staged eval fix prompt in composer");
        }
        return;
      }
      if (ev.action === "inspect_shot") {
        const paths = Array.isArray(ev.payload?.paths)
          ? ev.payload.paths.filter((p): p is string => typeof p === "string")
          : [];
        if (paths.length > 0) {
          const prompt = `Inspect the visual eval screenshots using \`image_view\`: ${paths.slice(0, 4).join(", ")}. Highlight any visual craft issues worth fixing.`;
          dispatchPromptOrStage(prompt, "Agent busy — staged screenshot inspection in composer");
        }
        return;
      }
      if (ev.action === "rerun_eval") {
        const target =
          typeof ev.payload?.targetLabel === "string" ? ev.payload.targetLabel : "";
        const prompt = `Re-run \`studio_eval\`${target ? ` on ${target}` : ""} and update the eval bench surface with the new results via \`bench_open\`.`;
        dispatchPromptOrStage(prompt, "Agent busy — staged eval re-run in composer");
      }
    }
  }

  /**
   * Opens or swaps a surface inside the single persistent right-hand Bench Pane.
   * When the Bench Pane is already alive, updates it in-place over the bridge
   * without spawning duplicate Rex splits.
   */
  private async openInBenchPane(
    spec?: BenchSurfaceSpec,
    toast?: string,
  ): Promise<{ ok: boolean; detail: string }> {
    let bridgeDir: string;
    try {
      bridgeDir = await this.ensureBenchBridge();
    } catch (err) {
      return {
        ok: false,
        detail: `Could not start tio bench bridge: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (spec) {
      const pushed = this.benchBridge!.pushCommand({
        type: "open_surface",
        spec,
        toast,
      });
      if (!pushed.ok) {
        return { ok: false, detail: pushed.error };
      }
    }

    const label = spec ? `${spec.kind}${spec.title ? `: ${spec.title}` : ""}` : "bench";
    if (this.benchBridge!.isBenchAlive() || Date.now() < this.benchLaunchPendingUntil) {
      return {
        ok: true,
        detail: `Updated live tio bench pane (${label}) in place.`,
      };
    }

    const thisFile = fileURLToPath(import.meta.url);
    const scriptExt = path.extname(thisFile) === ".js" ? ".js" : ".ts";
    const scriptPath = path.resolve(
      path.dirname(thisFile),
      `../../bin/bench${scriptExt}`,
    );
    const cmdArgs = [scriptPath, "--cwd", this.config.cwd, "--bridge", bridgeDir];

    const rex = detectRex();
    if (rex.available && rex.blockId) {
      this.benchLaunchPendingUntil = Date.now() + 2500;
      const res = openRexSplit({
        direction: "right",
        command: [process.execPath, ...cmdArgs],
        cwd: this.config.cwd,
      });
      if (!res.ok) {
        this.benchLaunchPendingUntil = 0;
        return { ok: false, detail: `Could not open tio bench split: ${res.error}` };
      }
      return {
        ok: true,
        detail: `Opened tio bench (${label}) in a managed Rex split — future surfaces will reuse this pane.`,
      };
    }

    await this.runInteractiveChild(process.execPath, cmdArgs, {
      cwd: this.config.cwd,
    });
    this.scheduleRender(true);
    return { ok: true, detail: `Closed interactive tio bench (${label}).` };
  }

  private async openDiffBench(rawArg?: string): Promise<void> {
    const arg = rawArg?.trim() || "";
    let targetCwd = this.config.cwd;
    let refArg: string | undefined;
    let runId: string | undefined;
    let runBranch: string | undefined;

    if (arg) {
      const run = this.workers.get(arg);
      if (run) {
        runId = run.id;
        runBranch = run.branch;
        targetCwd = run.worktreePath || run.cwd;
      } else {
        refArg = arg;
      }
    }

    const res = await this.openInBenchPane(
      {
        kind: "diff",
        title: runId ?? refArg ?? path.basename(targetCwd),
        cwd: targetCwd,
        ref: refArg,
        runId,
        runBranch,
      },
      `Opened diff: ${runId ?? refArg ?? "working tree"}`,
    );
    if (!res.ok) this.agent.addErrorMessage(res.detail);
    else this.agent.addSystemMessage(res.detail);
  }

  private async openDocReviewer(rawTarget?: string): Promise<void> {
    let fileArg = rawTarget?.trim() || "";
    let lineArg: number | undefined;
    const lineMatch = fileArg.match(/^(.+?)(?:#L|:)(\d+)(?:-\d+)?$/);
    if (lineMatch) {
      fileArg = lineMatch[1];
      lineArg = Number(lineMatch[2]);
    }

    const res = await this.openInBenchPane(
      fileArg
        ? {
            kind: "doc",
            title: path.basename(fileArg),
            filePath: fileArg,
            cwd: this.config.cwd,
            line: lineArg,
          }
        : {
            kind: "doc",
            title: path.basename(this.config.cwd),
            filePath: this.config.cwd,
            cwd: this.config.cwd,
          },
      fileArg ? `Opened ${fileArg}` : "Browse workspace docs",
    );
    if (!res.ok) this.agent.addErrorMessage(res.detail);
    else this.agent.addSystemMessage(res.detail);
  }

  private async openCompareBench(rawArgs?: string): Promise<void> {
    const tokens = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
    const picked =
      tokens.length > 0
        ? tokens
            .map((id) => this.workers.get(id))
            .filter((w): w is NonNullable<typeof w> => Boolean(w))
        : this.workers.list().slice(-2);
    if (picked.length === 0) {
      this.agent.addErrorMessage(
        "No runs found to compare yet. Launch parallel runs first (e.g. /spawn or ask tio for two studies).",
      );
      return;
    }
    const snapshots = picked.map((w) => buildCompareRunSnapshot(w));
    const title =
      snapshots.length >= 2
        ? `${snapshots[0].id} vs ${snapshots[1].id}`
        : snapshots[0].id;
    const res = await this.openInBenchPane(
      { kind: "compare", title, runs: snapshots },
      `Comparing ${title}`,
    );
    if (!res.ok) this.agent.addErrorMessage(res.detail);
    else this.agent.addSystemMessage(res.detail);
  }

  private async openEvalBench(): Promise<void> {
    if (!this.lastEvalReport) {
      this.agent.addErrorMessage(
        "No studio_eval report cached in this session yet. Ask tio to run a visual eval first.",
      );
      return;
    }
    const res = await this.openInBenchPane(
      {
        kind: "eval",
        title: this.lastEvalReport.targetLabel,
        report: this.lastEvalReport,
      },
      `Opened eval (${this.lastEvalReport.findings.length} findings)`,
    );
    if (!res.ok) this.agent.addErrorMessage(res.detail);
    else this.agent.addSystemMessage(res.detail);
  }

  private async launchDevServer(explicitCommand?: string): Promise<void> {
    const detected = detectDevCommand(this.config.cwd, explicitCommand);
    if (!detected) {
      this.agent.addErrorMessage(
        "Could not detect a dev script (package.json scripts.dev/start or serve.mjs). Pass one explicitly: /dev <command>",
      );
      return;
    }

    const rex = detectRex();
    const occupiedPorts = new Set<number>();
    const portOwnerByPort = new Map<number, string>();

    if (rex.available) {
      const portsRes = await listRexSessionPortsAsync();
      if (portsRes.ok) {
        for (const p of portsRes.ports) {
          occupiedPorts.add(p.port);
          const owner = [p.blockLabel, p.processName].filter(Boolean).join(" · ") || `pane ${p.blockId}`;
          portOwnerByPort.set(p.port, owner);
        }
      }
    }

    const picked = await pickFreePort(detected.preferredPort, occupiedPorts);
    if (picked.exhausted) {
      this.agent.addErrorMessage(
        `No free local port found in range ${detected.preferredPort}..${detected.preferredPort + 49}. Stop an existing server or pass an explicit port: /dev <command>`,
      );
      return;
    }
    const finalCmd = picked.shifted
      ? injectPortIntoDevCommand(detected.command, picked.port, detected.framework)
      : detected.command;

    const shiftNote = picked.shifted
      ? ` (port ${detected.preferredPort} busy${portOwnerByPort.get(detected.preferredPort) ? ` by ${portOwnerByPort.get(detected.preferredPort)}` : ""} → using :${picked.port})`
      : ` (:${picked.port})`;

    if (rex.available && rex.blockId) {
      const res = openRexSplit({
        direction: "right",
        command: ["/bin/sh", "-lc", finalCmd],
        cwd: this.config.cwd,
      });
      if (!res.ok) {
        this.agent.addErrorMessage(`Could not open Rex split for dev server: ${res.error}`);
        return;
      }
      this.agent.addSystemMessage(
        `Started dev server in Rex split: ${finalCmd}${shiftNote} · http://127.0.0.1:${picked.port}`,
      );
      return;
    }

    this.agent.addSystemMessage(
      `Not inside a Rex pane. Run in another tab: ${finalCmd}${shiftNote} · http://127.0.0.1:${picked.port}`,
    );
  }

  private adjustConfigItem(delta: -1 | 1): void {
    const idx = Math.max(0, Math.min(this.drawerIndex, CONFIG_DRAWER_COUNT - 1));
    let patch: SavedTioConfig = {};
    switch (idx) {
      case 0:
        this.config.orchestrator.allowDirectEdits =
          !this.config.orchestrator.allowDirectEdits;
        patch = {
          orchestrator: {
            allowDirectEdits: this.config.orchestrator.allowDirectEdits,
          },
        };
        break;
      case 1:
        this.config.orchestrator.allowWebTools =
          !this.config.orchestrator.allowWebTools;
        patch = {
          orchestrator: {
            allowWebTools: this.config.orchestrator.allowWebTools,
          },
        };
        break;
      case 2:
        this.config.ui.showFooterWorkspace = !this.config.ui.showFooterWorkspace;
        patch = { ui: { showFooterWorkspace: this.config.ui.showFooterWorkspace } };
        break;
      case 3:
        this.config.ui.showFooterModel = !this.config.ui.showFooterModel;
        patch = { ui: { showFooterModel: this.config.ui.showFooterModel } };
        break;
      case 4:
        this.config.ui.showFooterTokens = !this.config.ui.showFooterTokens;
        patch = { ui: { showFooterTokens: this.config.ui.showFooterTokens } };
        break;
      case 5: {
        const curIdx = VOICE_PRESETS.indexOf(this.config.orchestrator.voice);
        const nextIdx =
          ((curIdx === -1 ? 0 : curIdx) + delta + VOICE_PRESETS.length) %
          VOICE_PRESETS.length;
        this.config.orchestrator.voice = VOICE_PRESETS[nextIdx];
        patch = { orchestrator: { voice: this.config.orchestrator.voice } };
        break;
      }
      case 6:
        this.config.ui.enableBootMotion = !this.config.ui.enableBootMotion;
        if (this.config.ui.enableBootMotion) {
          if (this.bootBannerLive || this.idleScreensaverActive) {
            this.startBannerAnimationTimer();
          }
        } else {
          this.stopBootBannerTimer();
        }
        patch = { ui: { enableBootMotion: this.config.ui.enableBootMotion } };
        break;
      case 7: {
        const current = this.config.ui.idleScreensaverMinutes;
        const curIdx = IDLE_SCREENSAVER_PRESETS.indexOf(
          current as (typeof IDLE_SCREENSAVER_PRESETS)[number],
        );
        const nextIdx =
          curIdx === -1
            ? delta > 0
              ? 0
              : IDLE_SCREENSAVER_PRESETS.length - 1
            : (curIdx + delta + IDLE_SCREENSAVER_PRESETS.length) %
              IDLE_SCREENSAVER_PRESETS.length;
        this.config.ui.idleScreensaverMinutes = IDLE_SCREENSAVER_PRESETS[nextIdx];
        this.resetIdleTimer();
        patch = {
          ui: { idleScreensaverMinutes: this.config.ui.idleScreensaverMinutes },
        };
        break;
      }
      case 8: {
        const curIdx = PERMISSION_MODES.indexOf(
          this.config.workers.defaultPermissionMode,
        );
        const nextIdx =
          ((curIdx === -1 ? 0 : curIdx) + delta + PERMISSION_MODES.length) %
          PERMISSION_MODES.length;
        this.config.workers.defaultPermissionMode = PERMISSION_MODES[nextIdx];
        patch = {
          workers: {
            defaultPermissionMode: this.config.workers.defaultPermissionMode,
          },
        };
        break;
      }
      case 9: {
        const curIdx = ORCHESTRATOR_MODEL_PRESETS.indexOf(
          this.config.orchestrator.model as (typeof ORCHESTRATOR_MODEL_PRESETS)[number],
        );
        const nextIdx =
          ((curIdx === -1 ? 0 : curIdx) + delta + ORCHESTRATOR_MODEL_PRESETS.length) %
          ORCHESTRATOR_MODEL_PRESETS.length;
        this.config.orchestrator.model = ORCHESTRATOR_MODEL_PRESETS[nextIdx];
        patch = { orchestrator: { model: this.config.orchestrator.model } };
        break;
      }
    }

    try {
      saveUserConfig(patch);
    } catch {
      // ignore persistence errors in read-only environments
    }
    this.scheduleRender(true);
  }

  private handleSlashCommand(cmdLine: string): void {
    const parts = cmdLine.slice(1).trim().split(/\s+/);
    const cmd = (parts[0] ?? "").toLowerCase();
    const rest = cmdLine.slice(1 + cmd.length).trim();

    switch (cmd) {
      case "config":
      case "settings": {
        this.drawer = "config";
        this.drawerIndex = 0;
        this.scheduleRender(true);
        return;
      }

      case "edits": {
        const arg = (parts[1] ?? "").toLowerCase();
        if (arg === "on" || arg === "true" || arg === "1") {
          this.config.orchestrator.allowDirectEdits = true;
        } else if (arg === "off" || arg === "false" || arg === "0") {
          this.config.orchestrator.allowDirectEdits = false;
        } else if (!arg) {
          this.config.orchestrator.allowDirectEdits =
            !this.config.orchestrator.allowDirectEdits;
        } else {
          this.agent.addErrorMessage("Usage: /edits [on|off]");
          return;
        }
        try {
          saveUserConfig({
            orchestrator: {
              allowDirectEdits: this.config.orchestrator.allowDirectEdits,
            },
          });
        } catch {
          // ignore
        }
        this.agent.addSystemMessage(
          this.config.orchestrator.allowDirectEdits
            ? "Direct file edits ON (file_edit & file_write enabled)."
            : "Direct file edits OFF (file_edit & file_write omitted from API tools — 0 extra tokens).",
        );
        return;
      }

      case "web": {
        const arg = (parts[1] ?? "").toLowerCase();
        if (arg === "on" || arg === "true" || arg === "1") {
          this.config.orchestrator.allowWebTools = true;
        } else if (arg === "off" || arg === "false" || arg === "0") {
          this.config.orchestrator.allowWebTools = false;
        } else if (!arg) {
          this.config.orchestrator.allowWebTools =
            !this.config.orchestrator.allowWebTools;
        } else {
          this.agent.addErrorMessage("Usage: /web [on|off]");
          return;
        }
        try {
          saveUserConfig({
            orchestrator: {
              allowWebTools: this.config.orchestrator.allowWebTools,
            },
          });
        } catch {
          // ignore
        }
        this.agent.addSystemMessage(
          this.config.orchestrator.allowWebTools
            ? "Web tools ON (web_fetch & web_search enabled)."
            : "Web tools OFF (web_fetch & web_search omitted from API tools — 0 extra tokens).",
        );
        return;
      }

      case "review": {
        const provider = pickCrossFamilyProvider(this.providers);
        if (!provider) {
          this.agent.addErrorMessage(
            "No enabled subscription provider available for /review. Check /providers.",
          );
          return;
        }
        const brief = buildReviewBrief(this.config.cwd, rest || undefined);
        try {
          const w = this.workers.spawn({
            provider,
            role: "critique",
            name: brief.name,
            prompt: brief.prompt,
            permissionMode: "read-only",
            crossFamily: this.config.features.studio,
            allowFallback: true,
            base: brief.base,
          });
          this.selectedWorkerId = w.id;
          this.activityCollapsed = false;
          this.agent.addSystemMessage(
            `Started cross-family review ${w.id} (${w.provider}) — press ↓ to watch live, or ask me to synthesize ${w.id} once finished.`,
          );
        } catch (err) {
          this.agent.addErrorMessage(
            err instanceof Error ? err.message : String(err),
          );
        }
        return;
      }

      case "sweep": {
        if (!rest) {
          const list = SWEEP_LENSES.map((l) => `${l.id} (${l.label})`).join(" · ");
          this.agent.addSystemMessage(
            `Usage: /sweep <lens> [scope]\nBuilt-in lenses: ${list}`,
          );
          return;
        }
        const provider = pickCrossFamilyProvider(this.providers);
        if (!provider) {
          this.agent.addErrorMessage(
            "No enabled subscription provider available for /sweep. Check /providers.",
          );
          return;
        }
        const lensArg = parts[1] ?? "";
        const scopeArg = rest.slice(lensArg.length).trim() || undefined;
        const brief = buildSweepBrief(lensArg, scopeArg);
        try {
          const w = this.workers.spawn({
            provider,
            role: "critique",
            name: brief.name,
            prompt: brief.prompt,
            permissionMode: "read-only",
            crossFamily: this.config.features.studio,
            allowFallback: true,
          });
          this.selectedWorkerId = w.id;
          this.activityCollapsed = false;
          this.agent.addSystemMessage(
            `Started ${brief.name} as ${w.id} (${w.provider}) — press ↓ to inspect.`,
          );
        } catch (err) {
          this.agent.addErrorMessage(
            err instanceof Error ? err.message : String(err),
          );
        }
        return;
      }

      case "shots": {
        let targetArg = parts[1] ?? "";
        let extraPrompt = targetArg ? rest.slice(targetArg.length).trim() : "";
        if (!targetArg) {
          const defaults = ["screenshots", "shots", "fixtures/studio-landing", "."];
          const found = defaults.find((d) => {
            const r = resolveImageTargets(d, this.config.cwd, { limit: 1 });
            return r.ok;
          });
          if (!found) {
            this.agent.addErrorMessage(
              "No image captures found in ./screenshots, ./shots, or cwd. Usage: /shots <dir|glob> [prompt]",
            );
            return;
          }
          targetArg = found;
        }

        const resolved = resolveImageTargets(targetArg, this.config.cwd, {
          limit: 6,
          sort: "name",
        });
        if (!resolved.ok) {
          this.agent.addErrorMessage(resolved.error);
          return;
        }

        const names = resolved.paths.map((p) => path.basename(p)).join(", ");
        const prompt = [
          `Inspect the ${resolved.paths.length} image capture${resolved.paths.length === 1 ? "" : "s"} at \`${targetArg}\` using \`image_view\` (path: "${targetArg}", limit: 6): ${names}.`,
          extraPrompt ||
            "Compare them together and give me the highest-leverage visual, hierarchy, or craft fixes native to the piece.",
        ].join("\n\n");
        this.activityCollapsed = false;
        void this.agent.sendUserMessage(prompt);
        return;
      }

      case "knobs": {
        if (!this.config.features.studio) {
          this.agent.addErrorMessage(
            "/knobs is behind features.studio (set TIO_FEATURE_STUDIO=1 or features.studio: true in ~/.config/tio/config.json).",
          );
          return;
        }
        const sub = (parts[1] ?? "").toLowerCase();
        if (sub === "bench" || sub === "ui" || sub === "open") {
          if (!this.config.features.bench) {
            this.agent.addErrorMessage(
              "/knobs bench requires features.bench (set TIO_FEATURE_BENCH=1).",
            );
            return;
          }
          const pathArg = rest.slice(sub.length).trim() || undefined;
          void this.openInBenchPane(
            { kind: "knobs", title: "knobs", cwd: this.config.cwd, filePath: pathArg },
            "Opened Knobs Bench",
          ).then((res) => {
            if (!res.ok) this.agent.addErrorMessage(res.detail);
            else this.agent.addSystemMessage(res.detail);
          });
          return;
        }
        if (sub === "revert" || sub === "reset") {
          const rev = revertKnobsFile(
            this.config.cwd,
            rest.slice(sub.length).trim() || undefined,
          );
          if (!rev.ok) {
            this.agent.addErrorMessage(rev.error);
          } else {
            this.agent.addSystemMessage(`Reverted ${rev.relPath} to git HEAD.`);
          }
          return;
        }

        const pathArg =
          sub === "apply" || sub === "diff"
            ? rest.slice(sub.length).trim() || undefined
            : rest || undefined;
        const inspected = inspectKnobsDiff(this.config.cwd, pathArg);
        if (!inspected.ok) {
          this.agent.addErrorMessage(inspected.error);
          return;
        }

        if (sub === "apply") {
          if (inspected.info.hasBaseline && inspected.info.changes.length === 0) {
            this.agent.addSystemMessage(
              `${inspected.info.relPath} has no changes vs git HEAD to apply.`,
            );
            return;
          }
          this.activityCollapsed = false;
          void this.agent.sendUserMessage(buildKnobsApplyPrompt(inspected.info));
          return;
        }

        const summary = formatKnobsSummary(inspected.info);
        const hint =
          inspected.info.hasBaseline && inspected.info.changes.length === 0
            ? "\nRun /knobs bench to tweak dials interactively in the Bench pane."
            : "\nRun /knobs bench to tweak interactively, /knobs apply to bake into source, or /knobs revert to restore git HEAD.";
        this.agent.addSystemMessage(`${summary}${hint}`);
        return;
      }

      case "bench": {
        if (!this.config.features.bench) {
          this.agent.addErrorMessage(
            "Bench pane is behind features.bench (set TIO_FEATURE_BENCH=1 or features.bench: true in ~/.config/tio/config.json).",
          );
          return;
        }
        void this.openInBenchPane().then((res) => {
          if (!res.ok) this.agent.addErrorMessage(res.detail);
          else this.agent.addSystemMessage(res.detail);
        });
        return;
      }

      case "doc": {
        if (!this.config.features.bench) {
          this.agent.addErrorMessage(
            "/doc is behind features.bench (set TIO_FEATURE_BENCH=1 or features.bench: true in ~/.config/tio/config.json).",
          );
          return;
        }
        void this.openDocReviewer(rest || undefined);
        return;
      }

      case "diff": {
        if (!this.config.features.bench) {
          this.agent.addErrorMessage(
            "/diff is behind features.bench (set TIO_FEATURE_BENCH=1 or features.bench: true in ~/.config/tio/config.json).",
          );
          return;
        }
        void this.openDiffBench(rest || undefined);
        return;
      }

      case "image":
      case "img": {
        if (!this.config.features.bench) {
          this.agent.addErrorMessage(
            "/image is behind features.bench (set TIO_FEATURE_BENCH=1 or features.bench: true in ~/.config/tio/config.json).",
          );
          return;
        }
        const target = rest.trim() || undefined;
        void this.openInBenchPane(
          {
            kind: "image",
            title: target ? path.basename(target) : "images",
            cwd: this.config.cwd,
            filePath: target,
          },
          target ? `Opened image: ${target}` : "Opened image viewer",
        ).then((res) => {
          if (!res.ok) this.agent.addErrorMessage(res.detail);
          else this.agent.addSystemMessage(res.detail);
        });
        return;
      }

      case "compare": {
        if (!this.config.features.bench) {
          this.agent.addErrorMessage(
            "/compare is behind features.bench (set TIO_FEATURE_BENCH=1 or features.bench: true in ~/.config/tio/config.json).",
          );
          return;
        }
        void this.openCompareBench(rest || undefined);
        return;
      }

      case "eval-view":
      case "eval": {
        if (!this.config.features.bench || !this.config.features.studio) {
          this.agent.addErrorMessage(
            "/eval-view requires features.bench and features.studio (set TIO_FEATURES=all).",
          );
          return;
        }
        void this.openEvalBench();
        return;
      }

      case "skills": {
        this.openSkillsDrawer(rest);
        return;
      }

      case "resume":
      case "sessions": {
        if (rest) {
          this.resumeSessionById(rest);
          return;
        }
        this.sessionsList = listSessions(this.config.cwd);
        this.drawerIndex = 0;
        this.drawer = "sessions";
        this.scheduleRender(true);
        return;
      }

      case "handoff": {
        this.persistCurrentSession();
        const exported = this.agent.exportState();
        const filePath = writeHandoffFile({
          id: this.sessionId,
          cwd: this.config.cwd,
          branch: readGitBranchFast(this.config.cwd) ?? undefined,
          model: this.agent.model,
          chatEntries: exported.chatEntries,
          workers: this.workers.list(),
          usage: exported.usage,
        });
        this.agent.addSystemMessage(
          `Saved handoff to ${filePath} · resume anytime with: tio --resume ${this.sessionId}`,
        );
        return;
      }

      case "dev": {
        void this.launchDevServer(rest || undefined);
        return;
      }

      case "setup":
      case "onboarding": {
        this.openOnboarding();
        this.refreshGitHubAuth();
        this.refreshProviderAuth();
        this.scheduleRender(true);
        return;
      }

      case "repo":
      case "cd": {
        if (rest) {
          // Resolve against reposRoot first if it's a bare repo name
          const candidateInRoot =
            this.config.reposRoot && !rest.includes("/") && !rest.startsWith("~") && !rest.startsWith(".")
              ? path.join(this.config.reposRoot, rest)
              : null;
          if (candidateInRoot && fs.existsSync(candidateInRoot)) {
            this.switchSessionCwd(candidateInRoot);
          } else {
            this.switchSessionCwd(path.resolve(this.config.cwd, expandHomePath(rest)));
          }
          return;
        }
        const root = this.config.reposRoot;
        const found = listReposInRoot(root);
        // Include reposRoot itself as an option for multi-repo orchestration
        this.reposList = root
          ? [{ name: `${path.basename(root)} (root)`, fullPath: root, isGitRepo: false }, ...found]
          : [];
        const currentCanon = canonicalPath(this.config.cwd);
        const activeIdx = this.reposList.findIndex(
          (r) => canonicalPath(r.fullPath) === currentCanon,
        );
        this.drawerIndex = activeIdx >= 0 ? activeIdx : 0;
        this.drawer = "repos";
        this.scheduleRender(true);
        return;
      }

      case "help":
      case "h": {
        this.drawer = "help";
        this.drawerIndex = 0;
        this.helpCategoryIndex = 0;
        this.scheduleRender(true);
        return;
      }

      case "providers": {
        this.drawer = "providers";
        this.refreshProviderAuth();
        return;
      }

      case "runs":
      case "workers":
      case "agents": {
        this.openWorkersDrawer();
        this.scheduleRender(true);
        return;
      }

      case "spawn": {
        const providerRaw = parts[1] ?? "";
        const provider = normalizeProviderAlias(providerRaw);
        const prompt = rest.slice(providerRaw.length).trim();
        if (!provider || !prompt) {
          const list = this.config.features.studio
            ? "claude|codex|grok|google"
            : "claude|codex|grok";
          this.agent.addErrorMessage(`Usage: /spawn <${list}> <prompt>`);
          return;
        }
        if (provider === "google" && !this.config.features.studio) {
          this.agent.addErrorMessage(
            'Provider "google" is behind features.studio (set TIO_FEATURE_STUDIO=1).',
          );
          return;
        }
        try {
          const w = this.workers.spawn({ provider, prompt });
          this.selectedWorkerId = w.id;
          this.activityCollapsed = false;
          this.agent.addSystemMessage(
            `Spawned ${w.id} (${w.provider}) — press ↓ to preview live output.`,
          );
        } catch (err) {
          this.agent.addErrorMessage(
            err instanceof Error ? err.message : String(err),
          );
        }
        return;
      }

      case "inspect": {
        const id = parts[1];
        const found = id ? this.workers.get(id) : undefined;
        if (!found) {
          this.agent.addErrorMessage(`Run "${id ?? ""}" not found.`);
          return;
        }
        this.openInspectDrawer(found.id);
        this.scheduleRender(true);
        return;
      }

      case "pop": {
        if (!rest) {
          this.popRunToRexPane();
          return;
        }
        if (this.workers.get(rest)) {
          this.popRunToRexPane(rest);
          return;
        }
        this.popCommandToRex("split", rest);
        return;
      }

      case "float": {
        if (!rest) {
          this.agent.addErrorMessage("Usage: /float <command> (opens a Rex floating layer)");
          return;
        }
        this.popCommandToRex("float", rest);
        return;
      }

      case "banner":
      case "spinner": {
        const isSpinner = cmd === "spinner";
        const thisFile = fileURLToPath(import.meta.url);
        const scriptExt = path.extname(thisFile) === ".js" ? ".js" : ".ts";
        const studioScript = path.resolve(
          path.dirname(thisFile),
          isSpinner
            ? `../../bin/spinner-studio${scriptExt}`
            : `../../bin/banner-studio${scriptExt}`,
        );
        const studioLabel = isSpinner ? "Activity Indicator Studio" : "Boot Graphic Studio";
        const rex = detectRex();
        if (rex.available && rex.blockId) {
          const res = openRexSplit({
            direction: "right",
            command: [process.execPath, studioScript],
            cwd: this.config.cwd,
          });
          if (!res.ok) {
            this.agent.addErrorMessage(`Could not open ${studioLabel}: ${res.error}`);
            return;
          }
          this.agent.addSystemMessage(
            `Opened ${studioLabel} in a Rex split pane (press s there to save to tio).`,
          );
          return;
        }
        void this.runInteractiveChild(process.execPath, [studioScript], {
            cwd: this.config.cwd,
          })
          .then(() => {
            this.scheduleRender(true);
          });
        return;
      }

      case "kill": {
        const target = parts[1];
        if (!target) {
          this.agent.addErrorMessage("Usage: /kill <run-id|all>");
          return;
        }
        if (target === "all") {
          const count = this.workers.killAll();
          this.agent.addSystemMessage(`Stopped ${count} active run(s).`);
          return;
        }
        const ok = this.workers.kill(target);
        if (ok) {
          this.agent.addSystemMessage(`Stopped run ${target.toUpperCase()}.`);
        } else {
          this.agent.addErrorMessage(`Run "${target}" is not running.`);
        }
        return;
      }

      case "model": {
        if (!rest) {
          this.agent.addSystemMessage(`Current orchestrator model: ${this.agent.model}`);
          return;
        }
        this.agent.setModel(rest);
        return;
      }

      case "demo": {
        const arg = (parts[1] ?? "full").toLowerCase();
        if (arg === "stop" || arg === "reset" || arg === "off") {
          const stopped = this.demo.stop(true);
          if (!stopped) {
            this.agent.addSystemMessage("No demo simulation is currently running.");
          }
          return;
        }
        const scenario = normalizeDemoScenario(arg);
        if (scenario) {
          this.drawer = "none";
          this.activityCollapsed = false;
          this.demo.start(scenario);
          return;
        }
        this.agent.addErrorMessage(
          `Unknown demo scenario "${arg}". Try: /demo full | /demo tools | /demo runs | /demo stream | /demo stop`,
        );
        return;
      }

      case "clear": {
        this.demo.stop(false);
        this.stopBootBannerTimer();
        this.stopIdleScreensaver();
        this.bootBannerLive = false;
        this.committedChatIds.clear();
        this.transcriptItems = [];
        this.transcriptVersion++;
        this.transcriptCache = null;
        this.activeStreamId = null;
        this.scrollTop = 0;
        this.followBottom = true;
        this.streamPinnedTop = null;
        this.streamPinnedItemIndex = null;
        this.lastPromptItemIndex = null;
        this.lastHiddenBelow = 0;
        this.deferredWorkerCompletions = [];
        this.lastCommittedBlock = "none";
        this.term.clearViewport();
        this.sessionId = createSessionId();
        this.sessionCreatedAt = Date.now();
        this.agent.clear();
        this.startBootBannerOrCommit();
        this.scheduleRender(true);
        return;
      }

      case "quit":
      case "exit":
      case "q": {
        this.shutdown(0);
        return;
      }

      default: {
        this.agent.addErrorMessage(
          `Unknown command "/${cmd}". Run /help to browse commands.`,
        );
      }
    }
  }
}
