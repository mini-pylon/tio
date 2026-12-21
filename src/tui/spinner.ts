import { ansi, RESET } from "./ansi.ts";
import { bgRgb, fgRgb, type Rgb } from "./banner.ts";
import {
  SPINNER_CONFIG as BUNDLED_SPINNER_CONFIG,
  type SpinnerDesignConfig,
  type SpinnerDirection,
  type SpinnerEasing,
  type SpinnerStyleId,
} from "./spinner-config.ts";
import { loadSpinnerConfigOverride } from "./spinner-patches.ts";

export const SPINNER_CONFIG: SpinnerDesignConfig = loadSpinnerConfigOverride();

export {
  BUNDLED_SPINNER_CONFIG,
  type SpinnerDesignConfig,
  type SpinnerDirection,
  type SpinnerEasing,
  type SpinnerStyleId,
};

export interface SpinnerStyleDef {
  id: SpinnerStyleId;
  label: string;
  description: string;
  defaultWidth: number;
  defaultHeight: 1 | 2;
}

export const SPINNER_STYLES: readonly SpinnerStyleDef[] = [
  {
    id: "prism-wave",
    label: "prism wave",
    description: "traveling sine wave of truecolor half-block bars",
    defaultWidth: 6,
    defaultHeight: 1,
  },
  {
    id: "scanner",
    label: "scanner",
    description: "Braun/KITT phosphor light bar with decaying tail",
    defaultWidth: 8,
    defaultHeight: 1,
  },
  {
    id: "orbit-3d",
    label: "orbit 3d",
    description: "3D perspective orbital bead circling a studio ring",
    defaultWidth: 6,
    defaultHeight: 1,
  },
  {
    id: "micro-prism",
    label: "micro 3d",
    description: "miniature rotating 3D extruded prism monolith",
    defaultWidth: 5,
    defaultHeight: 2,
  },
  {
    id: "pulse-grid",
    label: "pulse grid",
    description: "breathing geometric diamond/aperture in half-blocks",
    defaultWidth: 4,
    defaultHeight: 2,
  },
  {
    id: "heartbeat",
    label: "heartbeat",
    description: "quiet studio trace with traveling ECG spike & glow",
    defaultWidth: 10,
    defaultHeight: 1,
  },
  {
    id: "newton",
    label: "newton",
    description: "luminous cradle beads with elastic end-bounce",
    defaultWidth: 7,
    defaultHeight: 1,
  },
  {
    id: "radar",
    label: "radar",
    description: "micro circular sweep with rotating phosphor decay",
    defaultWidth: 4,
    defaultHeight: 2,
  },
  {
    id: "morph",
    label: "morph",
    description: "geometric half-block morph: square → diamond → ring → cross",
    defaultWidth: 4,
    defaultHeight: 2,
  },
  {
    id: "equalizer",
    label: "equalizer",
    description: "multi-harmonic vertical density bars (▁▂▃▄▅▆▇█)",
    defaultWidth: 6,
    defaultHeight: 1,
  },
  {
    id: "braille-comet",
    label: "braille comet",
    description: "ultra-compact truecolor sweeping Braille ribbon",
    defaultWidth: 3,
    defaultHeight: 1,
  },
  {
    id: "shimmer-grain",
    label: "shimmer grain",
    description: "living monochrome/prism film-grain density field",
    defaultWidth: 6,
    defaultHeight: 1,
  },
];

function lerp(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

function sampleStops(stops: readonly Rgb[], t: number): Rgb {
  const c = Math.max(0, Math.min(1, t));
  if (stops.length === 0) return [220, 224, 232];
  if (stops.length === 1) return stops[0];
  const s = c * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(s));
  const f = s - idx;
  return [
    lerp(stops[idx][0], stops[idx + 1][0], f),
    lerp(stops[idx][1], stops[idx + 1][1], f),
    lerp(stops[idx][2], stops[idx + 1][2], f),
  ];
}

function scaleRgb([r, g, b]: Rgb, k: number): Rgb {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return [clamp(r * k), clamp(g * k), clamp(b * k)];
}

