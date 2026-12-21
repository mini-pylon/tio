import type {
  ParsedWorkerChunk,
  ProviderAdapter,
  ProviderConfig,
  ProviderInvocation,
  WorkerSpawnRequest,
} from "../types.ts";
import { compactSummary, tryParseJson } from "../workers/parser.ts";

export const googleProvider: ProviderAdapter = {
  id: "google",
  label: "Google (agy)",
  binary: "agy",
  models: [
    "gemini-4-neon-high",
    "gemini-4-carbon-high",
    "gemini-4-hydrogen-high",
  ],
  stripEnvKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  authHint: "Run `agy login` to sign in with your Google subscription.",
  installHint: "Install Google Antigravity CLI (`agy`) and run `agy login`",
  loginArgs: ["login"],
  authCheckArgs: ["login", "--status"],

  parseAuthStatus(exitCode, stdout, stderr) {
    const combined = `${stdout}\n${stderr}`.replace(/\s+/g, " ").trim();
    if (/not\s+(?:signed|logged)\s*in|unauthenticated/i.test(combined)) {
      return { status: "unauthenticated", detail: "not signed in" };
    }
    if (exitCode === 0) {
      const m = combined.match(/signed\s*in\s+as\s+(\S+)(?:\s*\(([^)]+)\))?/i);
      if (m) {
        const detail = m[2]
          ? `${m[1]} · ${m[2]}`
          : m[1].replace(/[.,]+$/, "");
        return { status: "authenticated", detail };
      }
      if (/signed\s*in|logged\s*in|authenticated|oauth|account/i.test(combined)) {
        return { status: "authenticated", detail: combined || "signed in" };
      }
      return { status: "unknown", detail: combined || undefined };
    }
    return { status: "unauthenticated", detail: "not signed in" };
  },

  buildInvocation(
    req: WorkerSpawnRequest,
    config: ProviderConfig,
  ): ProviderInvocation {
    const command = config.command || "agy";
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
    ];

    const mode = req.permissionMode ?? "auto";
    if (mode === "auto") {
      args.push("--dangerously-skip-permissions");
    } else if (mode === "read-only") {
      args.push("--mode", "plan");
    }

    const model = req.model || config.defaultModel;
    if (model) {
      args.push("--model", model);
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

    if (type === "init") {
      const model = typeof json.model === "string" ? json.model : undefined;
      const sessionId =
        typeof json.conversation_id === "string"
          ? json.conversation_id
          : typeof json.session_id === "string"
            ? json.session_id
            : typeof json.sessionId === "string"
              ? json.sessionId
              : undefined;
      return {
        kind: "system",
        text: model ? `[init] model=${model}` : "[init]",
        model,
        sessionId,
      };
    }

    if (type === "step_update") {
      const summary =
        typeof json.summary === "string"
          ? json.summary
          : typeof json.status === "string"
            ? json.status
            : typeof json.text === "string"
              ? json.text
              : "";
      if (!summary) return null;
      return { kind: "system", text: `[step] ${compactSummary(summary, 120)}` };
    }

    if (type === "message") {
      const role = typeof json.role === "string" ? json.role : "assistant";
      if (role === "user") return null;
      const content =
        typeof json.content === "string"
          ? json.content
          : typeof json.delta === "string"
            ? json.delta
            : typeof json.text === "string"
              ? json.text
              : "";
      if (!content) return null;
      return { kind: "text", text: content };
    }

    if (type === "tool_use") {
      const name =
        typeof json.tool_name === "string"
          ? json.tool_name
          : typeof json.name === "string"
            ? json.name
            : "tool";
      const summary = compactSummary(json.parameters ?? json.args ?? json.input, 90);
      return {
        kind: "tool",
        text: `[tool] ${name}${summary ? ` ${summary}` : ""}`,
      };
    }

    if (type === "tool_result") {
      const name =
        typeof json.tool_name === "string"
          ? json.tool_name
          : typeof json.name === "string"
            ? json.name
            : "";
      const status = typeof json.status === "string" ? json.status : "ok";
      return {
        kind: "tool",
        text: name ? `[tool ${status}] ${name}` : `[tool ${status}]`,
      };
    }

    if (type === "error") {
      const msg =
        typeof json.message === "string"
          ? json.message
          : compactSummary(json.error ?? json, 200);
      return { kind: "error", text: msg, isError: true };
    }

    if (type === "result") {
      const response =
        typeof json.response === "string"
          ? json.response
          : typeof json.result === "string"
            ? json.result
            : typeof json.text === "string"
              ? json.text
              : "";
      const sessionId =
        typeof json.conversation_id === "string"
          ? json.conversation_id
          : typeof json.session_id === "string"
            ? json.session_id
            : undefined;
      const isError = json.status === "error" || Boolean(json.is_error);
      return {
        kind: isError ? "error" : "result",
        text: response,
        sessionId,
        isFinalResult: true,
        isError,
      };
    }

    return null;
  },
};
