import type {
  ParsedWorkerChunk,
  ProviderAdapter,
  ProviderConfig,
  ProviderInvocation,
  WorkerSpawnRequest,
} from "../types.ts";
import { compactSummary, tryParseJson } from "../workers/parser.ts";

export const claudeProvider: ProviderAdapter = {
  id: "claude",
  label: "Claude Code",
  binary: "claude",
  models: ["sonnet", "opus", "haiku"],
  stripEnvKeys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  authHint: "Run `claude auth login` to sign in with your Claude Pro/Max subscription.",
  installHint: "brew install --cask claude-code",
  loginArgs: ["auth", "login"],
  authCheckArgs: ["auth", "status"],

  parseAuthStatus(exitCode, stdout, stderr) {
    const combined = `${stdout}\n${stderr}`.trim();
    const parsed = tryParseJson(stdout.trim());
    if (parsed) {
      if (parsed.loggedIn === true) {
        const sub =
          typeof parsed.subscriptionType === "string"
            ? parsed.subscriptionType
            : undefined;
        const method =
          typeof parsed.authMethod === "string" ? parsed.authMethod : undefined;
        const detail = [sub, method].filter(Boolean).join(" · ") || "signed in";
        return { status: "authenticated", detail };
      }
      if (parsed.loggedIn === false) {
        return { status: "unauthenticated", detail: "not signed in" };
      }
    }

    if (exitCode === 0 && /logged\s*in/i.test(combined) && !/not\s+logged\s*in/i.test(combined)) {
      return { status: "authenticated", detail: "signed in" };
    }
    if (exitCode !== 0 || /not\s+logged\s*in|unauthenticated|login/i.test(combined)) {
      return { status: "unauthenticated", detail: "not signed in" };
    }
    return { status: "unknown" };
  },

  buildInvocation(
    req: WorkerSpawnRequest,
    config: ProviderConfig,
  ): ProviderInvocation {
    const command = config.command || "claude";
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
    ];

    const model = req.model || config.defaultModel;
    if (model) {
      args.push("--model", model);
    }

    const mode = req.permissionMode ?? "auto";
    if (mode === "auto") {
      args.push("--permission-mode", "bypassPermissions");
    } else if (mode === "read-only") {
      args.push("--permission-mode", "plan");
    }

    if (config.extraArgs?.length) {
      args.push(...config.extraArgs);
    }

    args.push("--", req.prompt);

    return { command, args };
  },

  parseLine(line: string): ParsedWorkerChunk | null {
    const trimmed = line.trim();
    if (!trimmed) return null;

    const json = tryParseJson(trimmed);
    if (!json) {
      return { kind: "text", text: line };
    }

    const type = typeof json.type === "string" ? json.type : "";

    if (type === "system") {
      const subtype = typeof json.subtype === "string" ? json.subtype : "init";
      const model = typeof json.model === "string" ? json.model : undefined;
      const sessionId =
        typeof json.session_id === "string" ? json.session_id : undefined;
      return {
        kind: "system",
        text: model ? `[${subtype}] model=${model}` : `[${subtype}]`,
        model,
        sessionId,
      };
    }

    if (type === "assistant") {
      const msg = json.message as Record<string, unknown> | undefined;
      const content = Array.isArray(msg?.content) ? msg.content : [];
      const parts: string[] = [];
      let sawTool = false;

      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          parts.push(b.text);
        } else if (b.type === "tool_use") {
          sawTool = true;
          const name = typeof b.name === "string" ? b.name : "tool";
          const summary = compactSummary(b.input, 90);
          parts.push(`[tool] ${name}${summary ? ` ${summary}` : ""}`);
        }
      }

      if (parts.length === 0) return null;
      return {
        kind: sawTool && parts.every((p) => p.startsWith("[tool]")) ? "tool" : "text",
        text: parts.join("\n"),
      };
    }

    if (type === "stream_event") {
      const ev = json.event as Record<string, unknown> | undefined;
      const delta = ev?.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        return { kind: "text", text: delta.text };
      }
      return null;
    }

    if (type === "result") {
      const isError = Boolean(json.is_error);
      const resultText =
        typeof json.result === "string"
          ? json.result
          : compactSummary(json.result ?? json.error ?? "", 400);
      const sessionId =
        typeof json.session_id === "string" ? json.session_id : undefined;
      return {
        kind: isError ? "error" : "result",
        text: resultText,
        sessionId,
        isFinalResult: true,
        isError,
      };
    }

    if (type === "error") {
      const errText =
        typeof json.error === "string"
          ? json.error
          : compactSummary(json.error ?? json.message ?? json, 200);
      return { kind: "error", text: errText, isError: true };
    }

    return null;
  },
};
