import { spawn } from "node:child_process";
import { resolveExecutable } from "./providers/index.ts";
import type { GitHubAuthInfo } from "./types.ts";

function runQuickCapture(
  command: string,
  args: string[],
  timeoutMs = 4000,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr });
    };

    let child;
    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
      });
    } catch {
      finish(1);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(1);
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (c: Buffer) => {
      if (stdout.length < 16_384) stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      if (stderr.length < 16_384) stderr += c.toString("utf8");
    });
    child.on("error", () => finish(1));
    child.on("close", (code) => finish(code));
  });
}

export function parseGhAuthStatus(
  exitCode: number | null,
  stdout: string,
  stderr: string,
): { authenticated: boolean; username?: string; host?: string } {
  const combined = `${stdout}\n${stderr}`;
  if (exitCode === 0) {
    const m = combined.match(/Logged in to (\S+) account (\S+)/i);
    if (m) {
      return { authenticated: true, host: m[1], username: m[2] };
    }
    const m2 = combined.match(/account (\S+)/i);
    return { authenticated: true, username: m2?.[1] };
  }
  return { authenticated: false };
}

export async function detectGitHubAuth(): Promise<GitHubAuthInfo> {
  const ghPath = resolveExecutable("gh");
  const gitPath = resolveExecutable("git");

  let gitUser: string | undefined;
  if (gitPath) {
    const res = await runQuickCapture(gitPath, ["config", "user.name"], 2000);
    if (res.exitCode === 0 && res.stdout.trim()) {
      gitUser = res.stdout.trim();
    }
  }

  if (!ghPath) {
    return {
      ghInstalled: false,
      ghPath: null,
      status: "missing",
      gitUser,
    };
  }

  const res = await runQuickCapture(ghPath, ["auth", "status"], 4000);
  const parsed = parseGhAuthStatus(res.exitCode, res.stdout, res.stderr);
  return {
    ghInstalled: true,
    ghPath,
    status: parsed.authenticated ? "authenticated" : "unauthenticated",
    username: parsed.username,
    host: parsed.host ?? "github.com",
    gitUser,
  };
}
