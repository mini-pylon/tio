import type {
  ChatEntry,
  ProviderAvailability,
  ProviderId,
  TokenUsage,
  WorkerPermissionMode,
  WorkerRecord,
} from "../types.ts";
import { formatElapsed } from "../workers/manager.ts";
import {
  ansi,
  fitLine,
  formatAssistantText,
  formatTokens,
  hairline,
  SPINNER_FRAMES,
  styleAssistantLine,
  truncateAnsi,
  visibleLength,
  wrapPlainText,
} from "./ansi.ts";
import {
  COMMAND_CATEGORIES,
  filterSlashCommands,
} from "./drawers.ts";
import type { LiveFrame } from "./inline.ts";
import { canonicalPath, type RepoEntry } from "../config.ts";
import {
  type OnboardingState,
  renderOnboardingFrame,
} from "./onboarding.ts";
import {
  renderIndicatorFrame,
  renderInlineIndicator,
  SPINNER_CONFIG,
  styleActivityLabel,
} from "./spinner.ts";
import type { TioConfig } from "../types.ts";
import { describeVoiceHint } from "../orchestrator/voice.ts";
import {
  estimateSkillsTokens,
  filterSkills,
  type SkillEntry,
} from "../skills.ts";
import {
  formatRelativeSessionTime,
  type SessionSummary,
} from "../sessions.ts";

export type DrawerKind =
  | "none"
  | "welcome"
  | "onboarding"
  | "config"
  | "skills"
  | "sessions"
  | "slash"
  | "workers"
  | "inspect"
  | "help"
  | "providers"
  | "repos";

export const CONFIG_DRAWER_COUNT = 10;

export interface ViewportScrollResult {
  top: number;
  maxTop: number;
  hiddenAbove: number;
  hiddenBelow: number;
  pinnedToBottom: boolean;
}

export function computeViewportScroll(params: {
  totalLines: number;
  viewportHeight: number;
  scrollTop: number;
  followBottom: boolean;
  streamPinnedTop: number | null;
}): ViewportScrollResult {
  const { totalLines, viewportHeight, followBottom, streamPinnedTop } = params;
  const maxTop = Math.max(0, totalLines - viewportHeight);

  if (streamPinnedTop !== null) {
    // Bound pinned anchor against reflowed totalLines so widening the terminal
    // can never strand the viewport past the end of the transcript.
    const maxAnchor = totalLines <= viewportHeight ? 0 : Math.max(0, totalLines - 1);
    const top = Math.max(0, Math.min(streamPinnedTop, maxAnchor));
    const hiddenBelow = Math.max(0, totalLines - (top + viewportHeight));
    return {
      top,
      maxTop: Math.max(maxTop, top),
      hiddenAbove: top,
      hiddenBelow,
      pinnedToBottom: hiddenBelow === 0,
    };
  }

  if (followBottom) {
    return {
      top: maxTop,
      maxTop,
      hiddenAbove: maxTop,
      hiddenBelow: 0,
      pinnedToBottom: true,
    };
  }

  const top = Math.max(0, Math.min(params.scrollTop, maxTop));
  const hiddenBelow = Math.max(0, totalLines - (top + viewportHeight));
  return {
    top,
    maxTop,
    hiddenAbove: top,
    hiddenBelow,
    pinnedToBottom: top >= maxTop,
  };
}

export interface ViewportFrame extends LiveFrame {
  viewportHeight?: number;
  totalTranscriptLines?: number;
  effectiveScrollTop?: number;
  hiddenBelow?: number;
}

export interface InlineRenderState {
  cols: number;
  rows: number;
  version: string;
  config?: TioConfig;
  model: string;
  permissionMode: WorkerPermissionMode;
  hasApiKey: boolean;
  orchestratorBusy: boolean;
  streamingText: string;
  /** Pre-sliced live page lines rendered statically above the composer during streaming */
  streamingLines?: string[];
  /** Optional reserved canvas height so streaming fills downward without viewport scrolling */
  streamCanvasRows?: number;
  /** Count of overflow lines below the visible viewport */
  heldStreamCount?: number;
  /** Full rendered transcript lines for alt-screen sticky-bottom viewport mode */
  transcriptLines?: string[];
  /** Desired 0-based top transcript line when scrolled manually */
  transcriptScrollTop?: number;
  /** Keep transcript pinned to bottom as new non-streaming items arrive */
  followBottom?: boolean;
  /** Optional anchored top line while streaming so the viewport stays still */
  streamPinnedTop?: number | null;
  activeTools: string[];
  usage: TokenUsage;
  providers: ProviderAvailability[];
  workers: readonly WorkerRecord[];
  repos?: readonly RepoEntry[];
  skills?: readonly SkillEntry[];
  skillsFilter?: string;
  sessions?: readonly SessionSummary[];
  workspaceLabel?: string;

  inputText: string;
  inputCursor: number;

  drawer: DrawerKind;
  /** Optional live animated boot banner rendered above composer before first scrollback commit */
  bootBannerLines?: string[];
  leadingSpacer?: boolean;
  activityCollapsed?: boolean;
  escPendingCancel?: boolean;
  footerAlert?: { text: string; tone?: "info" | "warn" } | null;
  onboarding?: OnboardingState | null;
  drawerIndex: number;
  helpCategoryIndex: number;
  inspectScrollOffset: number;
  selectedWorkerId: string | null;
  spinnerTick: number;
}

const PROVIDER_COLOR: Record<ProviderId, (s: string) => string> = {
  claude: ansi.fg.magenta,
  codex: ansi.fg.green,
  grok: ansi.fg.yellow,
  google: ansi.fg.cyan,
};

function statusGlyph(worker: WorkerRecord, tick: number): string {
  switch (worker.status) {
    case "starting":
    case "running":
      return ansi.fg.cyan(SPINNER_FRAMES[tick % SPINNER_FRAMES.length]);
    case "stopping":
      return ansi.fg.yellow(SPINNER_FRAMES[tick % SPINNER_FRAMES.length]);
    case "completed":
      return ansi.fg.green("✓");
    case "failed":
      return ansi.fg.red("✗");
    case "killed":
      return ansi.fg.yellow("■");
  }
}

export { formatStartupBanner, type StartupBannerOptions } from "./banner.ts";

export function formatAssistantLines(text: string, cols: number): string[] {
  const wrapped = formatAssistantText(text, Math.max(20, cols - 2));
  return wrapped.map((line) => styleAssistantLine(line));
}

