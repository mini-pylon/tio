import fs from "node:fs";
import path from "node:path";
import {
  expandHomePath,
  getUserConfigPath,
  listReposInRoot,
  suggestDefaultReposRoot,
} from "../config.ts";
import { getActiveProviderIds } from "../providers/index.ts";
import type {
  GitHubAuthInfo,
  ProviderAvailability,
  ProviderId,
  TioConfig,
  WorkerPermissionMode,
} from "../types.ts";
import { ansi, fitLine, hairline, truncateAnsi } from "./ansi.ts";

export type OnboardingStep =
  | "workspace"
  | "orchestrator"
  | "github"
  | "providers"
  | "review";

export const ONBOARDING_STEPS: readonly OnboardingStep[] = [
  "workspace",
  "orchestrator",
  "github",
  "providers",
  "review",
] as const;

export const ORCHESTRATOR_MODEL_PRESETS = [
  "claude-sonnet-4-6",
  "claude-opus-4-6",
  "claude-haiku-4-5",
] as const;

export const PERMISSION_MODES: readonly WorkerPermissionMode[] = [
  "auto",
  "read-only",
  "default",
] as const;

export interface OnboardingState {
  stepIndex: number;
  // Step 1: Workspace
  workspaceInput: string;
  workspaceCursor: number;
  // Step 2: Orchestrator
  orchestratorField: 0 | 1 | 2; // 0=apiKey, 1=model, 2=permissionMode
  editingApiKey: boolean;
  apiKeyInput: string;
  apiKeyCursor: number;
  model: string;
  permissionMode: WorkerPermissionMode;
  // Step 3: GitHub
  githubAuth: GitHubAuthInfo;
  githubUsernameInput: string;
  githubUsernameCursor: number;
  // Step 4: Providers
  providerIndex: number;
  providerEnabled: Record<ProviderId, boolean>;
  // Transient status banner inside wizard
  notice?: string;
  noticeTone?: "info" | "warn" | "ok";
}

export function createOnboardingState(
  config: TioConfig,
  githubAuth?: GitHubAuthInfo,
): OnboardingState {
  const initialGh: GitHubAuthInfo = githubAuth ?? {
    ghInstalled: false,
    ghPath: null,
    status: "checking",
  };
  const ghUser =
    config.github.username ??
    initialGh.username ??
    initialGh.gitUser ??
    "";

  const defaultRoot = config.reposRoot ?? suggestDefaultReposRoot(config.cwd);

  return {
    stepIndex: 0,
    workspaceInput: defaultRoot,
    workspaceCursor: defaultRoot.length,
    orchestratorField: 0,
    editingApiKey: false,
    apiKeyInput: "",
    apiKeyCursor: 0,
    model: config.orchestrator.model,
    permissionMode: config.workers.defaultPermissionMode,
    githubAuth: initialGh,
    githubUsernameInput: ghUser,
    githubUsernameCursor: ghUser.length,
    providerIndex: 0,
    providerEnabled: {
      claude: config.providers.claude.enabled !== false,
      codex: config.providers.codex.enabled !== false,
      grok: config.providers.grok.enabled !== false,
      google: config.providers.google.enabled !== false,
    },
  };
}

export function currentOnboardingStep(ob: OnboardingState): OnboardingStep {
  return ONBOARDING_STEPS[ob.stepIndex] ?? "workspace";
}

export function inspectWorkspacePath(raw: string): {
  resolved: string;
  exists: boolean;
  isDir: boolean;
  isGitRepo: boolean;
} {
  const trimmed = raw.trim() || process.cwd();
  const resolved = path.resolve(expandHomePath(trimmed));
  try {
    const stat = fs.statSync(resolved);
    const isDir = stat.isDirectory();
    const isGitRepo = isDir && fs.existsSync(path.join(resolved, ".git"));
    return { resolved, exists: true, isDir, isGitRepo };
  } catch {
    return { resolved, exists: false, isDir: false, isGitRepo: false };
  }
}