function applyEasing(u: number, easing: SpinnerEasing): number {
  const t = ((u % 1) + 1) % 1;
  switch (easing) {
    case "sine":
      return 0.5 - 0.5 * Math.cos(t * Math.PI * 2) > 0
        ? (1 - Math.cos(t * Math.PI)) / 2
        : t;
    case "bounce": {
      // Snappy elastic wave
      const s = Math.sin(t * Math.PI);
      return t < 0.5 ? 0.5 * Math.pow(s, 0.7) : 1 - 0.5 * Math.pow(s, 0.7);
    }
    case "step":
      return Math.floor(t * 8) / 8;
    case "linear":
    default:
      return t;
  }
}

function phaseProgress(tick: number, config: SpinnerDesignConfig): number {
  // 24 ticks per cycle at 1.0x (~1.6s cycle at 65ms or ~2.6s at 110ms)
  const raw = (tick * config.speed) / 22;
  let u = ((raw % 1) + 1) % 1;
  if (config.direction === "reverse") {
    u = 1 - u;
  } else if (config.direction === "ping-pong") {
    const p = ((raw % 2) + 2) % 2;
    u = p <= 1 ? p : 2 - p;
  }
  return applyEasing(u, config.easing);
}

function renderHalfBlockPixels(pixels: Array<Array<Rgb | null>>): string[] {
  const h = pixels.length;
  const w = pixels[0]?.length ?? 0;
  const rows: string[] = [];
  for (let y = 0; y < h; y += 2) {
    let line = "";
    const topRow = pixels[y] ?? [];
    const botRow = pixels[y + 1] ?? [];
    for (let x = 0; x < w; x++) {
      const t = topRow[x] ?? null;
      const b = botRow[x] ?? null;
      if (t && b) {
        line += `${fgRgb(t)}${bgRgb(b)}▀${RESET}`;
      } else if (t) {
        line += `${fgRgb(t)}▀${RESET}`;
      } else if (b) {
        line += `${fgRgb(b)}▄${RESET}`;
      } else {
        line += " ";
      }
    }
    rows.push(line);
  }
  return rows;
}

const VBARS = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
const BRAILLE_RING = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const GRAIN_CHARS = [" ", "·", "░", "▒", "▓", "█"];

const MORPH_SHAPES: readonly (readonly string[])[] = [
  // Square
  ["####", "#..#", "#..#", "####"],
  // Diamond
  [".##.", "####", "####", ".##."],
  // Ring / aperture
  [".##.", "#@@#", "#@@#", ".##."],
  // Plus / cross
  [".##.", "####", ".##.", ".##."],
];

/**
 * Renders a frame of the configured activity indicator as 1 or 2 terminal rows.
 */