export function formatCommittedEntry(entry: ChatEntry, cols: number): string[] {
  const width = Math.max(20, cols - 4);
  const out: string[] = [];

  if (entry.role === "user") {
    const wrapped = wrapPlainText(entry.text, width);
    for (let i = 0; i < wrapped.length; i++) {
      const prefix = i === 0 ? `${ansi.fg.softWhite("›")} ` : "  ";
      out.push(`${prefix}${ansi.fg.brightWhite(wrapped[i])}`);
    }
    out.push("");
    return out;
  }

  if (entry.role === "assistant") {
    out.push(...formatAssistantLines(entry.text, cols));
    out.push("");
    return out;
  }

  if (entry.role === "tool") {
    const glyph = entry.meta === "error" ? ansi.fg.red("✗") : ansi.fg.green("✓");
    out.push(truncateAnsi(`  ${glyph} ${ansi.fg.muted(entry.text)}`, cols));
    return out;
  }

  if (entry.role === "error") {
    const wrapped = wrapPlainText(entry.text, width);
    for (let i = 0; i < wrapped.length; i++) {
      const prefix = i === 0 ? `${ansi.fg.red("✗")} ` : "  ";
      out.push(`${prefix}${ansi.fg.red(wrapped[i])}`);
    }
    out.push("");
    return out;
  }

  // system
  const wrapped = wrapPlainText(entry.text, width);
  for (const line of wrapped) {
    out.push(ansi.fg.muted(line));
  }
  out.push("");
  return out;
}

export function formatWorkerCompletionLine(
  worker: WorkerRecord,
  cols: number,
): string[] {
  const glyph =
    worker.status === "completed"
      ? ansi.fg.green("✓")
      : worker.status === "killed"
        ? ansi.fg.yellow("■")
        : ansi.fg.red("✗");
  const prov = PROVIDER_COLOR[worker.provider](worker.provider);
  const roleTag = worker.role ? ` ${ansi.fg.subtle(`[${worker.role}]`)}` : "";
  const branchTag = worker.branch ? ` · ${worker.branch}` : "";
  const diffTag = worker.diffSummary ? ` · ${worker.diffSummary}` : "";
  const tail = worker.error
    ? ansi.fg.red(` · ${worker.error.replace(/\s+/g, " ").trim()}`)
    : ansi.fg.muted(`${branchTag}${diffTag} · ${formatElapsed(worker)} · ↓ to inspect`);
  const line = `  ${glyph} ${ansi.fg.softWhite(worker.id)} ${prov}${roleTag} ${ansi.fg.muted(worker.name)}${tail}`;
  return [truncateAnsi(line, cols)];
}

function renderStreamingReply(state: InlineRenderState): string[] {
  const content =
    state.streamingLines && state.streamingLines.length > 0
      ? state.streamingLines
      : state.streamingText
        ? formatAssistantLines(state.streamingText, state.cols)
        : [];
  if (content.length === 0) return [];
  const out = [...content];
  if (
    state.drawer === "none" &&
    state.streamCanvasRows &&
    state.streamCanvasRows > out.length
  ) {
    const pad = state.streamCanvasRows - out.length;
    for (let i = 0; i < pad; i++) out.push("");
  }
  out.push("");
  return out;
}

export function hasLiveActivity(
  state: Pick<
    InlineRenderState,
    "orchestratorBusy" | "streamingText" | "streamingLines" | "activeTools" | "workers"
  >,
): boolean {
  const activeWorkers = state.workers.some(
    (w) => w.status === "running" || w.status === "starting" || w.status === "stopping",
  );
  if (activeWorkers) return true;
  if (state.activeTools.length > 0) return true;
  const isStreaming =
    Boolean(state.streamingText) || Boolean(state.streamingLines?.length);
  if (state.orchestratorBusy && !isStreaming) return true;
  return false;
}

function renderActivityPanel(state: InlineRenderState): string[] {
  const inlineInd = renderInlineIndicator(state.spinnerTick, {
    ...SPINNER_CONFIG,
    width: Math.min(8, SPINNER_CONFIG.width),
  });
  const fullInd = renderIndicatorFrame(state.spinnerTick, SPINNER_CONFIG);
  const body: string[] = [];

  if (state.activeTools.length > 0) {
    if (state.activeTools.length === 1 && fullInd.length === 2) {
      const label = styleActivityLabel(
        state.activeTools[0],
        state.spinnerTick,
        SPINNER_CONFIG,
      );
      body.push(truncateAnsi(`  ${fullInd[0]}  ${label}`, state.cols));
      body.push(truncateAnsi(`  ${fullInd[1]}`, state.cols));
    } else {
      for (const t of state.activeTools.slice(0, 4)) {
        body.push(
          truncateAnsi(
            `  ${inlineInd}  ${styleActivityLabel(t, state.spinnerTick, SPINNER_CONFIG)}`,
            state.cols,
          ),
        );
      }
      if (state.activeTools.length > 4) {
        body.push(ansi.fg.muted(`  … +${state.activeTools.length - 4} more tool calls`));
      }
    }
  } else if (
    state.orchestratorBusy &&
    !state.streamingText &&
    !(state.streamingLines && state.streamingLines.length > 0)
  ) {
    const label = styleActivityLabel("thinking…", state.spinnerTick, SPINNER_CONFIG);
    if (fullInd.length === 2) {
      body.push(truncateAnsi(`  ${fullInd[0]}  ${label}`, state.cols));
      body.push(truncateAnsi(`  ${fullInd[1]}`, state.cols));
    } else {
      body.push(truncateAnsi(`  ${fullInd[0]}  ${label}`, state.cols));
    }
  }

  const activeWorkers = state.workers.filter(
    (w) => w.status === "running" || w.status === "starting" || w.status === "stopping",
  );
  if (activeWorkers.length > 0) {
    for (const w of activeWorkers.slice(0, 5)) {
      const prov = PROVIDER_COLOR[w.provider](w.provider.padEnd(6));
      const roleTag = w.role ? `${ansi.fg.subtle(`[${w.role}]`)} ` : "";
      const latest = w.logs[w.logs.length - 1]?.text.replace(/\s+/g, " ").trim() ?? "";
      const elapsed = ansi.fg.muted(formatElapsed(w));
      const summary = latest ? ansi.fg.muted(` · ${latest}`) : "";
      const row = `  ${inlineInd}  ${ansi.fg.softWhite(w.id.padEnd(3))} ${prov} ${roleTag}${ansi.fg.softWhite(w.name)}${summary}  ${elapsed}`;
      body.push(truncateAnsi(row, state.cols));
    }
    if (activeWorkers.length > 5) {
      body.push(ansi.fg.muted(`  … +${activeWorkers.length - 5} more running`));
    }
  }

  if (body.length === 0) return [];

  return [
    "",
    ...body,
    "",
    renderStatusFooter(state, { activityExpanded: true }),
  ];
}

