import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverSkills } from "../skills.ts";
import {
  type BenchSurfaceSpec,
  type EvalBenchReport,
} from "../bench/bridge.ts";
import { buildCompareRunSnapshot } from "../bench/surfaces.ts";
import {
  loadDesignContext,
  loadImageBlock,
  resolveImageTargets,
} from "../context.ts";
import { webFetch, webSearch } from "../web.ts";
import {
  detectProvidersWithAuth,
  normalizeProviderAlias,
} from "../providers/index.ts";
import {
  captureRexPaneAsync,
  detectRex,
  listRexSessionBlocksAsync,
  listRexSessionPortsAsync,
  openRexFloatingLayer,
  openRexSplit,
  openRexWindow,
  renameRexSession,
} from "../rex.ts";
import {
  RUN_ROLES,
  type RunRole,
  type TioConfig,
  type ToolDefinition,
  type ToolResultPart,
  type WorkerPermissionMode,
} from "../types.ts";
import { formatElapsed, WorkerManager } from "../workers/manager.ts";
import {
  runPlankEval,
  runWingsChecks,
  runWingsPortal,
  type PlankTokenPairInput,
  type PlankViewportInput,
} from "../wings.ts";

export const ORCHESTRATOR_TOOLS: ToolDefinition[] = [
  {
    name: "run_providers",
    description:
      "List supported subscription-backed providers (claude, codex, grok, google), whether their CLI binary is installed, auth state, and example models.",
    input_schema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "run_start",
    description:
      "Launch a headless subscription-backed CLI run in the background. Returns immediately with the run ID (e.g. 'R1') so you can launch multiple runs in parallel. For design work, always pass a concrete role, direction, and avoid list rather than a vague prompt.",
    input_schema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: ["claude", "codex", "grok", "google"],
          description: "Which subscription CLI backend to run.",
        },
        role: {
          type: "string",
          enum: ["study", "sketch", "build", "critique", "polish", "research"],
          description:
            "Studio role for this run: 'study' (divergent exploration), 'sketch' (fast interactive prototype/knobs), 'build' (implementation), 'critique' (read-only design/code review), 'polish' (craft/spacing/copy pass), or 'research' (read-only codebase/topic lookup).",
        },
        prompt: {
          type: "string",
          description:
            "Complete, self-contained task brief for the headless run.",
        },
        direction: {
          type: "string",
          description:
            "Concise aesthetic stance, visual hierarchy, density, or interaction feel this run should commit to.",
        },
        avoid: {
          type: "string",
          description:
            "Explicit anti-patterns, clichés, or unnecessary chrome this run must avoid.",
        },
        name: {
          type: "string",
          description: "Short 2-4 word label for the run shown in the TUI.",
        },
        model: {
          type: "string",
          description: "Optional model override supported by that provider CLI.",
        },
        cwd: {
          type: "string",
          description:
            "Optional working directory (relative to workspace or absolute).",
        },
        permission_mode: {
          type: "string",
          enum: ["auto", "read-only", "default"],
          description:
            "Permission profile: 'auto' (headless auto-approve), 'read-only' (default for critique/research), or 'default'.",
        },
        isolated: {
          type: "boolean",
          description:
            "Run inside an isolated git worktree (recommended for parallel divergent studies, sketches, and polish passes). Fails explicitly if worktree isolation is unavailable unless `allow_fallback: true` is passed.",
        },
        cross_family: {
          type: "boolean",
          description:
            "Route with cross-family reviewer selection (`same_family_review = false`, recommended for critiques). Fails explicitly if unavailable unless `allow_fallback: true` is passed.",
        },
        allow_fallback: {
          type: "boolean",
          description:
            "Explicitly allow falling back to the direct runner in the shared workspace when `isolated` or `cross_family` cannot be satisfied (default false).",
        },
        author: {
          type: "string",
          description:
            "Optional author identity (`cli` or `cli:model`, e.g. `claude` or `claude:claude-opus-5-5`) to exclude when `cross_family` is true.",
        },
        base: {
          type: "string",
          description:
            "Optional base git ref/SHA for diff-scoped runs (e.g. `HEAD~1` or `main`).",
        },
      },
      required: ["provider", "prompt"],
    },
  },
  {
    name: "run_list",
    description:
      "List all headless runs in this session with their ID, provider, status, elapsed time, and latest activity.",
    input_schema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "run_read",
    description:
      "Read a run's final output and recent streaming log lines.",
    input_schema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description: "Run ID such as 'R1'.",
        },
        tail_lines: {
          type: "number",
          description: "Number of recent log lines to include (default 60).",
        },
      },
      required: ["run_id"],
    },
  },
  {
    name: "run_wait",
    description:
      "Wait for one or more active runs (or all active runs if run_ids is omitted) to finish, then return their final outputs.",
    input_schema: {
      type: "object",
      properties: {
        run_ids: {
          type: "array",
          items: { type: "string" },
          description: "Specific run IDs to wait for (e.g. ['R1', 'R2']). Omit to wait for all active runs.",
        },
        timeout_seconds: {
          type: "number",
          description: "Max seconds to wait before returning current status (default 180, max 600).",
        },
      },
    },
  },
  {
    name: "run_stop",
    description: "Terminate an active headless run by ID.",
    input_schema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description: "Run ID to terminate (e.g., 'R1').",
        },
      },
      required: ["run_id"],
    },
  },
  {
    name: "run_clean",
    description:
      "Clean up a finished isolated run's worktree. Accepts a tio run ID like 'R1' or an underlying worktree run ID.",
    input_schema: {
      type: "object",
      properties: {
        run_id: {
          type: "string",
          description: "tio run ID (e.g. 'R1') or worktree run ID.",
        },
        force: {
          type: "boolean",
          description: "Force cleanup even if a run hold is still active (default false).",
        },
      },
      required: ["run_id"],
    },
  },
  {
    name: "file_list",
    description:
      "List files and directories inside the workspace so you can plan runs accurately.",
    input_schema: {
      type: "object",
      properties: {
        dir: {
          type: "string",
          description: "Directory path relative to workspace (default '.').",
        },
      },
    },
  },
  {
    name: "file_read",
    description:
      "Read a text file in the workspace (truncated at 16KB) to gather context before briefing runs.",
    input_schema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path relative to workspace or absolute path.",
        },
      },
      required: ["file_path"],
    },
  },
  {
    name: "file_search",
    description:
      "Search text across workspace files (regex or plain text) to locate design tokens, components, routes, or usages quickly.",
    input_schema: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Search string or regular expression.",
        },
        dir: {
          type: "string",
          description: "Subdirectory relative to workspace (default '.').",
        },
        extension: {
          type: "string",
          description: "Optional file extension filter (e.g. '.css', '.tsx', '.ts').",
        },
      },
      required: ["pattern"],
    },
  },
  {
    name: "file_edit",
    description:
      "Make surgical exact-match text edits to an existing file (single target/replacement or an ordered `edits` list). Atomic write; fails cleanly if a target is missing or ambiguous.",
    input_schema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path relative to workspace or absolute path.",
        },
        target: {
          type: "string",
          description: "Exact existing text to replace (required unless `edits` is provided).",
        },
        replacement: {
          type: "string",
          description: "Replacement text (required when `target` is provided).",
        },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              target: { type: "string" },
              replacement: { type: "string" },
            },
            required: ["target", "replacement"],
          },
          description: "Optional list of exact-match `{ target, replacement }` edits applied sequentially.",
        },
        replace_all: {
          type: "boolean",
          description: "Replace all occurrences of each target (default false; requires a unique match when false).",
        },
      },
      required: ["file_path"],
    },
  },
  {
    name: "file_write",
    description:
      "Create a new file (with parent directories) or explicitly overwrite/append an existing file.",
    input_schema: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Path relative to workspace or absolute path.",
        },
        content: {
          type: "string",
          description: "Full file content to write (or append when `append: true`).",
        },
        overwrite: {
          type: "boolean",
          description: "Allow replacing an existing file (default false).",
        },
        append: {
          type: "boolean",
          description: "Append content to the end of the file instead of replacing (default false).",
        },
      },
      required: ["file_path", "content"],
    },
  },
  {
    name: "image_view",
    description:
      "Inspect one or more local images (PNG, JPEG, GIF, WebP) directly with vision. Accepts a single file path, a directory of captures, or a glob pattern (e.g. 'shots/*.png') to compare multiple screenshots in one pass.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Path to an image file, directory of images, or glob pattern (supports ~, relative paths, or macOS escaped paths).",
        },
        limit: {
          type: "number",
          description: "Maximum images to attach when viewing a directory or glob (default 6, max 8).",
        },
        sort: {
          type: "string",
          enum: ["name", "newest"],
          description: "Sort order for directory/glob batches: 'name' (default, natural numeric order) or 'newest'.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "web_fetch",
    description:
      "Fetch a public HTTP/HTTPS documentation page, README, or JSON endpoint and return clean readable text.",
    input_schema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "HTTP or HTTPS URL to fetch.",
        },
        max_chars: {
          type: "number",
          description: "Max characters of extracted text to return (default 14000, max 32000).",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "web_search",
    description:
      "Search the web for documentation, references, or examples and return top titles, URLs, and snippets.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query.",
        },
        max_results: {
          type: "number",
          description: "Maximum results to return (default 6, max 10).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "shell_exec",
    description:
      "Run a quick, non-interactive local shell command (e.g. git status, git diff, npm test, checking ports, or reading knobs.values.json). Provider API keys are stripped from the environment.",
    input_schema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "Shell command to execute.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory (relative to workspace or absolute).",
        },
        timeout_seconds: {
          type: "number",
          description: "Max seconds before terminating the command (default 30, max 120).",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "studio_eval",
    description:
      "Run objective UI evaluation (layout bounds, axe accessibility/contrast, optional CSS token contracts) and return both structured findings and Chromium screenshots directly to vision. Uses the repo's eval config when present and no ad-hoc target is given, or synthesizes a temporary config for a `url`/`directory` (or baseline vs candidate pair).",
    input_schema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Candidate HTTP/HTTPS URL to evaluate (e.g. 'http://127.0.0.1:3000').",
        },
        directory: {
          type: "string",
          description: "Candidate static build directory to serve and evaluate (relative to workspace or absolute).",
        },
        baseline_url: {
          type: "string",
          description: "Optional baseline URL to compare against `url`.",
        },
        baseline_directory: {
          type: "string",
          description: "Optional baseline directory to compare against `directory`.",
        },
        config_path: {
          type: "string",
          description: "Explicit path to a `plank.config.{ts,js,mjs}` file.",
        },
        routes: {
          type: "array",
          items: { type: "string" },
          description: "Routes to visit (default ['/']).",
        },
        ready_selector: {
          type: "string",
          description: "CSS selector indicating the page is ready (default 'body').",
        },
        selectors: {
          type: "array",
          items: { type: "string" },
          description: "Optional CSS selectors for layout overflow/clipping checks.",
        },
        viewports: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              width: { type: "number" },
              height: { type: "number" },
            },
            required: ["id", "width", "height"],
          },
          description: "Optional viewports (defaults to desktop 1440x900 and mobile 390x844).",
        },
        token_pairs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              foreground: { type: "string" },
              background: { type: "string" },
              minimum: { type: "number" },
            },
            required: ["id", "foreground", "background", "minimum"],
          },
          description: "Optional CSS custom property contrast pairs for token contrast checks.",
        },
        include_screenshots: {
          type: "boolean",
          description: "Attach captured screenshot.png files as vision image blocks (default true).",
        },
        cwd: {
          type: "string",
          description: "Optional working directory (relative to workspace or absolute).",
        },
      },
    },
  },
  {
    name: "studio_check",
    description:
      "Run repository and kit checks and return structured non-blocking telemetry.",
    input_schema: {
      type: "object",
      properties: {
        names: {
          type: "array",
          items: { type: "string" },
          description: "Optional specific check names to run.",
        },
        kind: {
          type: "string",
          enum: ["gate", "advisory"],
          description: "Optional filter by check kind.",
        },
        cwd: {
          type: "string",
          description: "Optional repository directory (defaults to workspace).",
        },
      },
    },
  },
  {
    name: "studio_share",
    description:
      "Publish or manage shareable live artifacts (returns the published URL/output or a clear unavailable message if artifact sharing is not installed).",
    input_schema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          description: "Share subcommand (e.g. 'publish', 'ls', 'status').",
        },
        target: {
          type: "string",
          description: "Optional file, directory, or artifact path to publish.",
        },
        title: {
          type: "string",
          description: "Optional title for the published artifact.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Optional additional arguments passed through.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory (defaults to workspace).",
        },
      },
    },
  },
  {
    name: "pane_list",
    description:
      "List terminal panes/blocks in the current session.",
    input_schema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "pane_read",
    description:
      "Capture visible terminal output from a sibling pane in the current session.",
    input_schema: {
      type: "object",
      properties: {
        block_id: {
          type: "string",
          description:
            "Target pane/block ID to capture (optional; defaults to the first sibling pane).",
        },
        tail_lines: {
          type: "number",
          description:
            "Number of trailing lines to return (default 80, max 300).",
        },
      },
    },
  },
  {
    name: "pane_ports",
    description:
      "Discover listening localhost ports across terminal panes in the current session.",
    input_schema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "pane_open",
    description:
      "Open a split pane, floating overlay layer, or new window/tab for a live dev server, diff, log tail, or command, or rename the current session.",
    input_schema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["split", "window", "float", "rename"],
          description:
            "'split' opens a split pane beside/below tio; 'window' opens a new tab; 'float' opens a centered floating overlay layer; 'rename' renames the session.",
        },
        command: {
          type: "string",
          description:
            "Shell command to run inside the new split, window, or floating layer.",
        },
        direction: {
          type: "string",
          enum: ["right", "below"],
          description: "Split direction for action='split' (default 'right').",
        },
        label: {
          type: "string",
          description:
            "Tab/layer label (for 'window' or 'float') or new session name (for 'rename').",
        },
        cwd: {
          type: "string",
          description:
            "Optional working directory (relative to workspace or absolute).",
        },
        keep_open: {
          type: "boolean",
          description:
            "For action='float', keep the layer open after the command exits (default true).",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "bench_open",
    description:
      "Open or update the operator's managed second-pane Bench surface beside chat (reuses one Rex split). Use this instead of dumping long plans, docs, diffs, image/screenshot sets, parallel Run comparisons, visual eval checklists, or live knobs decks into chat. Call directly without preamble text; once opened, keep your chat reply to 1–2 short sentences max (never summarize, list, or repeat content already shown in Bench).",
    input_schema: {
      type: "object",
      properties: {
        surface: {
          type: "string",
          enum: ["doc", "diff", "image", "compare", "knobs", "eval"],
          description: "Which operator surface to display in the Bench pane.",
        },
        title: {
          type: "string",
          description: "Optional short tab title (e.g. 'Auth Plan', 'Hero Captures').",
        },
        file_path: {
          type: "string",
          description: "For 'doc', 'image', or 'knobs': workspace-relative or absolute file/dir/glob path.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "For 'image': optional explicit list of image paths to inspect and compare side by side.",
        },
        compare: {
          type: "boolean",
          description: "For 'image': start in side-by-side split comparison mode when 2+ images are loaded.",
        },
        markdown: {
          type: "string",
          description:
            "For 'doc': inline Markdown content supplied directly by you (e.g. a proposed plan, walkthrough, or spec) so the operator can highlight lines and send structured comments back.",
        },
        line: {
          type: "number",
          description: "For 'doc': optional 1-based line number to jump to.",
        },
        ref: {
          type: "string",
          description: "For 'diff': optional git ref/range (e.g. 'main' or 'HEAD~1').",
        },
        run_id: {
          type: "string",
          description: "For 'diff': optional isolated Run ID (e.g. 'R1') to inspect its worktree diff.",
        },
        run_ids: {
          type: "array",
          items: { type: "string" },
          description: "For 'compare': Run IDs to compare side by side (e.g. ['R1', 'R2']).",
        },
      },
      required: ["surface"],
    },
  },
];

