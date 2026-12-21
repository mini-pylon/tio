import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ansi, fitLine, hairline, RESET, truncateAnsi } from "./ansi.ts";
import {
  BANNER_CONFIG,
  type BannerDesignConfig,
  type BannerGradientMode,
  fgRgb,
  formatStartupBanner,
  getEmblemDimensions,
  renderEmblemLines,
  type Rgb,
} from "./banner.ts";
import type { BannerTitleStyle } from "./banner-config.ts";
import {
  addPatchToBank,
  type BannerPatch,
  type BannerPatchBank,
  deletePatchFromBank,
  getBannerPatchesFilePath,
  loadPatchBank,
  saveBannerConfigOverride,
  savePatchBank,
  updatePatchInBank,
} from "./banner-patches.ts";

export interface MarkPreset {
  name: string;
  label: string;
  grid: readonly string[];
}

export interface PalettePreset {
  name: string;
  letterStops: readonly Rgb[];
  accentStops: readonly Rgb[];
}

interface CameraPreset {
  label: string;
  width?: number;
  height?: number;
  scale: number;
  yaw: number;
  pitch: number;
  roll: number;
  depth: number;
  perspective: number;
}

export const CAMERA_PRESETS: readonly CameraPreset[] = [
  {
    label: "flat 2D",
    scale: 1,
    yaw: 0,
    pitch: 0,
    roll: 0,
    depth: 0,
    perspective: 35,
  },
  {
    label: "hero left",
    width: 22,
    height: 7,
    scale: 0.9,
    yaw: -22,
    pitch: 14,
    roll: -4,
    depth: 3,
    perspective: 45,
  },
  {
    label: "hero right",
    width: 22,
    height: 7,
    scale: 0.9,
    yaw: 24,
    pitch: 14,
    roll: 4,
    depth: 3,
    perspective: 45,
  },
  {
    label: "isometric",
    width: 22,
    height: 8,
    scale: 0.85,
    yaw: -32,
    pitch: 28,
    roll: 0,
    depth: 4,
    perspective: 0,
  },
  {
    label: "low monolith",
    width: 24,
    height: 8,
    scale: 0.85,
    yaw: 28,
    pitch: -24,
    roll: 0,
    depth: 5,
    perspective: 75,
  },
  {
    label: "bird's eye",
    width: 22,
    height: 8,
    scale: 0.88,
    yaw: -18,
    pitch: 38,
    roll: 0,
    depth: 4,
    perspective: 55,
  },
  {
    label: "wide lens",
    width: 26,
    height: 8,
    scale: 0.92,
    yaw: -38,
    pitch: -10,
    roll: -6,
    depth: 5,
    perspective: 100,
  },
  {
    label: "swiss poster",
    width: 20,
    height: 7,
    scale: 0.95,
    yaw: -12,
    pitch: 6,
    roll: -15,
    depth: 2,
    perspective: 30,
  },
  {
    label: "deep slab",
    width: 24,
    height: 7,
    scale: 0.82,
    yaw: -42,
    pitch: 8,
    roll: 0,
    depth: 6,
    perspective: 50,
  },
  {
    label: "floating tile",
    width: 20,
    height: 6,
    scale: 0.92,
    yaw: 15,
    pitch: 22,
    roll: 8,
    depth: 1,
    perspective: 40,
  },
];

export interface SpinSequence {
  name: string;
  description: string;
  stepSpeed: number;
  /** Maximum angular envelope for automatic clip-free canvas fitting */
  maxYawDeg: number;
  maxPitchDeg: number;
  maxRollDeg: number;
  maxDepth?: number;
  sample: (phase: number, base: BannerDesignConfig) => Partial<BannerDesignConfig>;
}

export const SPIN_SPEED_STEPS: readonly number[] = [
  0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 2.5, 3.0,
];

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function wrapDeg(deg: number): number {
  const w = ((deg + 180) % 360 + 360) % 360 - 180;
  return Math.round(w);
}

export const SPIN_SEQUENCES: readonly SpinSequence[] = [
  {
    name: "float orbit",
    description: "calm floating hardware-showcase sway",
    stepSpeed: 0.11,
    maxYawDeg: 32,
    maxPitchDeg: 16,
    maxRollDeg: 5,
    sample: (t) => ({
      yaw: Math.round(Math.sin(t) * 32),
      pitch: Math.round(Math.cos(t * 0.72) * 16),
      roll: Math.round(Math.sin(t * 0.5) * 5),
    }),
  },
  {
    name: "360 turntable",
    description: "continuous 360° Y-axis turntable spin",
    stepSpeed: 0.085,
    maxYawDeg: 90,
    maxPitchDeg: 12,
    maxRollDeg: 0,
    sample: (t) => ({
      yaw: wrapDeg((t * 180) / Math.PI),
      pitch: 12,
      roll: 0,
    }),
  },
  {
    name: "coin flip",
    description: "360° X-axis pitch tumble",
    stepSpeed: 0.09,
    maxYawDeg: 14,
    maxPitchDeg: 90,
    maxRollDeg: 0,
    sample: (t) => ({
      yaw: -14,
      pitch: wrapDeg((t * 180) / Math.PI),
      roll: 0,
    }),
  },
  {
    name: "figure-8",
    description: "Lissajous gimbal sweep across yaw & pitch",
    stepSpeed: 0.09,
    maxYawDeg: 44,
    maxPitchDeg: 26,
    maxRollDeg: 10,
    sample: (t) => ({
      yaw: Math.round(Math.sin(t) * 44),
      pitch: Math.round(Math.sin(t * 2) * 26),
      roll: Math.round(Math.cos(t) * 10),
    }),
  },
  {
    name: "pendulum",
    description: "weighted clockwork roll & yaw swing",
    stepSpeed: 0.12,
    maxYawDeg: 22,
    maxPitchDeg: 10,
    maxRollDeg: 28,
    sample: (t) => ({
      yaw: Math.round(Math.cos(t) * 22),
      pitch: 10,
      roll: Math.round(Math.sin(t) * 28),
    }),
  },
  {
    name: "breathe depth",
    description: "3/4 hero pose with pulsing 3D extrusion & lens",
    stepSpeed: 0.1,
    maxYawDeg: 32,
    maxPitchDeg: 20,
    maxRollDeg: 3,
    maxDepth: 6,
    sample: (t) => {
      const wave = (Math.sin(t) + 1) / 2;
      return {
        yaw: Math.round(-22 + Math.sin(t * 0.5) * 10),
        pitch: Math.round(14 + Math.cos(t * 0.5) * 6),
        roll: -3,
        depth: Math.max(1, Math.round(1 + wave * 5)),
        perspective: Math.round(25 + wave * 65),
      };
    },
  },
  {
    name: "showcase tour",
    description: "smoothly glides through all 3D camera presets",
    stepSpeed: 0.045,
    maxYawDeg: 42,
    maxPitchDeg: 38,
    maxRollDeg: 15,
    maxDepth: 6,
    sample: (t) => {
      const tour = CAMERA_PRESETS.slice(1); // skip flat 2D
      const total = tour.length;
      const seg = Math.floor(t) % total;
      const local = t - Math.floor(t);
      // Hold briefly on each pose (0..0.3), then ease smoothly (0.3..1.0)
      const moveT = local < 0.3 ? 0 : easeInOutCubic((local - 0.3) / 0.7);
      const a = tour[seg];
      const b = tour[(seg + 1) % total];
      return {
        yaw: Math.round(lerpNum(a.yaw, b.yaw, moveT)),
        pitch: Math.round(lerpNum(a.pitch, b.pitch, moveT)),
        roll: Math.round(lerpNum(a.roll, b.roll, moveT)),
        depth: Math.round(lerpNum(a.depth, b.depth, moveT)),
        perspective: Math.round(lerpNum(a.perspective, b.perspective, moveT)),
      };
    },
  },
  {
    name: "zero-g tumble",
    description: "weightless 3-axis harmonic space drift",
    stepSpeed: 0.075,
    maxYawDeg: 90,
    maxPitchDeg: 42,
    maxRollDeg: 32,
    sample: (t) => ({
      yaw: wrapDeg(t * 58),
      pitch: Math.round(Math.sin(t * 0.67) * 42),
      roll: Math.round(Math.cos(t * 0.43) * 32),
    }),
  },
];

/**
 * Computes clip-free viewport dimensions & scale for any mark during a 3D motion
 * sequence by bounding all 8 extruded corners across the sequence's angular envelope.
 */
export function computeMotionViewport(
  design: BannerDesignConfig,
  seq: SpinSequence,
  termCols = 80,
  termRows = 30,
): { width: number; height: number; scale: number; depth: number } {
  const srcH = design.grid.length || 10;
  const srcW = design.grid.reduce((m, r) => Math.max(m, r.length), 0) || 14;
  const depth = Math.max(design.depth ?? 0, 3);
  const maxD = Math.max(depth, seq.maxDepth ?? depth);

  const hx = srcW / 2;
  const hy = srcH / 2;
  const hz = maxD * 0.45;

  const yawR = (seq.maxYawDeg * Math.PI) / 180;
  const pitchR = (seq.maxPitchDeg * Math.PI) / 180;
  const rollR = (seq.maxRollDeg * Math.PI) / 180;

  // Conservative worst-case half-extent in X and Y across the angular envelope
  const sy = Math.sin(yawR);
  const sp = Math.sin(pitchR);
  const sr = Math.sin(rollR);

  // Perspective amplification factor for front-most corners
  const perspBoost = 1.24;
  const neededHalfX =
    (hx + hy * sr + hz * sy) * perspBoost;
  const neededHalfY =
    (hy + hx * sr + hx * sy * sp + hz * sp) * perspBoost;

  const maxAvailCols = Math.max(24, Math.min(60, termCols - 22));
  const maxAvailRows = Math.max(7, Math.min(12, termRows - 17));

  const targetCols = Math.max(
    design.width ?? srcW,
    Math.min(maxAvailCols, Math.ceil(neededHalfX * 2) + 2),
  );
  const targetRows = Math.min(
    maxAvailRows,
    Math.max(design.height ?? Math.ceil(srcH / 2), Math.ceil(neededHalfY) + 1),
  );

  // Pick scale so the full projected envelope fits strictly inside (targetCols x targetRows*2)
  const outH = targetRows * 2;
  const baseFit = Math.min(targetCols / srcW, outH / srcH);
  const fitLimitX = targetCols / Math.max(1, neededHalfX * 2);
  const fitLimitY = outH / Math.max(1, neededHalfY * 2);
  const safeScale = Math.min(1.0, Math.min(fitLimitX, fitLimitY) / baseFit);
  const clampedScale = Math.max(0.35, Math.min(1.0, Math.floor(safeScale * 20) / 20));

  return {
    width: Math.max(8, Math.min(64, targetCols)),
    height: Math.max(4, Math.min(16, targetRows)),
    scale: clampedScale,
    depth,
  };
}

