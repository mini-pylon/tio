import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ansi, fitLine, hairline, RESET, truncateAnsi } from "./ansi.ts";
import { fgRgb, type Rgb } from "./banner.ts";
import { PALETTE_PRESETS } from "./banner-studio.ts";
import { SPIN_SPEED_STEPS } from "./banner-motion.ts";
import {
  renderIndicatorFrame,
  renderInlineIndicator,
  SPINNER_CONFIG,
  SPINNER_STYLES,
  type SpinnerDesignConfig,
  type SpinnerDirection,
  type SpinnerEasing,
  styleActivityLabel,
} from "./spinner.ts";
import type { SpinnerLabelStyle } from "./spinner-config.ts";
import {
  addSpinnerPatch,
  deleteSpinnerPatch,
  getSpinnerPatchesFilePath,
  loadSpinnerPatchBank,
  saveSpinnerConfigOverride,
  saveSpinnerPatchBank,
  type SpinnerPatch,
  type SpinnerPatchBank,
  updateSpinnerPatch,
} from "./spinner-patches.ts";

const EASINGS: readonly SpinnerEasing[] = ["linear", "sine", "bounce", "step"];
const DIRECTIONS: readonly SpinnerDirection[] = ["forward", "reverse", "ping-pong"];
const LABEL_STYLES: readonly SpinnerLabelStyle[] = ["shimmer", "muted", "bright"];

type StudioMode = "config" | "patches" | "save-patch";
type StageViewMode = "context" | "center" | "cinema";

type ControlId =
  | "style"
  | "palette"
  | "width"
  | "height"
  | "label"
  | "speed"
  | "trail"
  | "easing"
  | "direction"
  | "density";

const CONTROL_ORDER: readonly ControlId[] = [
  "style",
  "palette",
  "width",
  "height",
  "label",
  "speed",
  "trail",
  "easing",
  "direction",
  "density",
];

export function getSpinnerConfigFilePath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(thisDir, "spinner-config.ts");
}

export function serializeSpinnerConfigTs(config: SpinnerDesignConfig): string {
  const formatStops = (stops: readonly Rgb[]) =>
    stops.map(([r, g, b]) => `    [${r}, ${g}, ${b}],`).join("\n");
  return `import type { Rgb } from "./banner-config.ts";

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
  style: ${JSON.stringify(config.style)},
  paletteName: ${JSON.stringify(config.paletteName)},
  stops: [
${formatStops(config.stops)}
  ],
  accent: [${config.accent[0]}, ${config.accent[1]}, ${config.accent[2]}],
  width: ${Math.max(1, Math.min(14, Math.round(config.width)))},
  height: ${config.height === 2 ? 2 : 1},
  speed: ${Number(config.speed.toFixed(2))},
  trail: ${Math.max(0, Math.min(5, Math.round(config.trail)))},
  easing: ${JSON.stringify(config.easing)},
  direction: ${JSON.stringify(config.direction)},
  density: ${Math.max(1, Math.min(5, Math.round(config.density)))},
  labelStyle: ${JSON.stringify(config.labelStyle)},
};
`;
}

function formatBar(value: number, min: number, max: number, slots = 7): string {
  const ratio = max > min ? (value - min) / (max - min) : 0;
  const pos = Math.max(0, Math.min(slots - 1, Math.round(ratio * (slots - 1))));
  let out = "";
  for (let i = 0; i < slots; i++) {
    out += i === pos ? ansi.fg.cyan("●") : ansi.fg.hairline("─");
  }
  return out;
}

export class SpinnerStudioApp {
  private config: SpinnerDesignConfig;
  private patchBank: SpinnerPatchBank;
  private patchCursor = 0;
  private auditionSnapshot: { config: SpinnerDesignConfig; dirty: boolean } | null = null;
  private patchNameInput = "";
  private mode: StudioMode = "config";
  private stageView: StageViewMode = "context";
  private showSurroundingText = true;
  private controlIndex = 0;
  private paletteIndex = 0;
  private speedIndex = 3; // 1.00x
  private tick = 0;
  private playing = true;
  private dirty = false;
  private active = false;
  private timer: NodeJS.Timeout | null = null;
  private notice = "↑↓←→ tweak · p patches · [/] bank · z view · c text · Space pause · s save";
  private noticeTone: "muted" | "ok" | "warn" = "muted";

