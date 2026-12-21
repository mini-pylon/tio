import { spawnSync } from "node:child_process";
import type { ProviderAvailability, ProviderId } from "./types.ts";

export interface SweepLensDef {
  id: string;
  label: string;
  focus: string;
}

export const SWEEP_LENSES: readonly SweepLensDef[] = [
  {
    id: "races",
    label: "Concurrency & state races",
    focus:
      "Implicit state machines, stale async callbacks, unmount/abort races, non-atomic writes, and timer/process lifecycle leaks.",
  },
  {
    id: "a11y",
    label: "Accessibility & contrast",
    focus:
      "Keyboard focus order, ARIA labels/roles, color contrast, interactive hit targets, and reduced-motion handling.",
  },
  {
    id: "overflow",
    label: "Layout, narrow panes & edge states",
    focus:
      "Narrow viewport wrapping/clipping, long string truncation, empty/loading/error states, and z-index/scroll trapping.",
  },
  {
    id: "errors",
    label: "Failure modes & error handling",
    focus:
      "Swallowed errors, unbounded waits/timeouts, partial failure rollback, silent fallbacks, and unhelpful error messages.",
  },
  {
    id: "security",
    label: "Trust boundaries & input validation",
    focus:
      "Command/path injection, untrusted project configs, leaked secrets/env vars, and unvalidated external input.",
  },
  {
    id: "copy",
    label: "Copy, hierarchy & UI restraint",
    focus:
      "Filler microcopy, inconsistent terminology, redundant chrome/borders, and unmotivated visual clutter.",
  },
] as const;

export function findSweepLens(raw: string): SweepLensDef | undefined {
  const key = raw.trim().toLowerCase();
  if (!key) return undefined;
  return SWEEP_LENSES.find(
    (l) => l.id === key || l.id.startsWith(key) || l.label.toLowerCase().includes(key),
  );
}

/**
 * Picks the best available cross-family provider (preferring non-Claude providers
 * so review/sweep runs get genuine cross-family perspective relative to the Claude orchestrator).
 */
export function pickCrossFamilyProvider(
  providers: readonly ProviderAvailability[],
  preferOrder: readonly ProviderId[] = ["codex", "google", "grok", "claude"],
): ProviderId | null {
  const isReady = (p: ProviderAvailability) =>
    p.enabled && p.available && p.authStatus !== "unauthenticated";

  // 1. Prefer signed-in providers in cross-family order
  for (const id of preferOrder) {
    const found = providers.find((p) => p.id === id && isReady(p) && p.authStatus === "authenticated");
    if (found) return found.id;
  }
  // 2. Fallback to any available enabled provider
  for (const id of preferOrder) {
    const found = providers.find((p) => p.id === id && isReady(p));
    if (found) return found.id;
  }
  return null;
}

function readGitDiffStat(cwd: string, base?: string): string {
  const args = base
    ? ["diff", "--stat", `${base}...HEAD`]
    : ["status", "--short"];
  try {
    const res = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim().split(/\r?\n/).slice(0, 40).join("\n");
    }
  } catch {
    // ignore non-git workspaces
  }
  return "";
}

export function buildReviewBrief(
  cwd: string,
  base?: string,
): { name: string; prompt: string; base?: string } {
  const cleanBase = base?.trim() || undefined;
  const stat = readGitDiffStat(cwd, cleanBase);
  const scopeDesc = cleanBase
    ? `changes since \`${cleanBase}\` (\`git diff ${cleanBase}...HEAD\`)`
    : "uncommitted and recently changed code in this workspace (`git diff` / `git diff --cached`, or recent commits if the tree is clean)";

  const lines = [
    `Perform a sharp, read-only cross-family code and craft review of ${scopeDesc}.`,
    "",
    "Requirements:",
    "- Inspect the actual files and diff before making claims — verify every finding in code.",
    "- Return the top 5 highest-leverage issues or improvements ranked by real impact (bugs, edge states, race conditions, security/trust boundaries, or visual/UX craft flaws).",
    "- Cite exact file paths and line numbers for every finding, explain the concrete failure mode, and give the tightest fix.",
    "- Skip style nitpicks, boilerplate praise, and speculative issues you did not verify.",
  ];

  if (stat) {
    lines.push("", "Workspace change overview:", stat);
  }

  return {
    name: cleanBase ? `review vs ${cleanBase}` : "cross-family review",
    prompt: lines.join("\n"),
    base: cleanBase,
  };
}

export function buildSweepBrief(
  lensInput: string,
  scope?: string,
): { name: string; lensLabel: string; prompt: string } {
  const matched = findSweepLens(lensInput);
  const lensId = matched?.id ?? lensInput.trim();
  const lensLabel = matched?.label ?? lensInput.trim();
  const focus =
    matched?.focus ??
    `All concrete defects, edge cases, and fragile assumptions related to "${lensInput.trim()}".`;
  const cleanScope = scope?.trim();

  const lines = [
    `Run a focused read-only codebase defect sweep through one lens: **${lensLabel}**.`,
    `Lens focus: ${focus}`,
    ...(cleanScope ? [`Target scope: \`${cleanScope}\``] : []),
    "",
    "Requirements:",
    "- Read the relevant source files directly and verify every single finding in code.",
    "- Do NOT edit any files. Return a ranked list of confirmed defects only (with exact file paths, line numbers, trigger condition, and minimal fix).",
    "- If a suspected issue is already guarded in code, drop it.",
  ];

  return {
    name: `sweep: ${lensId}`,
    lensLabel,
    prompt: lines.join("\n"),
  };
}
