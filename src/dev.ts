import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/**
 * Reads the current git branch (or short detached SHA) directly from `.git/HEAD`
 * by walking upward from `cwd`. Sub-millisecond, zero subprocess spawning.
 */
export function readGitBranchFast(cwd: string): string | null {
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 16; depth++) {
    const dotGit = path.join(dir, ".git");
    try {
      const stat = fs.statSync(dotGit);
      let gitDir = dotGit;
      if (stat.isFile()) {
        const ptr = fs.readFileSync(dotGit, "utf8").trim();
        const m = ptr.match(/^gitdir:\s*(.+)$/i);
        if (!m) return null;
        gitDir = path.resolve(dir, m[1].trim());
      } else if (!stat.isDirectory()) {
        return null;
      }

      const headPath = path.join(gitDir, "HEAD");
      const head = fs.readFileSync(headPath, "utf8").trim();
      const refMatch = head.match(/^ref:\s*refs\/heads\/(.+)$/);
      if (refMatch) return refMatch[1].trim();
      if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7);
      return null;
    } catch {
      // walk up
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function formatWorkspaceLabel(cwd: string): string {
  const dirName = path.basename(path.resolve(cwd)) || cwd;
  const branch = readGitBranchFast(cwd);
  return branch ? `${dirName} @ ${branch}` : dirName;
}

export interface DetectedDevServer {
  command: string;
  source: string;
  preferredPort: number;
  framework?: "vite" | "next" | "astro" | "node" | "other";
}

function inferPortAndFramework(
  text: string,
): { port: number; framework: DetectedDevServer["framework"] } {
  const explicit =
    text.match(/(?:--port|-p)\s*=?\s*(\d{2,5})\b/) ??
    text.match(/\bPORT=(\d{2,5})\b/);
  const lower = text.toLowerCase();

  let framework: DetectedDevServer["framework"] = "other";
  let defaultPort = 3000;
  if (lower.includes("vite") || lower.includes("svelte")) {
    framework = "vite";
    defaultPort = 5173;
  } else if (lower.includes("astro")) {
    framework = "astro";
    defaultPort = 4321;
  } else if (lower.includes("next")) {
    framework = "next";
    defaultPort = 3000;
  } else if (lower.includes("storybook")) {
    framework = "other";
    defaultPort = 6006;
  } else if (lower.includes("hugo")) {
    framework = "other";
    defaultPort = 1313;
  } else if (lower.includes("node ")) {
    framework = "node";
    defaultPort = 3000;
  }

  const parsedPort = explicit ? Number(explicit[1]) : NaN;
  const port =
    Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
      ? parsedPort
      : defaultPort;
  return { port, framework };
}

function detectPackageManagerRun(cwd: string, scriptName: string): string {
  if (fs.existsSync(path.join(cwd, "pnpm-lock.yaml"))) {
    return `pnpm ${scriptName}`;
  }
  if (
    fs.existsSync(path.join(cwd, "bun.lock")) ||
    fs.existsSync(path.join(cwd, "bun.lockb"))
  ) {
    return `bun run ${scriptName}`;
  }
  if (fs.existsSync(path.join(cwd, "yarn.lock"))) {
    return `yarn ${scriptName}`;
  }
  return `npm run ${scriptName}`;
}

export function detectDevCommand(
  cwd: string,
  explicitCommand?: string,
): DetectedDevServer | null {
  const trimmed = explicitCommand?.trim();
  if (trimmed) {
    const { port, framework } = inferPortAndFramework(trimmed);
    return {
      command: trimmed,
      source: "custom",
      preferredPort: port,
      framework,
    };
  }

  const pkgPath = path.join(cwd, "package.json");
  try {
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      const scriptName = scripts.dev
        ? "dev"
        : scripts.start
          ? "start"
          : scripts.preview
            ? "preview"
            : null;
      if (scriptName) {
        const scriptBody = scripts[scriptName];
        const { port, framework } = inferPortAndFramework(scriptBody);
        return {
          command: detectPackageManagerRun(cwd, scriptName),
          source: `package.json (${scriptName})`,
          preferredPort: port,
          framework,
        };
      }
    }
  } catch {
    // fall through
  }

  for (const candidate of ["serve.mjs", "server.mjs", "serve.js", "server.js"]) {
    if (fs.existsSync(path.join(cwd, candidate))) {
      return {
        command: `node ${candidate}`,
        source: candidate,
        preferredPort: 3000,
        framework: "node",
      };
    }
  }

  return null;
}

function probeHostPort(port: number, host: string): Promise<"free" | "busy" | "unsupported"> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT") {
        resolve("unsupported");
      } else {
        resolve("busy");
      }
    });
    server.once("listening", () => {
      server.close(() => resolve("free"));
    });
    server.listen(port, host);
  });
}

export async function isLocalPortFree(port: number): Promise<boolean> {
  const v4 = await probeHostPort(port, "127.0.0.1");
  if (v4 === "busy") return false;
  const v6 = await probeHostPort(port, "::1");
  if (v6 === "busy") return false;
  return v4 === "free" || v6 === "free";
}

export async function pickFreePort(
  preferredPort: number,
  occupiedPorts: Iterable<number>,
  probeFree: (port: number) => Promise<boolean> = isLocalPortFree,
): Promise<{ port: number; shifted: boolean; conflict?: number; exhausted?: boolean }> {
  const busy = new Set<number>(occupiedPorts);
  for (let offset = 0; offset < 50; offset++) {
    const candidate = preferredPort + offset;
    if (candidate > 65535) break;
    if (busy.has(candidate)) continue;
    if (await probeFree(candidate)) {
      return {
        port: candidate,
        shifted: candidate !== preferredPort,
        conflict: candidate !== preferredPort ? preferredPort : undefined,
      };
    }
  }
  return { port: preferredPort, shifted: false, conflict: preferredPort, exhausted: true };
}

export function injectPortIntoDevCommand(
  command: string,
  port: number,
  framework?: DetectedDevServer["framework"],
): string {
  if (/(?:--port|-p)\s*=?\s*\d{2,5}\b/.test(command)) {
    return command.replace(/((?:--port|-p)\s*=?\s*)\d{2,5}\b/, `$1${port}`);
  }
  if (/\bPORT=\d{2,5}\b/.test(command)) {
    return command.replace(/\bPORT=\d{2,5}\b/, `PORT=${port}`);
  }
  if (framework === "vite" || framework === "astro") {
    if (command.startsWith("npm run ")) {
      return `PORT=${port} ${command} -- --port ${port}`;
    }
    if (
      command.startsWith("pnpm ") ||
      command.startsWith("bun run ") ||
      command.startsWith("yarn ")
    ) {
      return `PORT=${port} ${command} --port ${port}`;
    }
  }
  return `PORT=${port} ${command}`;
}
