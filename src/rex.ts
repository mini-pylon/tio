import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { resolveExecutable } from "./providers/index.ts";

export type Osc7501State =
  | "idle"
  | "working"
  | "done"
  | "blocked"
  | "error"
  | "clear";

export type Osc7501BlockedKind = "permission" | "question" | "auth";

export interface Osc7501Report {
  state: Osc7501State;
  id?: string;
  app?: string;
  title?: string;
  msg?: string;
  kind?: Osc7501BlockedKind;
  progress?: number;
}

const OSC = "\x1b]";
const ST = "\x1b\\";

function sanitizeSingleLine(text: string, maxBytes = 180): string {
  // OSC 7501 forbids U+0000-U+001F, U+007F, U+0080-U+009F
  const cleaned = text
    .replace(/[\x00-\x1f\x7f\x80-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const buf = Buffer.from(cleaned, "utf8");
  if (buf.length <= maxBytes) return cleaned;
  // Trim cleanly on character boundary
  let out = cleaned;
  while (Buffer.byteLength(out, "utf8") > maxBytes - 3 && out.length > 1) {
    out = out.slice(0, -1);
  }
  return `${out.trimEnd()}…`;
}

function encodeBase64Field(text: string, maxBytes = 180): string {
  const clean = sanitizeSingleLine(text, maxBytes);
  if (!clean) return "";
  return Buffer.from(clean, "utf8").toString("base64");
}

function sanitizeId(id: string): string {
  return id
    .split("/")
    .map((seg) => seg.replace(/[^A-Za-z0-9_.+-]/g, "-").slice(0, 32))
    .filter(Boolean)
    .slice(0, 8)
    .join("/");
}

/**
 * Builds an OSC 7501 Program Status Protocol escape sequence.
 * Spec: https://www.superlogical.com/rex/docs/build/program-status
 */
export function buildOsc7501(report: Osc7501Report): string {
  const pairs: string[] = [`state=${report.state}`];

  if (report.state === "blocked" && report.kind) {
    pairs.push(`kind=${report.kind}`);
  }
  if (report.app) {
    const cleanApp = report.app.replace(/[^A-Za-z0-9_.+-]/g, "").slice(0, 32);
    if (cleanApp) pairs.push(`app=${cleanApp}`);
  }
  if (report.id) {
    const cleanId = sanitizeId(report.id);
    if (cleanId) pairs.push(`id=${cleanId}`);
  }
  if (report.title) {
    const b64 = encodeBase64Field(report.title, 180);
    if (b64) pairs.push(`title=${b64}`);
  }
  if (
    typeof report.progress === "number" &&
    Number.isFinite(report.progress) &&
    (report.state === "working" || report.state === "blocked")
  ) {
    const pct = Math.max(0, Math.min(100, Math.round(report.progress)));
    pairs.push(`progress=${pct}`);
  }
  if (report.msg) {
    const b64 = encodeBase64Field(report.msg, 180);
    if (b64) pairs.push(`msg=${b64}`);
  }

  return `${OSC}7501;${pairs.join(":")}${ST}`;
}

function computeOsc7577Mac(body: string, token: string): string {
  return createHash("sha256").update(`${body}:${token}`, "utf8").digest("hex");
}

/**
 * Builds an OSC 7577 Program Resume Protocol report sequence.
 * Returns null if no OSC7577_TOKEN is present in the environment.
 * Spec: https://www.superlogical.com/rex/docs/build/program-resume
 */
export function buildOsc7577Resume(options: {
  argv: string[];
  cwd?: string;
  pid?: number;
  timeSec?: number;
  token?: string;
}): string | null {
  const token = options.token ?? process.env.OSC7577_TOKEN;
  if (!token || options.argv.length === 0) return null;

  const pid = options.pid ?? process.pid;
  const timeSec = options.timeSec ?? Math.floor(Date.now() / 1000);
  const encodedArgs = options.argv
    .map((a) => Buffer.from(a, "utf8").toString("base64"))
    .join(",");

  const pairs = [`pid=${pid}`, `time=${timeSec}`, `argv=${encodedArgs}`];
  if (options.cwd && options.cwd.startsWith("/")) {
    pairs.push(`cwd=${Buffer.from(options.cwd, "utf8").toString("base64")}`);
  }

  const body = pairs.join(":");
  const mac = computeOsc7577Mac(body, token);
  return `${OSC}7577;${body}:mac=${mac}${ST}`;
}

/**
 * Builds an OSC 7577 clear sequence emitted on clean program exit.
 */
export function buildOsc7577Clear(options?: {
  pid?: number;
  timeSec?: number;
  token?: string;
}): string | null {
  const token = options?.token ?? process.env.OSC7577_TOKEN;
  if (!token) return null;

  const pid = options?.pid ?? process.pid;
  const timeSec = options?.timeSec ?? Math.floor(Date.now() / 1000);
  const body = `pid=${pid}:time=${timeSec}:clear=1`;
  const mac = computeOsc7577Mac(body, token);
  return `${OSC}7577;${body}:mac=${mac}${ST}`;
}

// ---- Rex CLI Bridge --------------------------------------------------------

export interface RexEnvironment {
  cliPath: string | null;
  blockId: string | null;
  available: boolean;
}

export function detectRex(): RexEnvironment {
  const cliPath = resolveExecutable("rex");
  const blockId = process.env.REX_BLOCK?.trim() || null;
  return {
    cliPath,
    blockId,
    available: Boolean(cliPath),
  };
}

function runRex(args: string[], timeoutMs = 5000): {
  ok: boolean;
  stdout: string;
  stderr: string;
} {
  const cli = resolveExecutable("rex");
  if (!cli) {
    return { ok: false, stdout: "", stderr: "rex CLI not found on PATH." };
  }
  const res = spawnSync(cli, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function runRexJson<T = unknown>(args: string[], timeoutMs = 5000): {
  ok: true;
  data: T;
} | {
  ok: false;
  error: string;
} {
  const res = runRex(args, timeoutMs);
  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || "rex command failed",
    };
  }
  try {
    return { ok: true, data: JSON.parse(res.stdout) as T };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse rex JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function runRexAsync(
  args: string[],
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const cli = resolveExecutable("rex");
  if (!cli) {
    return Promise.resolve({
      ok: false,
      stdout: "",
      stderr: "rex CLI not found on PATH.",
    });
  }
  return new Promise((resolve) => {
    execFile(
      cli,
      args,
      {
        encoding: "utf8",
        timeout: options?.timeoutMs ?? 5000,
        signal: options?.signal,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: stdout ?? "",
          stderr: stderr ?? (err ? err.message : ""),
        });
      },
    );
  });
}

async function runRexJsonAsync<T = unknown>(
  args: string[],
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const res = await runRexAsync(args, options);
  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || "rex command failed",
    };
  }
  try {
    return { ok: true, data: JSON.parse(res.stdout) as T };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to parse rex JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function listRexSessionBlocksAsync(
  signal?: AbortSignal,
): Promise<
  { ok: true; sessionLabel?: string; blocks: RexBlockSummary[] } | { ok: false; error: string }
> {
  const selfBlock = process.env.REX_BLOCK?.trim() || null;
  const sessionArgs = selfBlock
    ? ["session", "inspect", selfBlock, "--json"]
    : ["session", "inspect", "--json"];
  const blockArgs = selfBlock
    ? ["block", "ls", "-s", selfBlock, "--json"]
    : ["block", "ls", "--json"];

  const [sessionRes, blocksRes] = await Promise.all([
    runRexJsonAsync<{ label?: string }>(sessionArgs, { signal }),
    runRexJsonAsync<
      Array<{
        id?: string;
        block_id?: string;
        window_id?: string;
        label?: string;
        flavor?: string;
      }> | { blocks?: Array<Record<string, unknown>> }
    >(blockArgs, { signal }),
  ]);

  if (!blocksRes.ok) return blocksRes;

  const rawList = Array.isArray(blocksRes.data)
    ? blocksRes.data
    : Array.isArray(blocksRes.data?.blocks)
      ? blocksRes.data.blocks
      : [];

  const blocks: RexBlockSummary[] = [];
  for (const item of rawList) {
    const rec = item as Record<string, unknown>;
    const id = String(rec.block_id ?? rec.id ?? "");
    if (!id) continue;
    blocks.push({
      blockId: id,
      windowId: typeof rec.window_id === "string" ? rec.window_id : undefined,
      label: typeof rec.label === "string" ? rec.label : undefined,
      flavor: typeof rec.flavor === "string" ? rec.flavor : undefined,
      isSelf: Boolean(selfBlock && id === selfBlock),
    });
  }

  return {
    ok: true,
    sessionLabel: sessionRes.ok ? sessionRes.data?.label : undefined,
    blocks,
  };
}

export async function captureRexPaneAsync(options?: {
  blockId?: string;
  tailLines?: number;
  signal?: AbortSignal;
}): Promise<{ ok: true; blockId: string; output: string } | { ok: false; error: string }> {
  let targetId = options?.blockId?.trim();
  if (!targetId) {
    const listed = await listRexSessionBlocksAsync(options?.signal);
    if (!listed.ok) return listed;
    const sibling = listed.blocks.find((b) => !b.isSelf);
    if (!sibling) {
      return {
        ok: false,
        error: "No sibling pane found in the current Rex session.",
      };
    }
    targetId = sibling.blockId;
  }

  const res = await runRexAsync(["capture", "-b", targetId, "--trim"], {
    signal: options?.signal,
  });
  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr.trim() || `Failed to capture Rex block ${targetId}`,
    };
  }

  const lines = res.stdout.split(/\r?\n/);
  const maxLines = Math.max(10, Math.min(300, options?.tailLines ?? 80));
  const clipped =
    lines.length > maxLines ? lines.slice(-maxLines).join("\n") : res.stdout;

  return {
    ok: true,
    blockId: targetId,
    output: clipped.trimEnd(),
  };
}