function providerDot(p: ProviderAvailability): { dot: string; name: string } {
  const display = p.id === "google" ? p.binary : p.id;
  switch (p.authStatus) {
    case "authenticated":
      return { dot: ansi.fg.green("●"), name: ansi.fg.muted(display) };
    case "unauthenticated":
      return { dot: ansi.fg.yellow("◐"), name: ansi.fg.muted(display) };
    case "checking":
      return { dot: ansi.fg.subtle("◌"), name: ansi.fg.subtle(display) };
    case "unknown":
      return { dot: ansi.fg.muted("●"), name: ansi.fg.muted(display) };
    case "missing":
      return { dot: ansi.fg.hairline("○"), name: ansi.fg.hairline(display) };
  }
}

function renderStatusFooter(
  state: InlineRenderState,
  opts?: { activityExpanded?: boolean },
): string {
  const parts: string[] = [];
  const spin = SPINNER_FRAMES[state.spinnerTick % SPINNER_FRAMES.length];

  const showFooterModel = state.config?.ui?.showFooterModel ?? true;
  const showFooterTokens = state.config?.ui?.showFooterTokens ?? true;
  const showFooterWorkspace = state.config?.ui?.showFooterWorkspace ?? false;

  if (state.footerAlert) {
    const styled =
      state.footerAlert.tone === "info"
        ? ansi.fg.cyan(state.footerAlert.text)
        : ansi.fg.yellow(state.footerAlert.text);
    parts.push(styled);
  } else if (state.heldStreamCount && state.heldStreamCount > 0) {
    const label = state.orchestratorBusy
      ? `↓ ${state.heldStreamCount} more lines streaming (scroll · Space)`
      : `↓ ${state.heldStreamCount} more lines below (scroll · Space)`;
    parts.push(ansi.fg.cyan(label));
  } else if (state.escPendingCancel) {
    parts.push(ansi.fg.yellow("esc again to cancel"));
  }

  if (!state.hasApiKey) {
    parts.push(ansi.fg.yellow("set ANTHROPIC_API_KEY"));
  }

  if (showFooterWorkspace && state.workspaceLabel) {
    parts.push(ansi.fg.softWhite(state.workspaceLabel));
  }

  if (showFooterModel) {
    const shortModel = state.model.replace(/^claude-/, "");
    parts.push(ansi.fg.softWhite(state.permissionMode));
    parts.push(ansi.fg.muted(shortModel));
  }

  if (showFooterTokens && (state.usage.inputTokens > 0 || state.usage.outputTokens > 0)) {
    parts.push(
      ansi.fg.muted(
        `in:${formatTokens(state.usage.inputTokens)} out:${formatTokens(state.usage.outputTokens)}`,
      ),
    );
  }

  const active = hasLiveActivity(state);
  if (active && !opts?.activityExpanded) {
    const ind = renderInlineIndicator(state.spinnerTick, {
      ...SPINNER_CONFIG,
      width: Math.min(6, SPINNER_CONFIG.width),
    });
    if (state.activeTools.length > 0) {
      const n = state.activeTools.length;
      parts.push(
        `${ind} ${ansi.fg.softWhite(`${n} tool${n === 1 ? "" : "s"}`)}`,
      );
    } else if (state.orchestratorBusy && !state.streamingText) {
      parts.push(`${ind} ${styleActivityLabel("thinking", state.spinnerTick, SPINNER_CONFIG)}`);
    }
  }

  if (state.workers.length > 0) {
    const running = state.workers.filter(
      (w) => w.status === "running" || w.status === "starting" || w.status === "stopping",
    ).length;
    const label =
      running > 0
        ? `${running}/${state.workers.length} runs`
        : `${state.workers.length} run${state.workers.length === 1 ? "" : "s"}`;
    parts.push(ansi.fg.softWhite(`${label} (↓)`));
  }

  if (
    !state.footerAlert &&
    !(state.heldStreamCount && state.heldStreamCount > 0) &&
    !state.escPendingCancel &&
    active
  ) {
    parts.push(
      ansi.fg.muted(opts?.activityExpanded ? "^t hide · esc collapse" : "^t show activity"),
    );
  }

  const left = parts.join(ansi.fg.muted(" · "));
  const usableCols = Math.max(20, state.cols - 1);
  return truncateAnsi(left, usableCols);
}

function renderWelcomeDrawer(state: InlineRenderState): string[] {
  const lines: string[] = [
    hairline(state.cols),
    "",
    `   ${ansi.bold(ansi.fg.brightWhite("Welcome to tio"))}`,
    "",
    `   ${ansi.fg.softWhite("tio runs an interactive Anthropic API orchestrator that delegates work to")}`,
    `   ${ansi.fg.softWhite("headless subscription runs (claude, codex, grok, google).")}`,
    "",
    `   ${ansi.fg.yellow("ANTHROPIC_API_KEY is not set.")} ${ansi.fg.muted("Export it to chat with the orchestrator:")}`,
    `   ${ansi.fg.brightWhite('  export ANTHROPIC_API_KEY="sk-ant-..."')}`,
    "",
    `   ${ansi.fg.muted("You can already launch subscription runs directly with")} ${ansi.fg.softWhite("/spawn claude <prompt>")}`,
    "",
    `   ${ansi.fg.muted("esc to dismiss · /help for commands · /providers for CLI status")}`,
    hairline(state.cols),
  ];
  return lines.map((l) => truncateAnsi(l, state.cols));
}

function renderSlashDrawer(state: InlineRenderState): string[] {
  const query = state.inputText.slice(1).split(/\s+/)[0] ?? "";
  const matches = filterSlashCommands(query, "All", state.config?.features);
  const lines: string[] = [hairline(state.cols)];

  if (matches.length === 0) {
    lines.push(`  ${ansi.fg.muted(`No commands matching "/${query}"`)}`);
    lines.push(hairline(state.cols));
    lines.push(ansi.fg.muted("  esc close"));
    return lines;
  }

  const maxVisible = 7;
  const idx = Math.max(0, Math.min(state.drawerIndex, matches.length - 1));
  const start = idx >= maxVisible ? idx - maxVisible + 1 : 0;
  const visible = matches.slice(start, start + maxVisible);

  for (let i = 0; i < visible.length; i++) {
    const cmd = visible[i];
    const selected = start + i === idx;
    const pointer = selected ? ansi.bold(ansi.fg.brightWhite("›")) : " ";
    const name = selected
      ? ansi.bold(ansi.fg.brightWhite(`/${cmd.name}`.padEnd(14)))
      : ansi.fg.softWhite(`/${cmd.name}`.padEnd(14));
    const cat = ansi.fg.muted(cmd.category);
    const descW = Math.max(12, state.cols - 28);
    const desc = truncateAnsi(ansi.fg.muted(cmd.description), descW);
    const left = `  ${pointer} ${name} ${desc}`;
    const gap = Math.max(1, state.cols - visibleLength(left) - visibleLength(cat) - 2);
    const row = `${left}${" ".repeat(gap)}${cat}`;
    lines.push(selected ? ansi.bg.selected(fitLine(row, state.cols)) : truncateAnsi(row, state.cols));
  }

  if (matches.length > start + maxVisible) {
    lines.push(ansi.fg.muted(`  ↓ ${matches.length - (start + maxVisible)} more`));
  }

  lines.push(hairline(state.cols));
  lines.push(
    ansi.fg.muted("  ↑↓ navigate     tab/enter use     esc close"),
  );
  return lines;
}