export const MARK_PRESETS: readonly MarkPreset[] = [
  {
    name: "tio",
    label: "tio · geometric monogram (14×10)",
    grid: [
      ".##...........",
      ".##..@@.......",
      ".##..@@.......",
      ".##...........",
      "####.##..####.",
      ".##..##.######",
      ".##..##.##..##",
      ".##..##.##..##",
      ".###.##.######",
      "..##.##..####.",
    ],
  },
  {
    name: "tio-wide",
    label: "tio-wide · editorial spacing (16×10)",
    grid: [
      ".##.............",
      ".##...@@........",
      ".##...@@........",
      ".##.............",
      "####..##...####.",
      ".##...##..######",
      ".##...##..##..##",
      ".##...##..##..##",
      ".###..##..######",
      "..##..##...####.",
    ],
  },
  {
    name: "tio-caps",
    label: "TIO · architectural caps (15×10)",
    grid: [
      "######.@@..###.",
      "######.@@.#####",
      "..##......##.##",
      "..##...##.##.##",
      "..##...##.##.##",
      "..##...##.##.##",
      "..##...##.##.##",
      "..##...##.##.##",
      "..##...##.#####",
      "..##...##..###.",
    ],
  },
  {
    name: "prism",
    label: "prism · studio canopy & 3 runs (12×10)",
    grid: [
      ".##########.",
      "############",
      "############",
      "....@@@@....",
      "....####....",
      "...##..##...",
      "..##.##.##..",
      ".##..##..##.",
      "##...##...##",
      "##...##...##",
    ],
  },
  {
    name: "aperture",
    label: "aperture · studio lens (12×10)",
    grid: [
      "...######...",
      ".##########.",
      ".###....###.",
      "###..@@..###",
      "##..@@@@..##",
      "##..@@@@..##",
      "###..@@..###",
      ".###....###.",
      ".##########.",
      "...######...",
    ],
  },
  {
    name: "signal",
    label: "signal · 3 bars + orbital dot (12×10)",
    grid: [
      "........@@..",
      "........@@..",
      "............",
      ".....##.....",
      ".....##..##.",
      ".##..##..##.",
      ".##..##..##.",
      ".##..##..##.",
      ".##..##..##.",
      ".##..##..##.",
    ],
  },
];

export const PALETTE_PRESETS: readonly PalettePreset[] = [
  {
    name: "pearl + vermilion",
    letterStops: [
      [247, 247, 249],
      [208, 214, 224],
      [138, 149, 168],
    ],
    accentStops: [
      [255, 138, 91],
      [240, 82, 50],
    ],
  },
  {
    name: "pearl + cyan",
    letterStops: [
      [247, 247, 249],
      [204, 214, 228],
      [134, 150, 174],
    ],
    accentStops: [
      [125, 228, 255],
      [56, 189, 248],
    ],
  },
  {
    name: "pearl + acid",
    letterStops: [
      [245, 246, 244],
      [202, 208, 200],
      [136, 146, 138],
    ],
    accentStops: [
      [208, 255, 96],
      [152, 232, 64],
    ],
  },
  {
    name: "warm copper",
    letterStops: [
      [247, 226, 198],
      [226, 150, 108],
      [164, 92, 74],
    ],
    accentStops: [
      [255, 244, 228],
      [244, 198, 132],
    ],
  },
  {
    name: "studio prism",
    letterStops: [
      [244, 184, 96],
      [234, 114, 98],
      [160, 126, 234],
      [96, 196, 238],
    ],
    accentStops: [
      [255, 214, 102],
      [246, 134, 82],
    ],
  },
  {
    name: "obsidian gold",
    letterStops: [
      [232, 214, 176],
      [188, 158, 112],
      [112, 106, 118],
    ],
    accentStops: [
      [255, 214, 122],
      [224, 166, 68],
    ],
  },
  {
    name: "monochrome",
    letterStops: [
      [250, 250, 252],
      [196, 200, 208],
      [118, 124, 136],
    ],
    accentStops: [
      [255, 255, 255],
      [224, 228, 236],
    ],
  },
];

const GRADIENT_MODES: readonly BannerGradientMode[] = [
  "diagonal",
  "vertical",
  "horizontal",
  "radial",
];

const TITLE_STYLES: readonly BannerTitleStyle[] = ["white", "accent", "cyan"];

// Crisp 10px-tall geometric lowercase pixel font for quick text-to-mark generation
const GLYPHS_10PX: Record<string, readonly string[]> = {
  a: [".....", ".....", ".....", ".....", ".###.", "....#", ".####", "#...#", "#..##", ".##.#"],
  b: ["##...", "##...", "##...", "##...", "####.", "##.##", "##.##", "##.##", "##.##", "####."],
  c: [".....", ".....", ".....", ".....", ".###.", "#####", "##...", "##...", "#####", ".###."],
  d: ["...##", "...##", "...##", "...##", ".####", "##.##", "##.##", "##.##", "##.##", ".####"],
  e: [".....", ".....", ".....", ".....", ".###.", "#####", "##.##", "####.", "##...", ".####"],
  f: ["..###", ".##..", ".##..", ".##..", "####.", ".##..", ".##..", ".##..", ".##..", ".##.."],
  g: [".....", ".....", ".....", ".....", ".####", "##.##", "##.##", ".####", "...##", ".###."],
  h: ["##...", "##...", "##...", "##...", "####.", "##.##", "##.##", "##.##", "##.##", "##.##"],
  i: ["..", "@@", "@@", "..", "##", "##", "##", "##", "##", "##"],
  j: ["..@@", "..@@", "....", "....", "..##", "..##", "..##", "..##", "#.##", ".##."],
  k: ["##...", "##...", "##...", "##...", "##.##", "####.", "###..", "####.", "##.##", "##.##"],
  l: ["##", "##", "##", "##", "##", "##", "##", "##", "##", "##"],
  m: [".......", ".......", ".......", ".......", "##.#.#.", "#######", "##.#.##", "##.#.##", "##.#.##", "##.#.##"],
  n: [".....", ".....", ".....", ".....", "####.", "##.##", "##.##", "##.##", "##.##", "##.##"],
  o: ["......", "......", "......", "......", ".####.", "######", "##..##", "##..##", "######", ".####."],
  p: [".....", ".....", ".....", ".....", "####.", "##.##", "##.##", "####.", "##...", "##..."],
  q: [".....", ".....", ".....", ".....", ".####", "##.##", "##.##", ".####", "...##", "...##"],
  r: ["....", "....", "....", "....", "####", "##.#", "##..", "##..", "##..", "##.."],
  s: [".....", ".....", ".....", ".....", ".####", "##...", ".###.", "...##", "##.##", ".###."],
  t: [".##.", ".##.", ".##.", ".##.", "####", ".##.", ".##.", ".##.", ".###", "..##"],
  u: [".....", ".....", ".....", ".....", "##.##", "##.##", "##.##", "##.##", "#####", ".###."],
  v: [".....", ".....", ".....", ".....", "##.##", "##.##", "##.##", ".###.", ".###.", "..#.."],
  w: [".......", ".......", ".......", ".......", "##.#.##", "##.#.##", "##.#.##", "#######", ".##.##.", ".#...#."],
  x: [".....", ".....", ".....", ".....", "##.##", ".###.", "..#..", ".###.", "##.##", "##.##"],
  y: [".....", ".....", ".....", ".....", "##.##", "##.##", ".####", "...##", "...##", ".###."],
  z: [".....", ".....", ".....", ".....", "#####", "...##", "..##.", ".##..", "##...", "#####"],
  "0": [".###.", "#####", "##.##", "##.##", "##.##", "##.##", "##.##", "##.##", "#####", ".###."],
  "1": [".##.", "###.", ".##.", ".##.", ".##.", ".##.", ".##.", ".##.", "####", "####"],
  "2": [".###.", "#####", "...##", "...##", "..##.", ".##..", "##...", "##...", "#####", "#####"],
  "3": [".###.", "#####", "...##", "...##", ".###.", "...##", "...##", "...##", "#####", ".###."],
  "4": ["##.##", "##.##", "##.##", "##.##", "#####", "#####", "...##", "...##", "...##", "...##"],
  "5": ["#####", "#####", "##...", "##...", "####.", "...##", "...##", "...##", "#####", ".###."],
  "6": [".###.", "#####", "##...", "##...", "####.", "##.##", "##.##", "##.##", "#####", ".###."],
  "7": ["#####", "#####", "...##", "...##", "..##.", "..##.", ".##..", ".##..", ".##..", ".##.."],
  "8": [".###.", "#####", "##.##", "##.##", ".###.", "##.##", "##.##", "##.##", "#####", ".###."],
  "9": [".###.", "#####", "##.##", "##.##", ".####", "...##", "...##", "...##", "#####", ".###."],
  ".": ["..", "..", "..", "..", "..", "..", "..", "..", "@@", "@@"],
  "-": ["...", "...", "...", "...", "...", "...", "@@@", "...", "...", "..."],
};

export function generateTextPixelGrid(rawText: string, maxWidth = 48): string[] {
  const clean = rawText
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, "")
    .slice(0, 10);

  if (!clean) {
    return [...MARK_PRESETS[0].grid];
  }

  const rows = Array.from({ length: 10 }, () => "");
  for (let idx = 0; idx < clean.length; idx++) {
    const ch = clean[idx];
    const glyph = GLYPHS_10PX[ch];
    if (!glyph) continue;
    const sep = idx > 0 ? "." : "";
    for (let y = 0; y < 10; y++) {
      rows[y] += sep + glyph[y];
    }
  }

  return rows.map((r) => (r.length > maxWidth ? r.slice(0, maxWidth) : r || "............"));
}

