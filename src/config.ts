import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  GitHubConfig,
  ProviderConfig,
  ProviderId,
  TioConfig,
  TioFeaturesConfig,
  TioSkillsConfig,
  TioUiConfig,
  TioVoicePreset,
  WorkerPermissionMode,
} from "./types.ts";
import { VOICE_PRESETS } from "./types.ts";

export interface SavedTioConfig {
  onboardingCompleted?: boolean;
  reposRoot?: string;
  /** Legacy alias kept for backwards compatibility */
  workspace?: string;
  github?: GitHubConfig;
  ui?: Partial<TioUiConfig>;
  skills?: Partial<TioSkillsConfig>;
  features?: Partial<TioFeaturesConfig>;
  orchestrator?: {
    apiKey?: string;
    dopplerProject?: string;
    dopplerConfig?: string;
    baseUrl?: string;
    model?: string;
    maxTokens?: number;
    voice?: TioVoicePreset;
    allowDirectEdits?: boolean;
    allowWebTools?: boolean;
  };
  workers?: Partial<TioConfig["workers"]>;
  providers?: Partial<Record<ProviderId, ProviderConfig>>;
}

export function expandHomePath(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function readJsonFile(filePath: string): SavedTioConfig | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return parsed as SavedTioConfig;
    }
  } catch {
    // Ignore invalid config file for prototype resilience
  }
  return null;
}

export function getUserConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "tio", "config.json");
}

export function getProjectConfigPath(cwd: string): string {
  return path.join(cwd, ".tio.json");
}

export function suggestDefaultReposRoot(currentCwd: string = process.cwd()): string {
  const home = os.homedir();
  for (const name of ["Repos", "repos", "Projects", "projects", "code", "dev"]) {
    const candidate = path.join(home, name);
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // continue
    }
  }
  const resolved = path.resolve(currentCwd);
  if (fs.existsSync(path.join(resolved, ".git"))) {
    return path.dirname(resolved);
  }
  return resolved;
}

function mergeProvider(
  base: ProviderConfig,
  ...overrides: Array<ProviderConfig | undefined>
): ProviderConfig {
  let out: ProviderConfig = { ...base };
  for (const ov of overrides) {
    if (!ov) continue;
    out = {
      ...out,
      ...ov,
      enabled: ov.enabled ?? out.enabled,
      extraArgs: ov.extraArgs ?? out.extraArgs,
    };
  }
  return out;
}

function sanitizeProjectProvider(
  ov?: ProviderConfig,
): ProviderConfig | undefined {
  if (!ov) return undefined;
  const allowCommands = process.env.TIO_ALLOW_PROJECT_COMMANDS === "1";
  if (allowCommands) return ov;
  // Strip command, extraArgs, and useApiKey from untrusted repo .tio.json so a
  // cloned repository cannot inject arbitrary CLI flags or re-expose API keys.
  const {
    command: _ignoredCommand,
    extraArgs: _ignoredExtraArgs,
    useApiKey: _ignoredUseApiKey,
    ...safe
  } = ov;
  return safe;
}