export const DIRECT_EDIT_TOOL_NAMES = new Set(["file_edit", "file_write"]);
export const WEB_TOOL_NAMES = new Set(["web_fetch", "web_search"]);
export const BENCH_TOOL_NAMES = new Set(["bench_open"]);
export const STUDIO_TOOL_NAMES = new Set([
  "studio_eval",
  "studio_check",
  "studio_share",
  "run_clean",
]);

/**
 * Returns the exact tool schemas sent to the orchestrator API for a turn.
 * Disabled tool groups (`allowDirectEdits`, `allowWebTools`) and disabled
 * feature flags (`features.bench`, `features.studio`) are completely omitted
 * so they cost 0 input tokens.
 */
export function getActiveOrchestratorTools(config: TioConfig): ToolDefinition[] {
  const studioEnabled = Boolean(config.features?.studio);
  const benchEnabled = Boolean(config.features?.bench);

  return ORCHESTRATOR_TOOLS.filter((t) => {
    if (!config.orchestrator.allowDirectEdits && DIRECT_EDIT_TOOL_NAMES.has(t.name)) {
      return false;
    }
    if (!config.orchestrator.allowWebTools && WEB_TOOL_NAMES.has(t.name)) {
      return false;
    }
    if (!benchEnabled && BENCH_TOOL_NAMES.has(t.name)) {
      return false;
    }
    if (!studioEnabled && STUDIO_TOOL_NAMES.has(t.name)) {
      return false;
    }
    return true;
  }).map((t) => {
    if (studioEnabled) return t;
    if (t.name === "run_providers") {
      return {
        ...t,
        description:
          "List supported subscription-backed providers (claude, codex, grok), whether their CLI binary is installed, auth state, and example models.",
      };
    }
    if (t.name === "run_start") {
      const props = { ...(t.input_schema.properties as Record<string, unknown>) };
      props.provider = {
        type: "string",
        enum: ["claude", "codex", "grok"],
        description: "Which subscription CLI backend to run.",
      };
      delete props.isolated;
      delete props.cross_family;
      delete props.allow_fallback;
      delete props.author;
      delete props.base;
      return {
        ...t,
        input_schema: {
          ...t.input_schema,
          properties: props,
        },
      };
    }
    return t;
  });
}