export async function listRexSessionPortsAsync(
  signal?: AbortSignal,
): Promise<{ ok: true; ports: RexDiscoveredPort[] } | { ok: false; error: string }> {
  const listed = await listRexSessionBlocksAsync(signal);
  if (!listed.ok) return listed;

  const terminalBlocks = listed.blocks.filter(
    (blk) => !blk.flavor || blk.flavor.includes("terminal"),
  );
  const discovered: RexDiscoveredPort[] = [];
  const CONCURRENCY = 4;

  for (let i = 0; i < terminalBlocks.length; i += CONCURRENCY) {
    if (signal?.aborted) break;
    const batch = terminalBlocks.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (blk) => {
        const res = await runRexJsonAsync<{
          ports?: Array<{ port: number; address: string; pid?: number }>;
          processes?: Array<{ pid: number; name?: string; argv0?: string; script?: string }>;
        }>(
          ["block", "call", "-b", blk.blockId, "com.superlogical.terminal.ports", "{}"],
          { signal },
        );
        return { blk, res };
      }),
    );

    for (const { blk, res } of results) {
      if (!res.ok || !Array.isArray(res.data?.ports)) continue;
      const procByPid = new Map<number, string>();
      for (const p of res.data.processes ?? []) {
        const label = p.script || p.argv0 || p.name;
        if (label) procByPid.set(p.pid, label);
      }

      for (const pt of res.data.ports) {
        const host =
          pt.address === "0.0.0.0" || pt.address === "::" || pt.address === "[::]"
            ? "127.0.0.1"
            : pt.address;
        discovered.push({
          blockId: blk.blockId,
          blockLabel: blk.label,
          port: pt.port,
          address: pt.address,
          url: `http://${host}:${pt.port}`,
          processName: pt.pid !== undefined ? procByPid.get(pt.pid) : undefined,
        });
      }
    }
  }

  return { ok: true, ports: discovered };
}

