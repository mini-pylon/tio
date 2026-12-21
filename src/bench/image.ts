import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveImageTargets } from "../context.ts";

export interface BenchImageEntry {
  filePath: string;
  relPath: string;
  basename: string;
  bytes: number;
  mtimeMs: number;
  width?: number;
  height?: number;
  ext: string;
}

/**
 * Pure zero-dependency image dimension reader for PNG, JPEG, GIF, and WebP.
 */
export function readImageDimensions(
  buf: Buffer,
): { width: number; height: number } | null {
  if (buf.length < 16) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..24
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }

  // GIF: GIF87a / GIF89a, little-endian uint16 at 6..10
  if (
    buf.length >= 10 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46
  ) {
    return {
      width: buf.readUInt16LE(6),
      height: buf.readUInt16LE(8),
    };
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 30 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width, height };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return { width, height };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { width, height };
    }
  }

  // JPEG: FF D8 ... scan SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) offset++;
      if (offset >= buf.length) break;
      const marker = buf[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= buf.length) {
          return {
            height: buf.readUInt16BE(offset + 3),
            width: buf.readUInt16BE(offset + 5),
          };
        }
      }
      if (segLen < 2) break;
      offset += segLen;
    }
  }

  return null;
}

export function loadBenchImageEntry(
  filePath: string,
  cwd: string,
): BenchImageEntry | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const fd = fs.openSync(filePath, "r");
    let dims: { width: number; height: number } | null = null;
    try {
      const head = Buffer.alloc(Math.min(stat.size, 65_536));
      const read = fs.readSync(fd, head, 0, head.length, 0);
      dims = readImageDimensions(head.subarray(0, read));
    } finally {
      fs.closeSync(fd);
    }
    return {
      filePath,
      relPath: path.relative(cwd, filePath) || path.basename(filePath),
      basename: path.basename(filePath),
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      width: dims?.width,
      height: dims?.height,
      ext: path.extname(filePath).toLowerCase(),
    };
  } catch {
    return null;
  }
}

export function resolveBenchImages(options: {
  cwd: string;
  filePath?: string;
  paths?: readonly string[];
  limit?: number;
}): { ok: true; images: BenchImageEntry[]; initialIndex: number } | { ok: false; error: string } {
  const limit = Math.max(1, Math.min(24, options.limit ?? 16));
  const rawList: string[] = [];
  let initialPath: string | null = null;

  if (options.paths && options.paths.length > 0) {
    for (const p of options.paths) {
      const resolved = path.isAbsolute(p) ? p : path.resolve(options.cwd, p);
      if (fs.existsSync(resolved)) rawList.push(resolved);
    }
  } else if (options.filePath) {
    const res = resolveImageTargets(options.filePath, options.cwd, {
      limit,
      sort: "name",
    });
    if (!res.ok) return res;
    if (res.mode === "file" && res.paths.length === 1) {
      // Open the single file AND also include sibling images in the same folder for ←/→ stepping
      initialPath = res.paths[0];
      const dirRes = resolveImageTargets(path.dirname(initialPath), options.cwd, {
        limit,
        sort: "name",
      });
      if (dirRes.ok && dirRes.paths.includes(initialPath)) {
        rawList.push(...dirRes.paths);
      } else {
        rawList.push(initialPath);
      }
    } else {
      rawList.push(...res.paths);
    }
  } else {
    // Auto-discover common screenshot folders in cwd
    for (const candidate of ["screenshots", "shots", "fixtures/studio-landing", "."]) {
      const res = resolveImageTargets(candidate, options.cwd, { limit, sort: "name" });
      if (res.ok && res.paths.length > 0) {
        rawList.push(...res.paths);
        break;
      }
    }
  }

  const seen = new Set<string>();
  const images: BenchImageEntry[] = [];
  for (const p of rawList) {
    if (seen.has(p)) continue;
    seen.add(p);
    const entry = loadBenchImageEntry(p, options.cwd);
    if (entry) images.push(entry);
  }

  if (images.length === 0) {
    return {
      ok: false,
      error: "No readable image files found. Pass a file, directory, or glob (e.g. /image shots/*.png).",
    };
  }

  const initialIndex = initialPath
    ? Math.max(0, images.findIndex((i) => i.filePath === initialPath))
    : 0;
  return { ok: true, images, initialIndex };
}

/**
 * Computes aspect-ratio-preserving terminal cell bounds (assuming standard ~2:1
 * tall terminal cells) so Kitty Graphics renders images without distortion.
 */