export function serializeBannerConfigTs(design: BannerDesignConfig): string {
  const dims = getEmblemDimensions(design);
  const formatStops = (stops: readonly Rgb[]) =>
    stops.map(([r, g, b]) => `    [${r}, ${g}, ${b}],`).join("\n");
  const formatGrid = (grid: readonly string[]) =>
    grid.map((row) => `    ${JSON.stringify(row)},`).join("\n");

  const scale = Number((design.scale ?? 1).toFixed(2));
  const yaw = Math.round(design.yaw ?? 0);
  const pitch = Math.round(design.pitch ?? 0);
  const roll = Math.round(design.roll ?? 0);
  const depth = Math.round(design.depth ?? 0);
  const perspective = Math.round(design.perspective ?? 35);

  return `export type Rgb = readonly [number, number, number];
export type BannerGradientMode = "diagonal" | "vertical" | "horizontal" | "radial";
export type BannerTitleStyle = "white" | "accent" | "cyan";

export interface BannerDesignConfig {
  name: string;
  paletteName: string;
  /**
   * Source pixel grid:
   * '.' = transparent, '#' = primary letterform, '@' = accent pixel
   */
  grid: readonly string[];
  letterStops: readonly Rgb[];
  accentStops: readonly Rgb[];
  gradientMode: BannerGradientMode;
  gutter: number;
  titleStyle: BannerTitleStyle;
  /** Rendered emblem width in terminal columns (default: source grid width) */
  width?: number;
  /** Rendered emblem height in terminal rows (each row = 2 vertical pixels, default: 5) */
  height?: number;
  /** Uniform zoom scale inside the emblem viewport (0.5 - 1.8, default: 1.0) */
  scale?: number;
  /** 3D Y-axis rotation in degrees (-60 to 60) */
  yaw?: number;
  /** 3D X-axis tilt in degrees (-50 to 50) */
  pitch?: number;
  /** 3D Z-axis roll in degrees (-35 to 35) */
  roll?: number;
  /** 3D extrusion depth in voxel units (0 = flat 2D, 1-6 = extruded 3D monolith) */
  depth?: number;
  /** Perspective foreshortening amount (0 = orthographic, 100 = dramatic) */
  perspective?: number;
  /** Optional live 3D motion sequence name on tio boot (e.g. "figure-8") */
  motionName?: string;
  /** Optional playback speed multiplier for boot motion (default: 1.0) */
  motionSpeed?: number;
}

export const BANNER_CONFIG: BannerDesignConfig = {
  name: ${JSON.stringify(design.name)},
  paletteName: ${JSON.stringify(design.paletteName)},
  grid: [
${formatGrid(design.grid)}
  ],
  letterStops: [
${formatStops(design.letterStops)}
  ],
  accentStops: [
${formatStops(design.accentStops)}
  ],
  gradientMode: ${JSON.stringify(design.gradientMode)},
  gutter: ${design.gutter},
  titleStyle: ${JSON.stringify(design.titleStyle)},
  width: ${dims.cols},
  height: ${dims.rows},
  scale: ${scale},
  yaw: ${yaw},
  pitch: ${pitch},
  roll: ${roll},
  depth: ${depth},
  perspective: ${perspective},${design.motionName ? `\n  motionName: ${JSON.stringify(design.motionName)},` : ""}${typeof design.motionSpeed === "number" ? `\n  motionSpeed: ${design.motionSpeed},` : ""}
};
`;
}

export function getBannerConfigFilePath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(thisDir, "banner-config.ts");
}

type StudioMode = "config" | "edit" | "generate" | "patches" | "save-patch";
type StageViewMode = "boot" | "center" | "cinema";

type ControlId =
  | "mark"
  | "palette"
  | "gradient"
  | "title"
  | "width"
  | "height"
  | "scale"
  | "gutter"
  | "camera"
  | "motion"
  | "speed"
  | "yaw"
  | "pitch"
  | "roll"
  | "depth"
  | "perspective";

const CONTROL_ORDER: readonly ControlId[] = [
  "mark",
  "palette",
  "gradient",
  "title",
  "width",
  "height",
  "scale",
  "gutter",
  "camera",
  "motion",
  "speed",
  "yaw",
  "pitch",
  "roll",
  "depth",
  "perspective",
];

function formatBar(value: number, min: number, max: number, slots = 7): string {
  const ratio = max > min ? (value - min) / (max - min) : 0;
  const pos = Math.max(0, Math.min(slots - 1, Math.round(ratio * (slots - 1))));
  let out = "";
  for (let i = 0; i < slots; i++) {
    out += i === pos ? ansi.fg.cyan("●") : ansi.fg.hairline("─");
  }
  return out;
}

export class BannerStudioApp {
  private design: BannerDesignConfig;
  private patchBank: BannerPatchBank;
  private patchCursor = 0;
  private auditionSnapshot: {
    design: BannerDesignConfig;
    spinIndex: number;
    spinSpeedIndex: number;
    cameraLabel: string;
    dirty: boolean;
  } | null = null;
  private patchNameInput = "";
  private mode: StudioMode = "config";
  private stageView: StageViewMode = "boot";
  private showSurroundingText = true;
  private controlIndex = 0;
  private markIndex = 0;
  private paletteIndex = 0;
  private cameraPresetIndex = 0;
  private cameraLabel = "flat 2D";
  private spinIndex = 0;
  private spinSpeedIndex = 3; // 1.00x
  private cursorX = 0;
  private cursorY = 0;
  private wordInput = "tio";
  private notice = "↑↓←→ tweak · p patches · [/] prev/next · w new patch · a spin · s save";
  private noticeTone: "muted" | "ok" | "warn" = "muted";
  private dirty = false;
  private active = false;
  private animating = false;
  private animPhase = 0;
  private animTimer: NodeJS.Timeout | null = null;

  private readonly configPath: string;
  private readonly patchesPath: string;
  private readonly cwd: string;

  constructor(options?: { configPath?: string; patchesPath?: string; cwd?: string }) {
    this.configPath = options?.configPath ?? getBannerConfigFilePath();
    this.patchesPath = options?.patchesPath ?? getBannerPatchesFilePath();
    this.cwd = options?.cwd ?? process.cwd();
    this.patchBank = loadPatchBank(this.patchesPath);
    const activePatch = this.getActivePatch();
    this.design = this.cloneDesign(activePatch?.design ?? BANNER_CONFIG);
    if (activePatch) {
      this.applyPatchMotionMeta(activePatch);
    }
    this.syncIndicesFromDesign();
  }

  private getActivePatch(): BannerPatch | undefined {
    return (
      this.patchBank.patches.find((p) => p.id === this.patchBank.activePatchId) ??
      this.patchBank.patches[0]
    );
  }

  private getActivePatchIndex(): number {
    const idx = this.patchBank.patches.findIndex(
      (p) => p.id === this.patchBank.activePatchId,
    );
    return idx >= 0 ? idx : 0;
  }

  private applyPatchMotionMeta(patch: BannerPatch): void {
    if (patch.motionName) {
      const mIdx = SPIN_SEQUENCES.findIndex((s) => s.name === patch.motionName);
      if (mIdx >= 0) this.spinIndex = mIdx;
    }
    if (typeof patch.motionSpeed === "number") {
      let bestIdx = 3;
      let bestDiff = Infinity;
      for (let i = 0; i < SPIN_SPEED_STEPS.length; i++) {
        const diff = Math.abs(SPIN_SPEED_STEPS[i] - patch.motionSpeed);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      }
      this.spinSpeedIndex = bestIdx;
    }
  }

  private loadPatch(patch: BannerPatch, persistActive = true): void {
    this.stopAnimation();
    this.design = this.cloneDesign(patch.design);
    this.applyPatchMotionMeta(patch);
    this.syncIndicesFromDesign();
    this.clampCursor();
    this.patchBank = { ...this.patchBank, activePatchId: patch.id };
    if (persistActive) {
      try {
        savePatchBank(this.patchBank, this.patchesPath);
      } catch {
        // ignore write errors during browsing
      }
    }
    this.dirty = false;
  }

  private stepPatch(delta: -1 | 1): void {
    const total = this.patchBank.patches.length;
    if (total <= 1) {
      this.setNotice("Only 1 patch saved — press w to save a new patch.", "muted");
      return;
    }
    const nextIdx = (this.getActivePatchIndex() + delta + total) % total;
    const nextPatch = this.patchBank.patches[nextIdx];
    this.loadPatch(nextPatch, true);
    const num = String(nextIdx + 1).padStart(2, "0");
    this.setNotice(
      `Loaded patch ${num} · ${nextPatch.label} (press s to apply as tio boot graphic)`,
      "ok",
    );
  }

  private openPatchBank(): void {
    this.stopAnimation();
    this.auditionSnapshot = {
      design: this.cloneDesign(this.design),
      spinIndex: this.spinIndex,
      spinSpeedIndex: this.spinSpeedIndex,
      cameraLabel: this.cameraLabel,
      dirty: this.dirty,
    };
    this.patchCursor = this.getActivePatchIndex();
    this.mode = "patches";
    this.setNotice(
      "↑↓ audition live · Enter load · n save new · u overwrite · d delete · Esc cancel",
      "muted",
    );
  }

  private cancelPatchBank(): void {
    this.stopAnimation();
    if (this.auditionSnapshot) {
      this.design = this.cloneDesign(this.auditionSnapshot.design);
      this.spinIndex = this.auditionSnapshot.spinIndex;
      this.spinSpeedIndex = this.auditionSnapshot.spinSpeedIndex;
      this.cameraLabel = this.auditionSnapshot.cameraLabel;
      this.dirty = this.auditionSnapshot.dirty;
      this.syncIndicesFromDesign();
      this.auditionSnapshot = null;
    }
    this.mode = "config";
    this.setNotice("Restored previous state.", "muted");
  }

  private openSavePatchPrompt(): void {
    this.stopAnimation();
    if (!this.auditionSnapshot) {
      this.auditionSnapshot = {
        design: this.cloneDesign(this.design),
        spinIndex: this.spinIndex,
        spinSpeedIndex: this.spinSpeedIndex,
        cameraLabel: this.cameraLabel,
        dirty: this.dirty,
      };
    } else {
      this.design = this.cloneDesign(this.auditionSnapshot.design);
    }
    const is3d = (this.design.depth ?? 0) > 0 || (this.design.yaw ?? 0) !== 0;
    const base = this.design.name || "patch";
    this.patchNameInput = `${base}${is3d ? " 3d" : ""}`.slice(0, 24);
    this.mode = "save-patch";
    this.setNotice("Name your patch and press Enter to save to patch bank (Esc to cancel).", "muted");
  }

  private cloneDesign(d: BannerDesignConfig): BannerDesignConfig {
    const dims = getEmblemDimensions(d);
    return {
      ...d,
      grid: [...d.grid],
      letterStops: d.letterStops.map((s) => [...s] as Rgb),
      accentStops: d.accentStops.map((s) => [...s] as Rgb),
      width: dims.cols,
      height: dims.rows,
      scale: d.scale ?? 1,
      yaw: d.yaw ?? 0,
      pitch: d.pitch ?? 0,
      roll: d.roll ?? 0,
      depth: d.depth ?? 0,
      perspective: d.perspective ?? 35,
    };
  }

  private syncIndicesFromDesign(): void {
    const mIdx = MARK_PRESETS.findIndex((p) => p.name === this.design.name);
    if (mIdx >= 0) this.markIndex = mIdx;
    const pIdx = PALETTE_PRESETS.findIndex((p) => p.name === this.design.paletteName);
    if (pIdx >= 0) this.paletteIndex = pIdx;
  }