function renderConfigDrawer(state: InlineRenderState): string[] {
  const ui = state.config?.ui ?? {
    showFooterModel: true,
    showFooterTokens: true,
    showFooterWorkspace: false,
    enableBootMotion: true,
    idleScreensaverMinutes: 5,
  };
  const allowDirectEdits = state.config?.orchestrator.allowDirectEdits ?? true;
  const allowWebTools = state.config?.orchestrator.allowWebTools ?? true;
  const toggleBadge = (on: boolean) =>
    on ? ansi.fg.green("● on ") : ansi.fg.muted("○ off");

  const voice = state.config?.orchestrator.voice ?? "desk-mate";

  const items: Array<{ label: string; value: string; hint: string }> = [
    {
      label: "Direct file edits",
      value: toggleBadge(allowDirectEdits),
      hint: "expose file_edit & file_write (0 tokens when off)",
    },
    {
      label: "Web fetch & search",
      value: toggleBadge(allowWebTools),
      hint: "expose web_fetch & web_search (0 tokens when off)",
    },
    {
      label: "Footer workspace",
      value: toggleBadge(ui.showFooterWorkspace),
      hint: "show repo @ branch pill in bottom status bar",
    },
    {
      label: "Footer model info",
      value: toggleBadge(ui.showFooterModel),
      hint: "show mode & model in bottom status bar",
    },
    {
      label: "Footer token usage",
      value: toggleBadge(ui.showFooterTokens),
      hint: "show in/out token counts in bottom bar",
    },
    {
      label: "Voice",
      value: ansi.fg.softWhite(voice),
      hint: describeVoiceHint(voice),
    },
    {
      label: "Boot & idle motion",
      value: toggleBadge(ui.enableBootMotion),
      hint: "animate 3D boot graphic and screensaver",
    },
    {
      label: "Idle screensaver",
      value:
        ui.idleScreensaverMinutes === 0
          ? ansi.fg.muted("off")
          : ansi.fg.softWhite(`${ui.idleScreensaverMinutes} min`),
      hint: "inactivity delay before centered 3D screensaver",
    },
    {
      label: "Permission mode",
      value: ansi.fg.softWhite(state.permissionMode),
      hint: "default permission profile for headless runs",
    },
    {
      label: "Orchestrator model",
      value: ansi.fg.softWhite(state.model),
      hint: "Anthropic model for interactive orchestration",
    },
  ];

  const idx = Math.max(0, Math.min(state.drawerIndex, items.length - 1));
  const lines: string[] = [
    hairline(state.cols),
    `  ${ansi.bold(ansi.fg.brightWhite("Config"))} ${ansi.fg.muted("· saves to ~/.config/tio/config.json")}`,
    "",
  ];

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const selected = i === idx;
    const caret = selected ? ansi.fg.cyan("›") : " ";
    const label = selected
      ? ansi.bold(ansi.fg.brightWhite(it.label.padEnd(20)))
      : ansi.fg.softWhite(it.label.padEnd(20));
    const val = selected
      ? `${ansi.fg.hairline("◀")} ${it.value} ${ansi.fg.hairline("▶")}`
      : it.value;
    const hint = state.cols >= 74 ? `  ${ansi.fg.muted(it.hint)}` : "";
    lines.push(truncateAnsi(`  ${caret} ${label} ${val}${hint}`, state.cols));
  }

  lines.push("");
  lines.push(hairline(state.cols));
  lines.push(
    truncateAnsi(
      ansi.fg.muted("  ↑↓ select · space/←→/enter toggle · esc close"),
      state.cols,
    ),
  );
  lines.push(renderStatusFooter(state));
  return lines;
}

function renderHelpDrawer(state: InlineRenderState): string[] {
  const category =
    COMMAND_CATEGORIES[state.helpCategoryIndex % COMMAND_CATEGORIES.length];
  const matches = filterSlashCommands("", category, state.config?.features);

  const tabs = COMMAND_CATEGORIES.map((c) =>
    c === category
      ? ansi.bold(ansi.fg.brightWhite(`[${c}]`))
      : ansi.fg.muted(c),
  ).join("  ");

  const lines: string[] = [
    hairline(state.cols),
    truncateAnsi(
      `  ${ansi.bold(ansi.fg.brightWhite(`Commands ${matches.length}`))}   ${tabs}`,
      state.cols,
    ),
    "",
  ];

  const idx = Math.max(0, Math.min(state.drawerIndex, Math.max(0, matches.length - 1)));
  for (let i = 0; i < matches.length; i++) {
    const cmd = matches[i];
    const selected = i === idx;
    const pointer = selected ? ansi.bold(ansi.fg.brightWhite("›")) : " ";
    const name = selected
      ? ansi.bold(ansi.fg.brightWhite(`/${cmd.name}`.padEnd(14)))
      : ansi.fg.softWhite(`/${cmd.name}`.padEnd(14));
    const desc = ansi.fg.muted(cmd.description);
    const row = `  ${pointer} ${name} ${desc}`;
    lines.push(selected ? ansi.bg.selected(fitLine(row, state.cols)) : truncateAnsi(row, state.cols));
  }

  lines.push(hairline(state.cols));
  lines.push(
    ansi.fg.muted("  ↑↓ navigate     tab category     enter run     esc close"),
  );
  return lines;
}