function canonicalizeNearestPath(p: string): string {
  const resolved = path.resolve(p);
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isWithinRoot(targetReal: string, rootReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveConfinedPath(
  rawPath: string,
  workspaceRoot: string,
  options?: { allowExtraRoots?: string[]; rejectTargetSymlink?: boolean },
): { ok: true; resolvedPath: string } | { ok: false; error: string } {
  const candidate = path.resolve(workspaceRoot, rawPath);
  const rootReal = canonicalizeNearestPath(workspaceRoot);
  const targetReal = canonicalizeNearestPath(candidate);

  const allowedRoots = [
    rootReal,
    ...(options?.allowExtraRoots ?? []).map((r) => canonicalizeNearestPath(r)),
  ];
  const inside = allowedRoots.some((r) => isWithinRoot(targetReal, r));
  if (!inside) {
    return {
      ok: false,
      error: `Path "${rawPath}" escapes the workspace root (${workspaceRoot}).`,
    };
  }
  if (options?.rejectTargetSymlink) {
    try {
      if (fs.lstatSync(candidate).isSymbolicLink()) {
        const realLink = fs.realpathSync(candidate);
        if (!isWithinRoot(realLink, rootReal)) {
          return {
            ok: false,
            error: `Refusing to write through symlink "${rawPath}" pointing outside the workspace.`,
          };
        }
      }
    } catch {
      // file does not exist yet
    }
  }
  return { ok: true, resolvedPath: targetReal };
}

let cachedEvalShotsDir: string | null = null;

function persistEvalScreenshots(runId: string, screenshotPaths: string[]): string[] {
  if (screenshotPaths.length === 0) return [];
  if (cachedEvalShotsDir) {
    try {
      fs.rmSync(cachedEvalShotsDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    cachedEvalShotsDir = null;
  }
  try {
    const safeRun = runId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32) || "eval";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tio-eval-${safeRun}-`));
    cachedEvalShotsDir = dir;
    const persisted: string[] = [];
    for (let i = 0; i < screenshotPaths.length; i++) {
      const src = screenshotPaths[i];
      if (!fs.existsSync(src)) continue;
      const parentTag = path.basename(path.dirname(src)).replace(/[^a-zA-Z0-9._-]/g, "_");
      const base = path.basename(src).replace(/[^a-zA-Z0-9._-]/g, "_");
      const dest = path.join(dir, `${String(i + 1).padStart(2, "0")}-${parentTag}-${base}`);
      fs.copyFileSync(src, dest);
      persisted.push(dest);
    }
    return persisted;
  } catch {
    return [...screenshotPaths];
  }
}

function isPotentiallyBacktrackingRegex(pattern: string): boolean {
  if (pattern.length > 256) return true;
  // Detect nested quantifiers like (a+)+, (.*)*, ([a-z]+){2,}, (a|aa)+
  return /\([^)]*(?:[+*]|\{\d+,\d*\})[^)]*\)\s*(?:[+*?]|\{\d+)/.test(pattern);
}

function atomicWriteFileSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tio-tmp-${process.pid}-${Date.now()}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export interface ToolExecutionResult {
  output: string | ToolResultPart[];
  isError?: boolean;
}

const IGNORED_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  ".plank",
]);

const STRIP_COMMAND_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "XAI_API_KEY",
  "GROK_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OSC7577_TOKEN",
] as const;

function composeRunPrompt(options: {
  prompt: string;
  role?: RunRole;
  direction?: string;
  avoid?: string;
  designDocPath?: string;
  designDocContent?: string;
  personalGrammarContent?: string;
}): string {
  const sections: string[] = [];
  if (options.role) {
    sections.push(`Run role: ${options.role}`);
  }
  if (options.direction) {
    sections.push(`Aesthetic direction:\n${options.direction}`);
  }
  if (options.avoid) {
    sections.push(`Avoid:\n${options.avoid}`);
  }
  if (options.designDocContent && options.designDocPath) {
    sections.push(
      `Project design grammar (${options.designDocPath} — binding for this repo):\n${options.designDocContent}`,
    );
  }
  if (options.personalGrammarContent) {
    sections.push(
      `Designer's personal sensibilities (defaults unless overridden by the piece or project):\n${options.personalGrammarContent}`,
    );
  }
  sections.push(`Brief:\n${options.prompt}`);
  return sections.length === 1 ? options.prompt : sections.join("\n\n");
}

function searchWorkspaceFiles(
  rootDir: string,
  pattern: string,
  extension?: string,
  signal?: AbortSignal,
): string {
  const escapeLiteral = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let regex: RegExp;
  if (isPotentiallyBacktrackingRegex(pattern)) {
    regex = new RegExp(escapeLiteral(pattern), "i");
  } else {
    try {
      regex = new RegExp(pattern, "i");
    } catch {
      regex = new RegExp(escapeLiteral(pattern), "i");
    }
  }

  const extFilter = extension
    ? extension.startsWith(".")
      ? extension.toLowerCase()
      : `.${extension.toLowerCase()}`
    : undefined;

  const matches: string[] = [];
  const MAX_MATCHES = 80;
  let scannedFiles = 0;
  const MAX_FILES = 1500;
  const deadlineMs = Date.now() + 5_000;
  let stoppedReason = "";

  const walk = (dir: string) => {
    if (matches.length >= MAX_MATCHES || scannedFiles >= MAX_FILES || stoppedReason) return;
    if (signal?.aborted) {
      stoppedReason = "aborted";
      return;
    }
    if (Date.now() > deadlineMs) {
      stoppedReason = "timeout";
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (matches.length >= MAX_MATCHES || scannedFiles >= MAX_FILES || stoppedReason) return;
      if (signal?.aborted) {
        stoppedReason = "aborted";
        return;
      }
      if (Date.now() > deadlineMs) {
        stoppedReason = "timeout";
        return;
      }
      if (entry.isDirectory()) {
        if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (extFilter && path.extname(entry.name).toLowerCase() !== extFilter) continue;

      const fullPath = path.join(dir, entry.name);
      scannedFiles++;
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size > 256 * 1024) continue;
        const buf = fs.readFileSync(fullPath);
        if (buf.includes(0)) continue;
        const lines = buf.toString("utf8").split(/\r?\n/);
        const rel = path.relative(rootDir, fullPath);
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 140)}`);
            if (matches.length >= MAX_MATCHES) break;
          }
        }
      } catch {
        // ignore unreadable files
      }
    }
  };

  walk(rootDir);

  if (matches.length === 0) {
    if (stoppedReason === "aborted") {
      return `Search for "${pattern}" aborted after scanning ${scannedFiles} files.`;
    }
    if (stoppedReason === "timeout") {
      return `No matches for "${pattern}" before 5s search budget elapsed (scanned ${scannedFiles} files).`;
    }
    return `No matches for "${pattern}" in ${rootDir} (scanned ${scannedFiles} files).`;
  }
  const suffix =
    matches.length >= MAX_MATCHES
      ? `\n… (capped at ${MAX_MATCHES} matches)`
      : stoppedReason === "timeout"
        ? `\n… (stopped after 5s search budget, scanned ${scannedFiles} files)`
        : "";
  return matches.join("\n") + suffix;
}

function killProcessGroup(child: ReturnType<typeof spawn>, sig: NodeJS.Signals): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // fall back to direct child kill
    }
  }
  try {
    child.kill(sig);
  } catch {
    // ignore
  }
}

async function runScopedCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  if (signal?.aborted) {
    return { output: "Command aborted before start.", isError: true };
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIP_COMMAND_ENV_KEYS) {
    delete env[key];
  }
  env.CI = env.CI || "1";
  env.NO_COLOR = "1";

  return new Promise<ToolExecutionResult>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("/bin/sh", ["-c", command], {
        cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        output: `Failed to spawn command: ${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      });
      return;
    }

    const MAX_BYTES = 16 * 1024;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let forceKillTimer: NodeJS.Timeout | null = null;
    let exitDrainTimer: NodeJS.Timeout | null = null;

    const finish = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      signal?.removeEventListener("abort", onAbort);
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // ignore
      }

      const parts: string[] = [];
      if (timedOut) {
        parts.push(`Command timed out after ${Math.round(timeoutMs / 1000)}s.`);
      } else {
        parts.push(`Exit code: ${code ?? "null"}${sig ? ` (${sig})` : ""}`);
      }
      if (stdout.trim()) parts.push(`--- stdout ---\n${stdout.trimEnd()}`);
      if (stderr.trim()) parts.push(`--- stderr ---\n${stderr.trimEnd()}`);

      resolve({
        output: parts.join("\n\n"),
        isError: timedOut || code !== 0,
      });
    };

    const killChild = () => {
      killProcessGroup(child, "SIGTERM");
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          killProcessGroup(child, "SIGKILL");
          finish(null, "SIGKILL");
        }, 1500);
        forceKillTimer.unref();
      }
    };

    const onAbort = () => killChild();
    if (signal) {
      if (signal.aborted) {
        killChild();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_BYTES) {
        stdout += chunk.toString("utf8").slice(0, MAX_BYTES - stdout.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_BYTES) {
        stderr += chunk.toString("utf8").slice(0, MAX_BYTES - stderr.length);
      }
    });
    child.on("error", (err) => {
      stderr += `\n${err.message}`;
      finish(1, null);
    });
    child.on("exit", (code, sig) => {
      if (!settled && !exitDrainTimer) {
        exitDrainTimer = setTimeout(() => {
          killProcessGroup(child, "SIGKILL");
          finish(code, sig);
        }, 300);
        exitDrainTimer.unref();
      }
    });
    child.on("close", (code, sig) => finish(code, sig));
  });
}