export function renderIndicatorFrame(
  tick: number,
  config: SpinnerDesignConfig = SPINNER_CONFIG,
): string[] {
  const w = Math.max(1, Math.min(14, Math.round(config.width)));
  const rows = config.height === 2 ? 2 : 1;
  const h = rows * 2; // vertical half-pixels
  const u = phaseProgress(tick, config);
  const trailDecay = 0.22 + (5 - Math.max(0, Math.min(5, config.trail))) * 0.14;
  const freq = 0.6 + config.density * 0.45;

  // Character-based styles (always 1 row, optionally padded to 2)
  if (config.style === "equalizer") {
    let line = "";
    for (let x = 0; x < w; x++) {
      const nx = w > 1 ? x / (w - 1) : 0.5;
      const wave =
        0.5 +
        0.32 * Math.sin(u * Math.PI * 2 * freq + x * 0.9) +
        0.18 * Math.cos(u * Math.PI * 4 - x * 1.4);
      const level = Math.max(1, Math.min(VBARS.length - 1, Math.round(wave * (VBARS.length - 1))));
      const col = sampleStops(config.stops, nx);
      const lit = 0.55 + 0.5 * (level / (VBARS.length - 1));
      line += `${fgRgb(scaleRgb(col, lit))}${VBARS[level]}${RESET}`;
    }
    return rows === 2 ? [line, " ".repeat(w)] : [line];
  }

  if (config.style === "braille-comet") {
    let line = "";
    const head = u * w;
    for (let x = 0; x < w; x++) {
      const dist = Math.min(
        Math.abs(x - head),
        Math.abs(x - head + w),
        Math.abs(x - head - w),
      );
      const glow = Math.max(0.22, Math.exp(-dist * trailDecay * 1.4));
      const frameIdx =
        Math.floor(u * BRAILLE_RING.length * Math.max(1, config.density * 0.5) + x * 2) %
        BRAILLE_RING.length;
      const col = dist < 0.7 ? config.accent : sampleStops(config.stops, w > 1 ? x / (w - 1) : u);
      line += `${fgRgb(scaleRgb(col, glow))}${BRAILLE_RING[frameIdx]}${RESET}`;
    }
    return rows === 2 ? [line, " ".repeat(w)] : [line];
  }

  if (config.style === "shimmer-grain") {
    const out: string[] = [];
    for (let r = 0; r < rows; r++) {
      let line = "";
      for (let x = 0; x < w; x++) {
        const nx = w > 1 ? x / (w - 1) : 0.5;
        const v =
          0.5 +
          0.5 *
            Math.sin(
              u * Math.PI * 2 +
                x * (0.7 + config.density * 0.35) +
                r * 1.7 +
                Math.sin(x * 2.3 + u * Math.PI * 4) * 0.6,
            );
        const idx = Math.max(0, Math.min(GRAIN_CHARS.length - 1, Math.floor(v * GRAIN_CHARS.length)));
        const col = idx === GRAIN_CHARS.length - 1 ? config.accent : sampleStops(config.stops, nx);
        line += `${fgRgb(scaleRgb(col, 0.45 + 0.6 * v))}${GRAIN_CHARS[idx]}${RESET}`;
      }
      out.push(line);
    }
    return out;
  }

  // Half-block 24-bit pixel canvas (w x h)
  const pixels: Array<Array<Rgb | null>> = Array.from({ length: h }, () =>
    Array<Rgb | null>(w).fill(null),
  );

  switch (config.style) {
    case "prism-wave": {
      for (let x = 0; x < w; x++) {
        const nx = w > 1 ? x / (w - 1) : 0.5;
        const wave = 0.5 + 0.48 * Math.sin(u * Math.PI * 2 - nx * Math.PI * freq);
        const peakY = (1 - wave) * (h - 1);
        const baseColor = sampleStops(config.stops, nx);
        for (let y = 0; y < h; y++) {
          const d = Math.abs(y - peakY);
          if (d < 0.72) {
            pixels[y][x] = scaleRgb(baseColor, 1.05);
          } else if (y > peakY && config.trail > 0) {
            const fade = Math.max(0.22, 0.78 - (y - peakY) * (0.28 - config.trail * 0.03));
            pixels[y][x] = scaleRgb(baseColor, fade);
          }
        }
      }
      break;
    }

    case "scanner": {
      const pos = u * (w - 1);
      for (let x = 0; x < w; x++) {
        const nx = w > 1 ? x / (w - 1) : 0.5;
        const dist = Math.abs(x - pos);
        const intensity = Math.exp(-dist * trailDecay * 1.15);
        if (intensity > 0.14) {
          const col = dist < 0.65 ? config.accent : sampleStops(config.stops, nx);
          for (let y = 0; y < h; y++) {
            const yFade = h > 2 && (y === 0 || y === h - 1) ? 0.7 : 1;
            pixels[y][x] = scaleRgb(col, intensity * yFade);
          }
        }
      }
      break;
    }

    case "orbit-3d": {
      const cx = (w - 1) / 2;
      const cy = (h - 1) / 2;
      const rx = Math.max(0.8, (w - 1) * 0.44);
      const ry = Math.max(0.45, (h - 1) * 0.42);
      const count = Math.max(1, Math.min(3, Math.ceil(config.density / 2)));

      // Subtle track
      for (let x = 0; x < w; x++) {
        const y = Math.round(cy);
        pixels[y][x] = scaleRgb(sampleStops(config.stops, 0.5), 0.24);
      }

      for (let b = 0; b < count; b++) {
        const angle = u * Math.PI * 2 + (b * Math.PI * 2) / count;
        const steps = 1 + Math.min(4, config.trail);
        for (let s = steps - 1; s >= 0; s--) {
          const a = angle - s * 0.32;
          const ox = cx + Math.cos(a) * rx;
          const oy = cy + Math.sin(a) * ry * 0.75;
          const depthZ = Math.sin(a); // +1 front, -1 back
          const gx = Math.max(0, Math.min(w - 1, Math.round(ox)));
          const gy = Math.max(0, Math.min(h - 1, Math.round(oy)));
          const base = s === 0 && b === 0 ? config.accent : sampleStops(config.stops, (b + 0.3) / count);
          const depthLit = 0.55 + 0.5 * ((depthZ + 1) / 2);
          const trailFade = Math.pow(0.66, s);
          pixels[gy][gx] = scaleRgb(base, depthLit * trailFade);
        }
      }
      break;
    }

    case "micro-prism": {
      // Tiny spinning 3D extruded diamond/monolith projected into w x h
      const yaw = u * Math.PI * 2;
      const pitch = 0.45 + 0.25 * Math.sin(u * Math.PI * 2);
      const cx = (w - 1) / 2;
      const cy = (h - 1) / 2;
      const radX = Math.max(1, w * 0.36);
      const radY = Math.max(0.8, h * 0.38);

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const nx = (x - cx) / radX;
          const ny = (y - cy) / radY;
          // Project onto rotated slab
          const rx = nx * Math.cos(yaw) + ny * Math.sin(pitch) * Math.sin(yaw);
          const ry = ny * Math.cos(pitch);
          const box = Math.max(Math.abs(rx), Math.abs(ry));
          if (box <= 1.0) {
            const faceGrad = (nx + 1) * 0.5;
            const light = 0.62 + 0.42 * Math.cos(yaw - nx * 0.7);
            const isCore = Math.hypot(nx, ny) < 0.42;
            const col = isCore ? config.accent : sampleStops(config.stops, faceGrad);
            pixels[y][x] = scaleRgb(col, Math.max(0.32, light));
          }
        }
      }
      break;
    }

    case "pulse-grid": {
      const cx = (w - 1) / 2;
      const cy = (h - 1) / 2;
      const maxR = Math.hypot(cx + 0.4, cy + 0.4);
      const pulse = 0.25 + 0.75 * (0.5 - 0.5 * Math.cos(u * Math.PI * 2));
      const ringR = pulse * maxR;
      const band = 0.55 + config.trail * 0.22;

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const dist = Math.abs(x - cx) + Math.abs(y - cy) * 0.9;
          const diff = Math.abs(dist - ringR);
          if (diff <= band) {
            const k = Math.max(0.25, 1 - diff / (band + 0.2));
            const col = dist < 0.75 ? config.accent : sampleStops(config.stops, dist / Math.max(1, maxR));
            pixels[y][x] = scaleRgb(col, k);
          }
        }
      }
      break;
    }

    case "heartbeat": {
      const head = u * w;
      const baseRow = h - 1;
      for (let x = 0; x < w; x++) {
        const dist = ((head - x) % w + w) % w;
        const glow = Math.max(0.18, Math.exp(-dist * trailDecay * 0.85));
        const col = dist < 1.2 ? config.accent : sampleStops(config.stops, w > 1 ? x / (w - 1) : 0.5);
        // Sharp ECG spike near the traveling pulse head
        let spikeY = baseRow;
        if (dist < 0.9) spikeY = 0;
        else if (dist < 1.7) spikeY = Math.min(h - 1, Math.floor(h / 2));
        pixels[spikeY][x] = scaleRgb(col, glow);
        if (dist >= 1.7 && glow > 0.25) {
          pixels[baseRow][x] = scaleRgb(col, glow * 0.55);
        }
      }
      break;
    }

    case "newton": {
      const beads = Math.max(3, Math.min(w - 2, 2 + config.density));
      const startX = Math.floor((w - beads) / 2);
      const swing = Math.sin(u * Math.PI * 2);
      const yMid = Math.floor(h / 2);

      for (let i = 0; i < beads; i++) {
        let bx = startX + i;
        let isActive = false;
        if (i === 0 && swing < 0) {
          bx = Math.max(0, Math.round(startX + swing * Math.max(1, startX)));
          isActive = true;
        } else if (i === beads - 1 && swing > 0) {
          const room = w - 1 - (startX + beads - 1);
          bx = Math.min(w - 1, Math.round(startX + i + swing * Math.max(1, room)));
          isActive = true;
        }
        const col = isActive ? config.accent : sampleStops(config.stops, i / Math.max(1, beads - 1));
        pixels[yMid][bx] = scaleRgb(col, isActive ? 1.05 : 0.75);
        if (h > 2 && isActive) {
          pixels[Math.max(0, yMid - 1)][bx] = scaleRgb(col, 0.55);
        }
      }
      break;
    }

    case "radar": {
      const cx = (w - 1) / 2;
      const cy = (h - 1) / 2;
      const sweep = u * Math.PI * 2;
      const arcWidth = 0.7 + config.trail * 0.35;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const angle = Math.atan2(y - cy, x - cx);
          const diff = ((sweep - angle) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
          if (diff <= arcWidth) {
            const k = Math.max(0.2, 1 - diff / arcWidth);
            const col = diff < 0.35 ? config.accent : sampleStops(config.stops, k);
            pixels[y][x] = scaleRgb(col, k);
          } else {
            pixels[y][x] = scaleRgb(sampleStops(config.stops, 0.8), 0.16);
          }
        }
      }
      break;
    }

    case "morph": {
      const idx = Math.floor(u * MORPH_SHAPES.length) % MORPH_SHAPES.length;
      const shape = MORPH_SHAPES[idx];
      const sh = shape.length;
      const sw = shape[0].length;
      for (let y = 0; y < h; y++) {
        const sy = Math.min(sh - 1, Math.floor((y / h) * sh));
        for (let x = 0; x < w; x++) {
          const sx = Math.min(sw - 1, Math.floor((x / w) * sw));
          const ch = shape[sy][sx];
          if (ch === "@") {
            pixels[y][x] = config.accent;
          } else if (ch === "#") {
            pixels[y][x] = sampleStops(config.stops, (x + y) / Math.max(1, w + h - 2));
          }
        }
      }
      break;
    }
  }

  return renderHalfBlockPixels(pixels);
}