  public start(): void {
    if (this.active) return;
    this.active = true;
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.resume();
    process.stdin.on("data", this.onData);
    process.stdout.on("resize", this.onResize);
    process.on("SIGINT", this.onExitSignal);
    process.on("SIGTERM", this.onExitSignal);
    process.on("SIGHUP", this.onExitSignal);
    process.on("uncaughtException", this.onFatalError);
    process.on("unhandledRejection", this.onFatalError);

    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b]0;tio · Boot Graphic Studio\x1b\\");
    this.render();
  }

  public stop(): void {
    if (!this.active) return;
    this.active = false;
    this.stopAnimation();
    process.stdin.off("data", this.onData);
    process.stdout.off("resize", this.onResize);
    process.off("SIGINT", this.onExitSignal);
    process.off("SIGTERM", this.onExitSignal);
    process.off("SIGHUP", this.onExitSignal);
    process.off("uncaughtException", this.onFatalError);
    process.off("unhandledRejection", this.onFatalError);
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    process.stdin.pause();
    process.stdout.write("\x1b[0m\x1b[?25h\x1b[?1049l");
    process.exit(0);
  }

  private onFatalError = (err: unknown): void => {
    this.stopAnimation();
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    process.stdin.pause();
    process.stdout.write("\x1b[0m\x1b[?25h\x1b[?1049l");
    console.error("tio banner-studio fatal error:", err);
    process.exit(1);
  };

  private adjustSpinSpeed(delta: -1 | 1): void {
    this.spinSpeedIndex = Math.max(
      0,
      Math.min(SPIN_SPEED_STEPS.length - 1, this.spinSpeedIndex + delta),
    );
    const spd = SPIN_SPEED_STEPS[this.spinSpeedIndex];
    this.setNotice(`Motion speed: ${spd.toFixed(2)}×`, "muted");
  }

  private toggleAnimation(): void {
    if (this.animating) {
      this.stopAnimation();
      if (this.mode === "patches") {
        // In Patch Bank, stopping motion restores the highlighted patch's clean still state
        const cur = this.patchBank.patches[this.patchCursor];
        if (cur) {
          this.design = this.cloneDesign(cur.design);
          this.applyPatchMotionMeta(cur);
          this.syncIndicesFromDesign();
          this.setNotice(`Stopped motion on "${cur.label}" — Enter load · a spin · Esc cancel`, "muted");
        }
        return;
      }
      this.dirty = true;
      this.setNotice(
        `Froze ${SPIN_SEQUENCES[this.spinIndex].name} (yaw ${this.design.yaw ?? 0}°, pitch ${this.design.pitch ?? 0}°, depth ${this.design.depth ?? 0}) — press s to save.`,
        "muted",
      );
      return;
    }

    const seq = SPIN_SEQUENCES[this.spinIndex];
    // Only add extrusion depth if starting from completely flat 2D; never overwrite width/height/scale!
    if ((this.design.depth ?? 0) === 0) {
      this.design = { ...this.design, depth: 3 };
    }

    this.animating = true;
    const spd = SPIN_SPEED_STEPS[this.spinSpeedIndex];
    this.setNotice(
      `Spinning [${this.spinIndex + 1}/${SPIN_SEQUENCES.length} ${seq.name} · ${spd.toFixed(2)}×] — m sequence · -/+ speed · a freeze`,
      "ok",
    );
    this.animTimer = setInterval(() => {
      const activeSeq = SPIN_SEQUENCES[this.spinIndex];
      const activeSpeed = SPIN_SPEED_STEPS[this.spinSpeedIndex];
      this.animPhase += activeSeq.stepSpeed * activeSpeed;
      const patch = activeSeq.sample(this.animPhase, this.design);
      this.design = { ...this.design, ...patch };
      this.cameraLabel = activeSeq.name;
      this.render();
    }, 55);
    this.animTimer.unref();
  }

  private cycleSpinSequence(delta: -1 | 1 = 1): void {
    this.spinIndex =
      (this.spinIndex + delta + SPIN_SEQUENCES.length) % SPIN_SEQUENCES.length;
    this.animPhase = 0;
    const seq = SPIN_SEQUENCES[this.spinIndex];
    if (this.animating) {
      const spd = SPIN_SPEED_STEPS[this.spinSpeedIndex];
      this.setNotice(
        `Spinning [${this.spinIndex + 1}/${SPIN_SEQUENCES.length} ${seq.name} · ${spd.toFixed(2)}×]: ${seq.description}`,
        "ok",
      );
    } else {
      this.setNotice(
        `Motion [${this.spinIndex + 1}/${SPIN_SEQUENCES.length} ${seq.name}]: ${seq.description} (press a to play)`,
        "muted",
      );
    }
  }

  private stopAnimation(): void {
    this.animating = false;
    if (this.animTimer) {
      clearInterval(this.animTimer);
      this.animTimer = null;
    }
  }

  private onExitSignal = (): void => {
    this.stop();
  };

  private onResize = (): void => {
    this.render();
  };

  private onData = (chunk: Buffer): void => {
    const data = chunk.toString("utf8");
    let i = 0;
    while (i < data.length) {
      const ch = data[i];
      if (ch === "\x1b") {
        const rest = data.slice(i);
        if (rest.startsWith("\x1b[A") || rest.startsWith("\x1bOA")) {
          this.handleArrow("up");
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[B") || rest.startsWith("\x1bOB")) {
          this.handleArrow("down");
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[C") || rest.startsWith("\x1bOC")) {
          this.handleArrow("right");
          i += 3;
          continue;
        }
        if (rest.startsWith("\x1b[D") || rest.startsWith("\x1bOD")) {
          this.handleArrow("left");
          i += 3;
          continue;
        }
        const csi = rest.match(/^\x1b\[[0-9;?<>]*[A-Za-z~]/);
        if (csi) {
          i += csi[0].length;
          continue;
        }
        if (this.stageView === "cinema") {
          this.stageView = "center";
          this.setNotice("Returned to centered stage view (z cycles boot / center / cinema).", "muted");
        } else if (this.animating) {
          this.stopAnimation();
          this.setNotice("Stopped 3D turntable.", "muted");
        } else if (this.mode === "patches" || this.mode === "save-patch") {
          this.cancelPatchBank();
        } else if (this.mode !== "config") {
          this.mode = "config";
          this.setNotice("Returned to configure mode.", "muted");
        }
        i++;
        continue;
      }

      const code = ch.charCodeAt(0);
      if (code === 3) {
        this.stop();
        return;
      }

      if (this.mode === "generate") {
        this.handleGenerateKey(ch, code);
      } else if (this.mode === "patches") {
        this.handlePatchesKey(ch, code);
      } else if (this.mode === "save-patch") {
        this.handleSavePatchKey(ch, code);
      } else if (this.mode === "edit") {
        this.handleEditKey(ch, code);
      } else {
        this.handleConfigKey(ch, code);
      }
      i++;
    }
    this.render();
  };

  private setNotice(text: string, tone: "muted" | "ok" | "warn" = "muted"): void {
    this.notice = text;
    this.noticeTone = tone;
  }

  private handleArrow(dir: "up" | "down" | "left" | "right"): void {
    if (this.mode === "generate" || this.mode === "save-patch") return;
    if (this.mode === "patches") {
      const total = this.patchBank.patches.length;
      if (total === 0) return;
      if (dir === "up") {
        this.patchCursor = (this.patchCursor + total - 1) % total;
      } else if (dir === "down") {
        this.patchCursor = (this.patchCursor + 1) % total;
      } else {
        return;
      }
      const audition = this.patchBank.patches[this.patchCursor];
      if (audition) {
        this.design = this.cloneDesign(audition.design);
        this.applyPatchMotionMeta(audition);
        this.syncIndicesFromDesign();
        if (this.animating) {
          this.animPhase = 0;
        }
        const num = String(this.patchCursor + 1).padStart(2, "0");
        this.setNotice(
          `Auditioning ${num} · ${audition.label}${this.animating ? ` · ▶ ${SPIN_SEQUENCES[this.spinIndex].name}` : ""} — Enter load · a spin · Esc cancel`,
          this.animating ? "ok" : "muted",
        );
      }
      return;
    }
    if (this.mode === "edit") {
      const h = this.design.grid.length;
      const w = this.design.grid[0]?.length ?? 12;
      if (dir === "up") this.cursorY = Math.max(0, this.cursorY - 1);
      if (dir === "down") this.cursorY = Math.min(h - 1, this.cursorY + 1);
      if (dir === "left") this.cursorX = Math.max(0, this.cursorX - 1);
      if (dir === "right") this.cursorX = Math.min(w - 1, this.cursorX + 1);
      return;
    }

    if (this.animating && (dir === "left" || dir === "right")) {
      const activeId = CONTROL_ORDER[this.controlIndex];
      if (
        activeId !== "motion" &&
        activeId !== "speed" &&
        activeId !== "palette" &&
        activeId !== "mark" &&
        activeId !== "gradient" &&
        activeId !== "title" &&
        activeId !== "width" &&
        activeId !== "height" &&
        activeId !== "scale" &&
        activeId !== "gutter"
      ) {
        this.stopAnimation();
      }
    }

    const len = CONTROL_ORDER.length;
    if (dir === "up") {
      this.controlIndex = (this.controlIndex + len - 1) % len;
    } else if (dir === "down") {
      this.controlIndex = (this.controlIndex + 1) % len;
    } else if (dir === "left") {
      this.adjustControl(-1);
    } else if (dir === "right") {
      this.adjustControl(1);
    }
  }

  private adjustControl(delta: -1 | 1): void {
    const id = CONTROL_ORDER[this.controlIndex];
    const dims = getEmblemDimensions(this.design);

    switch (id) {
      case "mark": {
        this.markIndex =
          (this.markIndex + delta + MARK_PRESETS.length) % MARK_PRESETS.length;
        const preset = MARK_PRESETS[this.markIndex];
        const isFlat =
          (this.design.yaw ?? 0) === 0 &&
          (this.design.pitch ?? 0) === 0 &&
          (this.design.roll ?? 0) === 0 &&
          (this.design.depth ?? 0) === 0;
        const presetW = preset.grid[0]?.length ?? 14;
        const presetRows = Math.ceil(preset.grid.length / 2);
        this.design = {
          ...this.design,
          name: preset.name,
          grid: [...preset.grid],
          ...(isFlat ? { width: presetW, height: presetRows } : {}),
        };
        this.clampCursor();
        this.dirty = true;
        this.setNotice(`Mark: ${preset.label}`, "muted");
        break;
      }
      case "palette": {
        this.paletteIndex =
          (this.paletteIndex + delta + PALETTE_PRESETS.length) %
          PALETTE_PRESETS.length;
        const pal = PALETTE_PRESETS[this.paletteIndex];
        this.design = {
          ...this.design,
          paletteName: pal.name,
          letterStops: pal.letterStops.map((s) => [...s] as Rgb),
          accentStops: pal.accentStops.map((s) => [...s] as Rgb),
        };
        this.dirty = true;
        this.setNotice(`Palette: ${pal.name}`, "muted");
        break;
      }
      case "gradient": {
        const idx = GRADIENT_MODES.indexOf(this.design.gradientMode);
        const next =
          GRADIENT_MODES[
            (Math.max(0, idx) + delta + GRADIENT_MODES.length) %
              GRADIENT_MODES.length
          ];
        this.design = { ...this.design, gradientMode: next };
        this.dirty = true;
        this.setNotice(`Gradient: ${next}`, "muted");
        break;
      }
      case "title": {
        const idx = TITLE_STYLES.indexOf(this.design.titleStyle);
        const next =
          TITLE_STYLES[
            (Math.max(0, idx) + delta + TITLE_STYLES.length) % TITLE_STYLES.length
          ];
        this.design = { ...this.design, titleStyle: next };
        this.dirty = true;
        this.setNotice(`Title style: ${next}`, "muted");
        break;
      }
      case "width": {
        const next = Math.max(8, Math.min(64, dims.cols + delta * 2));
        this.design = { ...this.design, width: next };
        this.dirty = true;
        this.setNotice(`Width: ${next} cols`, "muted");
        break;
      }
      case "height": {
        const next = Math.max(4, Math.min(16, dims.rows + delta));
        this.design = { ...this.design, height: next };
        this.dirty = true;
        this.setNotice(`Height: ${next} rows (${next * 2} vertical px)`, "muted");
        break;
      }
      case "scale": {
        const cur = this.design.scale ?? 1;
        const next = Math.max(0.35, Math.min(1.6, Math.round((cur + delta * 0.05) * 100) / 100));
        this.design = { ...this.design, scale: next };
        this.dirty = true;
        this.setNotice(`Scale: ${next.toFixed(2)}×`, "muted");
        break;
      }
      case "gutter": {
        const next = Math.max(2, Math.min(6, this.design.gutter + delta));
        this.design = { ...this.design, gutter: next };
        this.dirty = true;
        this.setNotice(`Gutter: ${next} spaces`, "muted");
        break;
      }
      case "camera": {
        this.cycleCameraPreset(delta);
        break;
      }
      case "motion": {
        this.cycleSpinSequence(delta);
        break;
      }
      case "speed": {
        this.adjustSpinSpeed(delta);
        break;
      }
      case "yaw": {
        const next = Math.max(-60, Math.min(60, (this.design.yaw ?? 0) + delta * 5));
        this.design = { ...this.design, yaw: next };
        this.cameraLabel = "custom";
        this.dirty = true;
        this.setNotice(`3D Yaw (Y spin): ${next}°`, "muted");
        break;
      }
      case "pitch": {
        const next = Math.max(-50, Math.min(50, (this.design.pitch ?? 0) + delta * 5));
        this.design = { ...this.design, pitch: next };
        this.cameraLabel = "custom";
        this.dirty = true;
        this.setNotice(`3D Pitch (X tilt): ${next}°`, "muted");
        break;
      }
      case "roll": {
        const next = Math.max(-35, Math.min(35, (this.design.roll ?? 0) + delta * 5));
        this.design = { ...this.design, roll: next };
        this.cameraLabel = "custom";
        this.dirty = true;
        this.setNotice(`3D Roll (Z cant): ${next}°`, "muted");
        break;
      }
      case "depth": {
        const next = Math.max(0, Math.min(6, (this.design.depth ?? 0) + delta));
        this.design = { ...this.design, depth: next };
        this.cameraLabel = "custom";
        this.dirty = true;
        this.setNotice(
          next === 0 ? "3D Depth: 0 (flat 2D)" : `3D Extrusion Depth: ${next} voxels`,
          "muted",
        );
        break;
      }
      case "perspective": {
        const next = Math.max(0, Math.min(100, (this.design.perspective ?? 35) + delta * 10));
        this.design = { ...this.design, perspective: next };
        this.cameraLabel = "custom";
        this.dirty = true;
        this.setNotice(
          next === 0 ? "Projection: orthographic (0%)" : `Perspective: ${next}%`,
          "muted",
        );
        break;
      }
    }
  }

  private cycleCameraPreset(delta: -1 | 1 = 1): void {
    this.stopAnimation();
    this.cameraPresetIndex =
      (this.cameraPresetIndex + delta + CAMERA_PRESETS.length) %
      CAMERA_PRESETS.length;
    const preset = CAMERA_PRESETS[this.cameraPresetIndex];
    const srcW = this.design.grid[0]?.length ?? 14;
    const srcRows = Math.ceil(this.design.grid.length / 2);
    const targetWidth =
      preset.width !== undefined
        ? Math.min(56, Math.max(preset.width, srcW + 6))
        : srcW;

    this.design = {
      ...this.design,
      width: targetWidth,
      height: preset.height ?? srcRows,
      scale: preset.scale,
      yaw: preset.yaw,
      pitch: preset.pitch,
      roll: preset.roll,
      depth: preset.depth,
      perspective: preset.perspective,
    };
    this.cameraLabel = preset.label;
    this.dirty = true;
    this.setNotice(
      `Camera [${this.cameraPresetIndex + 1}/${CAMERA_PRESETS.length}]: ${preset.label} (yaw ${preset.yaw}°, pitch ${preset.pitch}°, depth ${preset.depth}, persp ${preset.perspective}%)`,
      "ok",
    );
  }

  private flattenTo2D(): void {
    this.stopAnimation();
    const srcW = this.design.grid[0]?.length ?? 14;
    const srcRows = Math.ceil(this.design.grid.length / 2);
    this.design = {
      ...this.design,
      width: srcW,
      height: srcRows,
      scale: 1,
      yaw: 0,
      pitch: 0,
      roll: 0,
      depth: 0,
    };
    this.cameraPresetIndex = 0;
    this.cameraLabel = "flat 2D";
    this.dirty = true;
    this.setNotice(`Flattened to crisp 1:1 2D (${srcW}×${srcRows}).`, "muted");
  }

  private toggleSurroundingText(): void {
    this.showSurroundingText = !this.showSurroundingText;
    this.setNotice(
      this.showSurroundingText
        ? "Surrounding text: shown (c to hide)"
        : "Surrounding text: hidden — emblem only (c to show)",
      "muted",
    );
  }

  private cycleStageView(): void {
    const order: readonly StageViewMode[] = ["boot", "center", "cinema"];
    const next = order[(order.indexOf(this.stageView) + 1) % order.length];
    this.stageView = next;
    if (next === "center") {
      this.setNotice("Stage view: centered & enlarged (z for full cinema · c toggle text)", "ok");
    } else if (next === "cinema") {
      this.setNotice("Cinema view · a spin · m motion · [/] patches · -/+ speed · c text · z/Esc exit", "ok");
    } else {
      this.setNotice("Stage view: boot layout (1:1 tio startup preview)", "muted");
    }
  }

  private handleConfigKey(ch: string, code: number): void {
    if (ch === "q") {
      this.stop();
      return;
    }
    if (code === 9) {
      // Tab jumps between Style/Dimensions column and 3D column
      this.controlIndex = this.controlIndex < 8 ? 8 : 0;
      return;
    }
    if (ch === "j") this.handleArrow("down");
    else if (ch === "k") this.handleArrow("up");
    else if (ch === "h") this.handleArrow("left");
    else if (ch === "l" || ch === " " || code === 13) this.handleArrow("right");
    else if (ch === "t") this.cycleCameraPreset(1);
    else if (ch === "T") this.cycleCameraPreset(-1);
    else if (ch === "m") this.cycleSpinSequence(1);
    else if (ch === "M") this.cycleSpinSequence(-1);
    else if (ch === "-" || ch === "_") this.adjustSpinSpeed(-1);
    else if (ch === "+" || ch === "=") this.adjustSpinSpeed(1);
    else if (ch === "[") this.stepPatch(-1);
    else if (ch === "]") this.stepPatch(1);
    else if (ch === "p") {
      if (this.stageView === "cinema") this.stageView = "center";
      this.openPatchBank();
    } else if (ch === "w") {
      if (this.stageView === "cinema") this.stageView = "center";
      this.openSavePatchPrompt();
    } else if (ch === "c") this.toggleSurroundingText();
    else if (ch === "z") this.cycleStageView();
    else if (ch === "a") this.toggleAnimation();
    else if (ch === "0") this.flattenTo2D();
    else if (ch === "e") {
      this.stopAnimation();
      this.mode = "edit";
      this.clampCursor();
      this.setNotice("Pixel editor · Space cycle · 1=# · 2=@ · 0 erase · [/] width · e back", "muted");
    } else if (ch === "g") {
      this.stopAnimation();
      this.mode = "generate";
      this.wordInput = this.design.name.replace(/[^a-z0-9.-]/gi, "").slice(0, 10) || "tio";
      this.setNotice("Type 1–10 chars (a-z, 0-9, ., -) and press Enter to synthesize mark", "muted");
    } else if (ch === "s") {
      this.stopAnimation();
      this.saveDesign();
    } else if (ch === "r") {
      this.stopAnimation();
      const activePatch = this.getActivePatch();
      if (activePatch) {
        this.loadPatch(activePatch, false);
        this.setNotice(`Reset to patch "${activePatch.label}".`, "muted");
      } else {
        this.design = this.cloneDesign(BANNER_CONFIG);
        this.syncIndicesFromDesign();
        this.dirty = false;
        this.setNotice("Reset to saved tio boot graphic.", "muted");
      }
    } else if (ch >= "1" && ch <= String(MARK_PRESETS.length)) {
      this.markIndex = Number(ch) - 1;
      const preset = MARK_PRESETS[this.markIndex];
      const isFlat =
        (this.design.yaw ?? 0) === 0 &&
        (this.design.pitch ?? 0) === 0 &&
        (this.design.roll ?? 0) === 0 &&
        (this.design.depth ?? 0) === 0;
      this.design = {
        ...this.design,
        name: preset.name,
        grid: [...preset.grid],
        ...(isFlat
          ? {
              width: preset.grid[0]?.length ?? 14,
              height: Math.ceil(preset.grid.length / 2),
            }
          : {}),
      };
      this.clampCursor();
      this.dirty = true;
      this.setNotice(`Mark: ${preset.label}`, "muted");
    }
  }

  private handleEditKey(ch: string, code: number): void {
    if (ch === "q") {
      this.stop();
      return;
    }
    if (ch === "e") {
      this.mode = "config";
      this.setNotice("↑↓←→ tweak · t 3D camera · a spin · 0 flatten · e pixel edit · s save · q quit", "muted");
      return;
    }
    if (ch === "s") {
      this.saveDesign();
      return;
    }
    if (ch === "g") {
      this.mode = "generate";
      this.setNotice("Type 1–10 chars and press Enter to synthesize mark", "muted");
      return;
    }
    if (ch === "h") this.handleArrow("left");
    else if (ch === "l") this.handleArrow("right");
    else if (ch === "j") this.handleArrow("down");
    else if (ch === "k") this.handleArrow("up");
    else if (ch === " ") {
      const cur = this.design.grid[this.cursorY]?.[this.cursorX] ?? ".";
      const next = cur === "." ? "#" : cur === "#" ? "@" : ".";
      this.setPixel(this.cursorX, this.cursorY, next);
    } else if (ch === "1") {
      this.setPixel(this.cursorX, this.cursorY, "#");
    } else if (ch === "2") {
      this.setPixel(this.cursorX, this.cursorY, "@");
    } else if (ch === "0" || code === 127 || code === 8) {
      this.setPixel(this.cursorX, this.cursorY, ".");
    } else if (ch === "[") {
      this.resizeCanvas(-1);
    } else if (ch === "]") {
      this.resizeCanvas(1);
    } else if (ch === "x") {
      const w = this.design.grid[0]?.length ?? 14;
      this.design = {
        ...this.design,
        name: "custom",
        grid: Array.from({ length: 10 }, () => ".".repeat(w)),
      };
      this.dirty = true;
      this.setNotice("Cleared canvas.", "muted");
    }
  }

  private handlePatchesKey(ch: string, code: number): void {
    if (ch === "q") {
      this.stop();
      return;
    }
    if (ch === "p") {
      this.cancelPatchBank();
      return;
    }
    if (ch === "a") {
      this.toggleAnimation();
      return;
    }
    if (ch === "c") {
      this.toggleSurroundingText();
      return;
    }
    if (ch === "z") {
      this.cycleStageView();
      return;
    }
    if (ch === "-" || ch === "_") {
      this.adjustSpinSpeed(-1);
      return;
    }
    if (ch === "+" || ch === "=") {
      this.adjustSpinSpeed(1);
      return;
    }
    if (ch === "j") {
      this.handleArrow("down");
      return;
    }
    if (ch === "k") {
      this.handleArrow("up");
      return;
    }
    if (code === 13 || code === 10) {
      const chosen = this.patchBank.patches[this.patchCursor];
      if (chosen) {
        this.auditionSnapshot = null;
        this.loadPatch(chosen, true);
        this.mode = "config";
        const num = String(this.patchCursor + 1).padStart(2, "0");
        this.setNotice(
          `Loaded patch ${num} · ${chosen.label} (press s to write as tio boot graphic).`,
          "ok",
        );
      }
      return;
    }
    if (ch === "n" || ch === "w") {
      this.openSavePatchPrompt();
      return;
    }
    if (ch === "u" || ch === "s") {
      const target = this.patchBank.patches[this.patchCursor];
      const source = this.auditionSnapshot?.design ?? this.design;
      const motionIdx = this.auditionSnapshot?.spinIndex ?? this.spinIndex;
      const speedIdx = this.auditionSnapshot?.spinSpeedIndex ?? this.spinSpeedIndex;
      if (target) {
        this.patchBank = updatePatchInBank(this.patchBank, target.id, {
          design: source,
          motionName: SPIN_SEQUENCES[motionIdx]?.name,
          motionSpeed: SPIN_SPEED_STEPS[speedIdx],
        });
        try {
          savePatchBank(this.patchBank, this.patchesPath);
          this.auditionSnapshot = null;
          this.loadPatch(this.patchBank.patches[this.patchCursor], false);
          this.mode = "config";
          this.setNotice(`✓ Updated patch "${target.label}".`, "ok");
        } catch (err) {
          this.setNotice(
            `Failed to update patch: ${err instanceof Error ? err.message : String(err)}`,
            "warn",
          );
        }
      }
      return;
    }
    if (ch === "d" || code === 127 || code === 8) {
      const target = this.patchBank.patches[this.patchCursor];
      if (!target) return;
      const res = deletePatchFromBank(this.patchBank, target.id);
      if (!res.deleted) {
        this.setNotice("Cannot delete the last remaining patch.", "warn");
        return;
      }
      this.patchBank = res.bank;
      this.patchCursor = Math.min(this.patchCursor, this.patchBank.patches.length - 1);
      try {
        savePatchBank(this.patchBank, this.patchesPath);
      } catch {
        // ignore
      }
      const next = this.patchBank.patches[this.patchCursor];
      if (next) {
        this.design = this.cloneDesign(next.design);
        this.syncIndicesFromDesign();
      }
      this.setNotice(`Deleted patch "${target.label}".`, "muted");
    }
  }

  private handleSavePatchKey(ch: string, code: number): void {
    if (code === 13 || code === 10) {
      const source = this.auditionSnapshot?.design ?? this.design;
      const motionIdx = this.auditionSnapshot?.spinIndex ?? this.spinIndex;
      const speedIdx = this.auditionSnapshot?.spinSpeedIndex ?? this.spinSpeedIndex;
      const label = this.patchNameInput.trim() || source.name || "patch";
      const { bank, patch } = addPatchToBank(this.patchBank, {
        label,
        design: source,
        motionName: SPIN_SEQUENCES[motionIdx]?.name,
        motionSpeed: SPIN_SPEED_STEPS[speedIdx],
      });
      this.patchBank = bank;
      try {
        savePatchBank(this.patchBank, this.patchesPath);
        this.auditionSnapshot = null;
        this.design = this.cloneDesign(patch.design);
        this.syncIndicesFromDesign();
        this.dirty = false;
        this.mode = "config";
        const num = String(this.patchBank.patches.length).padStart(2, "0");
        this.setNotice(
          `✓ Saved new patch ${num} · ${patch.label} (press s to also set as tio boot graphic)`,
          "ok",
        );
      } catch (err) {
        this.setNotice(
          `Failed to save patch: ${err instanceof Error ? err.message : String(err)}`,
          "warn",
        );
      }
      return;
    }
    if (code === 127 || code === 8) {
      this.patchNameInput = this.patchNameInput.slice(0, -1);
      return;
    }
    if (/[a-zA-Z0-9 ._-]/.test(ch) && this.patchNameInput.length < 28) {
      this.patchNameInput += ch;
    }
  }

  private handleGenerateKey(ch: string, code: number): void {
    if (code === 13 || code === 10) {
      const grid = generateTextPixelGrid(this.wordInput);
      const label = this.wordInput.trim().toLowerCase() || "tio";
      const gridW = grid[0]?.length ?? 14;
      const isFlat =
        (this.design.yaw ?? 0) === 0 &&
        (this.design.pitch ?? 0) === 0 &&
        (this.design.roll ?? 0) === 0 &&
        (this.design.depth ?? 0) === 0;
      this.design = {
        ...this.design,
        name: label,
        grid,
        width: isFlat ? gridW : Math.min(56, Math.max(this.design.width ?? gridW, gridW + 6)),
        ...(isFlat ? { height: 5 } : {}),
      };
      this.clampCursor();
      this.dirty = true;
      this.mode = "config";
      this.setNotice(`Generated ${gridW}×10 mark for "${label}" (press e to refine pixels).`, "ok");
      return;
    }
    if (code === 127 || code === 8) {
      this.wordInput = this.wordInput.slice(0, -1);
      return;
    }
    if (/[a-zA-Z0-9.-]/.test(ch) && this.wordInput.length < 10) {
      this.wordInput += ch.toLowerCase();
    }
  }

  private setPixel(x: number, y: number, val: "." | "#" | "@"): void {
    const rows = [...this.design.grid];
    const row = rows[y];
    if (!row || x < 0 || x >= row.length) return;
    rows[y] = row.slice(0, x) + val + row.slice(x + 1);
    this.design = { ...this.design, name: "custom", grid: rows };
    this.dirty = true;
  }

  private resizeCanvas(delta: -1 | 1): void {
    const curW = this.design.grid[0]?.length ?? 14;
    const nextW = Math.max(8, Math.min(44, curW + delta));
    if (nextW === curW) return;
    const rows = this.design.grid.map((r) =>
      nextW > curW ? `${r}.` : r.slice(0, nextW),
    );
    const isFlat =
      (this.design.yaw ?? 0) === 0 &&
      (this.design.pitch ?? 0) === 0 &&
      (this.design.roll ?? 0) === 0 &&
      (this.design.depth ?? 0) === 0;
    this.design = {
      ...this.design,
      name: "custom",
      grid: rows,
      ...(isFlat ? { width: nextW } : {}),
    };
    this.clampCursor();
    this.dirty = true;
    this.setNotice(`Source pixel width: ${nextW}×10`, "muted");
  }

  private clampCursor(): void {
    const h = this.design.grid.length;
    const w = this.design.grid[0]?.length ?? 12;
    this.cursorX = Math.max(0, Math.min(w - 1, this.cursorX));
    this.cursorY = Math.max(0, Math.min(h - 1, this.cursorY));
  }

  private saveDesign(): void {
    try {
      const motionName =
        (this.design.depth ?? 0) > 0 || (this.design.yaw ?? 0) !== 0
          ? SPIN_SEQUENCES[this.spinIndex]?.name
          : undefined;
      const motionSpeed = motionName ? SPIN_SPEED_STEPS[this.spinSpeedIndex] : undefined;
      const designToSave: BannerDesignConfig = {
        ...this.design,
        motionName,
        motionSpeed,
      };
      // Always persist runtime config in ~/.config/tio/banner-config.json (works in npm/dist installs)
      saveBannerConfigOverride(designToSave);
      // Also sync dev source file when running directly from a writable TS checkout
      if (fileURLToPath(import.meta.url).endsWith(".ts") && fs.existsSync(this.configPath)) {
        try {
          fs.writeFileSync(this.configPath, serializeBannerConfigTs(designToSave), "utf8");
        } catch {
          // non-fatal if source dir is read-only
        }
      }
      const activePatch = this.getActivePatch();
      if (activePatch) {
        this.patchBank = updatePatchInBank(this.patchBank, activePatch.id, {
          design: designToSave,
          motionName: SPIN_SEQUENCES[this.spinIndex]?.name,
          motionSpeed: SPIN_SPEED_STEPS[this.spinSpeedIndex],
        });
        savePatchBank(this.patchBank, this.patchesPath);
      }
      this.dirty = false;
      this.setNotice(
        `✓ Saved to tio + patch "${activePatch?.label ?? this.design.name}" — launch tio to see it live!`,
        "ok",
      );
    } catch (err) {
      this.setNotice(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        "warn",
      );
    }
  }

  private renderSwatches(stops: readonly Rgb[]): string {
    return stops.map((rgb) => `${fgRgb(rgb)}█${RESET}`).join("");
  }

  private formatControlRow(id: ControlId, idx: number, maxW: number): string {
    const dims = getEmblemDimensions(this.design);
    const selected = idx === this.controlIndex;
    const caret = selected ? ansi.fg.cyan("›") : " ";

    let label = "";
    let value = "";
    switch (id) {
      case "mark":
        label = "Mark";
        value = `${this.design.name} ${ansi.fg.subtle(`(${this.design.grid[0]?.length ?? 14}×10)`)}`;
        break;
      case "palette":
        label = "Palette";
        value = `${this.design.paletteName} ${this.renderSwatches(this.design.letterStops)}${this.renderSwatches(this.design.accentStops)}`;
        break;
      case "gradient":
        label = "Gradient";
        value = this.design.gradientMode;
        break;
      case "title":
        label = "Title";
        value = this.design.titleStyle;
        break;
      case "width":
        label = "Width";
        value = `${formatBar(dims.cols, 8, 64)} ${String(dims.cols).padStart(2)}c`;
        break;
      case "height":
        label = "Height";
        value = `${formatBar(dims.rows, 4, 16)} ${String(dims.rows).padStart(2)}r`;
        break;
      case "scale": {
        const s = this.design.scale ?? 1;
        label = "Scale";
        value = `${formatBar(s, 0.35, 1.6)} ${s.toFixed(2)}×`;
        break;
      }
      case "gutter":
        label = "Gutter";
        value = `${formatBar(this.design.gutter, 2, 6, 5)} ${this.design.gutter}sp`;
        break;
      case "camera":
        label = "Camera";
        value = `${this.cameraLabel} ${ansi.fg.subtle(`(${this.cameraPresetIndex + 1}/${CAMERA_PRESETS.length})`)}`;
        break;
      case "motion": {
        const seq = SPIN_SEQUENCES[this.spinIndex];
        const playDot = this.animating ? ansi.fg.green("▶ ") : "";
        label = "Motion";
        value = `${playDot}${seq.name} ${ansi.fg.subtle(`(${this.spinIndex + 1}/${SPIN_SEQUENCES.length})`)}`;
        break;
      }
      case "speed": {
        const spd = SPIN_SPEED_STEPS[this.spinSpeedIndex];
        label = "Speed";
        value = `${formatBar(this.spinSpeedIndex, 0, SPIN_SPEED_STEPS.length - 1)} ${spd.toFixed(2)}×`;
        break;
      }
      case "yaw": {
        const v = this.design.yaw ?? 0;
        label = "Yaw (Y)";
        value = `${formatBar(v, -60, 60)} ${v >= 0 ? `+${v}` : v}°`;
        break;
      }
      case "pitch": {
        const v = this.design.pitch ?? 0;
        label = "Pitch (X)";
        value = `${formatBar(v, -50, 50)} ${v >= 0 ? `+${v}` : v}°`;
        break;
      }
      case "roll": {
        const v = this.design.roll ?? 0;
        label = "Roll (Z)";
        value = `${formatBar(v, -35, 35)} ${v >= 0 ? `+${v}` : v}°`;
        break;
      }
      case "depth": {
        const v = this.design.depth ?? 0;
        label = "Depth";
        value = `${formatBar(v, 0, 6)} ${v === 0 ? "flat" : `${v}vx`}`;
        break;
      }
      case "perspective": {
        const v = this.design.perspective ?? 35;
        label = "Persp";
        value = `${formatBar(v, 0, 100)} ${v}%`;
        break;
      }
    }

    const styledLabel = selected
      ? ansi.bold(ansi.fg.brightWhite(label.padEnd(9)))
      : ansi.fg.muted(label.padEnd(9));
    const wrappedVal = selected
      ? `${ansi.fg.hairline("◀")} ${value} ${ansi.fg.hairline("▶")}`
      : value;

    return fitLine(`${caret} ${styledLabel} ${wrappedVal}`, maxW);
  }

  private render(): void {
    const cols = Math.max(44, process.stdout.columns || 80);
    const termRows = Math.max(24, process.stdout.rows || 34);
    const lines: string[] = [];
    const dims = getEmblemDimensions(this.design);
    const is3D =
      (this.design.yaw ?? 0) !== 0 ||
      (this.design.pitch ?? 0) !== 0 ||
      (this.design.roll ?? 0) !== 0 ||
      (this.design.depth ?? 0) !== 0;

    // Header
    const activePatch = this.getActivePatch();
    const activeNum = String(this.getActivePatchIndex() + 1).padStart(2, "0");
    const patchBadge = activePatch
      ? ansi.fg.softWhite(`[${activeNum} · ${activePatch.label}]`)
      : "";
    const dirtyDot = this.dirty ? ansi.fg.yellow(" · unsaved") : ansi.fg.green(" · saved");
    const modeTag = this.animating
      ? ansi.fg.green("[3D SPIN]")
      : this.mode === "patches"
        ? ansi.fg.cyan("[PATCH BANK]")
        : this.mode === "save-patch"
          ? ansi.fg.yellow("[NEW PATCH]")
          : this.mode === "edit"
            ? ansi.fg.cyan("[PIXEL EDIT]")
            : this.mode === "generate"
              ? ansi.fg.yellow("[TEXT GENERATOR]")
              : is3D
                ? ansi.fg.magenta(`[3D · ${dims.cols}×${dims.rows}]`)
                : ansi.fg.muted(`[2D · ${dims.cols}×${dims.rows}]`);

    // Cinema mode: full-pane centered sculptural showcase
    if (this.stageView === "cinema") {
      const srcW = this.design.grid.reduce((m, r) => Math.max(m, r.length), 0) || 14;
      const srcH = this.design.grid.length || 10;
      const cinemaRows = Math.max(8, termRows - (this.showSurroundingText ? 3 : 2));
      const cinemaCols = Math.max(16, Math.min(116, cols - 4));
      const zoomScale = 0.72;
      const cinemaDesign: BannerDesignConfig = {
        ...this.design,
        width: cinemaCols,
        height: cinemaRows,
        scale: zoomScale,
      };
      const emblemLines = renderEmblemLines(cinemaDesign);
      const padLeft = " ".repeat(Math.max(0, Math.floor((cols - cinemaCols) / 2)));
      const topPad = Math.max(0, Math.floor((termRows - emblemLines.length - (this.showSurroundingText ? 2 : 0)) / 2));

      for (let i = 0; i < topPad; i++) lines.push("");
      for (const row of emblemLines) {
        lines.push(`${padLeft}${row}`);
      }
      if (this.showSurroundingText) {
        while (lines.length < termRows - 2) lines.push("");
        const label = activePatch ? `${activeNum} · ${activePatch.label}` : this.design.name;
        const caption = `${ansi.bold(ansi.fg.softWhite(label))}  ${ansi.fg.muted(`${srcW}×${srcH} · ${this.design.paletteName} · z/Esc exit · a spin · m seq · [/] patch · c hide`)}`;
        lines.push(truncateAnsi(`  ${caption}`, cols));
      }

      const frame = `\x1b[?2026h\x1b[H\x1b[2J${lines.map((l) => truncateAnsi(l, cols)).join("\r\n")}\x1b[?2026l`;
      process.stdout.write(frame);
      return;
    }

    const viewTag =
      this.stageView === "center"
        ? ansi.fg.cyan(" [CENTER]")
        : "";
    const textTag = !this.showSurroundingText ? ansi.fg.subtle(" [NO TEXT]") : "";

    lines.push(
      truncateAnsi(
        `  ${ansi.bold(ansi.fg.brightWhite("tio boot graphic studio"))}  ${patchBadge}  ${modeTag}${viewTag}${textTag}${dirtyDot}`,
        cols,
      ),
    );
    lines.push(hairline(cols));

    // Fixed-height preview stage so toggling motion, changing height, or browsing
    // patches never shifts the hairline, metadata column, or controls below.
    const bottomReserved = this.mode === "edit" ? 19 : 17;
    const stageEmblemSlot = Math.max(7, Math.min(12, termRows - bottomReserved));
    const totalStageRows = stageEmblemSlot + 1; // includes the composer line slot

    if (this.stageView === "center") {
      // Centered, enlarged stage view
      const centerSlot = this.showSurroundingText ? stageEmblemSlot : totalStageRows;
      const centerW = Math.max(20, Math.min(cols - 4, Math.min(84, Math.floor(cols * 0.84))));
      const centerScale = 0.72;
      const centerDesign: BannerDesignConfig = {
        ...this.design,
        width: centerW,
        height: centerSlot,
        scale: centerScale,
      };
      const emblemLines = renderEmblemLines(centerDesign);
      const padLeft = " ".repeat(Math.max(0, Math.floor((cols - centerW) / 2)));
      for (const row of emblemLines) {
        lines.push(`${padLeft}${row}`);
      }
      if (this.showSurroundingText) {
        const captionPlain = `tio 0.1.0 · ${this.design.name} · ${this.design.paletteName}`;
        const capPad = " ".repeat(Math.max(0, Math.floor((cols - captionPlain.length) / 2)));
        lines.push(
          truncateAnsi(
            `${capPad}${ansi.bold(ansi.fg.brightWhite("tio"))} ${ansi.fg.muted(`0.1.0 · ${this.design.name} · ${this.design.paletteName}`)}`,
            cols,
          ),
        );
      }
      lines.push(hairline(cols));
    } else {
      // Standard 1:1 boot layout (optionally with surrounding text toggled off via `c`)
      const clampedStillRows = Math.min(dims.rows, stageEmblemSlot);
      const stillPadTop = Math.floor((stageEmblemSlot - clampedStillRows) / 2);
      const stillMetaRowInStage =
        stillPadTop +
        (clampedStillRows <= 5 ? 0 : Math.floor((clampedStillRows - 4) / 2));

      let previewDesign: BannerDesignConfig;
      let renderMetaStartRow: number | undefined;
      const use3DStage = is3D || this.animating;
      if (use3DStage) {
        const srcW = this.design.grid.reduce((m, r) => Math.max(m, r.length), 0) || 14;
        const srcH = this.design.grid.length || 10;
        const renderW = dims.cols;
        const renderRows =
          (stageEmblemSlot - clampedStillRows) % 2 === 0
            ? stageEmblemSlot
            : Math.max(clampedStillRows, stageEmblemSlot - 1);
        const motionPadTop = Math.floor((stageEmblemSlot - renderRows) / 2);
        renderMetaStartRow = Math.max(0, stillMetaRowInStage - motionPadTop);

        const userBaseFit = Math.min(dims.cols / srcW, (dims.rows * 2) / srcH);
        const stageBaseFit = Math.min(renderW / srcW, (renderRows * 2) / srcH);
        const matchedScale =
          ((this.design.scale ?? 1) * userBaseFit) / Math.max(0.01, stageBaseFit);
        previewDesign = {
          ...this.design,
          width: renderW,
          height: renderRows,
          scale: Math.max(0.3, Math.min(2.0, matchedScale)),
        };
      } else {
        previewDesign =
          dims.rows > stageEmblemSlot
            ? { ...this.design, height: stageEmblemSlot }
            : this.design;
      }

      let innerBanner: string[];
      if (this.showSurroundingText) {
        const rawBanner = formatStartupBanner({
          version: "0.1.0",
          cols,
          cwd: this.cwd,
          model: "claude-sonnet-4-6",
          permissionMode: "auto",
          hasApiKey: true,
          providers: [
            {
              id: "claude",
              label: "Claude",
              binary: "claude",
              available: true,
              enabled: true,
              authStatus: "authenticated",
              authHint: "",
              installHint: "",
              loginHint: "",
              models: [],
            },
            {
              id: "google",
              label: "Google",
              binary: "agy",
              available: true,
              enabled: true,
              authStatus: "authenticated",
              authHint: "",
              installHint: "",
              loginHint: "",
              models: [],
            },
          ],
          rexConnected: true,
          design: previewDesign,
          metaStartRow: renderMetaStartRow,
        });
        innerBanner = rawBanner.slice(1, -1);
      } else {
        innerBanner = renderEmblemLines(previewDesign).map((row) => `  ${row}`);
      }

      const clippedBanner =
        innerBanner.length > stageEmblemSlot
          ? innerBanner.slice(0, stageEmblemSlot)
          : innerBanner;
      const padTotal = Math.max(0, stageEmblemSlot - clippedBanner.length);
      const padTop = Math.floor(padTotal / 2);
      const padBottom = padTotal - padTop;

      for (let i = 0; i < padTop; i++) lines.push("");
      lines.push(...clippedBanner);
      for (let i = 0; i < padBottom; i++) lines.push("");
      lines.push(
        this.showSurroundingText
          ? `  ${ansi.fg.softWhite("›")} ${ansi.fg.muted("Ask anything or type /help")}`
          : "",
      );
      lines.push(hairline(cols));
    }

    if (this.mode === "save-patch") {
      lines.push(
        `  ${ansi.bold(ansi.fg.brightWhite("Save current state as a new patch"))}`,
      );
      lines.push("");
      lines.push(
        `  Name: ${ansi.bold(ansi.fg.brightWhite(this.patchNameInput))}${ansi.fg.cyan("▎")}  ${ansi.fg.muted("(1–28 chars)")}`,
      );
      lines.push("");
      lines.push(
        `  ${ansi.fg.muted("Enter save new patch · Esc cancel · Backspace delete")}`,
      );
    } else if (this.mode === "patches") {
      lines.push(
        `  ${ansi.bold(ansi.fg.brightWhite(`Patch Bank (${this.patchBank.patches.length})`))}  ${ansi.fg.muted("live audition as you move ↑/↓")}`,
      );
      lines.push("");
      const maxVisible = 8;
      const start = Math.max(
        0,
        Math.min(
          this.patchCursor - Math.floor(maxVisible / 2),
          Math.max(0, this.patchBank.patches.length - maxVisible),
        ),
      );
      const slice = this.patchBank.patches.slice(start, start + maxVisible);
      for (let i = 0; i < slice.length; i++) {
        const idx = start + i;
        const p = slice[i];
        const selected = idx === this.patchCursor;
        const isCurrent = p.id === this.patchBank.activePatchId;
        const caret = selected ? ansi.fg.cyan("›") : " ";
        const num = ansi.fg.muted(String(idx + 1).padStart(2, "0"));
        const nameText = selected
          ? ansi.bold(ansi.fg.brightWhite(p.label.padEnd(20)))
          : ansi.fg.softWhite(p.label.padEnd(20));
        const swatches = `${this.renderSwatches(p.design.letterStops)}${this.renderSwatches(p.design.accentStops)}`;
        const pDims = getEmblemDimensions(p.design);
        const p3d =
          (p.design.depth ?? 0) > 0 || (p.design.yaw ?? 0) !== 0
            ? `3D d${p.design.depth ?? 0}`
            : "2D";
        const meta = ansi.fg.muted(`${pDims.cols}×${pDims.rows} · ${p3d}`);
        const activeMark = isCurrent ? ansi.fg.green(" ●") : "";
        lines.push(
          truncateAnsi(
            `  ${caret} ${num}  ${nameText} ${swatches}  ${meta}${activeMark}`,
            cols,
          ),
        );
      }
      lines.push("");
      lines.push(
        truncateAnsi(
          `  ${ansi.fg.muted("Enter")} ${ansi.fg.subtle("load")}  ${ansi.fg.muted("a")} ${ansi.fg.subtle("spin")}  ${ansi.fg.muted("z")} ${ansi.fg.subtle("view")}  ${ansi.fg.muted("c")} ${ansi.fg.subtle("text")}  ${ansi.fg.muted("n")} ${ansi.fg.subtle("new")}  ${ansi.fg.muted("u")} ${ansi.fg.subtle("overwrite")}  ${ansi.fg.muted("d")} ${ansi.fg.subtle("del")}`,
          cols,
        ),
      );
    } else if (this.mode === "generate") {
      lines.push(
        `  ${ansi.bold(ansi.fg.brightWhite("Generate geometric 10px mark from text"))}`,
      );
      lines.push("");
      lines.push(
        `  Word: ${ansi.bold(ansi.fg.brightWhite(this.wordInput))}${ansi.fg.cyan("▎")}  ${ansi.fg.muted("(1–10 chars: a-z, 0-9, ., -)")}`,
      );
      lines.push("");
      lines.push(
        `  ${ansi.fg.muted("Enter apply · Esc cancel · Backspace delete")}`,
      );
    } else if (this.mode === "edit") {
      const w = this.design.grid[0]?.length ?? 14;
      lines.push(
        `  ${ansi.bold(ansi.fg.brightWhite(`Pixel Canvas (${w}×10)`))}  ${ansi.fg.muted(`cursor (${this.cursorX},${this.cursorY}) · # primary · @ accent`)}`,
      );
      lines.push("");
      const primaryColor = this.design.letterStops[0] ?? ([245, 245, 248] as Rgb);
      const accentColor = this.design.accentStops[0] ?? ([255, 138, 91] as Rgb);
      const cellWide = w * 2 + 6 <= cols;
      for (let y = 0; y < this.design.grid.length; y++) {
        const row = this.design.grid[y];
        const rowNum = ansi.fg.hairline(String(y).padStart(2, " "));
        let cells = "";
        for (let x = 0; x < row.length; x++) {
          const px = row[x];
          const isCur = x === this.cursorX && y === this.cursorY;
          if (isCur) {
            const sym = cellWide
              ? px === "#" ? "##" : px === "@" ? "@@" : "[]"
              : px === "#" ? "#" : px === "@" ? "@" : "+";
            cells += ansi.inverse(ansi.bold(sym));
          } else if (px === "#") {
            cells += `${fgRgb(primaryColor)}${cellWide ? "██" : "█"}${RESET}`;
          } else if (px === "@") {
            cells += `${fgRgb(accentColor)}${cellWide ? "██" : "█"}${RESET}`;
          } else {
            cells += ansi.fg.hairline(cellWide ? "· " : "·");
          }
        }
        lines.push(`  ${rowNum} ${cells}`);
      }
      lines.push("");
      lines.push(
        `  ${ansi.fg.muted("Arrows/hjkl move · Space cycle · 1=# 2=@ 0=erase · [/] width · x clear · e done · s save")}`,
      );
    } else {
      if (cols >= 78) {
        // Two crisp columns: Style + Dimensions on the left, 3D Space on the right
        const colW = Math.floor((cols - 6) / 2);
        const leftRows = [
          fitLine(`  ${ansi.bold(ansi.fg.subtle("STYLE"))}`, colW),
          this.formatControlRow("mark", 0, colW),
          this.formatControlRow("palette", 1, colW),
          this.formatControlRow("gradient", 2, colW),
          this.formatControlRow("title", 3, colW),
          "",
          fitLine(`  ${ansi.bold(ansi.fg.subtle("DIMENSIONS"))}`, colW),
          this.formatControlRow("width", 4, colW),
          this.formatControlRow("height", 5, colW),
          this.formatControlRow("scale", 6, colW),
          this.formatControlRow("gutter", 7, colW),
        ];

        const rightRows = [
          fitLine(`  ${ansi.bold(ansi.fg.subtle("3D & CAMERA"))}`, colW),
          this.formatControlRow("camera", 8, colW),
          this.formatControlRow("motion", 9, colW),
          this.formatControlRow("speed", 10, colW),
          this.formatControlRow("yaw", 11, colW),
          this.formatControlRow("pitch", 12, colW),
          this.formatControlRow("roll", 13, colW),
          this.formatControlRow("depth", 14, colW),
          this.formatControlRow("perspective", 15, colW),
          "",
          fitLine(`  ${ansi.fg.muted("t/T")} ${ansi.fg.subtle("cam")} · ${ansi.fg.muted("m/M")} ${ansi.fg.subtle("seq")} · ${ansi.fg.muted("-/+")} ${ansi.fg.subtle("spd")} · ${ansi.fg.muted("a")} ${ansi.fg.subtle("spin")}`, colW),
        ];

        const total = Math.max(leftRows.length, rightRows.length);
        for (let r = 0; r < total; r++) {
          const left = leftRows[r] ? fitLine(leftRows[r], colW) : " ".repeat(colW);
          const right = rightRows[r] ?? "";
          lines.push(`  ${left}  ${right}`);
        }
      } else {
        // Single-column compact layout for narrow panes
        for (let i = 0; i < CONTROL_ORDER.length; i++) {
          lines.push(`  ${this.formatControlRow(CONTROL_ORDER[i], i, cols - 2)}`);
        }
      }

      lines.push(
        truncateAnsi(
          `  ${ansi.fg.muted("p")} ${ansi.fg.subtle("patches")}  ${ansi.fg.muted("[/]")} ${ansi.fg.subtle("bank")}  ${ansi.fg.muted("w")} ${ansi.fg.subtle("new")}  ${ansi.fg.muted("z")} ${ansi.fg.subtle("view")}  ${ansi.fg.muted("c")} ${ansi.fg.subtle("text")}  ${ansi.fg.muted("g")} ${ansi.fg.subtle("word")}  ${ansi.fg.muted("e")} ${ansi.fg.subtle("px")}  ${ansi.fg.muted("s")} ${ansi.fg.subtle("save")}`,
          cols,
        ),
      );
    }

    const noticeStyled =
      this.noticeTone === "ok"
        ? ansi.fg.green(this.notice)
        : this.noticeTone === "warn"
          ? ansi.fg.yellow(this.notice)
          : ansi.fg.muted(this.notice);
    lines.push(truncateAnsi(`  ${noticeStyled}`, cols));

    const frame = `\x1b[?2026h\x1b[H\x1b[2J${lines.map((l) => truncateAnsi(l, cols)).join("\r\n")}\x1b[?2026l`;
    process.stdout.write(frame);
  }
}