function maskKey(key: string): string {
  if (!key) return "";
  if (key.length <= 10) return "•".repeat(key.length);
  return `${key.slice(0, 7)}${"•".repeat(Math.min(12, key.length - 11))}${key.slice(-4)}`;
}

function renderEditableField(
  value: string,
  cursor: number,
  maxWidth: number,
  active: boolean,
  placeholder: string,
  mask = false,
): { text: string; cursorOffset: number } {
  const display = mask ? "•".repeat(value.length) : value;
  const avail = Math.max(8, maxWidth);
  const clampedCursor = Math.max(0, Math.min(cursor, display.length));
  const winStart = clampedCursor >= avail ? clampedCursor - avail + 1 : 0;
  const slice = display.slice(winStart, winStart + avail);
  const rel = clampedCursor - winStart;

  if (!active) {
    return {
      text: slice.length > 0 ? ansi.fg.softWhite(slice) : ansi.fg.muted(placeholder),
      cursorOffset: rel,
    };
  }
  if (slice.length === 0) {
    return { text: ansi.fg.muted(placeholder), cursorOffset: 0 };
  }
  return { text: ansi.fg.brightWhite(slice), cursorOffset: rel };
}

function renderStepHeader(ob: OnboardingState, cols: number): string {
  const labels: Record<OnboardingStep, string> = {
    workspace: "Repos Root",
    orchestrator: "Orchestrator",
    github: "GitHub",
    providers: "Providers",
    review: "Review",
  };
  const tabs = ONBOARDING_STEPS.map((s, idx) => {
    const label = labels[s];
    if (idx === ob.stepIndex) return ansi.bold(ansi.fg.brightWhite(`[${label}]`));
    if (idx < ob.stepIndex) return ansi.fg.green(label);
    return ansi.fg.muted(label);
  }).join("  ");

  const title = ansi.bold(
    ansi.fg.brightWhite(`Setup ${ob.stepIndex + 1}/${ONBOARDING_STEPS.length}`),
  );
  return truncateAnsi(`  ${title}   ${tabs}`, cols);
}

