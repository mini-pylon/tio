import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface KnobChange {
  key: string;
  previous?: unknown;
  current: unknown;
  kind: "changed" | "added" | "removed" | "current";
}

export interface KnobsInspection {
  filePath: string;
  relPath: string;
  trackedInGit: boolean;
  hasBaseline: boolean;
  changes: KnobChange[];
  rawCurrent: Record<string, unknown>;
}

function flattenObject(
  obj: unknown,
  prefix = "",
  out: Record<string, unknown> = {},
): Record<string, unknown> {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    if (prefix) out[prefix] = obj;
    return out;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      flattenObject(v, full, out);
    } else {
      out[full] = v;
    }
  }
  return out;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function findKnobsValuesFile(
  cwd: string,
  explicitPath?: string,
): string | null {
  if (explicitPath?.trim()) {
    const resolved = path.resolve(cwd, explicitPath.trim());
    return fs.existsSync(resolved) ? resolved : null;
  }

  const rootCandidate = path.join(cwd, "knobs.values.json");
  if (fs.existsSync(rootCandidate)) return rootCandidate;

  // Check common shallow subdirs (e.g. fixtures/studio-landing/knobs.values.json)
  for (const sub of ["fixtures", "src", "app", "web"]) {
    const subDir = path.join(cwd, sub);
    try {
      const direct = path.join(subDir, "knobs.values.json");
      if (fs.existsSync(direct)) return direct;
      for (const entry of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const nested = path.join(subDir, entry.name, "knobs.values.json");
        if (fs.existsSync(nested)) return nested;
      }
    } catch {
      // ignore missing dirs
    }
  }

  return null;
}

function readGitHeadJson(
  cwd: string,
  relPath: string,
): { tracked: boolean; data: Record<string, unknown> | null } {
  const normalizedRel = relPath.split(path.sep).join("/");
  try {
    const res = spawnSync("git", ["show", `HEAD:${normalizedRel}`], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0 || !res.stdout.trim()) {
      return { tracked: false, data: null };
    }
    const parsed = JSON.parse(res.stdout);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { tracked: true, data: parsed as Record<string, unknown> };
    }
    return { tracked: true, data: null };
  } catch {
    return { tracked: false, data: null };
  }
}

export function inspectKnobsDiff(
  cwd: string,
  explicitPath?: string,
): { ok: true; info: KnobsInspection } | { ok: false; error: string } {
  const filePath = findKnobsValuesFile(cwd, explicitPath);
  if (!filePath) {
    return {
      ok: false,
      error: "No knobs.values.json found in this workspace.",
    };
  }

  let rawCurrent: Record<string, unknown>;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `${filePath} is not a JSON object.` };
    }
    rawCurrent = parsed as Record<string, unknown>;
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const relPath = path.relative(cwd, filePath) || path.basename(filePath);
  const head = readGitHeadJson(cwd, relPath);
  const flatCur = flattenObject(rawCurrent);

  const changes: KnobChange[] = [];
  if (head.tracked && head.data) {
    const flatPrev = flattenObject(head.data);
    const keys = Array.from(
      new Set([...Object.keys(flatPrev), ...Object.keys(flatCur)]),
    ).sort();
    for (const key of keys) {
      const hasPrev = Object.prototype.hasOwnProperty.call(flatPrev, key);
      const hasCur = Object.prototype.hasOwnProperty.call(flatCur, key);
      if (hasPrev && !hasCur) {
        changes.push({ key, previous: flatPrev[key], current: undefined, kind: "removed" });
      } else if (!hasPrev && hasCur) {
        changes.push({ key, current: flatCur[key], kind: "added" });
      } else if (!deepEqual(flatPrev[key], flatCur[key])) {
        changes.push({
          key,
          previous: flatPrev[key],
          current: flatCur[key],
          kind: "changed",
        });
      }
    }
  } else {
    for (const key of Object.keys(flatCur).sort()) {
      changes.push({ key, current: flatCur[key], kind: "current" });
    }
  }

  return {
    ok: true,
    info: {
      filePath,
      relPath,
      trackedInGit: head.tracked,
      hasBaseline: head.tracked && head.data !== null,
      changes,
      rawCurrent,
    },
  };
}

export function formatKnobsSummary(info: KnobsInspection): string {
  const fmtVal = (v: unknown) => JSON.stringify(v);
  if (info.hasBaseline && info.changes.length === 0) {
    return `${info.relPath}: no changes vs git HEAD.`;
  }
  const header = info.hasBaseline
    ? `${info.relPath} (${info.changes.length} change${info.changes.length === 1 ? "" : "s"} vs HEAD):`
    : `${info.relPath} (${info.changes.length} saved value${info.changes.length === 1 ? "" : "s"}):`;

  const lines = info.changes.slice(0, 24).map((c) => {
    if (c.kind === "changed") return `  ${c.key}: ${fmtVal(c.previous)} → ${fmtVal(c.current)}`;
    if (c.kind === "added") return `  + ${c.key}: ${fmtVal(c.current)}`;
    if (c.kind === "removed") return `  - ${c.key}: ${fmtVal(c.previous)}`;
    return `  ${c.key}: ${fmtVal(c.current)}`;
  });
  if (info.changes.length > 24) {
    lines.push(`  … +${info.changes.length - 24} more`);
  }
  return [header, ...lines].join("\n");
}

export function buildKnobsApplyPrompt(info: KnobsInspection): string {
  return [
    `Bake the saved prototype dial choices from \`${info.relPath}\` cleanly into the project's source CSS, design tokens, or defaults.`,
    "",
    formatKnobsSummary(info),
    "",
    "Inspect where these controls map in the codebase, apply the exact updated values cleanly (preserving the project's grammar and tokens), and summarize what you updated.",
  ].join("\n");
}

export function revertKnobsFile(
  cwd: string,
  explicitPath?: string,
): { ok: true; relPath: string } | { ok: false; error: string } {
  const filePath = findKnobsValuesFile(cwd, explicitPath);
  if (!filePath) {
    return { ok: false, error: "No knobs.values.json found in this workspace." };
  }
  const relPath = path.relative(cwd, filePath) || path.basename(filePath);
  const res = spawnSync("git", ["checkout", "--", relPath], {
    cwd,
    encoding: "utf8",
    timeout: 4000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    return {
      ok: false,
      error: res.stderr.trim() || `Could not revert ${relPath} from git HEAD.`,
    };
  }
  return { ok: true, relPath };
}
