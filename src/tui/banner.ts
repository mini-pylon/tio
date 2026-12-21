import os from "node:os";
import type { ProviderAvailability, WorkerPermissionMode } from "../types.ts";
import { ansi, RESET, truncateAnsi } from "./ansi.ts";
import {
  BANNER_CONFIG as BUNDLED_BANNER_CONFIG,
  type BannerDesignConfig,
  type BannerGradientMode,
  type Rgb,
} from "./banner-config.ts";
import { loadBannerConfigOverride } from "./banner-patches.ts";

export const BANNER_CONFIG: BannerDesignConfig = loadBannerConfigOverride();
export { BUNDLED_BANNER_CONFIG, type BannerDesignConfig, type BannerGradientMode, type Rgb };

export interface StartupBannerOptions {
  version: string;
  cols?: number;
  cwd?: string;
  branch?: string | null;
  model?: string;
  permissionMode?: WorkerPermissionMode;
  hasApiKey?: boolean;
  providers?: readonly ProviderAvailability[];
  rexConnected?: boolean;
  hasDesignDoc?: boolean;
  design?: BannerDesignConfig;
  /** Optional override for the 0-based row inside the emblem where right-hand metadata starts */
  metaStartRow?: number;
}

function lerp(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

function sampleGradient(stops: readonly Rgb[], t: number): Rgb {
  const clamped = Math.max(0, Math.min(1, t));
  if (stops.length === 0) return [240, 240, 240];
  if (stops.length === 1) return stops[0];
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const localT = scaled - idx;
  const c0 = stops[idx];
  const c1 = stops[idx + 1];
  return [
    lerp(c0[0], c1[0], localT),
    lerp(c0[1], c1[1], localT),
    lerp(c0[2], c1[2], localT),
  ];
}

function shadeRgb([r, g, b]: Rgb, factor: number): Rgb {
  const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return [clampByte(r * factor), clampByte(g * factor), clampByte(b * factor)];
}

export function fgRgb([r, g, b]: Rgb): string {
  return `\x1b[38;2;${r};${g};${b}m`;
}

export function bgRgb([r, g, b]: Rgb): string {
  return `\x1b[48;2;${r};${g};${b}m`;
}

function gradientT(
  x: number,
  y: number,
  w: number,
  h: number,
  mode: BannerGradientMode,
): number {
  const nx = w > 1 ? x / (w - 1) : 0;
  const ny = h > 1 ? y / (h - 1) : 0;
  switch (mode) {
    case "vertical":
      return ny;
    case "horizontal":
      return nx;
    case "radial": {
      const dx = nx - 0.5;
      const dy = ny - 0.5;
      return Math.min(1, Math.sqrt(dx * dx + dy * dy) * 1.45);
    }
    case "diagonal":
    default:
      return nx * 0.58 + ny * 0.42;
  }
}

function pixelColor(
  ch: string,
  x: number,
  y: number,
  w: number,
  h: number,
  design: BannerDesignConfig,
): Rgb | null {
  if (ch === "@") {
    const ny = h > 1 ? y / (h - 1) : 0;
    return sampleGradient(design.accentStops, Math.min(1, ny * 2.2));
  }
  if (ch === "#") {
    const t = gradientT(x, y, w, h, design.gradientMode);
    return sampleGradient(design.letterStops, t);
  }
  return null;
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

function rotateInv(v: Vec3, yawRad: number, pitchRad: number, rollRad: number): Vec3 {
  // Inverse of R_y(yaw) * R_x(pitch) * R_z(roll) = R_z(-roll) * R_x(-pitch) * R_y(-yaw)
  // Step 1: R_y(-yaw)
  const cy = Math.cos(-yawRad);
  const sy = Math.sin(-yawRad);
  const x1 = v.x * cy + v.z * sy;
  const y1 = v.y;
  const z1 = -v.x * sy + v.z * cy;

  // Step 2: R_x(-pitch)
  const cx = Math.cos(-pitchRad);
  const sx = Math.sin(-pitchRad);
  const x2 = x1;
  const y2 = y1 * cx - z1 * sx;
  const z2 = y1 * sx + z1 * cx;

  // Step 3: R_z(-roll)
  const cz = Math.cos(-rollRad);
  const sz = Math.sin(-rollRad);
  return {
    x: x2 * cz - y2 * sz,
    y: x2 * sz + y2 * cz,
    z: z2,
  };
}

function rotateFwd(v: Vec3, yawRad: number, pitchRad: number, rollRad: number): Vec3 {
  // R_y(yaw) * R_x(pitch) * R_z(roll)
  const cz = Math.cos(rollRad);
  const sz = Math.sin(rollRad);
  const x1 = v.x * cz - v.y * sz;
  const y1 = v.x * sz + v.y * cz;
  const z1 = v.z;

  const cx = Math.cos(pitchRad);
  const sx = Math.sin(pitchRad);
  const x2 = x1;
  const y2 = y1 * cx - z1 * sx;
  const z2 = y1 * sx + z1 * cx;

  const cy = Math.cos(yawRad);
  const sy = Math.sin(yawRad);
  return {
    x: x2 * cy + z2 * sy,
    y: y2,
    z: -x2 * sy + z2 * cy,
  };
}

function normalize3(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function dot3(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

const KEY_LIGHT = normalize3({ x: -0.35, y: -0.45, z: 0.82 });

/**
 * Analytic ray-cast renderer for 3D extruded / tilted / scaled emblems.
 * Uses exact bounding-slab entry + fine step/normal detection against the
 * source pixel grid so there are zero cracks or pinhole gaps at any angle.
 */
function renderEmblemPixels3D(
  design: BannerDesignConfig,
  outW: number,
  outH: number,
): Array<Array<Rgb | null>> {
  const grid = design.grid;
  const srcH = grid.length;
  const srcW = grid.reduce((max, row) => Math.max(max, row.length), 0);
  if (srcW === 0 || srcH === 0) {
    return Array.from({ length: outH }, () => Array<Rgb | null>(outW).fill(null));
  }

  const scale = Math.max(0.3, Math.min(2.0, design.scale ?? 1));
  const yawRad = ((design.yaw ?? 0) * Math.PI) / 180;
  const pitchRad = ((design.pitch ?? 0) * Math.PI) / 180;
  const rollRad = ((design.roll ?? 0) * Math.PI) / 180;
  const depthVoxels = Math.max(0, Math.min(8, design.depth ?? 0));
  // Keep a tiny slab thickness even at depth=0 so flat tilted sheets intersect cleanly
  const halfD = depthVoxels > 0 ? depthVoxels * 0.45 : 0.08;
  const persp = Math.max(0, Math.min(100, design.perspective ?? 35)) / 100;

  const isFlat = depthVoxels === 0;
  // Fit source grid proportionally into the target viewport (accounting for 3D rotation breathing room)
  const fitRatio = Math.min(outW / srcW, outH / srcH) * scale;
  const camDist = persp > 0.01 ? 18 / (0.25 + persp * 1.15) : 1000;

  const sampleAt = (sx: number, sy: number): string => {
    const gx = Math.floor(sx + srcW / 2);
    const gy = Math.floor(sy + srcH / 2);
    if (gx < 0 || gx >= srcW || gy < 0 || gy >= srcH) return ".";
    return grid[gy]?.[gx] ?? ".";
  };

  const pixels: Array<Array<Rgb | null>> = [];

  for (let py = 0; py < outH; py++) {
    const row: Array<Rgb | null> = [];
    // Center of pixel in source-voxel units
    const vy = (py + 0.5 - outH / 2) / fitRatio;

    for (let px = 0; px < outW; px++) {
      const vx = (px + 0.5 - outW / 2) / fitRatio;

      // Camera sits at +Z looking toward -Z
      const worldOrigin: Vec3 =
        persp > 0.01 ? { x: 0, y: 0, z: camDist } : { x: vx, y: vy, z: 30 };
      const worldDir: Vec3 =
        persp > 0.01
          ? normalize3({ x: vx, y: vy, z: -camDist })
          : { x: 0, y: 0, z: -1 };

      const o = rotateInv(worldOrigin, yawRad, pitchRad, rollRad);
      const d = rotateInv(worldDir, yawRad, pitchRad, rollRad);

      // Intersect ray with slab z ∈ [-halfD, +halfD]
      let tMin = -Infinity;
      let tMax = Infinity;
      if (Math.abs(d.z) < 1e-6) {
        if (o.z < -halfD || o.z > halfD) {
          row.push(null);
          continue;
        }
      } else {
        const tz1 = (-halfD - o.z) / d.z;
        const tz2 = (halfD - o.z) / d.z;
        tMin = Math.max(tMin, Math.min(tz1, tz2));
        tMax = Math.min(tMax, Math.max(tz1, tz2));
      }

      // Also clip to X and Y bounding box of the source grid
      const halfW = srcW / 2;
      const halfH = srcH / 2;
      if (Math.abs(d.x) < 1e-6) {
        if (o.x < -halfW || o.x > halfW) {
          row.push(null);
          continue;
        }
      } else {
        const tx1 = (-halfW - o.x) / d.x;
        const tx2 = (halfW - o.x) / d.x;
        tMin = Math.max(tMin, Math.min(tx1, tx2));
        tMax = Math.min(tMax, Math.max(tx1, tx2));
      }
      if (Math.abs(d.y) < 1e-6) {
        if (o.y < -halfH || o.y > halfH) {
          row.push(null);
          continue;
        }
      } else {
        const ty1 = (-halfH - o.y) / d.y;
        const ty2 = (halfH - o.y) / d.y;
        tMin = Math.max(tMin, Math.min(ty1, ty2));
        tMax = Math.min(tMax, Math.max(ty1, ty2));
      }

      if (tMax < tMin || tMax < 0) {
        row.push(null);
        continue;
      }

      const startT = Math.max(0, tMin);
      let hitColor: Rgb | null = null;

      if (isFlat) {
        // Intersect the mid-plane z = 0 cleanly
        const tMid = Math.abs(d.z) > 1e-6 ? -o.z / d.z : startT;
        if (tMid >= startT - 1e-4 && tMid <= tMax + 1e-4) {
          const hx = o.x + d.x * tMid;
          const hy = o.y + d.y * tMid;
          const ch = sampleAt(hx, hy);
          if (ch !== ".") {
            const gx = Math.max(0, Math.min(srcW - 1, Math.floor(hx + halfW)));
            const gy = Math.max(0, Math.min(srcH - 1, Math.floor(hy + halfH)));
            const base = pixelColor(ch, gx, gy, srcW, srcH, design);
            if (base) {
              const worldN = rotateFwd({ x: 0, y: 0, z: 1 }, yawRad, pitchRad, rollRad);
              const ndl = Math.max(0, Math.abs(dot3(worldN, KEY_LIGHT)));
              const lit = 0.72 + 0.34 * ndl;
              hitColor = shadeRgb(base, lit);
            }
          }
        }
      } else {
        // Exact 3D DDA traversal through the extruded grid columns
        const eps = 1e-5;
        let t = startT + eps;
        const rx = o.x + d.x * t;
        const ry = o.y + d.y * t;
        const rz = o.z + d.z * t;

        let gx = Math.floor(rx + halfW);
        let gy = Math.floor(ry + halfH);

        // Determine initial entry face normal
        let localN: Vec3 = { x: 0, y: 0, z: d.z < 0 ? 1 : -1 };
        const distZ = Math.min(Math.abs(rz - halfD), Math.abs(rz + halfD));
        const distX = Math.min(Math.abs(rx - halfW), Math.abs(rx + halfW));
        const distY = Math.min(Math.abs(ry - halfH), Math.abs(ry + halfH));
        if (distX < distZ && distX <= distY) {
          localN = { x: d.x < 0 ? 1 : -1, y: 0, z: 0 };
        } else if (distY < distZ && distY < distX) {
          localN = { x: 0, y: d.y < 0 ? 1 : -1, z: 0 };
        }

        const stepX = d.x > 0 ? 1 : d.x < 0 ? -1 : 0;
        const stepY = d.y > 0 ? 1 : d.y < 0 ? -1 : 0;
        const tDeltaX = stepX !== 0 ? Math.abs(1 / d.x) : Infinity;
        const tDeltaY = stepY !== 0 ? Math.abs(1 / d.y) : Infinity;

        const nextBoundaryX = stepX > 0 ? gx + 1 - halfW : gx - halfW;
        const nextBoundaryY = stepY > 0 ? gy + 1 - halfH : gy - halfH;
        let tMaxX = stepX !== 0 ? (nextBoundaryX - o.x) / d.x : Infinity;
        let tMaxY = stepY !== 0 ? (nextBoundaryY - o.y) / d.y : Infinity;

        for (let iter = 0; iter < 64 && t <= tMax + eps; iter++) {
          if (gx >= 0 && gx < srcW && gy >= 0 && gy < srcH) {
            const ch = grid[gy]?.[gx] ?? ".";
            if (ch !== ".") {
              const base = pixelColor(ch, gx, gy, srcW, srcH, design);
              if (base) {
                const isFrontOrBack = localN.z !== 0;
                const worldN = rotateFwd(localN, yawRad, pitchRad, rollRad);
                const ndl = Math.max(0, dot3(worldN, KEY_LIGHT));
                // Depth cue: deeper along Z darkens slightly for stronger sculptural read
                const hz = o.z + d.z * t;
                const depthFade = 0.84 + 0.16 * ((hz + halfD) / (2 * halfD));
                const shade = isFrontOrBack
                  ? (0.78 + 0.28 * ndl) * depthFade
                  : (0.42 + 0.44 * ndl) * depthFade;
                hitColor = shadeRgb(base, shade);
              }
              break;
            }
          }

          if (tMaxX < tMaxY) {
            t = tMaxX;
            tMaxX += tDeltaX;
            gx += stepX;
            localN = { x: -stepX, y: 0, z: 0 };
          } else {
            t = tMaxY;
            tMaxY += tDeltaY;
            gy += stepY;
            localN = { x: 0, y: -stepY, z: 0 };
          }
        }
      }

      row.push(hitColor);
    }
    pixels.push(row);
  }

  return pixels;
}

export function getEmblemDimensions(design: BannerDesignConfig = BANNER_CONFIG): {
  cols: number;
  rows: number;
} {
  const srcW = design.grid.reduce((max, row) => Math.max(max, row.length), 0) || 14;
  const srcRows = Math.max(1, Math.ceil(design.grid.length / 2));
  const cols = Math.max(6, Math.min(120, Math.round(design.width ?? srcW)));
  const rows = Math.max(3, Math.min(40, Math.round(design.height ?? srcRows)));
  return { cols, rows };
}

/**
 * Renders any BannerDesignConfig into terminal rows using Unicode half-blocks
 * (`▀` / `▄`) with independent 24-bit top/bottom colors per cell.
 * Uses exact 1:1 2D pixels when dimensions and 3D controls are neutral,
 * and switches smoothly to analytic 3D extruded ray-casting otherwise.
 */
export function renderEmblemLines(
  design: BannerDesignConfig = BANNER_CONFIG,
): string[] {
  const grid = design.grid;
  const srcH = grid.length;
  const srcW = grid.reduce((max, row) => Math.max(max, row.length), 0);
  const { cols: outW, rows: outRows } = getEmblemDimensions(design);
  const outH = outRows * 2;

  const isPure2D =
    outW === srcW &&
    outH === srcH &&
    (design.scale ?? 1) === 1 &&
    (design.yaw ?? 0) === 0 &&
    (design.pitch ?? 0) === 0 &&
    (design.roll ?? 0) === 0 &&
    (design.depth ?? 0) === 0;

  let pixels: Array<Array<Rgb | null>>;
  if (isPure2D) {
    pixels = [];
    for (let y = 0; y < srcH; y++) {
      const row: Array<Rgb | null> = [];
      const srcRow = grid[y] ?? "";
      for (let x = 0; x < srcW; x++) {
        row.push(pixelColor(srcRow[x] ?? ".", x, y, srcW, srcH, design));
      }
      pixels.push(row);
    }
  } else {
    pixels = renderEmblemPixels3D(design, outW, outH);
  }

  const rows: string[] = [];
  for (let y = 0; y < outH; y += 2) {
    const topRow = pixels[y] ?? [];
    const botRow = pixels[y + 1] ?? [];
    let line = "";

    for (let x = 0; x < outW; x++) {
      const topColor = topRow[x] ?? null;
      const botColor = botRow[x] ?? null;

      if (topColor && botColor) {
        line += `${fgRgb(topColor)}${bgRgb(botColor)}▀${RESET}`;
      } else if (topColor) {
        line += `${fgRgb(topColor)}▀${RESET}`;
      } else if (botColor) {
        line += `${fgRgb(botColor)}▄${RESET}`;
      } else {
        line += " ";
      }
    }
    rows.push(line);
  }

  return rows;
}

export function renderTioEmblemLines(): string[] {
  return renderEmblemLines(BANNER_CONFIG);
}

function shortenCwd(cwd: string): string {
  const home = os.homedir();
  if (cwd === home) return "~";
  if (cwd.startsWith(`${home}/`)) {
    return `~${cwd.slice(home.length)}`;
  }
  return cwd;
}

function formatStudioLine(options: StartupBannerOptions): string {
  const parts: string[] = [];
  if (options.providers && options.providers.length > 0) {
    const ready = options.providers
      .filter((p) => p.enabled && p.available)
      .map((p) => (p.id === "google" ? "agy" : p.id));
    parts.push(...ready);
  }
  if (options.rexConnected) {
    parts.push("rex");
  }
  if (options.hasDesignDoc) {
    parts.push("DESIGN.md");
  }
  if (parts.length === 0) {
    return "Run /help for commands";
  }
  return parts.join(" · ");
}

function styleBannerTitle(title: string, design: BannerDesignConfig): string {
  if (design.titleStyle === "cyan") {
    return ansi.bold(ansi.fg.cyan(title));
  }
  if (design.titleStyle === "accent" && design.accentStops.length > 0) {
    return `${ansi.bold(`${fgRgb(design.accentStops[0])}${title}${RESET}`)}`;
  }
  return ansi.bold(ansi.fg.brightWhite(title));
}

/**
 * Formats the startup boot graphic (agy-inspired layout: truecolor half-block
 * emblem on the left, 4 crisp metadata lines on the right).
 */
export function formatStartupBanner(
  versionOrOptions: string | StartupBannerOptions,
): string[] {
  const opts: StartupBannerOptions =
    typeof versionOrOptions === "string"
      ? { version: versionOrOptions }
      : versionOrOptions;

  const design = opts.design ?? BANNER_CONFIG;
  const cols = opts.cols ?? 100;
  const { cols: emblemWidth } = getEmblemDimensions(design);

  // If emblem is wider than side-by-side space, stack metadata cleanly below it
  // (only falling back to 1-line text if the terminal is narrower than the emblem itself)
  if (cols < emblemWidth + 4) {
    return [
      truncateAnsi(
        `${styleBannerTitle("tio", design)} ${ansi.fg.muted(`v${opts.version}`)}`,
        cols,
      ),
      "",
    ];
  }

  const emblem = renderEmblemLines(design);
  const indent = "  ";
  const gutter = " ".repeat(Math.max(2, Math.min(8, design.gutter)));
  const leftWidth = indent.length + emblemWidth + gutter.length;
  const sideBySide = cols >= leftWidth + 14;
  const rightMax = Math.max(10, cols - leftWidth);

  const titleLine = `${styleBannerTitle("tio", design)} ${ansi.fg.muted(opts.version)}`;

  const modelLine =
    opts.hasApiKey === false
      ? ansi.fg.yellow("ANTHROPIC_API_KEY not set · /setup")
      : opts.model
        ? ansi.fg.muted(
            `${opts.model}${opts.permissionMode ? ` · ${opts.permissionMode}` : ""}`,
          )
        : ansi.fg.muted("Run /help for commands");

  const studioLine =
    opts.providers || opts.rexConnected || opts.hasDesignDoc
      ? ansi.fg.muted(formatStudioLine(opts))
      : "";

  const cwdText = opts.cwd
    ? `${shortenCwd(opts.cwd)}${opts.branch ? ` @ ${opts.branch}` : ""}`
    : "";
  const cwdLine = cwdText ? ansi.fg.muted(cwdText) : "";

  const metaItems = [titleLine, modelLine, studioLine, cwdLine];

  if (!sideBySide) {
    const summaryParts = [
      titleLine,
      opts.model ? ansi.fg.muted(opts.model) : "",
      cwdLine,
    ].filter(Boolean);
    const lines: string[] = [""];
    for (const row of emblem) {
      lines.push(`${indent}${row}`);
    }
    lines.push("");
    lines.push(`${indent}${truncateAnsi(summaryParts.join(ansi.fg.hairline(" · ")), cols - 2)}`);
    lines.push("");
    return lines;
  }

  // Align metadata to top 4 rows on standard 5-row banners (like agy),
  // and vertically center when the emblem grows taller.
  const defaultMetaStart =
    emblem.length <= 5 ? 0 : Math.floor((emblem.length - metaItems.length) / 2);
  const metaStartRow =
    opts.metaStartRow !== undefined
      ? Math.max(0, Math.min(Math.max(0, emblem.length - metaItems.length), opts.metaStartRow))
      : defaultMetaStart;

  const lines: string[] = [""];
  for (let i = 0; i < emblem.length; i++) {
    const metaIdx = i - metaStartRow;
    const meta = metaIdx >= 0 && metaIdx < metaItems.length ? metaItems[metaIdx] : "";
    const right = meta ? `${gutter}${truncateAnsi(meta, rightMax)}` : "";
    lines.push(`${indent}${emblem[i]}${right}`);
  }
  lines.push("");

  return lines;
}