  private readonly configPath: string;
  private readonly patchesPath: string;

  constructor(options?: { configPath?: string; patchesPath?: string }) {
    this.configPath = options?.configPath ?? getSpinnerConfigFilePath();
    this.patchesPath = options?.patchesPath ?? getSpinnerPatchesFilePath();
    this.patchBank = loadSpinnerPatchBank(this.patchesPath);
    const active = this.getActivePatch();
    this.config = this.cloneConfig(active?.config ?? SPINNER_CONFIG);
    this.syncIndicesFromConfig();
  }

  private cloneConfig(c: SpinnerDesignConfig): SpinnerDesignConfig {
    return {
      ...c,
      stops: c.stops.map((s) => [...s] as Rgb),
      accent: [...c.accent] as Rgb,
    };
  }

  private getActivePatch(): SpinnerPatch | undefined {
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

  private syncIndicesFromConfig(): void {
    const pIdx = PALETTE_PRESETS.findIndex((p) => p.name === this.config.paletteName);
    if (pIdx >= 0) this.paletteIndex = pIdx;
    let best = 3;
    let bestDiff = Infinity;
    for (let i = 0; i < SPIN_SPEED_STEPS.length; i++) {
      const d = Math.abs(SPIN_SPEED_STEPS[i] - this.config.speed);
      if (d < bestDiff) {
        bestDiff = d;
        best = i;
      }
    }
    this.speedIndex = best;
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

    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b]0;tio · Activity Indicator Studio\x1b\\");
    this.timer = setInterval(() => {
      if (this.playing) {
        this.tick++;
        this.render();
      }
    }, 70);
    this.timer.unref();
    this.render();
  }

