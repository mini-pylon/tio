import type { BannerDesignConfig } from "./banner-config.ts";

export interface CameraPreset {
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
  const w = (((deg + 180) % 360) + 360) % 360 - 180;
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
      const tour = CAMERA_PRESETS.slice(1);
      const total = tour.length;
      const seg = Math.floor(t) % total;
      const local = t - Math.floor(t);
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

export function findSpinSequence(name?: string): SpinSequence | undefined {
  if (!name) return undefined;
  return SPIN_SEQUENCES.find((s) => s.name === name);
}

export function sampleAnimatedBannerDesign(
  base: BannerDesignConfig,
  phase: number,
): BannerDesignConfig {
  const seq = findSpinSequence(base.motionName);
  if (!seq) return base;
  const patch = seq.sample(phase, base);
  return {
    ...base,
    depth: Math.max(base.depth ?? 0, 2),
    ...patch,
  };
}
