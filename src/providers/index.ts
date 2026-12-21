import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  ProviderAdapter,
  ProviderAvailability,
  ProviderConfig,
  ProviderId,
  TioConfig,
} from "../types.ts";
import { PROVIDER_IDS } from "../types.ts";
import { claudeProvider } from "./claude.ts";
import { codexProvider } from "./codex.ts";
import { googleProvider } from "./google.ts";
import { grokProvider } from "./grok.ts";

export const PROVIDERS: Record<ProviderId, ProviderAdapter> = {
  claude: claudeProvider,
  codex: codexProvider,
  grok: grokProvider,
  google: googleProvider,
};

export function isProviderId(value: string): value is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(value);
}

export function normalizeProviderAlias(raw: string): ProviderId | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "agy" || lower === "antigravity" || lower === "gemini") return "google";
  if (lower === "openai") return "codex";
  if (lower === "xai") return "grok";
  if (isProviderId(lower)) return lower;
  return null;
}

export function buildWorkerEnv(
  adapter: ProviderAdapter,
  providerCfg: ProviderConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  // Enforce subscription auth by stripping API keys unless explicitly enabled
  if (!providerCfg.useApiKey) {
    for (const key of adapter.stripEnvKeys) {
      delete env[key];
    }
  }
  // Prevent headless child runs from overwriting tio's own OSC 7577 resume record
  delete env.OSC7577_TOKEN;
  env.CI = env.CI || "1";
  env.NO_COLOR = "1";
  return env;
}

export function resolveExecutable(binary: string): string | null {
  if (!binary) return null;

  // Explicit path
  if (binary.includes(path.sep) || binary.includes("/")) {
    try {
      fs.accessSync(binary, fs.constants.X_OK);
      return path.resolve(binary);
    } catch {
      return null;
    }
  }

  const pathEnv = process.env.PATH || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binary);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // keep searching
    }
  }
  return null;
}

export function getActiveProviderIds(config?: Pick<TioConfig, "features">): readonly ProviderId[] {
  if (config?.features?.studio) {
    return PROVIDER_IDS;
  }
  return PROVIDER_IDS.filter((id) => id !== "google");
}

/**
 * Fast synchronous check (<2ms) for installed provider CLIs on PATH.
 * Installed binaries start with authStatus = "checking" until async auth completes.
 */
export function detectProviders(config: TioConfig): ProviderAvailability[] {
  return getActiveProviderIds(config).map((id) => {
    const adapter = PROVIDERS[id];
    const providerCfg = config.providers[id];
    const binary = providerCfg.command || adapter.binary;
    const resolvedPath = resolveExecutable(binary);
    const available = resolvedPath !== null;
    return {
      id,
      label: adapter.label,
      binary,
      resolvedPath,
      available,
      enabled: providerCfg.enabled !== false,
      authStatus: available ? "checking" : "missing",
      defaultModel: providerCfg.defaultModel ?? adapter.defaultModel,
      models: adapter.models,
      authHint: adapter.authHint,
      installHint: adapter.installHint,
      loginArgs: adapter.loginArgs,
    };
  });
}

export async function checkProviderAuth(
  provider: ProviderAvailability,
  config: TioConfig,
  timeoutMs = 5000,
): Promise<ProviderAvailability> {
  if (!provider.available || !provider.resolvedPath) {
    return { ...provider, authStatus: "missing", authDetail: undefined };
  }

  const adapter = PROVIDERS[provider.id];
  const providerCfg = config.providers[provider.id];
  const env = buildWorkerEnv(adapter, providerCfg);

  return new Promise<ProviderAvailability>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (
      status: ProviderAvailability["authStatus"],
      detail?: string,
    ) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        ...provider,
        authStatus: status,
        authDetail: detail,
      });
    };

    let child;
    try {
      child = spawn(provider.resolvedPath!, adapter.authCheckArgs, {
        cwd: config.cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      finish("unknown", "check failed");
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish("unknown", "auth check timed out");
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 16_384) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString("utf8");
    });

    child.on("error", () => {
      finish("unknown", "check failed");
    });

    child.on("close", (code) => {
      const parsed = adapter.parseAuthStatus(code, stdout, stderr);
      finish(parsed.status, parsed.detail);
    });
  });
}

/**
 * Checks installed provider binaries AND runs their subscription login status
 * checks concurrently. Invokes `onUpdate` as each provider completes so the
 * TUI can update indicators live without blocking startup.
 */
export async function detectProvidersWithAuth(
  config: TioConfig,
  onUpdate?: (providers: ProviderAvailability[]) => void,
  timeoutMs = 5000,
): Promise<ProviderAvailability[]> {
  const list = detectProviders(config);

  await Promise.all(
    list.map(async (item, idx) => {
      if (!item.available) return;
      const updated = await checkProviderAuth(item, config, timeoutMs);
      list[idx] = updated;
      onUpdate?.([...list]);
    }),
  );

  return list;
}