  public stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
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
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    process.stdin.pause();
    process.stdout.write("\x1b[0m\x1b[?25h\x1b[?1049l");
    console.error("tio spinner-studio fatal error:", err);
    process.exit(1);
  };

  private onExitSignal = (): void => this.stop();
  private onResize = (): void => this.render();

  private setNotice(text: string, tone: "muted" | "ok" | "warn" = "muted"): void {
    this.notice = text;
    this.noticeTone = tone;
  }

  private loadPatch(patch: SpinnerPatch, persist = true): void {
    this.config = this.cloneConfig(patch.config);
    this.syncIndicesFromConfig();
    this.patchBank = { ...this.patchBank, activePatchId: patch.id };
    if (persist) {
      try {
        saveSpinnerPatchBank(this.patchBank, this.patchesPath);
      } catch {
        // ignore
      }
    }
    this.dirty = false;
  }

  private stepPatch(delta: -1 | 1): void {
    const total = this.patchBank.patches.length;
    if (total <= 1) return;
    const nextIdx = (this.getActivePatchIndex() + delta + total) % total;
    const nextPatch = this.patchBank.patches[nextIdx];
    this.loadPatch(nextPatch, true);
    const num = String(nextIdx + 1).padStart(2, "0");
    this.setNotice(`Loaded patch ${num} · ${nextPatch.label} (s to apply to tio)`, "ok");
  }

  private openPatchBank(): void {
    this.auditionSnapshot = {
      config: this.cloneConfig(this.config),
      dirty: this.dirty,
    };
    this.patchCursor = this.getActivePatchIndex();
    this.mode = "patches";
    this.setNotice(
      "↑↓ audition live · Enter load · n new · u overwrite · d del · Space pause · Esc cancel",
      "muted",
    );
  }

  private cancelPatchBank(): void {
    if (this.auditionSnapshot) {
      this.config = this.cloneConfig(this.auditionSnapshot.config);
      this.dirty = this.auditionSnapshot.dirty;
      this.syncIndicesFromConfig();
      this.auditionSnapshot = null;
    }
    this.mode = "config";
    this.setNotice("Restored previous indicator.", "muted");
  }

  private openSavePatchPrompt(): void {
    if (!this.auditionSnapshot) {
      this.auditionSnapshot = {
        config: this.cloneConfig(this.config),
        dirty: this.dirty,
      };
    } else {
      this.config = this.cloneConfig(this.auditionSnapshot.config);
    }
    this.patchNameInput = `${this.config.style.replace(/-/g, " ")}`.slice(0, 24);
    this.mode = "save-patch";
    this.setNotice("Name your patch and press Enter to save (Esc to cancel).", "muted");
  }

  private saveToTio(): void {
    try {
      saveSpinnerConfigOverride(this.config);
      if (fileURLToPath(import.meta.url).endsWith(".ts") && fs.existsSync(this.configPath)) {
        try {
          fs.writeFileSync(this.configPath, serializeSpinnerConfigTs(this.config), "utf8");
        } catch {
          // non-fatal if source dir is read-only
        }
      }
      const activePatch = this.getActivePatch();
      if (activePatch) {
        this.patchBank = updateSpinnerPatch(this.patchBank, activePatch.id, this.config);
        saveSpinnerPatchBank(this.patchBank, this.patchesPath);
      }
      this.dirty = false;
      this.setNotice(
        `✓ Saved to tio + patch "${activePatch?.label ?? this.config.style}" — launch tio to see it live!`,
        "ok",
      );
    } catch (err) {
      this.setNotice(
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        "warn",
      );
    }
  }

  private adjustSpeed(delta: -1 | 1): void {
    this.speedIndex = Math.max(
      0,
      Math.min(SPIN_SPEED_STEPS.length - 1, this.speedIndex + delta),
    );
    const spd = SPIN_SPEED_STEPS[this.speedIndex];
    this.config = { ...this.config, speed: spd };
    this.dirty = true;
    this.setNotice(`Speed: ${spd.toFixed(2)}×`, "muted");
  }

  private cycleStageView(): void {
    const order: readonly StageViewMode[] = ["context", "center", "cinema"];
    const next = order[(order.indexOf(this.stageView) + 1) % order.length];
    this.stageView = next;
    this.setNotice(
      next === "cinema"
        ? "Cinema view · [/] patches · -/+ speed · Space pause · c text · z/Esc exit"
        : next === "center"
          ? "Stage view: centered indicator (z for cinema · c toggle text)"
          : "Stage view: live tio context preview",
      next === "context" ? "muted" : "ok",
    );
  }

  private toggleSurroundingText(): void {
    this.showSurroundingText = !this.showSurroundingText;
    this.setNotice(
      this.showSurroundingText ? "Surrounding text: shown" : "Surrounding text: hidden",
      "muted",
    );
  }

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
        } else if (this.mode === "patches" || this.mode === "save-patch") {
          this.cancelPatchBank();
        }
        i++;
        continue;
      }

      const code = ch.charCodeAt(0);
      if (code === 3) {
        this.stop();
        return;
      }

      if (this.mode === "save-patch") {
        this.handleSavePatchKey(ch, code);
      } else if (this.mode === "patches") {
        this.handlePatchesKey(ch, code);
      } else {
        this.handleConfigKey(ch, code);
      }
      i++;
    }
    this.render();
  };

  private handleArrow(dir: "up" | "down" | "left" | "right"): void {
    if (this.mode === "save-patch") return;
    if (this.mode === "patches") {
      const total = this.patchBank.patches.length;
      if (total === 0) return;
      if (dir === "up") this.patchCursor = (this.patchCursor + total - 1) % total;
      else if (dir === "down") this.patchCursor = (this.patchCursor + 1) % total;
      else return;
      const p = this.patchBank.patches[this.patchCursor];
      if (p) {
        this.config = this.cloneConfig(p.config);
        this.syncIndicesFromConfig();
        const num = String(this.patchCursor + 1).padStart(2, "0");
        this.setNotice(`Auditioning ${num} · ${p.label} — Enter load · Esc cancel`, "muted");
      }
      return;
    }

    const len = CONTROL_ORDER.length;
    if (dir === "up") this.controlIndex = (this.controlIndex + len - 1) % len;
    else if (dir === "down") this.controlIndex = (this.controlIndex + 1) % len;
    else if (dir === "left") this.adjustControl(-1);
    else if (dir === "right") this.adjustControl(1);
  }

  private adjustControl(delta: -1 | 1): void {
    const id = CONTROL_ORDER[this.controlIndex];
    switch (id) {
      case "style": {
        const curIdx = SPINNER_STYLES.findIndex((s) => s.id === this.config.style);
        const nextDef =
          SPINNER_STYLES[
            (Math.max(0, curIdx) + delta + SPINNER_STYLES.length) % SPINNER_STYLES.length
          ];
        this.config = {
          ...this.config,
          style: nextDef.id,
          width: nextDef.defaultWidth,
          height: nextDef.defaultHeight,
        };
        this.dirty = true;
        this.setNotice(`${nextDef.label}: ${nextDef.description}`, "muted");
        break;
      }
      case "palette": {
        this.paletteIndex =
          (this.paletteIndex + delta + PALETTE_PRESETS.length) % PALETTE_PRESETS.length;
        const pal = PALETTE_PRESETS[this.paletteIndex];
        this.config = {
          ...this.config,
          paletteName: pal.name,
          stops: pal.letterStops.map((s) => [...s] as Rgb),
          accent: [...(pal.accentStops[0] ?? pal.letterStops[0])] as Rgb,
        };
        this.dirty = true;
        this.setNotice(`Palette: ${pal.name}`, "muted");
        break;
      }
      case "width": {
        const next = Math.max(1, Math.min(14, this.config.width + delta));
        this.config = { ...this.config, width: next };
        this.dirty = true;
        this.setNotice(`Width: ${next} cols`, "muted");
        break;
      }
      case "height": {
        const next: 1 | 2 = this.config.height === 1 ? 2 : 1;
        this.config = { ...this.config, height: next };
        this.dirty = true;
        this.setNotice(
          next === 1 ? "Height: 1 row (inline)" : "Height: 2 rows (4px vertical half-blocks)",
          "muted",
        );
        break;
      }
      case "label": {
        const idx = LABEL_STYLES.indexOf(this.config.labelStyle);
        const next =
          LABEL_STYLES[(Math.max(0, idx) + delta + LABEL_STYLES.length) % LABEL_STYLES.length];
        this.config = { ...this.config, labelStyle: next };
        this.dirty = true;
        this.setNotice(`Label style: ${next}`, "muted");
        break;
      }
      case "speed":
        this.adjustSpeed(delta);
        break;
      case "trail": {
        const next = Math.max(0, Math.min(5, this.config.trail + delta));
        this.config = { ...this.config, trail: next };
        this.dirty = true;
        this.setNotice(`Phosphor trail: ${next}/5`, "muted");
        break;
      }
      case "easing": {
        const idx = EASINGS.indexOf(this.config.easing);
        const next = EASINGS[(Math.max(0, idx) + delta + EASINGS.length) % EASINGS.length];
        this.config = { ...this.config, easing: next };
        this.dirty = true;
        this.setNotice(`Easing: ${next}`, "muted");
        break;
      }
      case "direction": {
        const idx = DIRECTIONS.indexOf(this.config.direction);
        const next =
          DIRECTIONS[(Math.max(0, idx) + delta + DIRECTIONS.length) % DIRECTIONS.length];
        this.config = { ...this.config, direction: next };
        this.dirty = true;
        this.setNotice(`Direction: ${next}`, "muted");
        break;
      }
      case "density": {
        const next = Math.max(1, Math.min(5, this.config.density + delta));
        this.config = { ...this.config, density: next };
        this.dirty = true;
        this.setNotice(`Density / harmonics: ${next}/5`, "muted");
        break;
      }
    }
  }

  private handleConfigKey(ch: string, code: number): void {
    if (ch === "q") {
      this.stop();
      return;
    }
    if (code === 9) {
      this.controlIndex = this.controlIndex < 5 ? 5 : 0;
      return;
    }
    if (ch === "j") this.handleArrow("down");
    else if (ch === "k") this.handleArrow("up");
    else if (ch === "h") this.handleArrow("left");
    else if (ch === "l" || code === 13) this.handleArrow("right");
    else if (ch === " " || ch === "a") {
      this.playing = !this.playing;
      this.setNotice(
        this.playing ? "Playing animation." : "Paused — press . to step 1 frame or Space to resume.",
        "muted",
      );
    } else if (ch === "." && !this.playing) {
      this.tick++;
    } else if (ch === "-" || ch === "_") this.adjustSpeed(-1);
    else if (ch === "+" || ch === "=") this.adjustSpeed(1);
    else if (ch === "[") this.stepPatch(-1);
    else if (ch === "]") this.stepPatch(1);
    else if (ch === "p") {
      if (this.stageView === "cinema") this.stageView = "center";
      this.openPatchBank();
    } else if (ch === "w") {
      if (this.stageView === "cinema") this.stageView = "center";
      this.openSavePatchPrompt();
    } else if (ch === "z") this.cycleStageView();
    else if (ch === "c") this.toggleSurroundingText();
    else if (ch === "s") this.saveToTio();
    else if (ch === "r") {
      const active = this.getActivePatch();
      if (active) {
        this.loadPatch(active, false);
        this.setNotice(`Reset to patch "${active.label}".`, "muted");
      }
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
    if (ch === "j") this.handleArrow("down");
    else if (ch === "k") this.handleArrow("up");
    else if (ch === " " || ch === "a") {
      this.playing = !this.playing;
    } else if (ch === "z") this.cycleStageView();
    else if (ch === "c") this.toggleSurroundingText();
    else if (ch === "-" || ch === "_") this.adjustSpeed(-1);
    else if (ch === "+" || ch === "=") this.adjustSpeed(1);
    else if (code === 13 || code === 10) {
      const chosen = this.patchBank.patches[this.patchCursor];
      if (chosen) {
        this.auditionSnapshot = null;
        this.loadPatch(chosen, true);
        this.mode = "config";
        const num = String(this.patchCursor + 1).padStart(2, "0");
        this.setNotice(`Loaded patch ${num} · ${chosen.label} (press s to save to tio).`, "ok");
      }
    } else if (ch === "n" || ch === "w") {
      this.openSavePatchPrompt();
    } else if (ch === "u" || ch === "s") {
      const target = this.patchBank.patches[this.patchCursor];
      const source = this.auditionSnapshot?.config ?? this.config;
      if (target) {
        this.patchBank = updateSpinnerPatch(this.patchBank, target.id, source);
        try {
          saveSpinnerPatchBank(this.patchBank, this.patchesPath);
        } catch (err) {
          this.setNotice(
            `Patch save failed: ${err instanceof Error ? err.message : String(err)}`,
            "warn",
          );
          return;
        }
        this.auditionSnapshot = null;
        this.loadPatch(this.patchBank.patches[this.patchCursor], false);
        this.mode = "config";
        this.setNotice(`✓ Updated patch "${target.label}".`, "ok");
      }
    } else if (ch === "d" || code === 127 || code === 8) {
      const target = this.patchBank.patches[this.patchCursor];
      if (!target) return;
      const res = deleteSpinnerPatch(this.patchBank, target.id);
      if (!res.deleted) {
        this.setNotice("Cannot delete the last remaining patch.", "warn");
        return;
      }
      this.patchBank = res.bank;
      this.patchCursor = Math.min(this.patchCursor, this.patchBank.patches.length - 1);
      try {
        saveSpinnerPatchBank(this.patchBank, this.patchesPath);
      } catch (err) {
        this.setNotice(
          `Patch save failed: ${err instanceof Error ? err.message : String(err)}`,
          "warn",
        );
        return;
      }
      const next = this.patchBank.patches[this.patchCursor];
      if (next) {
        this.config = this.cloneConfig(next.config);
        this.syncIndicesFromConfig();
      }
      this.setNotice(`Deleted patch "${target.label}".`, "muted");
    }
  }

  private handleSavePatchKey(ch: string, code: number): void {
    if (code === 13 || code === 10) {
      const source = this.auditionSnapshot?.config ?? this.config;
      const label = this.patchNameInput.trim() || source.style;
      const { bank, patch } = addSpinnerPatch(this.patchBank, label, source);
      this.patchBank = bank;
      try {
        saveSpinnerPatchBank(this.patchBank, this.patchesPath);
      } catch (err) {
        this.setNotice(
          `Patch save failed: ${err instanceof Error ? err.message : String(err)}`,
          "warn",
        );
        return;
      }
      this.auditionSnapshot = null;
      this.config = this.cloneConfig(patch.config);
      this.syncIndicesFromConfig();
      this.dirty = false;
      this.mode = "config";
      const num = String(this.patchBank.patches.length).padStart(2, "0");
      this.setNotice(`✓ Saved new patch ${num} · ${patch.label} (press s to apply to tio)`, "ok");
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

  private renderSwatches(stops: readonly Rgb[], accent: Rgb): string {
    return `${stops.map((c) => `${fgRgb(c)}█${RESET}`).join("")}${fgRgb(accent)}█${RESET}`;
  }

  private formatControlRow(id: ControlId, idx: number, maxW: number): string {
    const selected = idx === this.controlIndex;
    const caret = selected ? ansi.fg.cyan("›") : " ";
    let label = "";
    let value = "";

    switch (id) {
      case "style": {
        const defIdx = SPINNER_STYLES.findIndex((s) => s.id === this.config.style);
        const def = SPINNER_STYLES[Math.max(0, defIdx)];
        label = "Style";
        value = `${def.label} ${ansi.fg.subtle(`(${Math.max(0, defIdx) + 1}/${SPINNER_STYLES.length})`)}`;
        break;
      }
      case "palette":
        label = "Palette";
        value = `${this.config.paletteName} ${this.renderSwatches(this.config.stops, this.config.accent)}`;
        break;
      case "width":
        label = "Width";
        value = `${formatBar(this.config.width, 1, 14)} ${String(this.config.width).padStart(2)}c`;
        break;
      case "height":
        label = "Height";
        value = this.config.height === 1 ? "1 row (inline)" : "2 rows (4px)";
        break;
      case "label":
        label = "Label";
        value = this.config.labelStyle;
        break;
      case "speed":
        label = "Speed";
        value = `${formatBar(this.speedIndex, 0, SPIN_SPEED_STEPS.length - 1)} ${this.config.speed.toFixed(2)}×`;
        break;
      case "trail":
        label = "Trail";
        value = `${formatBar(this.config.trail, 0, 5, 6)} ${this.config.trail}/5`;
        break;
      case "easing":
        label = "Easing";
        value = this.config.easing;
        break;
      case "direction":
        label = "Dir";
        value = this.config.direction;
        break;
      case "density":
        label = "Density";
        value = `${formatBar(this.config.density, 1, 5, 5)} ${this.config.density}/5`;
        break;
    }

    const styledLabel = selected
      ? ansi.bold(ansi.fg.brightWhite(label.padEnd(8)))
      : ansi.fg.muted(label.padEnd(8));
    const wrappedVal = selected
      ? `${ansi.fg.hairline("◀")} ${value} ${ansi.fg.hairline("▶")}`
      : value;
    return fitLine(`${caret} ${styledLabel} ${wrappedVal}`, maxW);
  }

  private render(): void {
    const cols = Math.max(44, process.stdout.columns || 80);
    const termRows = Math.max(22, process.stdout.rows || 30);
    const lines: string[] = [];

    const activePatch = this.getActivePatch();
    const activeNum = String(this.getActivePatchIndex() + 1).padStart(2, "0");
    const fullInd = renderIndicatorFrame(this.tick, this.config);
    const inlineInd = renderInlineIndicator(this.tick, this.config);

    // Cinema view: indicator alone in the exact center of the pane
    if (this.stageView === "cinema") {
      const indRows = fullInd;
      const topPad = Math.max(0, Math.floor((termRows - indRows.length - (this.showSurroundingText ? 2 : 0)) / 2));
      const padLeft = " ".repeat(Math.max(0, Math.floor((cols - this.config.width) / 2)));
      for (let i = 0; i < topPad; i++) lines.push("");
      for (const r of indRows) lines.push(`${padLeft}${r}`);
      if (this.showSurroundingText) {
        lines.push("");
        const cap = `${this.config.style} · ${this.config.paletteName}`;
        const capPad = " ".repeat(Math.max(0, Math.floor((cols - cap.length) / 2)));
        lines.push(`${capPad}${styleActivityLabel(cap, this.tick, this.config)}`);
      }
      const frame = `\x1b[?2026h\x1b[H\x1b[2J${lines.map((l) => truncateAnsi(l, cols)).join("\r\n")}\x1b[?2026l`;
      process.stdout.write(frame);
      return;
    }

    // Header
    const patchBadge = activePatch
      ? ansi.fg.softWhite(`[${activeNum} · ${activePatch.label}]`)
      : "";
    const playTag = this.playing ? ansi.fg.green("[LIVE]") : ansi.fg.yellow("[PAUSED]");
    const viewTag = this.stageView === "center" ? ansi.fg.cyan(" [CENTER]") : "";
    const textTag = !this.showSurroundingText ? ansi.fg.subtle(" [NO TEXT]") : "";
    const dirtyDot = this.dirty ? ansi.fg.yellow(" · unsaved") : ansi.fg.green(" · saved");
    lines.push(
      truncateAnsi(
        `  ${ansi.bold(ansi.fg.brightWhite("tio activity indicator studio"))}  ${patchBadge}  ${playTag}${viewTag}${textTag}${dirtyDot}`,
        cols,
      ),
    );
    lines.push(hairline(cols));

    // Fixed-height 9-row preview stage (zero layout shift between 1-row & 2-row indicators!)
    const stageRows = 9;
    const stageContent: string[] = [];

    if (this.stageView === "center") {
      const padLeft = " ".repeat(Math.max(0, Math.floor((cols - this.config.width) / 2)));
      for (const r of fullInd) stageContent.push(`${padLeft}${r}`);
      if (this.showSurroundingText) {
        stageContent.push("");
        const think = "thinking…";
        const padT = " ".repeat(Math.max(0, Math.floor((cols - think.length) / 2)));
        stageContent.push(`${padT}${styleActivityLabel(think, this.tick, this.config)}`);
      }
    } else if (!this.showSurroundingText) {
      for (const r of fullInd) stageContent.push(`  ${r}`);
    } else {
      // Realistic multi-context tio preview
      stageContent.push(
        truncateAnsi(
          `  ${ansi.fg.softWhite("›")} ${ansi.fg.muted("Critique fixtures/studio-landing/screenshot.png")}`,
          cols,
        ),
      );
      stageContent.push(hairline(cols));
      const thinkLabel = styleActivityLabel("thinking…", this.tick, this.config);
      if (fullInd.length === 2) {
        stageContent.push(truncateAnsi(`  ${fullInd[0]}  ${thinkLabel}`, cols));
        stageContent.push(truncateAnsi(`  ${fullInd[1]}`, cols));
      } else {
        stageContent.push(truncateAnsi(`  ${fullInd[0]}  ${thinkLabel}`, cols));
      }
      stageContent.push(
        truncateAnsi(
          `  ${inlineInd}  ${styleActivityLabel("Viewing image · screenshot.png", this.tick, this.config)}`,
          cols,
        ),
      );
      stageContent.push(
        truncateAnsi(
          `  ${inlineInd}  ${ansi.fg.softWhite("R1")}  ${ansi.fg.magenta("claude")} ${ansi.fg.subtle("[study]")} ${ansi.fg.softWhite("Refining hero rhythm")} ${ansi.fg.muted("· 0:14")}`,
          cols,
        ),
      );
    }

    const padTotal = Math.max(0, stageRows - stageContent.length);
    const padTop = Math.floor(padTotal / 2);
    const padBottom = padTotal - padTop;
    for (let i = 0; i < padTop; i++) lines.push("");
    lines.push(...stageContent);
    for (let i = 0; i < padBottom; i++) lines.push("");
    lines.push(hairline(cols));

    // Bottom workspace
    if (this.mode === "save-patch") {
      lines.push("");
      lines.push(`  ${ansi.bold(ansi.fg.brightWhite("Save current indicator as a new patch"))}`);
      lines.push("");
      lines.push(
        `  Name: ${ansi.bold(ansi.fg.brightWhite(this.patchNameInput))}${ansi.fg.cyan("▎")}  ${ansi.fg.muted("(1–28 chars)")}`,
      );
      lines.push("");
      lines.push(`  ${ansi.fg.muted("Enter save · Esc cancel · Backspace delete")}`);
    } else if (this.mode === "patches") {
      lines.push(
        `  ${ansi.bold(ansi.fg.brightWhite(`Patch Bank (${this.patchBank.patches.length})`))}  ${ansi.fg.muted("live audition as you move ↑/↓")}`,
      );
      lines.push("");
      for (let i = 0; i < Math.min(8, this.patchBank.patches.length); i++) {
        const p = this.patchBank.patches[i];
        const selected = i === this.patchCursor;
        const isCurrent = p.id === this.patchBank.activePatchId;
        const caret = selected ? ansi.fg.cyan("›") : " ";
        const num = ansi.fg.muted(String(i + 1).padStart(2, "0"));
        const nameText = selected
          ? ansi.bold(ansi.fg.brightWhite(p.label.padEnd(19)))
          : ansi.fg.softWhite(p.label.padEnd(19));
        const liveMini = renderInlineIndicator(this.tick, {
          ...p.config,
          width: Math.min(6, p.config.width),
        });
        const meta = ansi.fg.muted(
          `${p.config.style} · ${p.config.width}×${p.config.height} · ${p.config.speed}×`,
        );
        const activeMark = isCurrent ? ansi.fg.green(" ●") : "";
        lines.push(
          truncateAnsi(
            `  ${caret} ${num}  ${nameText} ${liveMini}  ${meta}${activeMark}`,
            cols,
          ),
        );
      }
      lines.push("");
      lines.push(
        truncateAnsi(
          `  ${ansi.fg.muted("Enter")} ${ansi.fg.subtle("load")}  ${ansi.fg.muted("n")} ${ansi.fg.subtle("new")}  ${ansi.fg.muted("u")} ${ansi.fg.subtle("overwrite")}  ${ansi.fg.muted("d")} ${ansi.fg.subtle("del")}  ${ansi.fg.muted("z")} ${ansi.fg.subtle("view")}  ${ansi.fg.muted("c")} ${ansi.fg.subtle("text")}  ${ansi.fg.muted("Esc")} ${ansi.fg.subtle("cancel")}`,
          cols,
        ),
      );
    } else {
      lines.push("");
      if (cols >= 74) {
        const colW = Math.floor((cols - 6) / 2);
        const leftRows = [
          fitLine(`  ${ansi.bold(ansi.fg.subtle("INDICATOR"))}`, colW),
          this.formatControlRow("style", 0, colW),
          this.formatControlRow("palette", 1, colW),
          this.formatControlRow("width", 2, colW),
          this.formatControlRow("height", 3, colW),
          this.formatControlRow("label", 4, colW),
        ];
        const rightRows = [
          fitLine(`  ${ansi.bold(ansi.fg.subtle("MOTION & FEEL"))}`, colW),
          this.formatControlRow("speed", 5, colW),
          this.formatControlRow("trail", 6, colW),
          this.formatControlRow("easing", 7, colW),
          this.formatControlRow("direction", 8, colW),
          this.formatControlRow("density", 9, colW),
        ];
        for (let r = 0; r < leftRows.length; r++) {
          lines.push(`  ${fitLine(leftRows[r], colW)}  ${rightRows[r]}`);
        }
      } else {
        for (let i = 0; i < CONTROL_ORDER.length; i++) {
          lines.push(`  ${this.formatControlRow(CONTROL_ORDER[i], i, cols - 2)}`);
        }
      }
      lines.push("");
      lines.push(
        truncateAnsi(
          `  ${ansi.fg.muted("p")} ${ansi.fg.subtle("patches")}  ${ansi.fg.muted("[/]")} ${ansi.fg.subtle("bank")}  ${ansi.fg.muted("w")} ${ansi.fg.subtle("new")}  ${ansi.fg.muted("z")} ${ansi.fg.subtle("view")}  ${ansi.fg.muted("c")} ${ansi.fg.subtle("text")}  ${ansi.fg.muted("Space")} ${ansi.fg.subtle("pause")}  ${ansi.fg.muted("-/+")} ${ansi.fg.subtle("spd")}  ${ansi.fg.muted("s")} ${ansi.fg.subtle("save")}`,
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
