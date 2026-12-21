import { stripVTControlCharacters } from "node:util";

export const ESC = "\x1b";
export const RESET = "\x1b[0m";

// Restrained fx-inspired monochrome + subtle semantic accent palette (256-color)
export const ansi = {
  bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[22m`,
  italic: (s: string) => `\x1b[3m${s}\x1b[23m`,
  inverse: (s: string) => `\x1b[7m${s}\x1b[27m`,

  fg: {
    brightWhite: (s: string) => `\x1b[38;5;255m${s}\x1b[39m`,
    softWhite: (s: string) => `\x1b[38;5;252m${s}\x1b[39m`,
    muted: (s: string) => `\x1b[38;5;245m${s}\x1b[39m`,
    hairline: (s: string) => `\x1b[38;5;240m${s}\x1b[39m`,
    subtle: (s: string) => `\x1b[38;5;243m${s}\x1b[39m`,

    green: (s: string) => `\x1b[38;5;114m${s}\x1b[39m`,
    yellow: (s: string) => `\x1b[38;5;221m${s}\x1b[39m`,
    red: (s: string) => `\x1b[38;5;203m${s}\x1b[39m`,
    cyan: (s: string) => `\x1b[38;5;117m${s}\x1b[39m`,
    magenta: (s: string) => `\x1b[38;5;183m${s}\x1b[39m`,
  },

  bg: {
    selected: (s: string) => `\x1b[48;5;237m${s}\x1b[49m`,
  },
};

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function stripAnsi(str: string): string {
  return stripVTControlCharacters(str);
}

/**
 * Strips untrusted terminal control/escape sequences (CSI, OSC, DCS/APC/PM/SOS,
 * 2-byte ESC codes, and C0/C1 control characters) from external text (files,
 * diffs, markdown, worker stdout, directory names, OSC titles) so untrusted
 * content can never inject escape sequences into the user's terminal.
 */
export function sanitizeTerminalText(
  str: string,
  options?: { preserveNewlines?: boolean },
): string {
  const preserveNewlines = options?.preserveNewlines !== false;
  let cleaned = str
    // OSC sequences: ESC ] ... BEL or ST
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    // DCS / SOS / PM / APC sequences: ESC [PX^_] ... ST
    .replace(/\x1b[PX^_][^\x1b]*(?:\x1b\\)?/g, "")
    // CSI sequences: ESC [ ... final byte
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    // Other 2-byte ESC sequences
    .replace(/\x1b[@-Z\\-_]/g, "")
    // Expand tabs cleanly
    .replace(/\t/g, "  ");

  if (preserveNewlines) {
    cleaned = cleaned
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "")
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
  } else {
    cleaned = cleaned.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  }
  return cleaned;
}

function codePointWidth(cp: number): number {
  if (cp === 0) return 0;
  // Combining diacritical marks and variation selectors / zero-width joiners
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0x200d
  ) {
    return 0;
  }
  // CJK / Fullwidth / SMP emojis (keeps BMP UI symbols like ─ › ⠋ ✓ ● ◐ ○ ↑ ↓ │ at width 1)
  if (
    cp >= 0x1f000 ||
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

export function visibleLength(str: string): number {
  const plain = stripAnsi(str);
  let width = 0;
  for (const ch of plain) {
    width += codePointWidth(ch.codePointAt(0)!);
  }
  return width;
}

export function truncateAnsi(str: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  const plainLen = visibleLength(str);
  if (plainLen <= maxWidth) return str;

  const target = maxWidth > 1 ? maxWidth - 1 : maxWidth;
  let visible = 0;
  let out = "";
  let i = 0;

  while (i < str.length && visible < target) {
    if (str[i] === "\x1b" && str[i + 1] === "[") {
      const end = str.indexOf("m", i);
      if (end !== -1) {
        out += str.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    const cp = str.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const w = codePointWidth(cp);
    if (visible + w > target) break;
    out += ch;
    visible += w;
    i += ch.length;
  }

  return `${out}${maxWidth > 1 ? "…" : ""}${RESET}`;
}

export function fitLine(str: string, width: number): string {
  if (width <= 0) return "";
  const truncated = truncateAnsi(str, width);
  const len = visibleLength(truncated);
  if (len >= width) return truncated;
  return truncated + " ".repeat(width - len);
}

export function hairline(width: number): string {
  return ansi.fg.hairline("─".repeat(Math.max(1, width)));
}

export function wrapPlainText(text: string, width: number): string[] {
  if (width <= 1) return [text];
  const out: string[] = [];
  const paragraphs = text.replace(/\r\n/g, "\n").split("\n");

  for (const para of paragraphs) {
    if (para.length === 0) {
      out.push("");
      continue;
    }

    let remaining = para;
    while (remaining.length > width) {
      let breakAt = remaining.lastIndexOf(" ", width);
      if (breakAt <= Math.floor(width * 0.35)) {
        breakAt = width;
      }
      out.push(remaining.slice(0, breakAt));
      remaining = remaining.slice(breakAt).replace(/^ /, "");
    }
    out.push(remaining);
  }

  return out;
}

const NUMBERED_LIST_RE = /^(\s*\d+[.)]\s+)(.*)$/;
const BULLET_LIST_RE = /^(\s*[-*•]\s+)(.*)$/;

/**
 * Formats assistant prose for terminal scrollback/streaming:
 * - Inserts a clean blank line between consecutive numbered list items (`1.`, `2.`)
 *   and before a numbered list when preceded by regular prose.
 * - Inserts a blank line between multi-line wrapped bullet items.
 * - Applies hanging indents to wrapped list continuations.
 */
export function formatAssistantText(text: string, width: number): string[] {
  const safeWidth = Math.max(12, width);
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];

  type PrevKind = "none" | "blank" | "text" | "numbered" | "bullet";
  let prevKind: PrevKind = "none";
  let prevWrappedCount = 0;

  const ensureBlankLine = () => {
    if (out.length > 0 && out[out.length - 1] !== "") {
      out.push("");
    }
  };

  for (const raw of rawLines) {
    if (raw.trim().length === 0) {
      if (prevKind !== "none" && prevKind !== "blank") {
        out.push("");
        prevKind = "blank";
        prevWrappedCount = 0;
      }
      continue;
    }

    const numMatch = raw.match(NUMBERED_LIST_RE);
    if (numMatch) {
      if (prevKind === "numbered" || prevKind === "text" || prevKind === "bullet") {
        ensureBlankLine();
      }
      const prefix = numMatch[1];
      const body = numMatch[2];
      const indent = " ".repeat(Math.min(prefix.length, Math.floor(safeWidth / 3)));
      const wrapped = wrapPlainText(body, Math.max(10, safeWidth - indent.length));
      for (let i = 0; i < wrapped.length; i++) {
        out.push(`${i === 0 ? prefix : indent}${wrapped[i]}`);
      }
      prevKind = "numbered";
      prevWrappedCount = wrapped.length;
      continue;
    }

    const bulletMatch = raw.match(BULLET_LIST_RE);
    if (bulletMatch) {
      if (
        prevKind === "numbered" ||
        (prevKind === "bullet" && prevWrappedCount > 1)
      ) {
        ensureBlankLine();
      }
      const prefix = bulletMatch[1];
      const body = bulletMatch[2];
      const indent = " ".repeat(Math.min(prefix.length, Math.floor(safeWidth / 3)));
      const wrapped = wrapPlainText(body, Math.max(10, safeWidth - indent.length));
      for (let i = 0; i < wrapped.length; i++) {
        out.push(`${i === 0 ? prefix : indent}${wrapped[i]}`);
      }
      prevKind = "bullet";
      prevWrappedCount = wrapped.length;
      continue;
    }

    if (prevKind === "numbered" || (prevKind === "bullet" && prevWrappedCount > 1)) {
      ensureBlankLine();
    }
    const wrapped = wrapPlainText(raw, safeWidth);
    out.push(...wrapped);
    prevKind = "text";
    prevWrappedCount = wrapped.length;
  }

  return out;
}

/**
 * Renders lightweight inline Markdown (**bold**, `code`, # headings) for
 * terminal scrollback while keeping visible width <= plain line length.
 */
export function styleAssistantLine(line: string): string {
  if (!line) return "";

  const headingMatch = line.match(/^#{1,3}\s+(.+)$/);
  if (headingMatch) {
    const clean = headingMatch[1].replace(/\*\*(.+?)\*\*/g, "$1");
    return ansi.bold(ansi.fg.brightWhite(clean));
  }

  // Tokenize **bold** and `code` spans cleanly without nesting artifacts
  const tokenRe = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let out = "";
  let lastIdx = 0;
  for (const m of line.matchAll(tokenRe)) {
    const start = m.index ?? 0;
    if (start > lastIdx) {
      out += ansi.fg.softWhite(line.slice(lastIdx, start));
    }
    if (m[1] !== undefined) {
      out += ansi.bold(ansi.fg.brightWhite(m[1]));
    } else if (m[2] !== undefined) {
      out += ansi.fg.cyan(m[2]);
    }
    lastIdx = start + m[0].length;
  }
  if (lastIdx < line.length) {
    out += ansi.fg.softWhite(line.slice(lastIdx));
  }
  return out;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 100_000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
}
