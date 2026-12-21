import type { Rgb } from "./banner-config.ts";

export type SpinnerStyleId =
  | "prism-wave"
  | "scanner"
  | "orbit-3d"
  | "micro-prism"
  | "pulse-grid"
  | "heartbeat"
  | "newton"
  | "radar"
  | "morph"
  | "equalizer"
  | "braille-comet"
  | "shimmer-grain";

export type SpinnerEasing = "linear" | "sine" | "bounce" | "step";
export type SpinnerDirection = "forward" | "reverse" | "ping-pong";
export type SpinnerLabelStyle = "shimmer" | "muted" | "bright";

export interface SpinnerDesignConfig {
  style: SpinnerStyleId;
  paletteName: string;
  stops: readonly Rgb[];
  accent: Rgb;
  /** Width in terminal columns (1 - 14) */
  width: number;
  /** Height in terminal rows (1 or 2; each row = 2 vertical half-pixels) */
  height: 1 | 2;
  /** Playback speed multiplier (0.25 - 3.0) */
  speed: number;
  /** Phosphor trail / persistence (0 = crisp, 5 = long glow) */
  trail: number;
  /** Motion easing curve */
  easing: SpinnerEasing;
  /** Sweep direction */
  direction: SpinnerDirection;
  /** Pattern density / harmonic frequency (1 - 5) */
  density: number;
  /** Styling of adjacent status text */
  labelStyle: SpinnerLabelStyle;
}

export const SPINNER_CONFIG: SpinnerDesignConfig = {
  style: "scanner",
  paletteName: "monochrome",
  stops: [
    [250, 250, 252],
    [196, 200, 208],
    [118, 124, 136],
  ],
  accent: [255, 255, 255],
  width: 6,
  height: 1,
  speed: 1.25,
  trail: 4,
  easing: "linear",
  direction: "ping-pong",
  density: 1,
  labelStyle: "bright",
};