function renderProvidersDrawer(state: InlineRenderState): string[] {
  const lines: string[] = [
    hairline(state.cols),
    `  ${ansi.bold(ansi.fg.brightWhite("Subscription Providers"))}  ${ansi.fg.muted("(API keys stripped in run env)")}`,
    "",
  ];

  for (const p of state.providers) {
    const { dot } = providerDot(p);
    const tag = p.id === "google" ? `google (${p.binary})` : p.id;
    const excludedBadge = p.enabled === false ? ansi.fg.muted(" [excluded]") : "";
    const id =
      p.enabled === false
        ? ansi.fg.muted(tag.padEnd(13))
        : PROVIDER_COLOR[p.id](tag.padEnd(13));

    let detail: string;
    if (p.authStatus === "authenticated") {
      const info = p.authDetail ? ` (${p.authDetail})` : "";
      detail = `${ansi.fg.green("signed in")}${ansi.fg.muted(info)}${excludedBadge}`;
    } else if (p.authStatus === "unauthenticated") {
      detail = `${ansi.fg.yellow("not signed in")} ${ansi.fg.muted(`— ${p.authHint}`)}${excludedBadge}`;
    } else if (p.authStatus === "checking") {
      detail = `${ansi.fg.muted("checking subscription login...")}${excludedBadge}`;
    } else if (p.authStatus === "unknown") {
      detail = `${ansi.fg.muted(`installed (${p.resolvedPath ?? p.binary}) · auth status unknown`)}${excludedBadge}`;
    } else {
      detail = `${ansi.fg.muted(`"${p.binary}" not found — ${p.authHint}`)}${excludedBadge}`;
    }

    lines.push(truncateAnsi(`  ${dot} ${id} ${detail}`, state.cols));
  }

  lines.push(hairline(state.cols));
  lines.push(
    ansi.fg.muted("  ● signed in   ◐ not signed in   ○ missing     r refresh   /setup configure   esc close"),
  );
  return lines;
}

function formatWorkerLogLines(worker: WorkerRecord, width: number): string[] {
  const out: string[] = [];
  for (const entry of worker.logs) {
    for (const l of wrapPlainText(entry.text, Math.max(12, width))) {
      switch (entry.kind) {
        case "system":
          out.push(ansi.fg.muted(l));
          break;
        case "tool":
          out.push(ansi.fg.yellow(l));
          break;
        case "result":
          out.push(ansi.fg.green(l));
          break;
        case "stderr":
        case "error":
          out.push(ansi.fg.red(l));
          break;
        default:
          out.push(ansi.fg.softWhite(l));
      }
    }
  }
  return out;
}

function renderWorkersDrawer(state: InlineRenderState): string[] {
  const list = state.workers;
  const running = list.filter(
    (w) => w.status === "running" || w.status === "starting",
  ).length;
  const stats = running > 0 ? `${running} running` : "idle";

  const lines: string[] = [
    hairline(state.cols),
    `  ${ansi.bold(ansi.fg.brightWhite(`Runs ${list.length}`))}  ${ansi.fg.muted(stats)}`,
    "",
  ];

  if (list.length === 0) {
    const emptyHint =
      "No headless runs yet. Run /spawn claude <prompt> or ask the orchestrator.";
    for (const l of wrapPlainText(emptyHint, Math.max(20, state.cols - 4))) {
      lines.push(`  ${ansi.fg.muted(l)}`);
    }
    lines.push(hairline(state.cols));
    lines.push(truncateAnsi(ansi.fg.muted("  ↑ / esc close"), state.cols));
    return lines;
  }

  const idx = Math.max(0, Math.min(state.drawerIndex, list.length - 1));
  const maxList = 6;
  const start = idx >= maxList ? idx - maxList + 1 : 0;
  const slice = list.slice(start, start + maxList);

  for (let i = 0; i < slice.length; i++) {
    const w = slice[i];
    const selected = start + i === idx;
    const pointer = selected ? ansi.bold(ansi.fg.brightWhite("›")) : " ";
    const glyph = statusGlyph(w, state.spinnerTick);
    const prov = PROVIDER_COLOR[w.provider](w.provider.padEnd(6));
    const roleTag = w.role ? `${ansi.fg.subtle(`[${w.role}]`)} ` : "";
    const status = ansi.fg.muted(w.status.padEnd(9));
    const elapsed = ansi.fg.muted(formatElapsed(w).padStart(4));
    const left = `  ${pointer} ${ansi.fg.softWhite(w.id.padEnd(3))} ${glyph} ${prov} ${status} ${roleTag}${selected ? ansi.bold(ansi.fg.brightWhite(w.name)) : ansi.fg.softWhite(w.name)}`;
    const gap = Math.max(1, state.cols - visibleLength(left) - visibleLength(elapsed) - 2);
    const row = `${left}${" ".repeat(gap)}${elapsed}`;
    lines.push(selected ? ansi.bg.selected(fitLine(row, state.cols)) : truncateAnsi(row, state.cols));
  }

  // Live preview of selected worker's output right inside the drawer
  const selectedWorker = list[idx];
  if (selectedWorker) {
    lines.push("");
    const previewLines = formatWorkerLogLines(selectedWorker, state.cols - 6);
    const tail = previewLines.slice(-6);
    if (tail.length === 0) {
      lines.push(`    ${ansi.fg.muted("(waiting for output...)")}`);
    } else {
      for (const l of tail) {
        lines.push(truncateAnsi(`    ${ansi.fg.hairline("│")} ${l}`, state.cols));
      }
    }
  }

  lines.push(hairline(state.cols));
  lines.push(
    ansi.fg.muted("  ↑↓ preview     enter full output     p pop pane     k kill     esc close"),
  );
  return lines;
}

