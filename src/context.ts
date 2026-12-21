import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHomePath, getUserConfigPath } from "./config.ts";
import type { ImageContentBlock, ImageMediaType } from "./types.ts";
import { detectWingsRuntime } from "./wings.ts";

const MAX_DESIGN_DOC_BYTES = 6 * 1024;
const MAX_PERSONAL_GRAMMAR_BYTES = 3 * 1024;
const MAX_KNOBS_VALUES_BYTES = 4 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const OPTIMIZE_IMAGE_THRESHOLD_BYTES = 900 * 1024;
const MAX_VISION_DIMENSION_PX = 1568;

const DESIGN_DOC_CANDIDATES = [
  "DESIGN.md",
  path.join(".tio", "DESIGN.md"),
  path.join(".tio", "taste.md"),
  path.join("docs", "DESIGN.md"),
] as const;

export function getPersonalGrammarPath(): string {
  return path.join(path.dirname(getUserConfigPath()), "grammar.md");
}

export interface ProjectDesignContext {
  personalGrammarPath?: string;
  personalGrammarContent?: string;
  designDocPath?: string;
  designDocContent?: string;
  knobsValuesPath?: string;
  knobsValuesContent?: string;
  plankConfigPath?: string;
  hasKnobsPackage: boolean;
  hasPlankCli: boolean;
  hasWingsCli: boolean;
  hasWingsPortal: boolean;
}

function readTruncatedText(filePath: string, maxBytes: number): string | undefined {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return undefined;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return undefined;
    if (raw.length <= maxBytes) return raw;
    return `${raw.slice(0, maxBytes)}\n… (truncated at ${maxBytes} chars)`;
  } catch {
    return undefined;
  }
}

function checkPackageMentions(cwd: string, pkgName: string): boolean {
  try {
    const pkgPath = path.join(cwd, "package.json");
    if (!fs.existsSync(pkgPath)) return false;
    const raw = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return Boolean(raw.dependencies?.[pkgName] || raw.devDependencies?.[pkgName]);
  } catch {
    return false;
  }
}

