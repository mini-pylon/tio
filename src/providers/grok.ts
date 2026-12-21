import type {
  ParsedWorkerChunk,
  ProviderAdapter,
  ProviderConfig,
  ProviderInvocation,
  WorkerSpawnRequest,
} from "../types.ts";
import { compactSummary, extractTextField, tryParseJson } from "../workers/parser.ts";

export const grokProvider: ProviderAdapter = {
  id: "grok",
  label: "Grok CLI",
  binary: "grok",
  models: ["grok-build", "grok-4", "grok-code-fast-1"],
  stripEnvKeys: ["XAI_API_KEY", "GROK_API_KEY"],
  authHint: "Run `grok login` to sign in with your SuperGrok / X Premium+ subscription.",
  installHint: "Install Grok CLI and run `grok login`",
  loginArgs: ["login"],
  authCheckArgs: ["whoami"],

  parseAuthStatus(exitCode, stdout, stderr) {
    const combined = `${stdout}\n${stderr}`.replace(/\s+/g, " ").trim();
    if (exitCode === 0 && /logged\s*in|signed\s*in/i.test(combined) && !/not\s+(?:logged|signed)\s*in/i.test(combined)) {
      const m = combined.match(/(?:logged|signed)\s*in\s+as\s+(\S+)/i);
      return {
        status: "authenticated",
        detail: m ? m[1].replace(/[.,]+$/, "") : "signed in",
      };
    }
    if (exitCode !== 0 || /not\s+(?:logged|signed)\s*in|unauthenticated/i.test(combined)) {
      return { status: "unauthenticated", detail: "not signed in" };
    }
    return { status: "unknown" };
  },

  buildInvocation(
    req: WorkerSpawnRequest,
    config: ProviderConfig,
  ): ProviderInvocation {
    const command = config.command || "grok";
    const args = ["--no-auto-update", "--output-format", "streaming-json"];

    const mode = req.permissionMode ?? "auto";
    if (mode === "auto") {
      args.push("--always-approve");
    } else if (mode === "read-only") {
      args.push("--sandbox", "read-only");
    }

    const model = req.model || config.defaultModel;
    if (model) {
      args.push("-m", model);
    }

    if (config.extraArgs?.length) {
      args.push(...config.extraArgs);
    }

    args.push("-p", req.prompt);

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

    if (type === "init" || type === "session" || type === "system") {
      const model = typeof json.model === "string" ? json.model : undefined;
      const sessionId =
        typeof json.session_id === "string"
          ? json.session_id
          : typeof json.sessionId === "string"
            ? json.sessionId
            : undefined;
      return {
        kind: "system",
        text: model ? `[init] model=${model}` : `[${type}]`,
        model,
        sessionId,
      };
    }

    if (type === "tool_use" || type === "tool_call") {
      const name =
        typeof json.name === "string"
          ? json.name
          : typeof json.tool_name === "string"
            ? json.tool_name
            : "tool";
      const input = json.input ?? json.arguments ?? json.parameters;
      const summary = compactSummary(input, 90);
      return {
        kind: "tool",
        text: `[tool] ${name}${summary ? ` ${summary}` : ""}`,
      };
    }

    if (type === "tool_result") {
      const name = typeof json.name === "string" ? json.name : "tool";
      return { kind: "tool", text: `[tool done] ${name}` };
    }

    if (type === "error") {
      const msg = extractTextField(json) || compactSummary(json.error ?? json, 200);
      return { kind: "error", text: msg, isError: true };
    }

    if (type === "result" || type === "done" || type === "final") {
      const text = extractTextField(json);
      return {
        kind: "result",
        text,
        isFinalResult: true,
        isError: Boolean(json.is_error),
      };
    }

    // Handle assistant message / streaming delta objects
    const text = extractTextField(json);
    if (text) {
      return { kind: "text", text };
    }

    // OpenAI-like chunk fallback
    const choices = Array.isArray(json.choices) ? json.choices : [];
    if (choices.length > 0) {
      const first = choices[0] as Record<string, unknown>;
      const delta = (first.delta ?? first.message) as
        | Record<string, unknown>
        | undefined;
      if (delta && typeof delta.content === "string" && delta.content) {
        return { kind: "text", text: delta.content };
      }
    }

    return null;
  },
};
