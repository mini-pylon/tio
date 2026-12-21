import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findKnobsValuesFile, inspectKnobsDiff } from "../knobs.ts";
import type { WorkerRecord } from "../types.ts";
import { formatElapsed } from "../workers/manager.ts";
import type {
  CompareRunSnapshot,
  EvalBenchFinding,
  EvalBenchReport,
} from "./bridge.ts";

// ---------------------------------------------------------------------------
// Compare Surface Engine (Run Divergence Deck)
// ---------------------------------------------------------------------------

function readWorktreeDiffInfo(cwd: string): {
  diffStat: string;
  changedFiles: string[];
} {
  try {
    const stat = spawnSync("git", ["diff", "--stat", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const names = spawnSync("git", ["status", "--short"], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const diffStat =
      stat.status === 0 && stat.stdout.trim()
        ? stat.stdout
            .trim()
            .split(/\r?\n/)
            .slice(-1)[0]
            ?.trim() ?? ""
        : "";
    const changedFiles =
      names.status === 0 && names.stdout.trim()
        ? names.stdout
            .trim()
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(0, 24)
        : [];
    return { diffStat, changedFiles };
  } catch {
    return { diffStat: "", changedFiles: [] };
  }
}

export function buildCompareRunSnapshot(worker: WorkerRecord): CompareRunSnapshot {
  const dir = worker.worktreePath || worker.cwd;
  const gitInfo = readWorktreeDiffInfo(dir);
  const summarySource =
    worker.finalOutput.trim() ||
    worker.logs
      .filter((l) => l.kind === "text" || l.kind === "result")
      .slice(-8)
      .map((l) => l.text)
      .join("\n")
      .trim() ||
    (worker.error ? `Error: ${worker.error}` : "(no output yet)");

  return {
    id: worker.id,
    name: worker.name,
    provider: worker.provider,
    role: worker.role,
    status: worker.status,
    branch: worker.branch,
    worktreePath: worker.worktreePath,
    cwd: worker.cwd,
    elapsed: formatElapsed(worker),
    diffStat: worker.diffSummary || gitInfo.diffStat || "no diff stat yet",
    changedFiles: gitInfo.changedFiles,
    summary: summarySource.slice(0, 1600),
  };
}

// ---------------------------------------------------------------------------
// Knobs Bench Engine (Interactive Terminal Dial Deck)
// ---------------------------------------------------------------------------

export type KnobControlType = "number" | "boolean" | "string";

export interface KnobControlItem {
  /** Dot-separated path in knobs.values.json */
  key: string;
  type: KnobControlType;
  value: number | boolean | string;
  baseline?: unknown;
  step?: number;
}

export interface KnobsDeckState {
  filePath: string;
  relPath: string;
  rawObject: Record<string, unknown>;
  items: KnobControlItem[];
  dirty: boolean;
}

function inferNumericStep(val: number): number {
  const abs = Math.abs(val);
  if (!Number.isInteger(val) || (abs > 0 && abs < 1)) return 0.05;
  if (abs <= 10) return 1;
  if (abs <= 120) return 2;
  return 10;
}

function roundFloat(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function loadKnobsDeck(
  cwd: string,
  explicitPath?: string,
): { ok: true; deck: KnobsDeckState } | { ok: false; error: string } {
  const inspected = inspectKnobsDiff(cwd, explicitPath);
  if (!inspected.ok) return inspected;

  const { info } = inspected;
  const baselineByKey = new Map<string, unknown>();
  if (info.hasBaseline) {
    for (const ch of info.changes) {
      if (ch.kind === "changed") baselineByKey.set(ch.key, ch.previous);
    }
  }

  const items: KnobControlItem[] = [];
  const walk = (obj: Record<string, unknown>, prefix = "") => {
    for (const [k, v] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        walk(v as Record<string, unknown>, fullKey);
      } else if (typeof v === "number" && Number.isFinite(v)) {
        items.push({
          key: fullKey,
          type: "number",
          value: v,
          baseline: baselineByKey.has(fullKey) ? baselineByKey.get(fullKey) : v,
          step: inferNumericStep(v),
        });
      } else if (typeof v === "boolean") {
        items.push({
          key: fullKey,
          type: "boolean",
          value: v,
          baseline: baselineByKey.has(fullKey) ? baselineByKey.get(fullKey) : v,
        });
      } else if (typeof v === "string") {
        items.push({
          key: fullKey,
          type: "string",
          value: v,
          baseline: baselineByKey.has(fullKey) ? baselineByKey.get(fullKey) : v,
        });
      }
    }
  };
  walk(info.rawCurrent);

  return {
    ok: true,
    deck: {
      filePath: info.filePath,
      relPath: info.relPath,
      rawObject: structuredClone(info.rawCurrent),
      items,
      dirty: false,
    },
  };
}

function setNestedValue(
  obj: Record<string, unknown>,
  dotKey: string,
  value: unknown,
): void {
  const parts = dotKey.split(".");
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!cur[part] || typeof cur[part] !== "object" || Array.isArray(cur[part])) {
      cur[part] = {};
    }
    cur = cur[part] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

export function adjustKnobItem(
  deck: KnobsDeckState,
  index: number,
  delta: -1 | 1,
  coarse = false,
): boolean {
  const item = deck.items[index];
  if (!item) return false;
  if (item.type === "boolean") {
    item.value = !item.value;
    setNestedValue(deck.rawObject, item.key, item.value);
    deck.dirty = true;
    return true;
  }
  if (item.type === "number") {
    const baseStep = item.step ?? 1;
    const step = coarse ? baseStep * 5 : baseStep;
    item.value = roundFloat((item.value as number) + delta * step);
    setNestedValue(deck.rawObject, item.key, item.value);
    deck.dirty = true;
    return true;
  }
  return false;
}

export function setKnobStringValue(
  deck: KnobsDeckState,
  index: number,
  nextVal: string,
): boolean {
  const item = deck.items[index];
  if (!item) return false;
  if (item.type === "number") {
    const parsed = Number(nextVal.trim());
    if (!Number.isFinite(parsed)) return false;
    item.value = parsed;
  } else if (item.type === "boolean") {
    item.value = /^(true|1|on|yes)$/i.test(nextVal.trim());
  } else {
    item.value = nextVal;
  }
  setNestedValue(deck.rawObject, item.key, item.value);
  deck.dirty = true;
  return true;
}

export function saveKnobsDeck(deck: KnobsDeckState): string {
  const dir = path.dirname(deck.filePath);
  const tmp = path.join(dir, `.${path.basename(deck.filePath)}.tmp-${process.pid}`);
  fs.writeFileSync(tmp, JSON.stringify(deck.rawObject, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, deck.filePath);
  deck.dirty = false;
  return deck.filePath;
}

export function hasKnobsFile(cwd: string, explicitPath?: string): boolean {
  return Boolean(findKnobsValuesFile(cwd, explicitPath));
}

// ---------------------------------------------------------------------------
// Eval Surface Engine (Visual Eval Checklist)
// ---------------------------------------------------------------------------

export function formatEvalFixPrompt(
  report: EvalBenchReport,
  selected: readonly EvalBenchFinding[],
  note?: string,
): string {
  const items = selected.length > 0 ? selected : report.findings;
  const lines = [
    `Fix the following visual eval finding${items.length === 1 ? "" : "s"} from \`${report.targetLabel}\` (run ${report.runId}):`,
    "",
  ];
  items.forEach((f, idx) => {
    lines.push(
      `${idx + 1}. **[${f.severity}/${f.status}] ${f.title}** (${f.identity})`,
    );
    if (f.details.trim()) {
      lines.push(`   ${f.details.trim()}`);
    }
  });
  if (note?.trim()) {
    lines.push("", `Operator note: ${note.trim()}`);
  }
  lines.push(
    "",
    "Apply the cleanest in-grammar fix and verify with `studio_eval` if appropriate.",
  );
  return lines.join("\n");
}