export function renderOnboardingFrame(
  ob: OnboardingState,
  config: TioConfig,
  providers: readonly ProviderAvailability[],
  cols: number,
): { lines: string[]; cursor?: { row: number; col: number } } {
  const step = currentOnboardingStep(ob);
  const lines: string[] = [
    hairline(cols),
    renderStepHeader(ob, cols),
    "",
  ];
  let cursorPos: { row: number; col: number } | undefined;

  if (step === "workspace") {
    const info = inspectWorkspacePath(ob.workspaceInput);
    lines.push(
      `  ${ansi.fg.softWhite("Set your repos root (sessions scope to launch dir; root is used from ~ & /repo):")}`,
    );
    lines.push("");
    const field = renderEditableField(
      ob.workspaceInput,
      ob.workspaceCursor,
      cols - 8,
      true,
      suggestDefaultReposRoot(config.cwd),
    );
    const fieldRow = lines.length;
    lines.push(`  ${ansi.fg.brightWhite("›")} ${field.text}`);
    cursorPos = { row: fieldRow, col: 4 + field.cursorOffset };
    lines.push("");
    if (info.exists && info.isDir) {
      const repos = listReposInRoot(info.resolved);
      const gitCount = repos.filter((r) => r.isGitRepo).length;
      const meta = info.isGitRepo
        ? " · git repository"
        : gitCount > 0
          ? ` · ${gitCount} git repo${gitCount === 1 ? "" : "s"} found`
          : repos.length > 0
            ? ` · ${repos.length} folder${repos.length === 1 ? "" : "s"}`
            : "";
      lines.push(
        truncateAnsi(
          `  ${ansi.fg.green("●")} ${ansi.fg.muted(`${info.resolved}${meta}`)}`,
          cols,
        ),
      );
    } else if (info.exists && !info.isDir) {
      lines.push(
        truncateAnsi(
          `  ${ansi.fg.red("✗")} ${ansi.fg.red("Path exists but is not a directory")}`,
          cols,
        ),
      );
    } else {
      lines.push(
        truncateAnsi(
          `  ${ansi.fg.yellow("◐")} ${ansi.fg.muted(`${info.resolved} (will be created when saved)`)}`,
          cols,
        ),
      );
    }
  } else if (step === "orchestrator") {
    lines.push(
      `  ${ansi.fg.softWhite("Configure the interactive orchestrator (uses Anthropic API tokens):")}`,
    );
    lines.push("");

    // Row 0: API Key
    const keySelected = ob.orchestratorField === 0;
    const keyPointer = keySelected ? ansi.bold(ansi.fg.brightWhite("›")) : " ";
    let keySummary: string;
    let keyCursorOffset: number | null = null;
    if (ob.editingApiKey) {
      const f = renderEditableField(
        ob.apiKeyInput,
        ob.apiKeyCursor,
        cols - 26,
        true,
        "paste sk-ant-... (empty keeps env)",
        true,
      );
      keySummary = f.text;
      keyCursorOffset = f.cursorOffset;
    } else if (ob.apiKeyInput.trim()) {
      keySummary = `${ansi.fg.green("●")} ${ansi.fg.softWhite(`new key (${maskKey(ob.apiKeyInput.trim())})`)}`;
    } else if (config.orchestrator.apiKeySource === "env") {
      keySummary = `${ansi.fg.green("●")} ${ansi.fg.softWhite("using ANTHROPIC_API_KEY from env")}`;
    } else if (config.orchestrator.apiKeySource === "config" && config.orchestrator.apiKey) {
      keySummary = `${ansi.fg.green("●")} ${ansi.fg.softWhite(`saved (${maskKey(config.orchestrator.apiKey)})`)}`;
    } else {
      keySummary = `${ansi.fg.yellow("◐")} ${ansi.fg.muted("not set — press Enter to paste key or set ANTHROPIC_API_KEY")}`;
    }
    const row0Index = lines.length;
    const row0 = `  ${keyPointer} ${ansi.fg.softWhite("Anthropic API key".padEnd(20))} ${keySummary}`;
    lines.push(keySelected && !ob.editingApiKey ? ansi.bg.selected(fitLine(row0, cols)) : truncateAnsi(row0, cols));
    if (keyCursorOffset !== null) {
      cursorPos = { row: row0Index, col: 25 + keyCursorOffset };
    }

    // Row 1: Model
    const modelSelected = ob.orchestratorField === 1;
    const modelPointer = modelSelected ? ansi.bold(ansi.fg.brightWhite("›")) : " ";
    const modelChoices = ORCHESTRATOR_MODEL_PRESETS.map((m) =>
      m === ob.model
        ? ansi.bold(ansi.fg.brightWhite(`[${m.replace(/^claude-/, "")}]`))
        : ansi.fg.muted(m.replace(/^claude-/, "")),
    ).join("  ");
    const row1 = `  ${modelPointer} ${ansi.fg.softWhite("Orchestrator model".padEnd(20))} ${modelChoices}`;
    lines.push(modelSelected ? ansi.bg.selected(fitLine(row1, cols)) : truncateAnsi(row1, cols));

    // Row 2: Worker Permission Mode
    const permSelected = ob.orchestratorField === 2;
    const permPointer = permSelected ? ansi.bold(ansi.fg.brightWhite("›")) : " ";
    const permChoices = PERMISSION_MODES.map((m) =>
      m === ob.permissionMode
        ? ansi.bold(ansi.fg.brightWhite(`[${m}]`))
        : ansi.fg.muted(m),
    ).join("  ");
    const row2 = `  ${permPointer} ${ansi.fg.softWhite("Run permissions".padEnd(20))} ${permChoices}`;
    lines.push(permSelected ? ansi.bg.selected(fitLine(row2, cols)) : truncateAnsi(row2, cols));

    lines.push("");
    lines.push(
      ansi.fg.muted(
        "  Saved API keys are written with mode 0600 and stripped from subscription run envs.",
      ),
    );
  } else if (step === "github") {
    lines.push(
      `  ${ansi.fg.softWhite("Connect your GitHub account for repo workflows and PR context:")}`,
    );
    lines.push("");

    const gh = ob.githubAuth;
    if (gh.status === "checking") {
      lines.push(`  ${ansi.fg.subtle("◌")} ${ansi.fg.muted("Checking gh CLI login status...")}`);
    } else if (gh.status === "authenticated") {
      lines.push(
        `  ${ansi.fg.green("●")} ${ansi.fg.softWhite(`gh CLI signed in as @${gh.username ?? "unknown"}`)} ${ansi.fg.muted(`(${gh.host ?? "github.com"})`)}`,
      );
    } else if (gh.status === "unauthenticated") {
      lines.push(
        `  ${ansi.fg.yellow("◐")} ${ansi.fg.yellow("gh CLI installed, not signed in")} ${ansi.fg.muted("— press Ctrl+L to run `gh auth login`")}`,
      );
    } else {
      lines.push(
        `  ${ansi.fg.hairline("○")} ${ansi.fg.muted("gh CLI not found — install with `brew install gh`, or enter username below")}`,
      );
    }

    lines.push("");
    const ghField = renderEditableField(
      ob.githubUsernameInput,
      ob.githubUsernameCursor,
      cols - 22,
      true,
      "github-username (optional)",
    );
    const ghRow = lines.length;
    lines.push(`  ${ansi.fg.muted("GitHub handle:")} ${ansi.fg.brightWhite("›")} ${ghField.text}`);
    cursorPos = { row: ghRow, col: 19 + ghField.cursorOffset };
    if (gh.ghInstalled) {
      lines.push("");
      lines.push(
        ansi.fg.muted("  Press Ctrl+L to sign in or switch accounts via `gh auth login`."),
      );
    }
  } else if (step === "providers") {
    lines.push(
      `  ${ansi.fg.softWhite("Include/exclude subscription providers and sign in to any missing ones:")}`,
    );
    lines.push("");

    const activeIds = getActiveProviderIds(config);
    const idx = Math.max(0, Math.min(ob.providerIndex, activeIds.length - 1));
    for (let i = 0; i < activeIds.length; i++) {
      const id = activeIds[i];
      const p = providers.find((item) => item.id === id);
      if (!p) continue;
      const selected = i === idx;
      const enabled = ob.providerEnabled[id];
      const pointer = selected ? ansi.bold(ansi.fg.brightWhite("›")) : " ";
      const box = enabled ? ansi.fg.green("[x]") : ansi.fg.muted("[ ]");
      const tag = p.id === "google" ? `google (${p.binary})` : p.id;
      const nameStr = enabled
        ? selected
          ? ansi.bold(ansi.fg.brightWhite(tag.padEnd(13)))
          : ansi.fg.softWhite(tag.padEnd(13))
        : ansi.fg.muted(tag.padEnd(13));

      let statusStr: string;
      if (p.authStatus === "authenticated") {
        statusStr = `${ansi.fg.green("● signed in")}${p.authDetail ? ansi.fg.muted(` (${p.authDetail})`) : ""}`;
      } else if (p.authStatus === "unauthenticated") {
        statusStr = `${ansi.fg.yellow("◐ not signed in")} ${ansi.fg.muted("— press l to sign in")}`;
      } else if (p.authStatus === "checking") {
        statusStr = ansi.fg.muted("◌ checking...");
      } else if (p.authStatus === "unknown") {
        statusStr = ansi.fg.muted("● installed (press l to login)");
      } else {
        statusStr = `${ansi.fg.hairline("○ not installed")} ${ansi.fg.muted(`— ${p.installHint}`)}`;
      }

      const row = `  ${pointer} ${box} ${nameStr} ${statusStr}`;
      lines.push(selected ? ansi.bg.selected(fitLine(row, cols)) : truncateAnsi(row, cols));
    }
  } else if (step === "review") {
    const ws = inspectWorkspacePath(ob.workspaceInput);
    const activeIds = getActiveProviderIds(config);
    const included = activeIds.filter((id) => ob.providerEnabled[id]);
    const excluded = activeIds.filter((id) => !ob.providerEnabled[id]);
    const keyStatus = ob.apiKeyInput.trim()
      ? `saving key (${maskKey(ob.apiKeyInput.trim())})`
      : config.orchestrator.apiKeySource === "env"
        ? "ANTHROPIC_API_KEY (env)"
        : config.orchestrator.apiKeySource === "config"
          ? "saved in config"
          : "not set (/spawn still works)";

    lines.push(`  ${ansi.fg.softWhite("Ready to save configuration to")} ${ansi.fg.muted(getUserConfigPath())}`);
    lines.push("");
    lines.push(truncateAnsi(`  ${ansi.fg.muted("Repos root:  ")} ${ansi.fg.brightWhite(ws.resolved)}`, cols));
    lines.push(truncateAnsi(`  ${ansi.fg.muted("Session cwd: ")} ${ansi.fg.softWhite(config.cwd)}`, cols));
    lines.push(truncateAnsi(`  ${ansi.fg.muted("Orchestrator:")} ${ansi.fg.softWhite(`${ob.model} · ${keyStatus} · permissions=${ob.permissionMode}`)}`, cols));
    lines.push(truncateAnsi(`  ${ansi.fg.muted("GitHub:      ")} ${ansi.fg.softWhite(ob.githubUsernameInput.trim() ? `@${ob.githubUsernameInput.trim().replace(/^@/, "")}` : "not configured")}`, cols));
    lines.push(truncateAnsi(`  ${ansi.fg.muted("Included:    ")} ${ansi.fg.green(included.length ? included.map((id) => (id === "google" ? "google (agy)" : id)).join(", ") : "none")}`, cols));
    if (excluded.length > 0) {
      lines.push(truncateAnsi(`  ${ansi.fg.muted("Excluded:    ")} ${ansi.fg.muted(excluded.map((id) => (id === "google" ? "google (agy)" : id)).join(", "))}`, cols));
    }
  }

  if (ob.notice) {
    lines.push("");
    const color =
      ob.noticeTone === "ok"
        ? ansi.fg.green
        : ob.noticeTone === "warn"
          ? ansi.fg.yellow
          : ansi.fg.muted;
    lines.push(truncateAnsi(`  ${color(ob.notice)}`, cols));
  }

  lines.push(hairline(cols));

  let hint: string;
  if (step === "workspace") {
    hint = "  enter next     tab next     esc skip setup";
  } else if (step === "orchestrator") {
    hint = ob.editingApiKey
      ? "  enter confirm key     esc cancel edit"
      : "  ↑↓ field     space/←→ change     enter edit/next     tab next     shift+tab back     esc skip";
  } else if (step === "github") {
    hint = "  ctrl+l gh auth login     enter next     shift+tab back     esc skip";
  } else if (step === "providers") {
    hint = "  ↑↓ select     space include/exclude     l login     r refresh     enter next     shift+tab back";
  } else {
    hint = "  enter save & start     shift+tab back     esc cancel";
  }
  lines.push(truncateAnsi(ansi.fg.muted(hint), cols));

  return { lines, cursor: cursorPos };
}

export function renderOnboardingDrawer(
  ob: OnboardingState,
  config: TioConfig,
  providers: readonly ProviderAvailability[],
  cols: number,
): string[] {
  return renderOnboardingFrame(ob, config, providers, cols).lines;
}
