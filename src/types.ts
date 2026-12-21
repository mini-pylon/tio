export type ProviderId = "claude" | "codex" | "grok" | "google";

export const PROVIDER_IDS: readonly ProviderId[] = [
  "claude",
  "codex",
  "grok",
  "google",
] as const;

export type WorkerStatus =
  | "starting"
  | "running"
  | "stopping"
  | "completed"
  | "failed"
  | "killed";

export type WorkerPermissionMode = "auto" | "read-only" | "default";

export type TioVoicePreset = "desk-mate" | "dry" | "classic" | "custom";

export const VOICE_PRESETS: readonly TioVoicePreset[] = [
  "desk-mate",
  "dry",
  "classic",
  "custom",
] as const;

export type RunRole =
  | "study"
  | "sketch"
  | "build"
  | "critique"
  | "polish"
  | "research";

export const RUN_ROLES: readonly RunRole[] = [
  "study",
  "sketch",
  "build",
  "critique",
  "polish",
  "research",
] as const;

export interface ProviderConfig {
  enabled?: boolean;
  command?: string;
  defaultModel?: string;
  extraArgs?: string[];
  /**
   * When false (default), API key env vars for this provider are stripped
   * from worker subprocesses so the CLI uses its subscription OAuth session.
   */
  useApiKey?: boolean;
}

export interface GitHubConfig {
  username?: string;
}

export interface GitHubAuthInfo {
  ghInstalled: boolean;
  ghPath: string | null;
  status: "authenticated" | "unauthenticated" | "missing" | "checking";
  username?: string;
  host?: string;
  gitUser?: string;
}

export interface TioUiConfig {
  /** Show permission mode and orchestrator model in the bottom status bar */
  showFooterModel: boolean;
  /** Show input/output token counts in the bottom status bar */
  showFooterTokens: boolean;
  /** Show repo @ branch workspace pill in the bottom status bar */
  showFooterWorkspace: boolean;
  /** Enable live 3D boot animation and idle screensaver */
  enableBootMotion: boolean;
  /** Minutes of inactivity before the centered 3D screensaver starts (0 = off) */
  idleScreensaverMinutes: number;
}

export interface TioSkillsConfig {
  /** Global skill names explicitly enabled by the user */
  enabled: string[];
  /** Project-local skill names explicitly disabled by the user */
  disabled: string[];
}

export interface TioFeaturesConfig {
  /** Persistent second-pane Bench (`bench_open`, /bench, /doc, /diff, /image, /compare) */
  bench: boolean;
  /** Studio ecosystem integrations (`wings`, `plank`, `knobs`, `studio_*` tools, `google`/`agy` provider) */
  studio: boolean;
}

export interface TioConfig {
  cwd: string;
  reposRoot?: string;
  onboardingCompleted: boolean;
  github: GitHubConfig;
  ui: TioUiConfig;
  skills: TioSkillsConfig;
  features: TioFeaturesConfig;
  orchestrator: {
    apiKey?: string;
    apiKeySource: "env" | "config" | "doppler" | "none";
    baseUrl: string;
    model: string;
    maxTokens: number;
    voice: TioVoicePreset;
    /** Expose file_edit and file_write directly to the orchestrator (0 tokens when off) */
    allowDirectEdits: boolean;
    /** Expose web_fetch and web_search directly to the orchestrator (0 tokens when off) */
    allowWebTools: boolean;
  };
  workers: {
    defaultPermissionMode: WorkerPermissionMode;
    maxOutputLines: number;
    maxConcurrent: number;
  };
  providers: Record<ProviderId, ProviderConfig>;
}

export type ProviderAuthStatus =
  | "authenticated"
  | "unauthenticated"
  | "checking"
  | "unknown"
  | "missing";

export interface ProviderAvailability {
  id: ProviderId;
  label: string;
  binary: string;
  resolvedPath: string | null;
  available: boolean;
  enabled: boolean;
  authStatus: ProviderAuthStatus;
  authDetail?: string;
  defaultModel?: string;
  models: string[];
  authHint: string;
  installHint: string;
  loginArgs: string[];
}

export interface WorkerSpawnRequest {
  provider: ProviderId;
  prompt: string;
  name?: string;
  role?: RunRole;
  model?: string;
  cwd?: string;
  permissionMode?: WorkerPermissionMode;
  isolated?: boolean;
  crossFamily?: boolean;
  /** Allow falling back to direct runner in shared workspace when wings/git isolation is unavailable */
  allowFallback?: boolean;
  author?: string;
  driver?: string;
  base?: string;
}

export interface ProviderInvocation {
  command: string;
  args: string[];
  stdin?: string;
}

export type WorkerChunkKind =
  | "system"
  | "text"
  | "tool"
  | "result"
  | "stderr"
  | "error";

export interface ParsedWorkerChunk {
  kind: WorkerChunkKind;
  text: string;
  sessionId?: string;
  model?: string;
  isFinalResult?: boolean;
  isError?: boolean;
}

export interface WorkerLogEntry {
  /** Monotonically increasing per-run sequence number (survives ring-buffer eviction) */
  seq?: number;
  timestamp: number;
  kind: WorkerChunkKind;
  text: string;
}

export interface WorkerRecord {
  id: string;
  name: string;
  role?: RunRole;
  provider: ProviderId;
  model?: string;
  prompt: string;
  cwd: string;
  command: string;
  args: string[];
  status: WorkerStatus;
  backend?: "direct" | "wings";
  wingsRunId?: string;
  worktreePath?: string;
  branch?: string;
  diffSummary?: string;
  fallbackNote?: string;
  pid?: number;
  sessionId?: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  logs: WorkerLogEntry[];
  finalOutput: string;
  error?: string;
}

export interface ProviderAdapter {
  id: ProviderId;
  label: string;
  binary: string;
  defaultModel?: string;
  models: string[];
  stripEnvKeys: string[];
  authHint: string;
  installHint: string;
  loginArgs: string[];
  authCheckArgs: string[];
  parseAuthStatus(
    exitCode: number | null,
    stdout: string,
    stderr: string,
  ): {
    status: Exclude<ProviderAuthStatus, "checking" | "missing">;
    detail?: string;
  };
  buildInvocation(
    req: WorkerSpawnRequest,
    config: ProviderConfig,
  ): ProviderInvocation;
  parseLine(line: string): ParsedWorkerChunk | null;
}

// Anthropic Messages API types
export type ImageMediaType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp";

export interface ImageContentBlock {
  type: "image";
  source: {
    type: "base64";
    media_type: ImageMediaType;
    data: string;
  };
}

export type ToolResultPart =
  | { type: "text"; text: string }
  | ImageContentBlock;

export type ContentBlock =
  | { type: "text"; text: string }
  | ImageContentBlock
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string | ToolResultPart[];
      is_error?: boolean;
    };

export interface ApiMessage {
  role: "user" | "assistant";
  content: string | ContentBlock[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface ChatEntry {
  id: string;
  role: "user" | "assistant" | "tool" | "system" | "error";
  text: string;
  meta?: string;
  timestamp: number;
  streaming?: boolean;
}
