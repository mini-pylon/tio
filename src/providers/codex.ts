import fs from "node:fs";
import path from "node:path";
import type {
  ParsedWorkerChunk,
  ProviderAdapter,
  ProviderConfig,
  ProviderInvocation,
  WorkerSpawnRequest,
} from "../types.ts";
import { compactSummary, tryParseJson } from "../workers/parser.ts";

function isInsideGitRepo(dir: string): boolean {
  let current = path.resolve(dir);
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export const codexProvider: ProviderAdapter = {
  id: "codex",
  label: "OpenAI Codex",
  binary: "codex",
  models: ["gpt-6.3-astra", "gpt-5.4", "gpt-5.3-codex", "o4-mini"],
  stripEnvKeys: ["OPENAI_API_KEY"],
  authHint: "Run `codex login` to sign in with your ChatGPT Plus/Pro subscription.",
  installHint: "npm i -g @openai/codex",
  loginArgs: ["login"],
  authCheckArgs: ["login", "status"],

  parseAuthStatus(exitCode, stdout, stderr) {
    const combined = `${stdout}\n${stderr}`.replace(/\s+/g, " ").trim();
    if (exitCode === 0 && /logged\s*in/i.test(combined) && !/not\s+logged\s*in/i.test(combined)) {
      const m = combined.match(/logged\s*in\s+using\s+(.+)/i);
      return {
        status: "authenticated",
        detail: m ? m[1].trim() : combined,
      };
    }
    if (exitCode !== 0 || /not\s+logged\s*in|signed\s*out/i.test(combined)) {
      return { status: "unauthenticated", detail: "not signed in" };
    }
    return { status: "unknown" };
  },

  buildInvocation(
    req: WorkerSpawnRequest,
    config: ProviderConfig,
  ): ProviderInvocation {
    const command = config.command || "codex";
    const mode = req.permissionMode ?? "auto";
    // Global `-a/--ask-for-approval` must precede the `exec` subcommand in Codex CLI
    const args: string[] = [];
    if (mode === "auto" || mode === "read-only") {
      args.push("-a", "never");
    }
    args.push("exec", "--json", "--ephemeral");

    const model = req.model || config.defaultModel;
    if (model) {
      args.push("-m", model);
    }

    if (mode === "auto") {
      args.push("-s", "workspace-write");
    } else if (mode === "read-only") {
      args.push("-s", "read-only");
    }

    if (req.cwd && !isInsideGitRepo(req.cwd)) {
      args.push("--skip-git-repo-check");
    }

    if (config.extraArgs?.length) {
      args.push(...config.extraArgs);
    }

    // Pass prompt via stdin using `-` so multi-line or dash-prefixed prompts work cleanly
    args.push("-");

    return { command, args, stdin: req.prompt };
  },

  parseLine(line: string): ParsedWorkerChunk | null {
    const trimmed = line.trim();
    if (!trimmed) return null;

    const json = tryParseJson(trimmed);
    if (!json) {
      return { kind: "text", text: line };
    }

    const type = typeof json.type === "string" ? json.type : "";

    if (type === "thread.started") {
      const threadId =
        typeof json.thread_id === "string" ? json.thread_id : undefined;
      return {
        kind: "system",
        text: threadId ? `[thread.started] ${threadId}` : "[thread.started]",
        sessionId: threadId,
      };
    }

    if (type === "item.completed" || type === "item.started") {
      const item = json.item as Record<string, unknown> | undefined;
      if (!item) return null;
      const itemType = typeof item.type === "string" ? item.type : "";

      if (itemType === "agent_message" && typeof item.text === "string") {
        return {
          kind: "result",
          text: item.text,
          isFinalResult: type === "item.completed",
        };
      }

      if (itemType === "reasoning" && typeof item.text === "string") {
        return {
          kind: "system",
          text: `[reasoning] ${compactSummary(item.text, 120)}`,
        };
      }

      if (itemType === "command_execution") {
        const cmd = typeof item.command === "string" ? item.command : "";
        if (type === "item.started") {
          return { kind: "tool", text: `[shell] ${compactSummary(cmd, 100)}` };
        }
        const exit =
          typeof item.exit_code === "number" ? ` (exit ${item.exit_code})` : "";
        return {
          kind: "tool",
          text: `[shell done${exit}] ${compactSummary(cmd, 80)}`,
        };
      }

      if (itemType === "mcp_tool_call" || itemType === "tool_call") {
        const name =
          typeof item.tool === "string"
            ? item.tool
            : typeof item.name === "string"
              ? item.name
              : "tool";
        return { kind: "tool", text: `[tool] ${name}` };
      }

      if (typeof item.text === "string" && item.text.trim()) {
        return { kind: "text", text: item.text };
      }
      return null;
    }

    if (type === "turn.completed") {
      const usage = json.usage as Record<string, unknown> | undefined;
      if (usage) {
        return {
          kind: "system",
          text: `[turn.completed] in=${usage.input_tokens ?? "?"} out=${usage.output_tokens ?? "?"}`,
        };
      }
      return { kind: "system", text: "[turn.completed]" };
    }

    if (type === "error" || type === "turn.failed") {
      const msg =
        typeof json.message === "string"
          ? json.message
          : compactSummary(json.error ?? json, 200);
      return { kind: "error", text: msg, isError: true };
    }

    return null;
  },
};