export interface RexBlockSummary {
  blockId: string;
  windowId?: string;
  label?: string;
  flavor?: string;
  isSelf: boolean;
}

export function listRexSessionBlocks(): {
  ok: true;
  sessionLabel?: string;
  blocks: RexBlockSummary[];
} | {
  ok: false;
  error: string;
} {
  const selfBlock = process.env.REX_BLOCK?.trim() || null;
  const sessionArgs = selfBlock
    ? ["session", "inspect", selfBlock, "--json"]
    : ["session", "inspect", "--json"];
  const sessionRes = runRexJson<{ label?: string }>(sessionArgs);
  const blockArgs = selfBlock
    ? ["block", "ls", "-s", selfBlock, "--json"]
    : ["block", "ls", "--json"];
  const blocksRes = runRexJson<
    Array<{
      id?: string;
      block_id?: string;
      window_id?: string;
      label?: string;
      flavor?: string;
    }> | { blocks?: Array<Record<string, unknown>> }
  >(blockArgs);

  if (!blocksRes.ok) return blocksRes;

  const rawList = Array.isArray(blocksRes.data)
    ? blocksRes.data
    : Array.isArray(blocksRes.data?.blocks)
      ? blocksRes.data.blocks
      : [];

  const blocks: RexBlockSummary[] = [];
  for (const item of rawList) {
    const rec = item as Record<string, unknown>;
    const id = String(rec.block_id ?? rec.id ?? "");
    if (!id) continue;
    blocks.push({
      blockId: id,
      windowId: typeof rec.window_id === "string" ? rec.window_id : undefined,
      label: typeof rec.label === "string" ? rec.label : undefined,
      flavor: typeof rec.flavor === "string" ? rec.flavor : undefined,
      isSelf: Boolean(selfBlock && id === selfBlock),
    });
  }

  return {
    ok: true,
    sessionLabel: sessionRes.ok ? sessionRes.data?.label : undefined,
    blocks,
  };
}