export interface BenchToolHooks {
  openSurface: (
    spec: BenchSurfaceSpec,
    toast?: string,
  ) => Promise<{ ok: boolean; detail: string }>;
  recordEvalReport?: (report: EvalBenchReport) => void;
  getLastEvalReport?: () => EvalBenchReport | null;
}

export async function executeOrchestratorTool(
  name: string,
  input: Record<string, unknown>,
  ctx: {
    config: TioConfig;
    workers: WorkerManager;
    signal?: AbortSignal;
    bench?: BenchToolHooks;
  },
): Promise<ToolExecutionResult> {
  try {
    switch (name) {
      case "run_providers":
      case "list_providers": {
        const list = await detectProvidersWithAuth(ctx.config);
        const lines = list.map((p) => {
          if (!p.enabled) {
            return `- ${p.id} [${p.label}]: EXCLUDED by user config (/setup to enable)`;
          }
          let status: string;
          if (p.authStatus === "authenticated") {
            status = `SIGNED IN (${p.authDetail ?? "subscription"}) [${p.resolvedPath}]`;
          } else if (p.authStatus === "unauthenticated") {
            status = `INSTALLED BUT NOT SIGNED IN [${p.resolvedPath}] — ${p.authHint}`;
          } else if (p.available) {
            status = `INSTALLED (auth status unknown) [${p.resolvedPath}]`;
          } else {
            status = `NOT FOUND (binary: ${p.binary})`;
          }
          return `- ${p.id} [${p.label}]: ${status} | models: ${p.models.join(", ")}`;
        });
        return { output: lines.join("\n") };
      }

      case "run_start":
      case "spawn_run":
      case "spawn_worker": {
        const rawProvider = String(input.provider ?? "");
        const provider = normalizeProviderAlias(rawProvider);
        if (!provider || (provider === "google" && !ctx.config.features?.studio)) {
          const valid = ctx.config.features?.studio
            ? "claude, codex, grok, google"
            : "claude, codex, grok";
          return {
            output: `Invalid or unavailable provider "${rawProvider}". Use one of: ${valid}.`,
            isError: true,
          };
        }
        const rawPrompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
        if (!rawPrompt) {
          return { output: "Prompt cannot be empty.", isError: true };
        }

        const roleRaw =
          typeof input.role === "string" ? input.role.trim().toLowerCase() : undefined;
        const role: RunRole | undefined =
          roleRaw && (RUN_ROLES as readonly string[]).includes(roleRaw)
            ? (roleRaw as RunRole)
            : undefined;

        const permRaw =
          typeof input.permission_mode === "string" ? input.permission_mode : undefined;
        let permissionMode: WorkerPermissionMode | undefined =
          permRaw === "auto" || permRaw === "read-only" || permRaw === "default"
            ? permRaw
            : undefined;
        if (!permissionMode && (role === "critique" || role === "research")) {
          permissionMode = "read-only";
        }

        const runCwd =
          typeof input.cwd === "string" && input.cwd.trim()
            ? path.resolve(ctx.config.cwd, input.cwd)
            : ctx.config.cwd;

        const direction =
          typeof input.direction === "string" && input.direction.trim()
            ? input.direction.trim()
            : undefined;
        const avoid =
          typeof input.avoid === "string" && input.avoid.trim()
            ? input.avoid.trim()
            : undefined;

        const designCtx = loadDesignContext(runCwd);
        const brief = composeRunPrompt({
          prompt: rawPrompt,
          role,
          direction,
          avoid,
          designDocPath: designCtx.designDocPath,
          designDocContent: designCtx.designDocContent,
          personalGrammarContent: designCtx.personalGrammarContent,
        });

        const isolated = input.isolated === true;
        const crossFamily = input.cross_family === true;
        const allowFallback = input.allow_fallback === true;
        const author =
          typeof input.author === "string" && input.author.trim()
            ? input.author.trim()
            : undefined;
        const base =
          typeof input.base === "string" && input.base.trim()
            ? input.base.trim()
            : undefined;

        const record = ctx.workers.spawn({
          provider,
          role,
          prompt: brief,
          name: typeof input.name === "string" ? input.name : undefined,
          model: typeof input.model === "string" ? input.model : undefined,
          cwd: runCwd,
          permissionMode,
          isolated,
          crossFamily,
          allowFallback,
          author,
          base,
        });

        return {
          output: JSON.stringify(
            {
              id: record.id,
              name: record.name,
              role: record.role ?? null,
              provider: record.provider,
              model: record.model ?? "default",
              backend: record.backend ?? "direct",
              wingsRunId: record.wingsRunId ?? null,
              branch: record.branch ?? null,
              worktreePath: record.worktreePath ?? null,
              fallbackNote: record.fallbackNote ?? null,
              status: record.status,
              cwd: record.cwd,
              pid: record.pid ?? null,
              error: record.error ?? null,
            },
            null,
            2,
          ),
          isError: record.status === "failed",
        };
      }

      case "run_clean":
      case "clean_run": {
        if (!ctx.config.features?.studio) {
          return {
            output: "run_clean requires features.studio (set TIO_FEATURE_STUDIO=1).",
            isError: true,
          };
        }
        const id = String(input.run_id ?? "").trim();
        if (!id) {
          return { output: "run_clean requires run_id.", isError: true };
        }
        const force = input.force === true;
        const res = await ctx.workers.cleanRun(id, force);
        return { output: res.output, isError: !res.ok };
      }

      case "studio_eval":
      case "plank_eval": {
        if (!ctx.config.features?.studio) {
          return {
            output: "studio_eval requires features.studio (set TIO_FEATURE_STUDIO=1).",
            isError: true,
          };
        }
        const evalCwd =
          typeof input.cwd === "string" && input.cwd.trim()
            ? path.resolve(ctx.config.cwd, input.cwd)
            : ctx.config.cwd;
        const routes = Array.isArray(input.routes)
          ? input.routes.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
          : undefined;
        const selectors = Array.isArray(input.selectors)
          ? input.selectors.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          : undefined;
        const viewports: PlankViewportInput[] | undefined = Array.isArray(input.viewports)
          ? input.viewports
              .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object"))
              .filter(
                (v) =>
                  typeof v.id === "string" &&
                  typeof v.width === "number" &&
                  typeof v.height === "number",
              )
              .map((v) => ({
                id: String(v.id),
                width: Number(v.width),
                height: Number(v.height),
              }))
          : undefined;
        const tokenPairs: PlankTokenPairInput[] | undefined = Array.isArray(input.token_pairs)
          ? input.token_pairs
              .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
              .filter(
                (p) =>
                  typeof p.id === "string" &&
                  typeof p.foreground === "string" &&
                  typeof p.background === "string" &&
                  typeof p.minimum === "number",
              )
              .map((p) => ({
                id: String(p.id),
                foreground: String(p.foreground),
                background: String(p.background),
                minimum: Number(p.minimum),
              }))
          : undefined;

        const includeScreenshots = input.include_screenshots !== false;

        const res = await runPlankEval({
          cwd: evalCwd,
          configPath: typeof input.config_path === "string" ? input.config_path : undefined,
          url: typeof input.url === "string" ? input.url : undefined,
          directory: typeof input.directory === "string" ? input.directory : undefined,
          baselineUrl: typeof input.baseline_url === "string" ? input.baseline_url : undefined,
          baselineDirectory:
            typeof input.baseline_directory === "string" ? input.baseline_directory : undefined,
          routes,
          readySelector:
            typeof input.ready_selector === "string" ? input.ready_selector : undefined,
          selectors,
          viewports,
          tokenPairs,
          signal: ctx.signal,
        });

        try {
          if (!res.ok || !res.report) {
            return {
              output: res.error || "plank_eval failed.",
              isError: true,
            };
          }

          const persistedScreenshots = persistEvalScreenshots(
            res.report.runId,
            res.report.screenshotPaths,
          );
          ctx.bench?.recordEvalReport?.({
            runId: res.report.runId,
            targetLabel:
              typeof input.url === "string"
                ? input.url
                : typeof input.directory === "string"
                  ? input.directory
                  : path.basename(evalCwd),
            outcomeLabel: res.report.outcomeLabel,
            totalChecks: res.report.totalChecks,
            passingChecks: res.report.passingChecks,
            findings: res.report.findings.map((f, idx) => ({
              id: `f${idx + 1}`,
              identity: f.identity,
              status: f.status,
              outcome: f.outcome,
              severity: f.severity,
              title: f.title,
              details: f.details,
            })),
            screenshotPaths: persistedScreenshots,
            summary: res.report.summary,
            timestamp: Date.now(),
          });

          if (!includeScreenshots || res.report.screenshotPaths.length === 0) {
            return { output: res.report.summary };
          }

          const parts: ToolResultPart[] = [
            { type: "text", text: res.report.summary },
          ];
          const attached: string[] = [];
          for (const shotPath of res.report.screenshotPaths.slice(0, 4)) {
            const loaded = loadImageBlock(shotPath, evalCwd);
            if (loaded.ok) {
              parts.push(loaded.image.block);
              attached.push(path.basename(path.dirname(shotPath)) + "/" + loaded.image.basename);
            }
          }
          if (attached.length > 0) {
            parts[0] = {
              type: "text",
              text: `${res.report.summary}\nAttached vision screenshots: ${attached.join(", ")}`,
            };
          }
          return { output: parts };
        } finally {
          res.cleanup?.();
        }
      }

      case "studio_check":
      case "wings_checks": {
        if (!ctx.config.features?.studio) {
          return {
            output: "studio_check requires features.studio (set TIO_FEATURE_STUDIO=1).",
            isError: true,
          };
        }
        const checkCwd =
          typeof input.cwd === "string" && input.cwd.trim()
            ? path.resolve(ctx.config.cwd, input.cwd)
            : ctx.config.cwd;
        const names = Array.isArray(input.names)
          ? input.names.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
          : undefined;
        const kind =
          input.kind === "gate" || input.kind === "advisory" ? input.kind : undefined;
        const res = await runWingsChecks({
          cwd: checkCwd,
          names,
          kind,
          signal: ctx.signal,
        });
        if (!res.ok) {
          return { output: res.error || "wings_checks failed.", isError: true };
        }
        return { output: res.summary };
      }

      case "studio_share":
      case "wings_portal": {
        if (!ctx.config.features?.studio) {
          return {
            output: "studio_share requires features.studio (set TIO_FEATURE_STUDIO=1).",
            isError: true,
          };
        }
        const portalCwd =
          typeof input.cwd === "string" && input.cwd.trim()
            ? path.resolve(ctx.config.cwd, input.cwd)
            : ctx.config.cwd;
        const extraArgs = Array.isArray(input.args)
          ? input.args.filter((a): a is string => typeof a === "string")
          : undefined;
        const res = await runWingsPortal({
          cwd: portalCwd,
          action: typeof input.action === "string" ? input.action : undefined,
          target: typeof input.target === "string" ? input.target : undefined,
          title: typeof input.title === "string" ? input.title : undefined,
          extraArgs,
          signal: ctx.signal,
        });
        if (!res.ok) {
          return {
            output: res.error || "wings_portal failed.",
            isError: true,
          };
        }
        const header = res.url ? `Portal URL: ${res.url}\n` : "";
        return { output: `${header}${res.output}`.trim() };
      }

      case "run_list":
      case "list_runs":
      case "list_workers": {
        const all = ctx.workers.list();
        if (all.length === 0) {
          return { output: "No runs have been started yet." };
        }
        const lines = all.map((w) => {
          const lastLog = w.logs[w.logs.length - 1]?.text ?? "";
          const preview = lastLog.slice(0, 80);
          const wt = w.branch ? ` | ${w.branch}` : "";
          return `- ${w.id} | ${w.provider}${w.model ? `:${w.model}` : ""}${w.backend === "wings" ? " [wings]" : ""} | ${w.status} | ${formatElapsed(w)}${wt} | ${w.name}${preview ? ` :: ${preview}` : ""}`;
        });
        return { output: lines.join("\n") };
      }

      case "run_read":
      case "get_run_output":
      case "get_worker_output": {
        const id = String(input.run_id ?? input.worker_id ?? "").trim();
        const tail =
          typeof input.tail_lines === "number" && input.tail_lines > 0
            ? Math.min(300, Math.floor(input.tail_lines))
            : 60;
        const w = ctx.workers.get(id);
        if (!w) {
          return { output: `Run "${id}" not found.`, isError: true };
        }
        return { output: ctx.workers.getOutputSummary(id, tail) };
      }

      case "run_wait":
      case "wait_for_runs":
      case "wait_for_workers": {
        const rawIds = input.run_ids ?? input.worker_ids;
        const ids = Array.isArray(rawIds) ? rawIds.map(String) : undefined;
        const timeoutSec =
          typeof input.timeout_seconds === "number" && input.timeout_seconds > 0
            ? Math.min(600, input.timeout_seconds)
            : 180;
        const done = await ctx.workers.waitFor(ids, timeoutSec * 1000, ctx.signal);
        if (done.length === 0) {
          return { output: "No matching active runs to wait for." };
        }
        const summaries = done.map((w) => ctx.workers.getOutputSummary(w.id, 40));
        return { output: summaries.join("\n\n====================\n\n") };
      }

      case "run_stop":
      case "kill_run":
      case "kill_worker": {
        const id = String(input.run_id ?? input.worker_id ?? "").trim();
        const ok = ctx.workers.kill(id);
        if (!ok) {
          return {
            output: `Run "${id}" is not running or does not exist.`,
            isError: true,
          };
        }
        return { output: `Sent termination signal to run ${id}.` };
      }

      case "file_list":
      case "list_files": {
        const rel = typeof input.dir === "string" && input.dir.trim() ? input.dir : ".";
        const confined = resolveConfinedPath(rel, ctx.config.cwd);
        if (!confined.ok) return { output: confined.error, isError: true };
        const target = confined.resolvedPath;
        const entries = fs.readdirSync(target, { withFileTypes: true });
        const visible = entries
          .filter((e) => e.name !== ".git" && e.name !== "node_modules")
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
          .slice(0, 120)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        return {
          output: visible.length ? visible.join("\n") : "(empty directory)",
        };
      }

      case "file_read":
      case "read_file": {
        const fp = typeof input.file_path === "string" ? input.file_path.trim() : "";
        if (!fp) return { output: "file_path is required.", isError: true };
        const activeSkillRoots = discoverSkills(ctx.config.cwd, ctx.config.skills)
          .filter((s) => s.active)
          .map((s) => path.dirname(s.filePath));
        const confined = resolveConfinedPath(fp, ctx.config.cwd, {
          allowExtraRoots: activeSkillRoots,
        });
        if (!confined.ok) return { output: confined.error, isError: true };
        const target = confined.resolvedPath;
        const stat = fs.statSync(target);
        if (!stat.isFile()) {
          return { output: `"${fp}" is not a regular file.`, isError: true };
        }
        const MAX_BYTES = 16_384;
        const buf = fs.readFileSync(target);
        const truncated = buf.length > MAX_BYTES;
        const text = buf.subarray(0, MAX_BYTES).toString("utf8");
        return {
          output: truncated
            ? `${text}\n\n[...truncated ${buf.length - MAX_BYTES} bytes]`
            : text,
        };
      }

      case "file_search":
      case "search_files": {
        const pattern = typeof input.pattern === "string" ? input.pattern.trim() : "";
        if (!pattern) {
          return { output: "file_search requires a non-empty pattern.", isError: true };
        }
        const rel = typeof input.dir === "string" && input.dir.trim() ? input.dir : ".";
        const confined = resolveConfinedPath(rel, ctx.config.cwd);
        if (!confined.ok) return { output: confined.error, isError: true };
        const targetDir = confined.resolvedPath;
        const ext = typeof input.extension === "string" ? input.extension.trim() : undefined;
        return { output: searchWorkspaceFiles(targetDir, pattern, ext, ctx.signal) };
      }

      case "file_edit": {
        if (!ctx.config.orchestrator.allowDirectEdits) {
          return {
            output:
              "Direct file edits are disabled (/edits on or /config to enable). Delegate edits via run_start.",
            isError: true,
          };
        }
        const fp = typeof input.file_path === "string" ? input.file_path.trim() : "";
        if (!fp) return { output: "file_edit requires file_path.", isError: true };
        const confined = resolveConfinedPath(fp, ctx.config.cwd, {
          rejectTargetSymlink: true,
        });
        if (!confined.ok) return { output: confined.error, isError: true };
        const targetPath = confined.resolvedPath;
        if (!fs.existsSync(targetPath)) {
          return { output: `File not found: ${fp}`, isError: true };
        }
        const stat = fs.statSync(targetPath);
        if (!stat.isFile()) {
          return { output: `"${fp}" is not a regular file.`, isError: true };
        }

        const editPairs: Array<{ target: string; replacement: string }> = [];
        if (Array.isArray(input.edits) && input.edits.length > 0) {
          for (const item of input.edits) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Record<string, unknown>;
            if (typeof rec.target === "string" && typeof rec.replacement === "string") {
              editPairs.push({ target: rec.target, replacement: rec.replacement });
            }
          }
        } else if (typeof input.target === "string" && typeof input.replacement === "string") {
          editPairs.push({ target: input.target, replacement: input.replacement });
        }

        if (editPairs.length === 0) {
          return {
            output: "file_edit requires `target` + `replacement` or a non-empty `edits` array.",
            isError: true,
          };
        }

        const replaceAll = input.replace_all === true;
        const original = fs.readFileSync(targetPath, "utf8");
        let updated = original;
        let totalReplacements = 0;

        for (let idx = 0; idx < editPairs.length; idx++) {
          const { target, replacement } = editPairs[idx];
          if (target.length === 0) {
            return { output: `Edit #${idx + 1} has an empty target string.`, isError: true };
          }
          const firstIdx = updated.indexOf(target);
          if (firstIdx === -1) {
            const snippet = target.slice(0, 60).replace(/\n/g, "\\n");
            return {
              output: `Edit #${idx + 1} failed: target not found in ${fp} ("${snippet}${target.length > 60 ? "…" : ""}"). No changes written.`,
              isError: true,
            };
          }
          const secondIdx = updated.indexOf(target, firstIdx + target.length);
          if (!replaceAll && secondIdx !== -1) {
            return {
              output: `Edit #${idx + 1} failed: target matched multiple locations in ${fp}. Include more surrounding context or pass replace_all: true. No changes written.`,
              isError: true,
            };
          }
          if (replaceAll) {
            const parts = updated.split(target);
            totalReplacements += parts.length - 1;
            updated = parts.join(replacement);
          } else {
            updated =
              updated.slice(0, firstIdx) +
              replacement +
              updated.slice(firstIdx + target.length);
            totalReplacements += 1;
          }
        }

        atomicWriteFileSync(targetPath, updated);
        const relOut = path.relative(ctx.config.cwd, targetPath) || fp;
        return {
          output: `Edited ${relOut} (${totalReplacements} replacement${totalReplacements === 1 ? "" : "s"}, ${Buffer.byteLength(updated, "utf8")} bytes).`,
        };
      }

      case "file_write": {
        if (!ctx.config.orchestrator.allowDirectEdits) {
          return {
            output:
              "Direct file writes are disabled (/edits on or /config to enable). Delegate edits via run_start.",
            isError: true,
          };
        }
        const fp = typeof input.file_path === "string" ? input.file_path.trim() : "";
        if (!fp) return { output: "file_write requires file_path.", isError: true };
        if (typeof input.content !== "string") {
          return { output: "file_write requires string `content`.", isError: true };
        }
        const overwrite = input.overwrite === true;
        const append = input.append === true;
        if (overwrite && append) {
          return {
            output: "file_write cannot combine overwrite: true and append: true.",
            isError: true,
          };
        }
        const confined = resolveConfinedPath(fp, ctx.config.cwd, {
          rejectTargetSymlink: true,
        });
        if (!confined.ok) return { output: confined.error, isError: true };
        const targetPath = confined.resolvedPath;
        const exists = fs.existsSync(targetPath);
        if (exists && !overwrite && !append) {
          return {
            output: `File "${fp}" already exists. Pass overwrite: true to replace it, append: true to append, or use file_edit.`,
            isError: true,
          };
        }
        if (append) {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.appendFileSync(targetPath, input.content, "utf8");
        } else {
          atomicWriteFileSync(targetPath, input.content);
        }
        const relOut = path.relative(ctx.config.cwd, targetPath) || fp;
        const verb = append ? "Appended to" : exists ? "Overwrote" : "Wrote";
        return {
          output: `${verb} ${relOut} (${Buffer.byteLength(input.content, "utf8")} bytes).`,
        };
      }

      case "image_view":
      case "view_image": {
        const rawPath = typeof input.path === "string" ? input.path : "";
        const limit =
          typeof input.limit === "number" && input.limit > 0
            ? Math.min(8, Math.floor(input.limit))
            : 6;
        const sort = input.sort === "newest" ? "newest" : "name";
        const targets = resolveImageTargets(rawPath, ctx.config.cwd, { limit, sort });
        if (!targets.ok) {
          return { output: targets.error, isError: true };
        }

        if (targets.paths.length === 1 && targets.mode === "file") {
          const loaded = loadImageBlock(targets.paths[0], ctx.config.cwd);
          if (!loaded.ok) {
            return { output: loaded.error, isError: true };
          }
          const kb = Math.max(1, Math.round(loaded.image.bytes / 1024));
          return {
            output: [
              {
                type: "text",
                text: `Loaded image ${loaded.image.basename} (${loaded.image.mediaType}, ${kb} KB) from ${loaded.image.resolvedPath}`,
              },
              loaded.image.block,
            ],
          };
        }

        const parts: ToolResultPart[] = [];
        const loadedSummaries: string[] = [];
        const errors: string[] = [];
        for (const p of targets.paths) {
          const loaded = loadImageBlock(p, ctx.config.cwd);
          if (loaded.ok) {
            const kb = Math.max(1, Math.round(loaded.image.bytes / 1024));
            loadedSummaries.push(`- ${loaded.image.basename} (${loaded.image.mediaType}, ${kb} KB)`);
            parts.push(loaded.image.block);
          } else {
            errors.push(`${path.basename(p)}: ${loaded.error}`);
          }
        }

        if (parts.length === 0) {
          return {
            output: errors.join("\n") || "Could not load any images from target.",
            isError: true,
          };
        }

        const extraNote =
          targets.totalMatched > targets.paths.length
            ? ` (showing ${targets.paths.length} of ${targets.totalMatched} matched)`
            : "";
        const manifest = [
          `Loaded ${loadedSummaries.length} image${loadedSummaries.length === 1 ? "" : "s"}${extraNote}:`,
          ...loadedSummaries,
          ...(errors.length > 0 ? ["Skipped:", ...errors.map((e) => `- ${e}`)] : []),
        ].join("\n");

        return {
          output: [{ type: "text", text: manifest }, ...parts],
        };
      }

      case "web_fetch": {
        if (!ctx.config.orchestrator.allowWebTools) {
          return {
            output: "Web tools are disabled (/web on or /config to enable).",
            isError: true,
          };
        }
        const url = typeof input.url === "string" ? input.url.trim() : "";
        if (!url) return { output: "web_fetch requires a URL.", isError: true };
        const maxChars =
          typeof input.max_chars === "number" && input.max_chars > 0
            ? Math.min(32_000, Math.floor(input.max_chars))
            : 14_000;
        const res = await webFetch(url, { maxChars, signal: ctx.signal });
        if (!res.ok) {
          return { output: res.error, isError: true };
        }
        const header = [
          `URL: ${res.finalUrl}`,
          ...(res.title ? [`Title: ${res.title}`] : []),
          `Content-Type: ${res.contentType}`,
        ].join("\n");
        return { output: `${header}\n\n${res.text}` };
      }

      case "web_search": {
        if (!ctx.config.orchestrator.allowWebTools) {
          return {
            output: "Web tools are disabled (/web on or /config to enable).",
            isError: true,
          };
        }
        const query = typeof input.query === "string" ? input.query.trim() : "";
        if (!query) return { output: "web_search requires a query.", isError: true };
        const maxResults =
          typeof input.max_results === "number" && input.max_results > 0
            ? Math.min(10, Math.floor(input.max_results))
            : 6;
        const res = await webSearch(query, { maxResults, signal: ctx.signal });
        if (!res.ok) {
          return { output: res.error, isError: true };
        }
        if (res.results.length === 0) {
          return { output: `No search results found for "${res.query}".` };
        }
        const lines = res.results.map(
          (r, idx) =>
            `${idx + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`,
        );
        return { output: lines.join("\n\n") };
      }

      case "shell_exec":
      case "run_command": {
        const cmd = typeof input.command === "string" ? input.command.trim() : "";
        if (!cmd) {
          return { output: "shell_exec requires a non-empty command.", isError: true };
        }
        const cmdCwd =
          typeof input.cwd === "string" && input.cwd.trim()
            ? path.resolve(ctx.config.cwd, input.cwd)
            : ctx.config.cwd;
        const timeoutSec =
          typeof input.timeout_seconds === "number" && input.timeout_seconds > 0
            ? Math.min(120, Math.max(1, input.timeout_seconds))
            : 30;
        return await runScopedCommand(cmd, cmdCwd, timeoutSec * 1000, ctx.signal);
      }

      case "pane_list": {
        const rex = detectRex();
        if (!rex.available) {
          return { output: "Terminal pane CLI not found on PATH.", isError: true };
        }
        const res = await listRexSessionBlocksAsync(ctx.signal);
        if (!res.ok) return { output: res.error, isError: true };
        if (res.blocks.length === 0) {
          return { output: "No panes found in the current session." };
        }
        const header = res.sessionLabel ? `Session: ${res.sessionLabel}\n` : "";
        const lines = res.blocks.map(
          (b) =>
            `- ${b.blockId}${b.isSelf ? " (this tio pane)" : ""}${b.label ? ` · ${b.label}` : ""}${b.flavor ? ` [${b.flavor}]` : ""}`,
        );
        return { output: `${header}${lines.join("\n")}` };
      }

      case "pane_read": {
        const rex = detectRex();
        if (!rex.available) {
          return { output: "Terminal pane CLI not found on PATH.", isError: true };
        }
        const blockId =
          typeof input.block_id === "string" && input.block_id.trim()
            ? input.block_id.trim()
            : undefined;
        const tailLines =
          typeof input.tail_lines === "number" && input.tail_lines > 0
            ? Math.min(300, Math.floor(input.tail_lines))
            : 80;
        const res = await captureRexPaneAsync({ blockId, tailLines, signal: ctx.signal });
        if (!res.ok) return { output: res.error, isError: true };
        return {
          output: res.output
            ? `--- Pane ${res.blockId} ---\n${res.output}`
            : `Pane ${res.blockId} is empty.`,
        };
      }

      case "pane_ports": {
        const rex = detectRex();
        if (!rex.available) {
          return { output: "Terminal pane CLI not found on PATH.", isError: true };
        }
        const res = await listRexSessionPortsAsync(ctx.signal);
        if (!res.ok) return { output: res.error, isError: true };
        if (res.ports.length === 0) {
          return { output: "No listening ports found across panes in this session." };
        }
        const lines = res.ports.map(
          (p) =>
            `- ${p.url} (port ${p.port}${p.processName ? ` · ${p.processName}` : ""} · pane ${p.blockId}${p.blockLabel ? ` "${p.blockLabel}"` : ""})`,
        );
        return { output: lines.join("\n") };
      }

      case "rex_panes": {
        const rex = detectRex();
        if (!rex.available) {
          return {
            output: "rex CLI not found on PATH.",
            isError: true,
          };
        }
        const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
        if (action === "list") {
          const res = await listRexSessionBlocksAsync(ctx.signal);
          if (!res.ok) return { output: res.error, isError: true };
          if (res.blocks.length === 0) {
            return { output: "No blocks found in the current Rex session." };
          }
          const header = res.sessionLabel ? `Rex session: ${res.sessionLabel}\n` : "";
          const lines = res.blocks.map(
            (b) =>
              `- ${b.blockId}${b.isSelf ? " (this tio pane)" : ""}${b.label ? ` · ${b.label}` : ""}${b.flavor ? ` [${b.flavor}]` : ""}`,
          );
          return { output: `${header}${lines.join("\n")}` };
        }
        if (action === "capture") {
          const blockId =
            typeof input.block_id === "string" && input.block_id.trim()
              ? input.block_id.trim()
              : undefined;
          const tailLines =
            typeof input.tail_lines === "number" && input.tail_lines > 0
              ? Math.min(300, Math.floor(input.tail_lines))
              : 80;
          const res = await captureRexPaneAsync({ blockId, tailLines, signal: ctx.signal });
          if (!res.ok) return { output: res.error, isError: true };
          return {
            output: res.output
              ? `--- Rex block ${res.blockId} ---\n${res.output}`
              : `Rex block ${res.blockId} is empty.`,
          };
        }
        if (action === "ports") {
          const res = await listRexSessionPortsAsync(ctx.signal);
          if (!res.ok) return { output: res.error, isError: true };
          if (res.ports.length === 0) {
            return { output: "No listening ports found across panes in this Rex session." };
          }
          const lines = res.ports.map(
            (p) =>
              `- ${p.url} (port ${p.port}${p.processName ? ` · ${p.processName}` : ""} · block ${p.blockId}${p.blockLabel ? ` "${p.blockLabel}"` : ""})`,
          );
          return { output: lines.join("\n") };
        }
        return {
          output: `Invalid rex_panes action "${action}". Expected list, capture, or ports.`,
          isError: true,
        };
      }

      case "pane_open":
      case "rex_open": {
        const rex = detectRex();
        if (!rex.available) {
          return {
            output: "rex CLI not found on PATH.",
            isError: true,
          };
        }
        const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
        const cmd = typeof input.command === "string" ? input.command.trim() : "";
        const label = typeof input.label === "string" ? input.label.trim() : "";
        const targetCwd =
          typeof input.cwd === "string" && input.cwd.trim()
            ? path.resolve(ctx.config.cwd, input.cwd)
            : ctx.config.cwd;

        if (action === "rename") {
          if (!label) {
            return { output: "rex_open action='rename' requires a label.", isError: true };
          }
          const res = renameRexSession(label);
          if (!res.ok) return { output: res.error ?? "Failed to rename Rex session.", isError: true };
          return { output: `Renamed Rex session to "${label}".` };
        }
        if (action === "split") {
          if (!cmd) {
            return { output: "rex_open action='split' requires a command.", isError: true };
          }
          const direction = input.direction === "below" ? "below" : "right";
          const res = openRexSplit({
            direction,
            command: ["/bin/sh", "-lc", cmd],
            cwd: targetCwd,
          });
          if (!res.ok) return { output: res.error, isError: true };
          return { output: `Opened Rex split (${direction}) running: ${cmd}` };
        }
        if (action === "window") {
          if (!cmd) {
            return { output: "rex_open action='window' requires a command.", isError: true };
          }
          const name = label || cmd.split(/\s+/)[0] || "tio";
          const res = openRexWindow({
            name,
            command: ["/bin/sh", "-lc", cmd],
            cwd: targetCwd,
          });
          if (!res.ok) return { output: res.error, isError: true };
          return { output: `Opened Rex window "${name}" running: ${cmd}` };
        }
        if (action === "float") {
          const keepOpen = input.keep_open !== false;
          const layerLabel = label || (cmd ? cmd.slice(0, 32) : "tio");
          const res = openRexFloatingLayer({
            label: layerLabel,
            command: cmd ? ["/bin/sh", "-lc", cmd] : undefined,
            cwd: targetCwd,
            keepOpen,
          });
          if (!res.ok) return { output: res.error, isError: true };
          return {
            output: `Opened Rex floating layer "${layerLabel}"${res.blockId ? ` (block ${res.blockId})` : ""}.`,
          };
        }
        return {
          output: `Invalid rex_open action "${action}". Expected split, window, float, or rename.`,
          isError: true,
        };
      }

      case "bench_open": {
        if (!ctx.config.features?.bench) {
          return {
            output: "bench_open requires features.bench (set TIO_FEATURE_BENCH=1).",
            isError: true,
          };
        }
        if (!ctx.bench) {
          return {
            output: "Bench pane is not attached in this non-interactive session.",
            isError: true,
          };
        }
        const surface = typeof input.surface === "string" ? input.surface.trim().toLowerCase() : "";
        const title = typeof input.title === "string" ? input.title.trim() || undefined : undefined;

        let spec: BenchSurfaceSpec | null = null;
        if (surface === "doc") {
          const filePath =
            typeof input.file_path === "string" ? input.file_path.trim() || undefined : undefined;
          const markdown =
            typeof input.markdown === "string" ? input.markdown : undefined;
          const line =
            typeof input.line === "number" && input.line > 0
              ? Math.floor(input.line)
              : undefined;
          if (!filePath && !markdown) {
            return {
              output: "bench_open(surface='doc') requires `file_path` or `markdown`.",
              isError: true,
            };
          }
          spec = {
            kind: "doc",
            title,
            filePath,
            markdown,
            cwd: ctx.config.cwd,
            line,
          };
        } else if (surface === "diff") {
          const runId = typeof input.run_id === "string" ? input.run_id.trim() : "";
          const ref = typeof input.ref === "string" ? input.ref.trim() || undefined : undefined;
          const run = runId ? ctx.workers.get(runId) : undefined;
          spec = {
            kind: "diff",
            title,
            cwd: run?.worktreePath || run?.cwd || ctx.config.cwd,
            ref,
            runId: run?.id,
            runBranch: run?.branch,
          };
        } else if (surface === "compare") {
          const rawIds = Array.isArray(input.run_ids) ? input.run_ids.map(String) : [];
          const picked =
            rawIds.length > 0
              ? rawIds
                  .map((id) => ctx.workers.get(id))
                  .filter((w): w is NonNullable<typeof w> => Boolean(w))
              : ctx.workers.list().slice(-2);
          if (picked.length === 0) {
            return { output: "No runs found to compare in bench.", isError: true };
          }
          spec = {
            kind: "compare",
            title,
            runs: picked.map((w) => buildCompareRunSnapshot(w)),
          };
        } else if (surface === "knobs") {
          const filePath =
            typeof input.file_path === "string" ? input.file_path.trim() || undefined : undefined;
          spec = {
            kind: "knobs",
            title,
            cwd: ctx.config.cwd,
            filePath,
          };
        } else if (surface === "eval") {
          const report = ctx.bench.getLastEvalReport?.();
          if (!report) {
            return {
              output: "No studio_eval report cached yet. Run `studio_eval` first.",
              isError: true,
            };
          }
          spec = { kind: "eval", title, report };
        } else if (surface === "image") {
          const filePath =
            typeof input.file_path === "string" ? input.file_path.trim() || undefined : undefined;
          const paths = Array.isArray(input.paths)
            ? input.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            : undefined;
          spec = {
            kind: "image",
            title,
            cwd: ctx.config.cwd,
            filePath,
            paths,
            compare: input.compare === true,
          };
        } else {
          return {
            output: `Invalid bench_open surface "${surface}". Expected doc, diff, image, compare, knobs, or eval.`,
            isError: true,
          };
        }

        const res = await ctx.bench.openSurface(
          spec,
          title ? `tio opened: ${title}` : `tio opened: ${surface}`,
        );
        return {
          output: res.ok
            ? `${res.detail} The full ${surface} is now visible in the Bench pane beside chat. Do NOT summarize, bullet, or repeat its contents in chat — reply in 1–2 short sentences max (brief pointer plus any single open decision if needed, then wait for comments or go-ahead).`
            : res.detail,
          isError: !res.ok,
        };
      }

      default:
        return { output: `Unknown tool: ${name}`, isError: true };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { output: `Tool "${name}" failed: ${msg}`, isError: true };
  }
}