export function hasDesignDocInDir(cwd: string): boolean {
  for (const rel of DESIGN_DOC_CANDIDATES) {
    try {
      if (fs.existsSync(path.join(cwd, rel))) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

export function loadDesignContext(cwd: string): ProjectDesignContext {
  const personalPath = getPersonalGrammarPath();
  const personalGrammarContent = readTruncatedText(
    personalPath,
    MAX_PERSONAL_GRAMMAR_BYTES,
  );
  const personalGrammarPath = personalGrammarContent ? personalPath : undefined;

  let designDocPath: string | undefined;
  let designDocContent: string | undefined;

  for (const rel of DESIGN_DOC_CANDIDATES) {
    const full = path.join(cwd, rel);
    const content = readTruncatedText(full, MAX_DESIGN_DOC_BYTES);
    if (content) {
      designDocPath = rel;
      designDocContent = content;
      break;
    }
  }

  const knobsFull = path.join(cwd, "knobs.values.json");
  const knobsValuesContent = readTruncatedText(knobsFull, MAX_KNOBS_VALUES_BYTES);
  const knobsValuesPath = knobsValuesContent ? "knobs.values.json" : undefined;

  let plankConfigPath: string | undefined;
  for (const candidate of ["plank.config.ts", "plank.config.js", "plank.config.mjs"]) {
    if (fs.existsSync(path.join(cwd, candidate))) {
      plankConfigPath = candidate;
      break;
    }
  }

  const hasKnobsPackage =
    checkPackageMentions(cwd, "knobs") ||
    Boolean(process.env.KNOBS_DIR && fs.existsSync(process.env.KNOBS_DIR));
  const wingsRuntime = detectWingsRuntime(cwd);
  const hasPlankCli =
    wingsRuntime.hasPlankCli || checkPackageMentions(cwd, "plank");
  const hasWingsCli = wingsRuntime.hasWingsCli;
  const hasWingsPortal = wingsRuntime.hasWingsPortal;

  return {
    personalGrammarPath,
    personalGrammarContent,
    designDocPath,
    designDocContent,
    knobsValuesPath,
    knobsValuesContent,
    plankConfigPath,
    hasKnobsPackage,
    hasPlankCli,
    hasWingsCli,
    hasWingsPortal,
  };
}

const IMAGE_EXTENSIONS: Record<string, ImageMediaType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export function unescapeShellPath(raw: string): string {
  let s = raw.trim();
  if (
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2)
  ) {
    s = s.slice(1, -1);
  } else {
    // Unescape shell-escaped spaces/chars (e.g. macOS drag-and-drop into terminal)
    s = s.replace(/\\([ ()[\]'",&;])/g, "$1");
  }
  return s;
}

export interface LoadedImage {
  resolvedPath: string;
  basename: string;
  mediaType: ImageMediaType;
  bytes: number;
  block: ImageContentBlock;
}

function normalizeSpaces(s: string): string {
  return s.replace(/[\u00a0\u2007\u202f\s]+/g, " ");
}

/**
 * Resolves an image path to an existing file on disk, tolerating macOS
 * screenshot filenames that contain narrow no-break spaces (U+202F) before AM/PM.
 */
export function resolveExistingFile(resolvedPath: string): string | null {
  try {
    if (fs.statSync(resolvedPath).isFile()) return resolvedPath;
  } catch {
    // Fall through to Unicode-space tolerant lookup in the same directory
  }

  const dir = path.dirname(resolvedPath);
  const targetNorm = normalizeSpaces(path.basename(resolvedPath));
  try {
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      if (normalizeSpaces(entry) === targetNorm) {
        const candidate = path.join(dir, entry);
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // continue
        }
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return null;
}

function maybeOptimizeLargeImage(
  resolvedPath: string,
  originalMediaType: ImageMediaType,
  originalBytes: number,
): { buffer: Buffer; mediaType: ImageMediaType } | null {
  if (
    process.platform !== "darwin" ||
    originalBytes <= OPTIMIZE_IMAGE_THRESHOLD_BYTES ||
    originalMediaType === "image/gif"
  ) {
    return null;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-img-opt-"));
  const outPath = path.join(tmpDir, "resized.jpg");
  try {
    const res = spawnSync(
      "sips",
      [
        "-Z",
        String(MAX_VISION_DIMENSION_PX),
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        "85",
        resolvedPath,
        "--out",
        outPath,
      ],
      { stdio: "ignore", timeout: 8000 },
    );
    if (res.status === 0 && fs.existsSync(outPath)) {
      const optimized = fs.readFileSync(outPath);
      if (optimized.length > 0 && optimized.length < originalBytes) {
        return { buffer: optimized, mediaType: "image/jpeg" };
      }
    }
  } catch {
    // Fall back to original bytes
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return null;
}

export function loadImageBlock(
  rawPath: string,
  cwd: string,
): { ok: true; image: LoadedImage } | { ok: false; error: string } {
  const cleaned = unescapeShellPath(rawPath);
  if (!cleaned) {
    return { ok: false, error: "Image path is empty." };
  }

  const expanded = expandHomePath(cleaned);
  const initialPath = path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : path.resolve(cwd, expanded);

  const ext = path.extname(initialPath).toLowerCase();
  const initialMediaType = IMAGE_EXTENSIONS[ext];
  if (!initialMediaType) {
    return {
      ok: false,
      error: `Unsupported image format "${ext || "(none)"}". Supported: .png, .jpg, .jpeg, .gif, .webp.`,
    };
  }

  const resolvedPath = resolveExistingFile(initialPath);
  if (!resolvedPath) {
    return { ok: false, error: `Image file not found: ${initialPath}` };
  }

  const stat = fs.statSync(resolvedPath);
  if (stat.size === 0) {
    return { ok: false, error: `Image file is empty: ${resolvedPath}` };
  }

  const optimized = maybeOptimizeLargeImage(resolvedPath, initialMediaType, stat.size);
  const buf = optimized ? optimized.buffer : fs.readFileSync(resolvedPath);
  const mediaType = optimized ? optimized.mediaType : initialMediaType;

  if (buf.length > MAX_IMAGE_BYTES) {
    const mb = (buf.length / (1024 * 1024)).toFixed(1);
    return {
      ok: false,
      error: `Image is too large (${mb} MB; limit is 5 MB): ${resolvedPath}`,
    };
  }

  return {
    ok: true,
    image: {
      resolvedPath,
      basename: path.basename(resolvedPath),
      mediaType,
      bytes: buf.length,
      block: {
        type: "image",
        source: {
          type: "base64",
          media_type: mediaType,
          data: buf.toString("base64"),
        },
      },
    },
  };
}

function globPatternToRegex(pattern: string): RegExp {
  const collapsed = pattern.replace(/\*+/g, "*");
  const escaped = collapsed.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const reStr = escaped.replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${reStr}$`, "i");
}

function isSupportedImageFile(fileName: string): boolean {
  return Boolean(IMAGE_EXTENSIONS[path.extname(fileName).toLowerCase()]);
}

/**
 * Resolves a single image path, a directory of images, or a glob pattern (e.g.
 * `shots/*.png`) into up to `limit` concrete image file paths on disk.
 */
export function resolveImageTargets(
  rawPath: string,
  cwd: string,
  options?: { limit?: number; sort?: "name" | "newest" },
): { ok: true; paths: string[]; totalMatched: number; mode: "file" | "dir" | "glob" } | { ok: false; error: string } {
  const cleaned = unescapeShellPath(rawPath);
  if (!cleaned) {
    return { ok: false, error: "Image path is empty." };
  }

  const limit = Math.max(1, Math.min(8, options?.limit ?? 6));
  const sortMode = options?.sort ?? "name";
  const expanded = expandHomePath(cleaned);
  const fullTarget = path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : path.resolve(cwd, expanded);

  const sortPaths = (items: string[]): string[] => {
    if (sortMode === "newest") {
      return [...items].sort((a, b) => {
        try {
          return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
        } catch {
          return a.localeCompare(b);
        }
      });
    }
    return [...items].sort((a, b) =>
      path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true }),
    );
  };

  // 1. Glob pattern (e.g. "fixtures/*.png" or "*.webp")
  if (cleaned.includes("*") || cleaned.includes("?")) {
    const dir = path.dirname(fullTarget);
    const pat = path.basename(fullTarget);
    const re = globPatternToRegex(pat);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return { ok: false, error: `Directory not found for glob: ${dir}` };
    }
    const matched = entries
      .filter((e) => e.isFile() && isSupportedImageFile(e.name) && re.test(e.name))
      .map((e) => path.join(dir, e.name));
    if (matched.length === 0) {
      return { ok: false, error: `No images matched "${rawPath}".` };
    }
    const sorted = sortPaths(matched);
    return {
      ok: true,
      paths: sorted.slice(0, limit),
      totalMatched: sorted.length,
      mode: "glob",
    };
  }

  // 2. Directory of images
  try {
    if (fs.statSync(fullTarget).isDirectory()) {
      const entries = fs.readdirSync(fullTarget, { withFileTypes: true });
      const matched = entries
        .filter((e) => e.isFile() && isSupportedImageFile(e.name))
        .map((e) => path.join(fullTarget, e.name));
      if (matched.length === 0) {
        return { ok: false, error: `No image files found in directory: ${fullTarget}` };
      }
      const sorted = sortPaths(matched);
      return {
        ok: true,
        paths: sorted.slice(0, limit),
        totalMatched: sorted.length,
        mode: "dir",
      };
    }
  } catch {
    // Fall through to single-file resolution (handles macOS U+202F spaces)
  }

  // 3. Single file
  const existing = resolveExistingFile(fullTarget);
  if (!existing) {
    return { ok: false, error: `Image file not found: ${fullTarget}` };
  }
  return { ok: true, paths: [existing], totalMatched: 1, mode: "file" };
}

/**
 * Extracts existing local image paths from a user message (supports macOS
 * drag-and-drop backslash-escaped paths, quoted paths, unescaped paths with
 * spaces like `~/Desktop/Screenshot 2026-12-10 at 11.30.52 AM.png`, and U+202F).
 */
export function extractImagePathsFromMessage(text: string, cwd: string): string[] {
  const candidates: string[] = [];

  // 1. Quoted paths: '/path/to/foo bar.png' or "/path/to/foo bar.png"
  const quotedRe = /(['"])((?:\/|~\/|\.\.?\/)[^'"]+?\.(?:png|jpe?g|gif|webp))\1/gi;
  for (const m of text.matchAll(quotedRe)) {
    if (m[2]) candidates.push(m[2]);
  }

  // 2. Unquoted paths (including backslash-escaped spaces from macOS drag-and-drop)
  const escapedRe = /(?:^|[\s(])((?:\/|~\/|\.\.?\/)(?:\\.|[^\s'"<>|])+?\.(?:png|jpe?g|gif|webp))(?=$|[\s),.;:!?])/gi;
  for (const m of text.matchAll(escapedRe)) {
    if (m[1]) candidates.push(m[1]);
  }

  // 3. Unescaped paths that contain literal spaces (e.g., pasted/typed ~/Desktop/Screenshot 2026-12-10 at 11.30.52 AM.png)
  const spacedRe = /(?:^|[\s(])((?:\/|~\/|\.\.?\/)[^\n'"<>|]+?\.(?:png|jpe?g|gif|webp))(?=$|[\s),.;:!?])/gi;
  for (const m of text.matchAll(spacedRe)) {
    if (m[1]) candidates.push(m[1]);
  }

  // 4. Bare workspace-relative paths (e.g., fixtures/studio-landing/screenshot.png or mockup.png)
  const relativeRe = /(?:^|[\s(`'"])([A-Za-z0-9._@-][A-Za-z0-9._@/-]*\.(?:png|jpe?g|gif|webp))(?=$|[\s)`'",.;:!?])/gi;
  for (const m of text.matchAll(relativeRe)) {
    if (m[1] && !m[1].includes("://")) candidates.push(m[1]);
  }

  const seen = new Set<string>();
  const valid: string[] = [];

  for (const raw of candidates) {
    const cleaned = unescapeShellPath(raw);
    const expanded = expandHomePath(cleaned);
    const initialPath = path.isAbsolute(expanded)
      ? path.normalize(expanded)
      : path.resolve(cwd, expanded);
    const resolved = resolveExistingFile(initialPath);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    valid.push(resolved);
  }

  return valid;
}