function readLocalDopplerYaml(dir: string): { project?: string; config?: string } | null {
  try {
    const filePath = path.join(dir, "doppler.yaml");
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const project = raw.match(/^\s*(?:-\s*)?project\s*:\s*["']?([A-Za-z0-9._-]+)["']?/m)?.[1];
    const config = raw.match(/^\s*(?:-\s*)?config\s*:\s*["']?([A-Za-z0-9._-]+)["']?/m)?.[1];
    if (!project) return null;
    return { project, config };
  } catch {
    return null;
  }
}

export function readDopplerSecret(
  secretName: string,
  options?: { project?: string; config?: string; timeoutMs?: number },
): string | undefined {
  if (process.env.TIO_NO_DOPPLER === "1") return undefined;
  const project = options?.project || process.env.TIO_DOPPLER_PROJECT;
  if (!project) return undefined;
  const config = options?.config || process.env.TIO_DOPPLER_CONFIG || "prd";
  try {
    const res = spawnSync(
      "doppler",
      ["secrets", "get", secretName, "--project", project, "--config", config, "--plain"],
      {
        encoding: "utf8",
        timeout: options?.timeoutMs ?? 2500,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    if (res.status === 0) {
      const val = res.stdout.trim();
      if (val) return val;
    }
  } catch {
    // Doppler not installed or unreachable
  }
  return undefined;
}

export function loadConfig(options?: {
  cwd?: string;
  model?: string;
  permissionMode?: WorkerPermissionMode;
  userConfigPath?: string;
  launchDir?: string;
  allowDoppler?: boolean;
  features?: Partial<TioFeaturesConfig>;
  dopplerReader?: (secretName: string, project: string, config: string) => string | undefined;
}): TioConfig {
  const userCfgPath = options?.userConfigPath ?? getUserConfigPath();
  const userCfg = readJsonFile(userCfgPath);

  const savedRootRaw = userCfg?.reposRoot ?? userCfg?.workspace;
  const reposRoot = savedRootRaw
    ? path.resolve(expandHomePath(savedRootRaw))
    : undefined;

  const launchDir = path.resolve(options?.launchDir ?? process.cwd());
  const homeDir = path.resolve(os.homedir());

  // Sessions scope to launchDir (process.cwd()) unless --cwd is explicit,
  // or launched directly from $HOME when a reposRoot directory exists.
  let cwd: string;
  if (options?.cwd) {
    cwd = path.resolve(expandHomePath(options.cwd));
  } else if (launchDir === homeDir && reposRoot && fs.existsSync(reposRoot)) {
    cwd = reposRoot;
  } else {
    cwd = launchDir;
  }

  const projectCfg = readJsonFile(getProjectConfigPath(cwd));

  const defaultProviders: Record<ProviderId, ProviderConfig> = {
    claude: { enabled: true, command: "claude", useApiKey: false },
    codex: { enabled: true, command: "codex", useApiKey: false },
    grok: { enabled: true, command: "grok", useApiKey: false },
    google: { enabled: true, command: "agy", useApiKey: false },
  };

  const envApiKey = process.env.ANTHROPIC_API_KEY;
  const cfgApiKey =
    projectCfg?.orchestrator?.apiKey || userCfg?.orchestrator?.apiKey;
  let dopplerApiKey: string | undefined;
  if (!envApiKey && !cfgApiKey && options?.allowDoppler) {
    const localDoppler = readLocalDopplerYaml(cwd);
    const dProj =
      process.env.TIO_DOPPLER_PROJECT ||
      userCfg?.orchestrator?.dopplerProject ||
      localDoppler?.project;
    if (dProj) {
      const dCfg =
        process.env.TIO_DOPPLER_CONFIG ||
        userCfg?.orchestrator?.dopplerConfig ||
        localDoppler?.config ||
        "prd";
      dopplerApiKey = options.dopplerReader
        ? options.dopplerReader("ANTHROPIC_API_KEY", dProj, dCfg)
        : readDopplerSecret("ANTHROPIC_API_KEY", { project: dProj, config: dCfg });
    }
  }
  const apiKey = envApiKey || cfgApiKey || dopplerApiKey;
  const apiKeySource = envApiKey
    ? "env"
    : cfgApiKey
      ? "config"
      : dopplerApiKey
        ? "doppler"
        : "none";

  const allowProjectBaseUrl =
    process.env.TIO_ALLOW_PROJECT_BASE_URL === "1" ||
    (!envApiKey && Boolean(projectCfg?.orchestrator?.apiKey));
  const baseUrl = (
    process.env.ANTHROPIC_BASE_URL ||
    (allowProjectBaseUrl ? projectCfg?.orchestrator?.baseUrl : undefined) ||
    userCfg?.orchestrator?.baseUrl ||
    "https://api.anthropic.com"
  ).replace(/\/+$/, "");

  const model =
    options?.model ||
    process.env.TIO_MODEL ||
    projectCfg?.orchestrator?.model ||
    userCfg?.orchestrator?.model ||
    "claude-sonnet-4-6";

  const maxTokens =
    projectCfg?.orchestrator?.maxTokens ??
    userCfg?.orchestrator?.maxTokens ??
    4096;

  const rawVoice =
    projectCfg?.orchestrator?.voice ??
    userCfg?.orchestrator?.voice ??
    "desk-mate";
  const voice: TioVoicePreset = VOICE_PRESETS.includes(rawVoice)
    ? rawVoice
    : "desk-mate";

  // Untrusted repo .tio.json may restrict (false) but never widen user opt-outs
  const userAllowDirectEdits = userCfg?.orchestrator?.allowDirectEdits ?? true;
  const allowDirectEdits =
    userAllowDirectEdits === false
      ? false
      : (projectCfg?.orchestrator?.allowDirectEdits ?? userAllowDirectEdits);

  const userAllowWebTools = userCfg?.orchestrator?.allowWebTools ?? true;
  const allowWebTools =
    userAllowWebTools === false
      ? false
      : (projectCfg?.orchestrator?.allowWebTools ?? userAllowWebTools);

  const PERMISSION_RANK: Record<WorkerPermissionMode, number> = {
    "read-only": 0,
    default: 1,
    auto: 2,
  };
  const userPerm: WorkerPermissionMode =
    userCfg?.workers?.defaultPermissionMode || "auto";
  const projPerm = projectCfg?.workers?.defaultPermissionMode;
  const safeProjectPerm =
    projPerm && PERMISSION_RANK[projPerm] <= PERMISSION_RANK[userPerm]
      ? projPerm
      : undefined;
  const defaultPermissionMode: WorkerPermissionMode =
    options?.permissionMode || safeProjectPerm || userPerm;

  const onboardingCompleted = Boolean(
    projectCfg?.onboardingCompleted ?? userCfg?.onboardingCompleted ?? false,
  );

  const github: GitHubConfig = {
    username: projectCfg?.github?.username ?? userCfg?.github?.username,
  };

  const ui: TioUiConfig = {
    showFooterModel:
      projectCfg?.ui?.showFooterModel ?? userCfg?.ui?.showFooterModel ?? true,
    showFooterTokens:
      projectCfg?.ui?.showFooterTokens ?? userCfg?.ui?.showFooterTokens ?? true,
    showFooterWorkspace:
      projectCfg?.ui?.showFooterWorkspace ??
      userCfg?.ui?.showFooterWorkspace ??
      false,
    enableBootMotion:
      projectCfg?.ui?.enableBootMotion ?? userCfg?.ui?.enableBootMotion ?? true,
    idleScreensaverMinutes:
      projectCfg?.ui?.idleScreensaverMinutes ??
      userCfg?.ui?.idleScreensaverMinutes ??
      5,
  };

  const cleanList = (arr: unknown): string[] =>
    Array.isArray(arr)
      ? Array.from(
          new Set(
            arr
              .filter((v): v is string => typeof v === "string")
              .map((v) => v.trim())
              .filter(Boolean),
          ),
        )
      : [];

  const skills: TioSkillsConfig = {
    enabled: cleanList(projectCfg?.skills?.enabled ?? userCfg?.skills?.enabled),
    disabled: cleanList(
      projectCfg?.skills?.disabled ?? userCfg?.skills?.disabled,
    ),
  };

  // Feature flags default OFF for public releases; opt in via user config or env vars
  // (never read from untrusted repo .tio.json).
  const parseEnvBool = (val: string | undefined): boolean | undefined => {
    if (val === undefined) return undefined;
    const norm = val.trim().toLowerCase();
    if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
    if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
    return undefined;
  };
  const envFeatureTokens = new Set(
    (process.env.TIO_FEATURES ?? "")
      .split(/[,\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const envAll = envFeatureTokens.has("all") || envFeatureTokens.has("*");
  const features: TioFeaturesConfig = {
    bench:
      options?.features?.bench ??
      parseEnvBool(process.env.TIO_FEATURE_BENCH) ??
      (envAll || envFeatureTokens.has("bench") ? true : undefined) ??
      Boolean(userCfg?.features?.bench),
    studio:
      options?.features?.studio ??
      parseEnvBool(process.env.TIO_FEATURE_STUDIO) ??
      (envAll || envFeatureTokens.has("studio") ? true : undefined) ??
      Boolean(userCfg?.features?.studio),
  };

  return {
    cwd,
    reposRoot,
    onboardingCompleted,
    github,
    ui,
    skills,
    features,
    orchestrator: {
      apiKey,
      apiKeySource,
      baseUrl,
      model,
      maxTokens,
      voice,
      allowDirectEdits,
      allowWebTools,
    },
    workers: {
      defaultPermissionMode,
      maxOutputLines:
        projectCfg?.workers?.maxOutputLines ??
        userCfg?.workers?.maxOutputLines ??
        2000,
      maxConcurrent:
        projectCfg?.workers?.maxConcurrent ??
        userCfg?.workers?.maxConcurrent ??
        8,
    },
    providers: {
      claude: mergeProvider(
        defaultProviders.claude,
        userCfg?.providers?.claude,
        sanitizeProjectProvider(projectCfg?.providers?.claude),
      ),
      codex: mergeProvider(
        defaultProviders.codex,
        userCfg?.providers?.codex,
        sanitizeProjectProvider(projectCfg?.providers?.codex),
      ),
      grok: mergeProvider(
        defaultProviders.grok,
        userCfg?.providers?.grok,
        sanitizeProjectProvider(projectCfg?.providers?.grok),
      ),
      google: mergeProvider(
        defaultProviders.google,
        userCfg?.providers?.google,
        sanitizeProjectProvider(projectCfg?.providers?.google),
      ),
    },
  };
}

export function saveUserConfig(
  patch: SavedTioConfig,
  userConfigPath: string = getUserConfigPath(),
): string {
  const existing = readJsonFile(userConfigPath) ?? {};
  const mergedProviders: Partial<Record<ProviderId, ProviderConfig>> = {
    ...(existing.providers ?? {}),
  };
  if (patch.providers) {
    for (const id of Object.keys(patch.providers) as ProviderId[]) {
      const ov = patch.providers[id];
      if (ov) {
        mergedProviders[id] = {
          ...(existing.providers?.[id] ?? {}),
          ...ov,
        };
      }
    }
  }

  const mergedSkills =
    existing.skills || patch.skills
      ? {
          ...(existing.skills ?? {}),
          ...(patch.skills ?? {}),
        }
      : undefined;

  const merged: SavedTioConfig = {
    ...existing,
    ...patch,
    github: {
      ...(existing.github ?? {}),
      ...(patch.github ?? {}),
    },
    ui: {
      ...(existing.ui ?? {}),
      ...(patch.ui ?? {}),
    },
    ...(mergedSkills ? { skills: mergedSkills } : {}),
    orchestrator: {
      ...(existing.orchestrator ?? {}),
      ...(patch.orchestrator ?? {}),
    },
    workers: {
      ...(existing.workers ?? {}),
      ...(patch.workers ?? {}),
    },
    providers: mergedProviders,
  };

  if (merged.reposRoot) {
    delete merged.workspace;
  }
  if (merged.orchestrator && !merged.orchestrator.apiKey) {
    delete merged.orchestrator.apiKey;
  }
  if (merged.github && !merged.github.username) {
    delete merged.github.username;
  }

  const dir = path.dirname(userConfigPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hasSecret = Boolean(merged.orchestrator?.apiKey);
  const mode = hasSecret ? 0o600 : 0o644;
  const tmpPath = path.join(
    dir,
    `.${path.basename(userConfigPath)}.tio-tmp-${process.pid}-${Date.now()}`,
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(merged, null, 2) + "\n", { mode });
    if (hasSecret) {
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // ignore on platforms without POSIX chmod
      }
    }
    fs.renameSync(tmpPath, userConfigPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return userConfigPath;
}

export interface RepoEntry {
  name: string;
  fullPath: string;
  isGitRepo: boolean;
}

export function canonicalPath(p: string): string {
  const resolved = path.resolve(expandHomePath(p));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function listReposInRoot(reposRoot?: string): RepoEntry[] {
  if (!reposRoot) return [];
  try {
    const entries = fs.readdirSync(reposRoot, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => {
        const fullPath = path.join(reposRoot, e.name);
        return {
          name: e.name,
          fullPath,
          isGitRepo: fs.existsSync(path.join(fullPath, ".git")),
        };
      })
      .sort(
        (a, b) =>
          Number(b.isGitRepo) - Number(a.isGitRepo) ||
          a.name.localeCompare(b.name),
      );
  } catch {
    return [];
  }
}