export function fitImageToCells(
  imgWidth: number | undefined,
  imgHeight: number | undefined,
  maxCols: number,
  maxRows: number,
  cellAspect = 0.5,
): { cols: number; rows: number } {
  const safeCols = Math.max(4, Math.floor(maxCols));
  const safeRows = Math.max(3, Math.floor(maxRows));
  if (!imgWidth || !imgHeight || imgWidth <= 0 || imgHeight <= 0) {
    return { cols: safeCols, rows: safeRows };
  }

  // Visual aspect ratio in terminal cell units:
  // visualW / visualH = (cellCols * cellAspect) / cellRows = imgW / imgH
  // => cellCols / cellRows = (imgW / imgH) / cellAspect
  const targetCellRatio = (imgWidth / imgHeight) / cellAspect;
  let cols = safeCols;
  let rows = Math.round(cols / targetCellRatio);
  if (rows > safeRows) {
    rows = safeRows;
    cols = Math.round(rows * targetCellRatio);
  }
  return {
    cols: Math.max(2, Math.min(safeCols, cols)),
    rows: Math.max(2, Math.min(safeRows, rows)),
  };
}

export function supportsKittyGraphics(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.TIO_KITTY_GRAPHICS === "0") return false;
  if (env.TIO_KITTY_GRAPHICS === "1") return true;
  if (env.REX_BLOCK?.trim()) return true;
  if (env.KITTY_WINDOW_ID?.trim()) return true;
  if (env.GHOSTTY_RESOURCES_DIR?.trim()) return true;
  const tp = (env.TERM_PROGRAM ?? "").toLowerCase();
  const term = (env.TERM ?? "").toLowerCase();
  return (
    tp.includes("rex") ||
    tp.includes("ghostty") ||
    tp.includes("kitty") ||
    tp.includes("wezterm") ||
    term.includes("kitty") ||
    term.includes("ghostty")
  );
}

const pngCache = new Map<string, Buffer>();

export function canPreparePngForKitty(entry: BenchImageEntry): boolean {
  const rawPngLimit = process.platform === "darwin" ? 1_500_000 : 4_000_000;
  if (entry.ext === ".png" && entry.bytes <= rawPngLimit) return true;
  return process.platform === "darwin";
}

export function preparePngForKitty(
  entry: BenchImageEntry,
  maxDim = 1400,
): Buffer | null {
  const cacheKey = `${entry.filePath}:${entry.mtimeMs}:${maxDim}`;
  const cached = pngCache.get(cacheKey);
  if (cached) return cached;

  try {
    const rawPngLimit = process.platform === "darwin" ? 1_500_000 : 4_000_000;
    if (entry.ext === ".png" && entry.bytes <= rawPngLimit) {
      const buf = fs.readFileSync(entry.filePath);
      if (pngCache.size > 24) {
        const firstKey = pngCache.keys().next().value;
        if (firstKey) pngCache.delete(firstKey);
      }
      pngCache.set(cacheKey, buf);
      return buf;
    }

    if (process.platform === "darwin") {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-kitty-png-"));
      const outPath = path.join(tmpDir, "preview.png");
      try {
        const res = spawnSync(
          "sips",
          ["-Z", String(maxDim), "-s", "format", "png", entry.filePath, "--out", outPath],
          { stdio: "ignore", timeout: 6000 },
        );
        if (res.status === 0 && fs.existsSync(outPath)) {
          const buf = fs.readFileSync(outPath);
          if (pngCache.size > 24) {
            const firstKey = pngCache.keys().next().value;
            if (firstKey) pngCache.delete(firstKey);
          }
          pngCache.set(cacheKey, buf);
          return buf;
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  } catch {
    // fall back gracefully
  }
  return null;
}

export const KITTY_CLEAR_ALL = "\x1b_Ga=d,d=A,q=2\x1b\\";

/**
 * Encodes a PNG buffer into chunked Kitty Graphics Protocol escape sequences
 * placed at exact 1-based terminal cell coordinates without moving the cursor (`C=1`).
 */
export function encodeKittyImageSequence(
  pngBuf: Buffer,
  options: {
    imageId: number;
    row: number;
    col: number;
    cols: number;
    rows: number;
  },
): string {
  const b64 = pngBuf.toString("base64");
  const CHUNK_SIZE = 4096;
  const parts: string[] = [`\x1b[${options.row};${options.col}H`];

  for (let offset = 0; offset < b64.length; offset += CHUNK_SIZE) {
    const chunk = b64.slice(offset, offset + CHUNK_SIZE);
    const more = offset + CHUNK_SIZE < b64.length ? 1 : 0;
    if (offset === 0) {
      parts.push(
        `\x1b_Ga=T,f=100,q=2,C=1,i=${options.imageId},c=${options.cols},r=${options.rows},m=${more};${chunk}\x1b\\`,
      );
    } else {
      parts.push(`\x1b_Gm=${more};${chunk}\x1b\\`);
    }
  }
  return parts.join("");
}

export function formatImageFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