export function captureRexPane(options?: {
  blockId?: string;
  tailLines?: number;
}): { ok: true; blockId: string; output: string } | { ok: false; error: string } {
  let targetId = options?.blockId?.trim();
  if (!targetId) {
    const listed = listRexSessionBlocks();
    if (!listed.ok) return listed;
    const sibling = listed.blocks.find((b) => !b.isSelf);
    if (!sibling) {
      return {
        ok: false,
        error: "No sibling pane found in the current Rex session.",
      };
    }
    targetId = sibling.blockId;
  }

  const res = runRex(["capture", "-b", targetId, "--trim"]);
  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr.trim() || `Failed to capture Rex block ${targetId}`,
    };
  }

  const lines = res.stdout.split(/\r?\n/);
  const maxLines = Math.max(10, Math.min(300, options?.tailLines ?? 80));
  const clipped =
    lines.length > maxLines ? lines.slice(-maxLines).join("\n") : res.stdout;

  return {
    ok: true,
    blockId: targetId,
    output: clipped.trimEnd(),
  };
}

export interface RexDiscoveredPort {
  blockId: string;
  blockLabel?: string;
  port: number;
  address: string;
  url: string;
  processName?: string;
}

export function listRexSessionPorts(): {
  ok: true;
  ports: RexDiscoveredPort[];
} | {
  ok: false;
  error: string;
} {
  const listed = listRexSessionBlocks();
  if (!listed.ok) return listed;

  const discovered: RexDiscoveredPort[] = [];
  for (const blk of listed.blocks) {
    if (blk.flavor && !blk.flavor.includes("terminal")) continue;
    const res = runRexJson<{
      ports?: Array<{ port: number; address: string; pid?: number }>;
      processes?: Array<{ pid: number; name?: string; argv0?: string; script?: string }>;
    }>(["block", "call", "-b", blk.blockId, "com.superlogical.terminal.ports", "{}"]);

    if (!res.ok || !Array.isArray(res.data?.ports)) continue;
    const procByPid = new Map<number, string>();
    for (const p of res.data.processes ?? []) {
      const label = p.script || p.argv0 || p.name;
      if (label) procByPid.set(p.pid, label);
    }

    for (const pt of res.data.ports) {
      const host =
        pt.address === "0.0.0.0" || pt.address === "::" || pt.address === "[::]"
          ? "127.0.0.1"
          : pt.address;
      discovered.push({
        blockId: blk.blockId,
        blockLabel: blk.label,
        port: pt.port,
        address: pt.address,
        url: `http://${host}:${pt.port}`,
        processName: pt.pid !== undefined ? procByPid.get(pt.pid) : undefined,
      });
    }
  }

  return { ok: true, ports: discovered };
}

