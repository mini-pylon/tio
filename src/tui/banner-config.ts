export type Rgb = readonly [number, number, number];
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
  name: "tio",
  paletteName: "studio prism",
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
  gradientMode: "radial",
  gutter: 3,
  titleStyle: "white",
  width: 22,
  height: 8,
  scale: 0.85,
  yaw: -26,
  pitch: 25,
  roll: -8,
  depth: 3,
  perspective: 35,
  motionName: "figure-8",
  motionSpeed: 1,
};
