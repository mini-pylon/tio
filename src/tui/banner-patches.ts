import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BANNER_CONFIG, type BannerDesignConfig, type Rgb } from "./banner-config.ts";

function getUserConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "tio");
}

function getBundledBannerPatchesPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(thisDir, "banner-patches.json");
}

export function getUserBannerConfigPath(): string {
  return path.join(getUserConfigDir(), "banner-config.json");
}

export function loadBannerConfigOverride(
  filePath = getUserBannerConfigPath(),
): BannerDesignConfig {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<BannerDesignConfig>;
    if (
      parsed &&
      typeof parsed.name === "string" &&
      Array.isArray(parsed.grid) &&
      parsed.grid.length > 0 &&
      Array.isArray(parsed.letterStops) &&
      Array.isArray(parsed.accentStops)
    ) {
      return cloneDesign({ ...BANNER_CONFIG, ...parsed } as BannerDesignConfig);
    }
  } catch {
    // fall back to bundled default
  }
  return cloneDesign(BANNER_CONFIG);
}

export function saveBannerConfigOverride(
  design: BannerDesignConfig,
  filePath = getUserBannerConfigPath(),
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.banner-config.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(design, null, 2)}\n`, "utf8");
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

export interface BannerPatch {
  id: string;
  label: string;
  design: BannerDesignConfig;
  motionName?: string;
  motionSpeed?: number;
}

export interface BannerPatchBank {
  activePatchId: string;
  patches: BannerPatch[];
}

export function getBannerPatchesFilePath(): string {
  return path.join(getUserConfigDir(), "banner-patches.json");
}

function cloneDesign(d: BannerDesignConfig): BannerDesignConfig {
  return {
    ...d,
    grid: [...d.grid],
    letterStops: d.letterStops.map((s) => [...s] as Rgb),
    accentStops: d.accentStops.map((s) => [...s] as Rgb),
  };
}

export function slugifyPatchId(label: string, existingIds: ReadonlySet<string>): string {
  const base =
    label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "patch";
  if (!existingIds.has(base)) return base;
  let n = 2;
  while (existingIds.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export function loadPatchBank(filePath = getBannerPatchesFilePath()): BannerPatchBank {
  const candidates =
    filePath === getBannerPatchesFilePath()
      ? [filePath, getBundledBannerPatchesPath()]
      : [filePath];

  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, "utf8");
      const parsed = JSON.parse(raw) as Partial<BannerPatchBank>;
      if (Array.isArray(parsed.patches) && parsed.patches.length > 0) {
        const patches = parsed.patches
          .filter((p): p is BannerPatch => Boolean(p && p.id && p.label && p.design))
          .map((p) => ({
            ...p,
            design: cloneDesign(p.design),
          }));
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

  const fallback: BannerPatch = {
    id: "default",
    label: BANNER_CONFIG.name || "default",
    design: cloneDesign(BANNER_CONFIG),
  };
  return {
    activePatchId: fallback.id,
    patches: [fallback],
  };
}

export function savePatchBank(
  bank: BannerPatchBank,
  filePath = getBannerPatchesFilePath(),
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.banner-patches.tmp-${process.pid}-${Date.now()}`);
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

export function addPatchToBank(
  bank: BannerPatchBank,
  input: {
    label: string;
    design: BannerDesignConfig;
    motionName?: string;
    motionSpeed?: number;
  },
): { bank: BannerPatchBank; patch: BannerPatch } {
  const cleanLabel = input.label.trim().slice(0, 28) || input.design.name || "patch";
  const ids = new Set(bank.patches.map((p) => p.id));
  const id = slugifyPatchId(cleanLabel, ids);
  const patch: BannerPatch = {
    id,
    label: cleanLabel,
    design: cloneDesign(input.design),
    motionName: input.motionName,
    motionSpeed: input.motionSpeed,
  };
  return {
    bank: {
      activePatchId: id,
      patches: [...bank.patches, patch],
    },
    patch,
  };
}

export function updatePatchInBank(
  bank: BannerPatchBank,
  patchId: string,
  update: {
    label?: string;
    design: BannerDesignConfig;
    motionName?: string;
    motionSpeed?: number;
  },
): BannerPatchBank {
  const patches = bank.patches.map((p) =>
    p.id === patchId
      ? {
          ...p,
          label: update.label?.trim().slice(0, 28) || p.label,
          design: cloneDesign(update.design),
          motionName: update.motionName ?? p.motionName,
          motionSpeed: update.motionSpeed ?? p.motionSpeed,
        }
      : p,
  );
  return {
    activePatchId: patchId,
    patches,
  };
}

export function deletePatchFromBank(
  bank: BannerPatchBank,
  patchId: string,
): { bank: BannerPatchBank; deleted: boolean } {
  if (bank.patches.length <= 1) {
    return { bank, deleted: false };
  }
  const idx = bank.patches.findIndex((p) => p.id === patchId);
  if (idx === -1) return { bank, deleted: false };
  const patches = bank.patches.filter((p) => p.id !== patchId);
  const nextActive =
    bank.activePatchId === patchId
      ? patches[Math.min(idx, patches.length - 1)].id
      : bank.activePatchId;
  return {
    bank: { activePatchId: nextActive, patches },
    deleted: true,
  };
}