export function renameRexSession(label: string): { ok: boolean; error?: string } {
  const clean = label
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (!clean) return { ok: false, error: "Empty session label." };

  const selfBlock = process.env.REX_BLOCK?.trim();
  const args = selfBlock
    ? ["session", "rename", "-s", selfBlock, clean]
    : ["session", "rename", clean];
  const res = runRex(args);
  return res.ok ? { ok: true } : { ok: false, error: res.stderr.trim() || "rename failed" };
}

export function openRexSplit(options: {
  direction: "right" | "below";
  command: string[];
  cwd?: string;
}): { ok: true; output: string } | { ok: false; error: string } {
  const selfBlock = process.env.REX_BLOCK?.trim();
  const args = ["split"];
  if (selfBlock) {
    args.push("-b", selfBlock);
  }
  args.push(`--split=${options.direction}`);
  if (options.cwd) {
    args.push("--cwd", options.cwd);
  }
  args.push("--json", "--", ...options.command);

  const res = runRex(args);
  if (!res.ok) {
    return { ok: false, error: res.stderr.trim() || res.stdout.trim() || "rex split failed" };
  }
  return { ok: true, output: res.stdout.trim() };
}

export function openRexWindow(options: {
  name: string;
  command: string[];
  cwd?: string;
}): { ok: true; output: string } | { ok: false; error: string } {
  const selfBlock = process.env.REX_BLOCK?.trim();
  const args = ["window", "new"];
  if (selfBlock) {
    args.push("-s", selfBlock);
  }
  args.push(options.name);
  if (options.cwd) {
    args.push("--cwd", options.cwd);
  }
  args.push("--json", "--", ...options.command);

  const res = runRex(args);
  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || "rex window new failed",
    };
  }
  return { ok: true, output: res.stdout.trim() };
}

export function openRexFloatingLayer(options: {
  label: string;
  command?: string[];
  cwd?: string;
  bounds?: [number, number, number, number];
  keepOpen?: boolean;
}): { ok: true; layerId?: string; blockId?: string } | { ok: false; error: string } {
  const selfBlock = process.env.REX_BLOCK?.trim();
  if (!selfBlock) {
    return {
      ok: false,
      error: "Not running inside a Rex terminal pane ($REX_BLOCK is unset).",
    };
  }

  const blockOptions: Record<string, unknown> = {};
  if (options.cwd) blockOptions.cwd = options.cwd;
  if (options.command && options.command.length > 0) {
    blockOptions.command = options.command;
  }
  if (options.keepOpen) {
    blockOptions.exit = { on_completion: false };
  }

  const payload = {
    bounds: options.bounds ?? [0.08, 0.08, 0.84, 0.82],
    focus: true,
    layout: {
      block: {
        flavor: "com.superlogical.terminal.shell",
        label: options.label,
        ...(Object.keys(blockOptions).length > 0 ? { options: blockOptions } : {}),
      },
    },
  };

  const res = runRexJson<{ layer_id?: string; block_ids?: string[] }>([
    "api",
    "call",
    "-s",
    selfBlock,
    "session.new_layer",
    JSON.stringify(payload),
  ]);

  if (!res.ok) return res;
  return {
    ok: true,
    layerId: res.data?.layer_id,
    blockId: res.data?.block_ids?.[0],
  };
}