/**
 * Renders the first inline row of the activity indicator (for compact 1-line rows
 * like status footer or Run lists).
 */
export function renderInlineIndicator(
  tick: number,
  config: SpinnerDesignConfig = SPINNER_CONFIG,
): string {
  const inlineCfg: SpinnerDesignConfig =
    config.height === 1 ? config : { ...config, height: 1 };
  return renderIndicatorFrame(tick, inlineCfg)[0] ?? "";
}

/**
 * Styles the label next to the activity indicator — supports a subtle traveling
 * truecolor shimmer sweep across the text when `labelStyle === "shimmer"`.
 */
export function styleActivityLabel(
  text: string,
  tick: number,
  config: SpinnerDesignConfig = SPINNER_CONFIG,
): string {
  if (!text) return "";
  if (config.labelStyle === "bright") {
    return ansi.fg.softWhite(text);
  }
  if (config.labelStyle === "muted") {
    return ansi.fg.muted(text);
  }

  // Subtle traveling highlight sweep across the text
  const u = phaseProgress(tick, config);
  const center = u * (text.length + 6) - 3;
  const baseRgb: Rgb = [144, 150, 162];
  const hiRgb: Rgb = [238, 242, 248];
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const d = Math.abs(i - center);
    const k = d < 3.2 ? Math.cos((d / 3.2) * (Math.PI / 2)) : 0;
    const rgb: Rgb = [
      lerp(baseRgb[0], hiRgb[0], k),
      lerp(baseRgb[1], hiRgb[1], k),
      lerp(baseRgb[2], hiRgb[2], k),
    ];
    out += `${fgRgb(rgb)}${text[i]}`;
  }
  return `${out}${RESET}`;
}