function renderInspectDrawer(state: InlineRenderState): string[] {
  const worker =
    state.workers.find((w) => w.id === state.selectedWorkerId) ??
    state.workers[state.workers.length - 1];

  const lines: string[] = [hairline(state.cols)];

  if (!worker) {
    lines.push(`  ${ansi.fg.muted("No run selected.")}`);
    lines.push(hairline(state.cols));
    lines.push(ansi.fg.muted("  esc close"));
    return lines;
  }

  const prov = PROVIDER_COLOR[worker.provider](worker.provider);
  const rolePart = worker.role ? ` · ${worker.role}` : "";
  const backendPart = worker.backend === "wings" ? " · wings" : "";
  const meta = `${worker.id} · ${prov}${worker.model ? `:${worker.model}` : ""}${rolePart}${backendPart} · ${worker.status} · ${formatElapsed(worker)}`;
  lines.push(truncateAnsi(`  ${ansi.bold(ansi.fg.brightWhite(worker.name))}  ${ansi.fg.muted(meta)}`, state.cols));
  if (worker.branch || worker.worktreePath || worker.diffSummary) {
    const wtMeta = [
      worker.branch,
      worker.diffSummary,
      worker.worktreePath ? `wt: ${worker.worktreePath}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    lines.push(truncateAnsi(`  ${ansi.fg.muted(wtMeta)}`, state.cols));
  }
  lines.push("");

  const allLogLines = formatWorkerLogLines(worker, state.cols - 4);
  const viewHeight = Math.max(6, Math.min(18, state.rows - 10));
  const maxOffset = Math.max(0, allLogLines.length - viewHeight);
  const clamped = Math.max(0, Math.min(state.inspectScrollOffset, maxOffset));
  const end = allLogLines.length - clamped;
  const start = Math.max(0, end - viewHeight);
  const visible = allLogLines.slice(start, end);

  if (visible.length === 0) {
    lines.push(`  ${ansi.fg.muted("(no output yet)")}`);
  } else {
    for (const l of visible) {
      lines.push(truncateAnsi(`  ${l}`, state.cols));
    }
  }

  const scrollTag = clamped > 0 ? `  ↑${clamped}` : "";
  lines.push(hairline(state.cols));
  lines.push(
    ansi.fg.muted(`  ↑↓/PgUp/PgDn scroll${scrollTag}     k kill     backspace runs     esc close`),
  );
  return lines;
}

function renderReposDrawer(state: InlineRenderState): string[] {
  const root = state.config?.reposRoot;
  const activeCwd = state.config?.cwd ? canonicalPath(state.config.cwd) : undefined;
  const repos = state.repos ?? [];

  const lines: string[] = [
    hairline(state.cols),
    truncateAnsi(
      `  ${ansi.bold(ansi.fg.brightWhite(`Repos ${repos.length}`))}  ${ansi.fg.muted(root ?? "no repos root configured")}`,
      state.cols,
    ),
    "",
  ];

  if (!root || repos.length === 0) {
    const emptyHint =
      "No repositories found. Run /setup to set your repos root, or pass /repo <path>.";
    for (const l of wrapPlainText(emptyHint, Math.max(20, state.cols - 4))) {
      lines.push(`  ${ansi.fg.muted(l)}`);
    }
    lines.push(hairline(state.cols));
    lines.push(truncateAnsi(ansi.fg.muted("  esc close"), state.cols));
    return lines;
  }

  const maxVisible = 8;
  const idx = Math.max(0, Math.min(state.drawerIndex, repos.length - 1));
  const start = idx >= maxVisible ? idx - maxVisible + 1 : 0;
  const visible = repos.slice(start, start + maxVisible);

  for (let i = 0; i < visible.length; i++) {
    const repo = visible[i];
    const selected = start + i === idx;
    const isCurrent = activeCwd === canonicalPath(repo.fullPath);
    const pointer = selected ? ansi.bold(ansi.fg.brightWhite("›")) : " ";
    const marker = isCurrent ? ansi.fg.green("●") : repo.isGitRepo ? ansi.fg.muted("○") : " ";
    const name = selected
      ? ansi.bold(ansi.fg.brightWhite(repo.name.padEnd(24)))
      : ansi.fg.softWhite(repo.name.padEnd(24));
    const badge = isCurrent
      ? ansi.fg.green("active")
      : repo.isGitRepo
        ? ansi.fg.muted("git")
        : ansi.fg.muted("dir");
    const row = `  ${pointer} ${marker} ${name} ${badge}`;
    lines.push(selected ? ansi.bg.selected(fitLine(row, state.cols)) : truncateAnsi(row, state.cols));
  }

  if (repos.length > start + maxVisible) {
    lines.push(ansi.fg.muted(`  ↓ ${repos.length - (start + maxVisible)} more`));
  }

  lines.push(hairline(state.cols));
  lines.push(ansi.fg.muted("  ↑↓ select     enter switch cwd     esc close"));
  return lines;
}

function renderSkillsDrawer(state: InlineRenderState): string[] {
  const allSkills = state.skills ?? [];
  const query = state.skillsFilter ?? "";
  const filtered = filterSkills(allSkills, query);
  const activeSkills = allSkills.filter((s) => s.active);
  const estTok = estimateSkillsTokens(activeSkills);

  const filterBadge = query
    ? `  ${ansi.fg.cyan(`filter: ${query}`)}`
    : `  ${ansi.fg.subtle("type to filter")}`;
  const header = `  ${ansi.bold(ansi.fg.brightWhite(`Skills ${activeSkills.length}/${allSkills.length}`))}  ${ansi.fg.muted(`~${estTok} tok`)}${filterBadge}`;

  const lines: string[] = [
    hairline(state.cols),
    truncateAnsi(header, state.cols),
    "",
  ];

  if (allSkills.length === 0) {
    const emptyHint =
      "No local SKILL.md skills found in this repo or ~/.agents/skills.";
    for (const l of wrapPlainText(emptyHint, Math.max(20, state.cols - 4))) {
      lines.push(truncateAnsi(`  ${ansi.fg.muted(l)}`, state.cols));
    }
    lines.push(hairline(state.cols));
    lines.push(truncateAnsi(ansi.fg.muted("  esc close"), state.cols));
    return lines;
  }

  if (filtered.length === 0) {
    lines.push(
      truncateAnsi(`  ${ansi.fg.muted(`No skills matching "${query}"`)}`, state.cols),
    );
    lines.push(hairline(state.cols));
    lines.push(
      truncateAnsi(ansi.fg.muted("  backspace edit filter · esc clear/close"), state.cols),
    );
    return lines;
  }

  const maxVisible = 9;
  const idx = Math.max(0, Math.min(state.drawerIndex, filtered.length - 1));
  const start = idx >= maxVisible ? idx - maxVisible + 1 : 0;
  const visible = filtered.slice(start, start + maxVisible);

  for (let i = 0; i < visible.length; i++) {
    const skill = visible[i];
    const selected = start + i === idx;
    const pointer = selected ? ansi.bold(ansi.fg.brightWhite("›")) : " ";
    const toggle = skill.active ? ansi.fg.green("●") : ansi.fg.muted("○");
    const nameRaw =
      skill.name.length > 22 ? `${skill.name.slice(0, 21)}…` : skill.name;
    const name = selected
      ? ansi.bold(ansi.fg.brightWhite(nameRaw.padEnd(22)))
      : skill.active
        ? ansi.fg.softWhite(nameRaw.padEnd(22))
        : ansi.fg.muted(nameRaw.padEnd(22));
    const scope =
      skill.scope === "project"
        ? ansi.fg.cyan("proj")
        : ansi.fg.subtle("glob");
    const descAvail = Math.max(8, state.cols - 36);
    const desc = state.cols >= 52
      ? ` ${truncateAnsi(ansi.fg.muted(skill.description), descAvail)}`
      : "";
    const row = `  ${pointer} ${toggle} ${name} ${scope}${desc}`;
    lines.push(
      selected
        ? ansi.bg.selected(fitLine(row, state.cols))
        : truncateAnsi(row, state.cols),
    );
  }

  if (filtered.length > start + maxVisible) {
    lines.push(
      truncateAnsi(
        ansi.fg.muted(`  ↓ ${filtered.length - (start + maxVisible)} more`),
        state.cols,
      ),
    );
  }

  lines.push(hairline(state.cols));
  lines.push(
    truncateAnsi(
      ansi.fg.muted("  ↑↓ select · space/enter toggle · type to filter · esc close"),
      state.cols,
    ),
  );
  return lines;
}

function renderSessionsDrawer(state: InlineRenderState): string[] {
  const sessions = state.sessions ?? [];
  const activeCwd = state.config?.cwd ? canonicalPath(state.config.cwd) : undefined;

  const lines: string[] = [
    hairline(state.cols),
    truncateAnsi(
      `  ${ansi.bold(ansi.fg.brightWhite(`Sessions ${sessions.length}`))}  ${ansi.fg.muted("~/.config/tio/sessions")}`,
      state.cols,
    ),
    "",
  ];

  if (sessions.length === 0) {
    const emptyHint =
      "No saved sessions yet. Conversations auto-save after your first turn.";
    for (const l of wrapPlainText(emptyHint, Math.max(20, state.cols - 4))) {
      lines.push(truncateAnsi(`  ${ansi.fg.muted(l)}`, state.cols));
    }
    lines.push(hairline(state.cols));
    lines.push(truncateAnsi(ansi.fg.muted("  esc close"), state.cols));
    return lines;
  }

  const maxVisible = 8;
  const idx = Math.max(0, Math.min(state.drawerIndex, sessions.length - 1));
  const start = idx >= maxVisible ? idx - maxVisible + 1 : 0;
  const visible = sessions.slice(start, start + maxVisible);

  for (let i = 0; i < visible.length; i++) {
    const sess = visible[i];
    const selected = start + i === idx;
    const sameRepo = Boolean(
      activeCwd && sess.cwd && canonicalPath(sess.cwd) === activeCwd,
    );
    const pointer = selected ? ansi.bold(ansi.fg.brightWhite("›")) : " ";
    const marker = sameRepo ? ansi.fg.green("●") : ansi.fg.muted("○");
    const repoTag = sess.branch ? `${sess.repoName}@${sess.branch}` : sess.repoName;
    const repoShort = repoTag.length > 18 ? `${repoTag.slice(0, 17)}…` : repoTag;
    const repoCol = selected
      ? ansi.bold(ansi.fg.brightWhite(repoShort.padEnd(18)))
      : ansi.fg.softWhite(repoShort.padEnd(18));
    const meta = ansi.fg.muted(
      `${sess.turnCount}t · ${formatRelativeSessionTime(sess.updatedAt)}`,
    );
    const previewAvail = Math.max(8, state.cols - 38);
    const preview =
      state.cols >= 54
        ? `  ${truncateAnsi(ansi.fg.muted(sess.preview), previewAvail)}`
        : "";
    const row = `  ${pointer} ${marker} ${repoCol} ${meta}${preview}`;
    lines.push(
      selected
        ? ansi.bg.selected(fitLine(row, state.cols))
        : truncateAnsi(row, state.cols),
    );
  }

  if (sessions.length > start + maxVisible) {
    lines.push(
      truncateAnsi(
        ansi.fg.muted(`  ↓ ${sessions.length - (start + maxVisible)} more`),
        state.cols,
      ),
    );
  }

  lines.push(hairline(state.cols));
  lines.push(
    truncateAnsi(
      ansi.fg.muted("  ↑↓ select     enter resume     esc close"),
      state.cols,
    ),
  );
  return lines;
}

export interface ComposerVisualRow {
  text: string;
  start: number;
  end: number;
}

export interface ComposerLayout {
  rows: ComposerVisualRow[];
  cursorRow: number;
  cursorCol: number;
}

/**
 * Wraps multiline composer input into exact offset-tracked visual rows so long
 * prompts wrap naturally across multiple lines without horizontal scrolling.
 */
export function layoutComposer(
  text: string,
  cursor: number,
  availWidth: number,
): ComposerLayout {
  const avail = Math.max(8, availWidth);
  const clampedCursor = Math.max(0, Math.min(cursor, text.length));
  const rows: ComposerVisualRow[] = [];

  let lineStart = 0;
  while (lineStart <= text.length) {
    const nlIdx = text.indexOf("\n", lineStart);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx;

    if (lineEnd === lineStart) {
      rows.push({ text: "", start: lineStart, end: lineStart });
    } else {
      let segStart = lineStart;
      while (segStart < lineEnd) {
        if (lineEnd - segStart <= avail) {
          rows.push({
            text: text.slice(segStart, lineEnd),
            start: segStart,
            end: lineEnd,
          });
          break;
        }

        const windowSlice = text.slice(segStart, segStart + avail + 1);
        const lastSpace = windowSlice.lastIndexOf(" ");
        if (lastSpace > Math.floor(avail * 0.3)) {
          rows.push({
            text: text.slice(segStart, segStart + lastSpace),
            start: segStart,
            end: segStart + lastSpace,
          });
          segStart = segStart + lastSpace + 1;
          // If line ended right on that space, keep an empty continuation row for cursor
          if (segStart === lineEnd) {
            rows.push({ text: "", start: lineEnd, end: lineEnd });
          }
        } else {
          rows.push({
            text: text.slice(segStart, segStart + avail),
            start: segStart,
            end: segStart + avail,
          });
          segStart = segStart + avail;
        }
      }
    }

    if (nlIdx === -1) break;
    lineStart = nlIdx + 1;
  }

  let cursorRow = 0;
  let cursorCol = 0;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (clampedCursor >= row.start && clampedCursor <= row.end) {
      cursorRow = r;
      cursorCol = visibleLength(row.text.slice(0, clampedCursor - row.start));
      // If cursor equals the start of a subsequent hard-wrapped row, prefer that row
      const next = rows[r + 1];
      if (next && clampedCursor === next.start) {
        cursorRow = r + 1;
        cursorCol = 0;
      }
      break;
    }
  }

  return { rows, cursorRow, cursorCol };
}

function buildBottomDock(state: InlineRenderState): {
  lines: string[];
  cursor?: { row: number; col: number };
} {
  const lines: string[] = [];

  // 1. Clean `› ` multiline composer with natural soft-wrapping and blinking line cursor
  const prefixWidth = 2; // "› " or "  "
  const avail = Math.max(8, state.cols - prefixWidth - 1);
  const comp = layoutComposer(state.inputText, state.inputCursor, avail);

  const maxComposerRows = Math.max(4, Math.min(8, Math.floor(state.rows * 0.35)));
  let winStartRow = 0;
  if (comp.rows.length > maxComposerRows) {
    winStartRow = Math.max(
      0,
      Math.min(
        comp.cursorRow - maxComposerRows + 1,
        comp.rows.length - maxComposerRows,
      ),
    );
  }
  const visibleRows = comp.rows.slice(winStartRow, winStartRow + maxComposerRows);

  const caret =
    state.drawer === "onboarding" ||
    state.drawer === "config" ||
    state.drawer === "skills" ||
    state.drawer === "sessions" ||
    state.drawer === "workers" ||
    state.drawer === "inspect" ||
    state.drawer === "help" ||
    state.drawer === "providers" ||
    state.drawer === "repos"
      ? ansi.fg.muted("›")
      : ansi.fg.brightWhite("›");

  for (let i = 0; i < visibleRows.length; i++) {
    const absRow = winStartRow + i;
    const prefix = absRow === 0 ? `${caret} ` : "  ";
    const rowText = visibleRows[i].text;
    const display = rowText.length > 0 ? ansi.fg.brightWhite(rowText) : "";
    lines.push(`${prefix}${display}`);
  }

  const relCursorRow = comp.cursorRow - winStartRow;
  const relCursorCol = prefixWidth + comp.cursorCol;

  // 2. Unified contextual slot below composer:
  //    Priority 1: user-opened drawer (swaps in cleanly over live activity)
  //    Priority 2: live activity panel (tools / thinking / running workers, collapsible)
  //    Priority 3: quiet blank line + status footer
  let activeCursor: { row: number; col: number } | undefined;

  if (state.drawer === "onboarding" && state.onboarding && state.config) {
    const drawerOffset = lines.length;
    const obFrame = renderOnboardingFrame(
      state.onboarding,
      state.config,
      state.providers,
      state.cols,
    );
    lines.push(...obFrame.lines);
    if (obFrame.cursor) {
      activeCursor = {
        row: drawerOffset + obFrame.cursor.row,
        col: obFrame.cursor.col,
      };
    }
  } else if (state.drawer === "config") {
    lines.push(...renderConfigDrawer(state));
  } else if (state.drawer === "skills") {
    lines.push(...renderSkillsDrawer(state));
  } else if (state.drawer === "sessions") {
    lines.push(...renderSessionsDrawer(state));
  } else if (state.drawer === "welcome") {
    lines.push(...renderWelcomeDrawer(state));
  } else if (state.drawer === "slash") {
    lines.push(...renderSlashDrawer(state));
  } else if (state.drawer === "workers") {
    lines.push(...renderWorkersDrawer(state));
  } else if (state.drawer === "inspect") {
    lines.push(...renderInspectDrawer(state));
  } else if (state.drawer === "help") {
    lines.push(...renderHelpDrawer(state));
  } else if (state.drawer === "providers") {
    lines.push(...renderProvidersDrawer(state));
  } else if (state.drawer === "repos") {
    lines.push(...renderReposDrawer(state));
  } else if (!state.activityCollapsed && hasLiveActivity(state)) {
    lines.push(...renderActivityPanel(state));
  } else {
    lines.push("");
    lines.push(renderStatusFooter(state));
  }

  const showComposerCursor =
    state.drawer === "none" ||
    state.drawer === "slash" ||
    state.drawer === "welcome";

  if (showComposerCursor) {
    activeCursor = { row: relCursorRow, col: relCursorCol };
  }

  return { lines, cursor: activeCursor };
}

export function buildLiveFrame(state: InlineRenderState): ViewportFrame {
  const aboveLines: string[] = [];

  if (state.transcriptLines !== undefined) {
    aboveLines.push(...state.transcriptLines);
  } else if (state.bootBannerLines && state.bootBannerLines.length > 0) {
    aboveLines.push(...state.bootBannerLines);
  }

  if (state.leadingSpacer) {
    aboveLines.push("");
  }

  aboveLines.push(...renderStreamingReply(state));

  // Full-viewport sticky-bottom mode (alt-screen with trapped scroll)
  if (state.transcriptLines !== undefined) {
    const rows = Math.max(4, state.rows);
    let dock = buildBottomDock(state);
    const viewportHeight = Math.max(0, rows - dock.lines.length);
    const scroll = computeViewportScroll({
      totalLines: aboveLines.length,
      viewportHeight,
      scrollTop: state.transcriptScrollTop ?? 0,
      followBottom: state.followBottom ?? true,
      streamPinnedTop: state.streamPinnedTop ?? null,
    });

    // Rebuild dock with exact hiddenBelow count if it differs from passed state
    if ((state.heldStreamCount ?? 0) !== scroll.hiddenBelow) {
      dock = buildBottomDock({ ...state, heldStreamCount: scroll.hiddenBelow });
    }

    if (dock.lines.length >= rows) {
      const clampedDock = dock.lines.slice(0, rows).map((l) => truncateAnsi(l, state.cols));
      return {
        lines: clampedDock,
        cursor: dock.cursor
          ? { row: Math.min(rows - 1, dock.cursor.row), col: dock.cursor.col }
          : undefined,
        viewportHeight: 0,
        totalTranscriptLines: aboveLines.length,
        effectiveScrollTop: scroll.top,
        hiddenBelow: scroll.hiddenBelow,
      };
    }

    // Short content: flow naturally from row 0 until tall enough to pin to bottom
    if (aboveLines.length + dock.lines.length <= rows && scroll.top === 0) {
      const combined = [...aboveLines, ...dock.lines];
      return {
        lines: combined.map((l) => truncateAnsi(l, state.cols)),
        cursor: dock.cursor
          ? { row: aboveLines.length + dock.cursor.row, col: dock.cursor.col }
          : undefined,
        viewportHeight,
        totalTranscriptLines: aboveLines.length,
        effectiveScrollTop: 0,
        hiddenBelow: 0,
      };
    }

    // Tall content (or stream-anchored / scrolled): dock sticks to bottom of viewport
    const visibleAbove = aboveLines.slice(scroll.top, scroll.top + viewportHeight);
    while (visibleAbove.length < viewportHeight) {
      visibleAbove.push("");
    }
    const combined = [...visibleAbove, ...dock.lines];
    return {
      lines: combined.map((l) => truncateAnsi(l, state.cols)),
      cursor: dock.cursor
        ? { row: viewportHeight + dock.cursor.row, col: dock.cursor.col }
        : undefined,
      viewportHeight,
      totalTranscriptLines: aboveLines.length,
      effectiveScrollTop: scroll.top,
      hiddenBelow: scroll.hiddenBelow,
    };
  }

  // Compact inline frame mode (used by layout unit tests without transcriptLines)
  const dock = buildBottomDock(state);
  const combined = [...aboveLines, ...dock.lines];
  return {
    lines: combined.map((l) => truncateAnsi(l, state.cols)),
    cursor: dock.cursor
      ? { row: aboveLines.length + dock.cursor.row, col: dock.cursor.col }
      : undefined,
  };
}
