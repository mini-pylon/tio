import path from "node:path";

export type ActivityCategory =
  | "image"
  | "explore"
  | "edit"
  | "web"
  | "check"
  | "eval"
  | "share"
  | "spawn"
  | "wait"
  | "runs"
  | "providers"
  | "pane"
  | "other";

export const TOOL_DISPLAY_NAMES: Record<string, string> = {
  // Runs
  run_providers: "Providers",
  run_start: "Start Run",
  run_list: "List Runs",
  run_read: "Read Run",
  run_wait: "Wait for Runs",
  run_stop: "Stop Run",
  run_clean: "Clean Run",
  // Workspace
  file_list: "List Files",
  file_read: "Read File",
  file_search: "Search Files",
  file_edit: "Edit File",
  file_write: "Write File",
  image_view: "View Image",
  web_fetch: "Fetch URL",
  web_search: "Web Search",
  shell_exec: "Shell",
  // Studio
  studio_eval: "Visual Eval",
  studio_check: "Studio Check",
  studio_share: "Share Artifact",
  // Panes
  pane_list: "List Panes",
  pane_read: "Read Pane",
  pane_ports: "Scan Ports",
  pane_open: "Open Pane",
  bench_open: "Open Bench",
};

const LEGACY_TOOL_ALIASES: Record<string, string> = {
  list_providers: "run_providers",
  spawn_run: "run_start",
  spawn_worker: "run_start",
  list_runs: "run_list",
  list_workers: "run_list",
  get_run_output: "run_read",
  get_worker_output: "run_read",
  wait_for_runs: "run_wait",
  wait_for_workers: "run_wait",
  kill_run: "run_stop",
  kill_worker: "run_stop",
  clean_run: "run_clean",
  list_files: "file_list",
  read_file: "file_read",
  search_files: "file_search",
  view_image: "image_view",
  run_command: "shell_exec",
  plank_eval: "studio_eval",
  wings_checks: "studio_check",
  wings_portal: "studio_share",
  rex_panes: "pane_list",
  rex_open: "pane_open",
};

export function canonicalToolName(toolName: string): string {
  return LEGACY_TOOL_ALIASES[toolName] ?? toolName;
}

export function getToolDisplayName(toolName: string): string {
  const canonical = canonicalToolName(toolName);
  return (
    TOOL_DISPLAY_NAMES[canonical] ??
    canonical
      .split("_")
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
      .join(" ")
  );
}

function clampLabel(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function unescapeJsonStringFragment(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "")
      .replace(/\\t/g, " ")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
}

/**
 * Extracts a completed JSON string field `"key": "value"` from a partial JSON stream.
 * Returns undefined until the closing quote has arrived so half-typed titles never flash.
 */
function extractPartialJsonString(partialJson: string, key: string): string | undefined {
  if (!partialJson) return undefined;
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
  const m = partialJson.match(re);
  if (!m) return undefined;
  const decoded = unescapeJsonStringFragment(m[1]).trim();
  return decoded || undefined;
}

/**
 * Reads an in-progress (or completed) JSON string field body starting after `"key": "`.
 */
function extractPartialJsonOpenString(
  partialJson: string,
  key: string,
): { raw: string; closed: boolean } | undefined {
  if (!partialJson) return undefined;
  const re = new RegExp(`"${key}"\\s*:\\s*"`);
  const m = re.exec(partialJson);
  if (!m) return undefined;
  const start = m.index + m[0].length;
  let i = start;
  while (i < partialJson.length) {
    const ch = partialJson[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { raw: partialJson.slice(start, i), closed: true };
    }
    i++;
  }
  return { raw: partialJson.slice(start), closed: false };
}

/**
 * Scans a streaming JSON-escaped text/markdown payload to count lines and
 * pull the most recent completed `#` / `##` / `###` heading without flashing partial words.
 */
