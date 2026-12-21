import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Rgb } from "./banner-config.ts";
import { SPINNER_CONFIG, type SpinnerDesignConfig } from "./spinner-config.ts";

function getUserConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "tio");
}

function getBundledSpinnerPatchesPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(thisDir, "spinner-patches.json");
}

export function getUserSpinnerConfigPath(): string {
  return path.join(getUserConfigDir(), "spinner-config.json");
}

export function loadSpinnerConfigOverride(
  filePath = getUserSpinnerConfigPath(),
): SpinnerDesignConfig {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<SpinnerDesignConfig>;
    if (
      parsed &&
      typeof parsed.style === "string" &&
      Array.isArray(parsed.stops) &&
      Array.isArray(parsed.accent)
    ) {
      return cloneConfig({ ...SPINNER_CONFIG, ...parsed } as SpinnerDesignConfig);
    }
  } catch {
    // fall back to bundled default
  }
  return cloneConfig(SPINNER_CONFIG);
}

export function saveSpinnerConfigOverride(
  config: SpinnerDesignConfig,
  filePath = getUserSpinnerConfigPath(),
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.spinner-config.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export interface SpinnerPatch {
  id: string;
  label: string;
  config: SpinnerDesignConfig;
}

export interface SpinnerPatchBank {
  activePatchId: string;
  patches: SpinnerPatch[];
}

export function getSpinnerPatchesFilePath(): string {
  return path.join(getUserConfigDir(), "spinner-patches.json");
}

function cloneConfig(c: SpinnerDesignConfig): SpinnerDesignConfig {
  return {
    ...c,
    stops: c.stops.map((s) => [...s] as Rgb),
    accent: [...c.accent] as Rgb,
  };
}

function slugify(label: string, existingIds: ReadonlySet<string>): string {
  const base =
    label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "spinner";
  if (!existingIds.has(base)) return base;
  let n = 2;
  while (existingIds.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export function loadSpinnerPatchBank(
  filePath = getSpinnerPatchesFilePath(),
): SpinnerPatchBank {
  const candidates =
    filePath === getSpinnerPatchesFilePath()
      ? [filePath, getBundledSpinnerPatchesPath()]
      : [filePath];

  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, "utf8");
      const parsed = JSON.parse(raw) as Partial<SpinnerPatchBank>;
      if (Array.isArray(parsed.patches) && parsed.patches.length > 0) {
        const patches = parsed.patches
          .filter((p): p is SpinnerPatch => Boolean(p && p.id && p.label && p.config))
          .map((p) => ({ ...p, config: cloneConfig(p.config) }));
        if (patches.length > 0) {
          const activeId = patches.some((p) => p.id === parsed.activePatchId)
            ? parsed.activePatchId!
            : patches[0].id;
          return { activePatchId: activeId, patches };
        }
      }
    } catch {
      // try next candidate
    }
  }

  const fallback: SpinnerPatch = {
    id: "default",
    label: SPINNER_CONFIG.style,
    config: cloneConfig(SPINNER_CONFIG),
  };
  return { activePatchId: fallback.id, patches: [fallback] };
}

export function saveSpinnerPatchBank(
  bank: SpinnerPatchBank,
  filePath = getSpinnerPatchesFilePath(),
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.spinner-patches.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(bank, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function addSpinnerPatch(
  bank: SpinnerPatchBank,
  label: string,
  config: SpinnerDesignConfig,
): { bank: SpinnerPatchBank; patch: SpinnerPatch } {
  const cleanLabel = label.trim().slice(0, 28) || config.style;
  const ids = new Set(bank.patches.map((p) => p.id));
  const id = slugify(cleanLabel, ids);
  const patch: SpinnerPatch = { id, label: cleanLabel, config: cloneConfig(config) };
  return {
    bank: { activePatchId: id, patches: [...bank.patches, patch] },
    patch,
  };
}

export function updateSpinnerPatch(
  bank: SpinnerPatchBank,
  patchId: string,
  config: SpinnerDesignConfig,
): SpinnerPatchBank {
  return {
    activePatchId: patchId,
    patches: bank.patches.map((p) =>
      p.id === patchId ? { ...p, config: cloneConfig(config) } : p,
    ),
  };
}

export function deleteSpinnerPatch(
  bank: SpinnerPatchBank,
  patchId: string,
): { bank: SpinnerPatchBank; deleted: boolean } {
  if (bank.patches.length <= 1) return { bank, deleted: false };
  const idx = bank.patches.findIndex((p) => p.id === patchId);
  if (idx === -1) return { bank, deleted: false };
  const patches = bank.patches.filter((p) => p.id !== patchId);
  const activePatchId =
    bank.activePatchId === patchId
      ? patches[Math.min(idx, patches.length - 1)].id
      : bank.activePatchId;
  return { bank: { activePatchId, patches }, deleted: true };
}