function inspectStreamingTextField(
  raw: string,
  closed: boolean,
): { lines: number; section?: string } {
  const completedLines: string[] = [];
  let current = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\") {
      if (i + 1 >= raw.length) break;
      const next = raw[++i];
      if (next === "n") {
        completedLines.push(current);
        current = "";
      } else if (next === "r") {
        // ignore CR
      } else if (next === "t") {
        current += " ";
      } else if (next === "u" && i + 4 < raw.length) {
        const hex = raw.slice(i + 1, i + 5);
        const code = Number.parseInt(hex, 16);
        if (!Number.isNaN(code)) {
          current += String.fromCharCode(code);
          i += 4;
        }
      } else {
        current += next;
      }
    } else {
      current += ch;
    }
  }

  const lines = completedLines.length + (current.length > 0 ? 1 : 0);
  if (closed && current.length > 0) {
    completedLines.push(current);
  }

  let section: string | undefined;
  for (let i = completedLines.length - 1; i >= 0; i--) {
    const m = completedLines[i].match(/^\s*#{1,3}\s+(.+?)\s*#*\s*$/);
    if (m) {
      const cleaned = m[1].replace(/[`*_~]/g, "").trim();
      if (cleaned) {
        section = cleaned;
        break;
      }
    }
  }

  return { lines, section };
}

/**
 * Human-readable activity label shown while the model is streaming a tool's
 * JSON arguments (e.g. composing a long `bench_open` markdown doc or `file_write`).
 */
export function describePreparingToolLabel(
  toolName: string,
  bytes = 0,
  partialJson = "",
): string {
  const canonical = canonicalToolName(toolName);
  const kbSuffix = bytes >= 512 ? ` · ${(bytes / 1024).toFixed(1)} KB` : "";

  switch (canonical) {
    case "bench_open": {
      const surface = extractPartialJsonString(partialJson, "surface")?.toLowerCase();
      const title = extractPartialJsonString(partialJson, "title");
      const filePath = extractPartialJsonString(partialJson, "file_path");
      const mdField = extractPartialJsonOpenString(partialJson, "markdown");

      if (surface === "doc" || mdField) {
        if (mdField) {
          const { lines, section } = inspectStreamingTextField(mdField.raw, mdField.closed);
          const base = title ? `Drafting ${clampLabel(title, 26)}` : "Drafting bench doc";
          const parts = [base];
          if (section && section.toLowerCase() !== (title ?? "").toLowerCase()) {
            parts.push(clampLabel(section, 28));
          }
          if (lines >= 2) {
            parts.push(`${lines} lines`);
          } else if (bytes >= 512) {
            parts.push(`${(bytes / 1024).toFixed(1)} KB`);
          }
          return parts.join(" · ");
        }
        if (filePath) {
          return `Opening bench doc · ${shortBasename(filePath) ?? clampLabel(filePath, 24)}`;
        }
        if (title) {
          return `Drafting ${clampLabel(title, 26)}`;
        }
        return "Drafting bench doc";
      }

      if (surface === "diff") {
        const runId = extractPartialJsonString(partialJson, "run_id");
        const ref = extractPartialJsonString(partialJson, "ref");
        const detail = runId || ref || title;
        return detail ? `Preparing bench diff · ${clampLabel(detail, 24)}` : "Preparing bench diff";
      }
      if (surface === "image") {
        const detail = (filePath && shortBasename(filePath)) || title;
        return detail ? `Loading bench images · ${clampLabel(detail, 24)}` : "Loading bench images";
      }
      if (surface === "compare") {
        return title
          ? `Preparing compare · ${clampLabel(title, 24)}`
          : "Preparing run comparison";
      }
      if (surface === "knobs") {
        const detail = (filePath && shortBasename(filePath)) || title;
        return detail ? `Loading knobs deck · ${clampLabel(detail, 24)}` : "Preparing knobs deck";
      }
      if (surface === "eval") {
        return title ? `Preparing eval bench · ${clampLabel(title, 24)}` : "Preparing eval bench";
      }
      return `Drafting bench surface${kbSuffix}`;
    }

    case "file_write": {
      const filePath = extractPartialJsonString(partialJson, "file_path");
      const contentField = extractPartialJsonOpenString(partialJson, "content");
      const base = filePath
        ? `Drafting ${shortBasename(filePath) ?? clampLabel(filePath, 26)}`
        : "Drafting file";
      if (contentField) {
        const { lines } = inspectStreamingTextField(contentField.raw, contentField.closed);
        if (lines >= 2) return `${base} · ${lines} lines`;
      }
      return `${base}${kbSuffix}`;
    }

    case "file_edit": {
      const filePath = extractPartialJsonString(partialJson, "file_path");
      const base = filePath
        ? `Drafting edit · ${shortBasename(filePath) ?? clampLabel(filePath, 24)}`
        : "Drafting edit";
      return `${base}${kbSuffix}`;
    }

    case "run_start": {
      const role = extractPartialJsonString(partialJson, "role");
      const runName = extractPartialJsonString(partialJson, "name");
      const base = role ? `Drafting ${role} brief` : "Drafting run brief";
      if (runName) return `${base} · ${clampLabel(runName, 26)}`;
      return `${base}${kbSuffix}`;
    }

    case "studio_eval": {
      const target =
        extractPartialJsonString(partialJson, "url") ||
        extractPartialJsonString(partialJson, "directory");
      const base = target
        ? `Preparing visual eval · ${clampLabel(target, 26)}`
        : "Preparing visual eval";
      return `${base}${kbSuffix}`;
    }

    default:
      return `Preparing ${getToolDisplayName(canonical).toLowerCase()}${kbSuffix}`;
  }
}

export interface ToolActivityEvent {
  id: string;
  toolName: string;
  displayName: string;
  category: ActivityCategory;
  activeLabel: string;
  detail?: string;
  status: "running" | "ok" | "error";
}

function shortBasename(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, "");
  const base = path.basename(cleaned);
  return base.length > 36 ? `${base.slice(0, 35)}…` : base;
}

export function classifyToolCall(
  id: string,
  toolName: string,
  input: Record<string, unknown>,
): ToolActivityEvent {
  // Handle legacy rex_panes multiplexing cleanly before canonicalizing
  if (toolName === "rex_panes") {
    const action = typeof input.action === "string" ? input.action.toLowerCase() : "";
    const mapped =
      action === "ports"
        ? "pane_ports"
        : action === "capture"
          ? "pane_read"
          : "pane_list";
    return classifyToolCall(id, mapped, input);
  }

  const canonical = canonicalToolName(toolName);
  const displayName = getToolDisplayName(canonical);

  switch (canonical) {
    case "image_view":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "image",
        activeLabel: "Viewing image",
        detail: shortBasename(input.path),
        status: "running",
      };
    case "web_fetch": {
      let host: string | undefined;
      if (typeof input.url === "string") {
        try {
          host = new URL(input.url).hostname;
        } catch {
          host = input.url.slice(0, 28);
        }
      }
      return {
        id,
        toolName: canonical,
        displayName,
        category: "web",
        activeLabel: "Fetching URL",
        detail: host,
        status: "running",
      };
    }
    case "web_search":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "web",
        activeLabel: "Searching web",
        detail:
          typeof input.query === "string"
            ? `"${input.query.trim().slice(0, 26)}"`
            : undefined,
        status: "running",
      };
    case "file_list":
    case "file_read":
    case "file_search":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "explore",
        activeLabel: "Exploring workspace",
        detail:
          shortBasename(input.file_path) ??
          (typeof input.pattern === "string" ? `"${input.pattern.slice(0, 24)}"` : undefined) ??
          shortBasename(input.dir),
        status: "running",
      };
    case "file_edit":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "edit",
        activeLabel: "Editing file",
        detail: shortBasename(input.file_path),
        status: "running",
      };
    case "file_write":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "edit",
        activeLabel: "Writing file",
        detail: shortBasename(input.file_path),
        status: "running",
      };
    case "shell_exec": {
      const cmd = typeof input.command === "string" ? input.command.trim() : "";
      const firstWord = cmd.split(/\s+/)[0] || "";
      const isEval = cmd.includes("plank");
      return {
        id,
        toolName: canonical,
        displayName,
        category: "check",
        activeLabel: isEval ? "Running visual eval" : "Checking workspace",
        detail: firstWord && firstWord.length <= 20 ? firstWord : undefined,
        status: "running",
      };
    }
    case "studio_eval": {
      const target =
        typeof input.url === "string"
          ? input.url
          : shortBasename(input.directory) ?? shortBasename(input.config_path);
      return {
        id,
        toolName: canonical,
        displayName,
        category: "eval",
        activeLabel: "Running visual eval",
        detail: target && target.length > 36 ? `${target.slice(0, 35)}…` : target,
        status: "running",
      };
    }
    case "studio_check": {
      const kind = typeof input.kind === "string" ? input.kind : undefined;
      return {
        id,
        toolName: canonical,
        displayName,
        category: "check",
        activeLabel: "Running studio checks",
        detail: kind,
        status: "running",
      };
    }
    case "studio_share": {
      const action = typeof input.action === "string" ? input.action : "publish";
      const target =
        shortBasename(input.target) ??
        (typeof input.title === "string" ? input.title.slice(0, 24) : undefined);
      return {
        id,
        toolName: canonical,
        displayName,
        category: "share",
        activeLabel: action === "publish" ? "Sharing artifact" : "Updating shared artifacts",
        detail: target,
        status: "running",
      };
    }
    case "run_clean":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "runs",
        activeLabel: "Cleaning worktree",
        detail: typeof input.run_id === "string" ? input.run_id : undefined,
        status: "running",
      };
    case "run_start": {
      const prov = typeof input.provider === "string" ? input.provider : "";
      const role = typeof input.role === "string" ? `[${input.role}]` : "";
      const modeTag =
        input.isolated === true
          ? "worktree"
          : input.cross_family === true
            ? "cross-family"
            : "";
      const name = typeof input.name === "string" ? input.name : "";
      const detail = [prov, role, modeTag, name].filter(Boolean).join(" ") || undefined;
      return {
        id,
        toolName: canonical,
        displayName,
        category: "spawn",
        activeLabel: input.isolated === true ? "Starting isolated run" : "Starting run",
        detail,
        status: "running",
      };
    }
    case "run_wait":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "wait",
        activeLabel: "Waiting on runs",
        status: "running",
      };
    case "run_list":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "runs",
        activeLabel: "Checking runs",
        status: "running",
      };
    case "run_read":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "runs",
        activeLabel: "Reading run",
        detail:
          typeof input.run_id === "string"
            ? input.run_id
            : typeof input.worker_id === "string"
              ? input.worker_id
              : undefined,
        status: "running",
      };
    case "run_stop":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "runs",
        activeLabel: "Stopping run",
        detail:
          typeof input.run_id === "string"
            ? input.run_id
            : typeof input.worker_id === "string"
              ? input.worker_id
              : undefined,
        status: "running",
      };
    case "run_providers":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "providers",
        activeLabel: "Checking providers",
        status: "running",
      };
    case "pane_list":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "pane",
        activeLabel: "Checking panes",
        status: "running",
      };
    case "pane_read":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "pane",
        activeLabel: "Reading pane",
        detail: typeof input.block_id === "string" ? input.block_id.slice(0, 12) : undefined,
        status: "running",
      };
    case "pane_ports":
      return {
        id,
        toolName: canonical,
        displayName,
        category: "pane",
        activeLabel: "Scanning ports",
        status: "running",
      };
    case "pane_open": {
      const action = typeof input.action === "string" ? input.action.toLowerCase() : "";
      const activeLabel =
        action === "rename"
          ? "Renaming session"
          : action === "float"
            ? "Opening overlay"
            : action === "window"
              ? "Opening tab"
              : "Opening pane";
      return {
        id,
        toolName: canonical,
        displayName,
        category: "pane",
        activeLabel,
        detail: typeof input.label === "string" ? input.label.slice(0, 24) : undefined,
        status: "running",
      };
    }
    case "bench_open": {
      const surface = typeof input.surface === "string" ? input.surface : "bench";
      const title = typeof input.title === "string" ? input.title.slice(0, 24) : surface;
      return {
        id,
        toolName: canonical,
        displayName,
        category: "pane",
        activeLabel: "Opening bench",
        detail: title,
        status: "running",
      };
    }
    default:
      return {
        id,
        toolName: canonical,
        displayName,
        category: "other",
        activeLabel: displayName,
        status: "running",
      };
  }
}

export function refineActivityFromResult(
  activity: ToolActivityEvent,
  output: string,
  isError?: boolean,
): void {
  if (isError) return;
  if (canonicalToolName(activity.toolName) !== "run_start") {
    return;
  }
  try {
    const parsed = JSON.parse(output) as {
      provider?: unknown;
      role?: unknown;
      backend?: unknown;
      fallbackNote?: unknown;
      name?: unknown;
    };
    const prov = typeof parsed.provider === "string" ? parsed.provider : "";
    const role = typeof parsed.role === "string" && parsed.role ? `[${parsed.role}]` : "";
    const modeTag =
      parsed.backend === "wings"
        ? "worktree"
        : typeof parsed.fallbackNote === "string" && parsed.fallbackNote
          ? "direct (fallback)"
          : "";
    const name = typeof parsed.name === "string" ? parsed.name : "";
    activity.detail = [prov, role, modeTag, name].filter(Boolean).join(" ") || activity.detail;
  } catch {
    // keep initial detail if output isn't JSON
  }
}

/**
 * Formats currently running tools into compact, human-readable single-line
 * status labels (collapsing multiple calls in the same category into one line).
 */
export function formatLiveToolStatus(events: readonly ToolActivityEvent[]): string[] {
  const running = events.filter((e) => e.status === "running");
  if (running.length === 0) return [];

  const grouped = new Map<ActivityCategory, ToolActivityEvent[]>();
  for (const ev of running) {
    const list = grouped.get(ev.category) ?? [];
    list.push(ev);
    grouped.set(ev.category, list);
  }

  const lines: string[] = [];
  for (const [, list] of grouped) {
    const latest = list[list.length - 1];
    if (list.length === 1) {
      lines.push(
        latest.detail ? `${latest.activeLabel} · ${latest.detail}` : latest.activeLabel,
      );
    } else {
      lines.push(`${latest.activeLabel} · ${list.length} active`);
    }
  }
  return lines;
}

/**
 * Summarizes a completed batch of background tool calls into a single quiet
 * human-readable line (hiding internal retries that self-recovered).
 */
export function summarizeToolBatch(
  events: readonly ToolActivityEvent[],
): { text: string; isError: boolean } | null {
  if (events.length === 0) return null;

  const parts: string[] = [];

  const imagesOk = events.filter((e) => e.category === "image" && e.status === "ok");
  const imagesErr = events.filter((e) => e.category === "image" && e.status === "error");
  if (imagesOk.length > 0) {
    const last = imagesOk[imagesOk.length - 1];
    parts.push(
      imagesOk.length === 1 && last.detail
        ? `Viewed ${last.detail}`
        : `Viewed ${imagesOk.length} image${imagesOk.length === 1 ? "" : "s"}`,
    );
  } else if (imagesErr.length > 0) {
    parts.push("Could not open image");
  }

  const exploreOk = events.filter((e) => e.category === "explore" && e.status === "ok");
  if (exploreOk.length > 0) {
    parts.push(
      exploreOk.length === 1 && exploreOk[0].detail
        ? `Explored ${exploreOk[0].detail}`
        : `Explored workspace (${exploreOk.length} files)`,
    );
  }

  const editOk = events.filter((e) => e.category === "edit" && e.status === "ok");
  if (editOk.length > 0) {
    if (editOk.length === 1 && editOk[0].detail) {
      const verb = editOk[0].toolName === "file_write" ? "Wrote" : "Edited";
      parts.push(`${verb} ${editOk[0].detail}`);
    } else {
      const uniqueFiles = new Set(editOk.map((e) => e.detail).filter(Boolean));
      const count = uniqueFiles.size || editOk.length;
      parts.push(`Edited ${count} file${count === 1 ? "" : "s"}`);
    }
  }

  const webOk = events.filter((e) => e.category === "web" && e.status === "ok");
  if (webOk.length > 0) {
    const last = webOk[webOk.length - 1];
    if (webOk.length === 1) {
      parts.push(
        last.toolName === "web_search"
          ? "Searched web"
          : last.detail
            ? `Fetched ${last.detail}`
            : "Fetched URL",
      );
    } else {
      parts.push(`Fetched web (${webOk.length})`);
    }
  }

  const evalOk = events.filter((e) => e.category === "eval" && e.status === "ok");
  if (evalOk.length > 0) {
    const last = evalOk[evalOk.length - 1];
    parts.push(
      evalOk.length === 1 && last.detail
        ? `Evaluated ${last.detail}`
        : `Ran visual eval${evalOk.length > 1 ? ` (${evalOk.length})` : ""}`,
    );
  }

  const shareOk = events.filter((e) => e.category === "share" && e.status === "ok");
  if (shareOk.length > 0) {
    const last = shareOk[shareOk.length - 1];
    parts.push(
      shareOk.length === 1 && last.detail
        ? `Shared ${last.detail}`
        : "Updated shared artifacts",
    );
  }

  const checkOk = events.filter((e) => e.category === "check" && e.status === "ok");
  // If we already viewed an image and only ran shell commands to locate it, keep workspace checks quiet
  if (checkOk.length > 0 && !(imagesOk.length > 0 && exploreOk.length === 0)) {
    const isEval = checkOk.some((e) => e.activeLabel.includes("visual eval"));
    const isStudioCheck = checkOk.some((e) => e.toolName === "studio_check");
    if (isEval) {
      parts.push("Ran visual eval");
    } else if (isStudioCheck) {
      parts.push("Ran studio checks");
    } else {
      parts.push(
        checkOk.length === 1
          ? "Checked workspace"
          : `Checked workspace (${checkOk.length})`,
      );
    }
  }

  const spawnsOk = events.filter((e) => e.category === "spawn" && e.status === "ok");
  if (spawnsOk.length > 0) {
    const labels = spawnsOk
      .map((e) => e.detail)
      .filter((d): d is string => Boolean(d));
    parts.push(
      labels.length > 0
        ? `Started ${labels.join(", ")}`
        : `Started ${spawnsOk.length} run${spawnsOk.length === 1 ? "" : "s"}`,
    );
  }

  const waitsOk = events.filter((e) => e.category === "wait" && e.status === "ok");
  if (waitsOk.length > 0) {
    parts.push("Collected run results");
  }

  const runsOk = events.filter((e) => e.category === "runs" && e.status === "ok");
  if (runsOk.length > 0 && spawnsOk.length === 0 && waitsOk.length === 0) {
    parts.push("Checked runs");
  }

  const providersOk = events.filter((e) => e.category === "providers" && e.status === "ok");
  if (providersOk.length > 0) {
    parts.push("Checked providers");
  }

  const paneOk = events.filter((e) => e.category === "pane" && e.status === "ok");
  if (paneOk.length > 0) {
    const last = paneOk[paneOk.length - 1];
    const past = last.activeLabel
      .replace(/^Checking /, "Checked ")
      .replace(/^Reading /, "Read ")
      .replace(/^Scanning /, "Scanned ")
      .replace(/^Opening /, "Opened ")
      .replace(/^Renaming /, "Renamed ");
    parts.push(
      paneOk.length === 1 ? past : `Updated panes (${paneOk.length})`,
    );
  }

  const otherOk = events.filter((e) => e.category === "other" && e.status === "ok");
  if (otherOk.length > 0) {
    parts.push(otherOk.map((e) => e.activeLabel).join(", "));
  }

  const allFailed = events.every((e) => e.status === "error");
  if (parts.length === 0) {
    const last = events[events.length - 1];
    return {
      text: `${last.activeLabel} failed`,
      isError: true,
    };
  }

  return {
    text: parts.join(" · "),
    isError: allFailed,
  };
}
