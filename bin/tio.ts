#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getProjectConfigPath, getUserConfigPath, loadConfig } from "../src/config.ts";
import { getPersonalGrammarPath, loadDesignContext } from "../src/context.ts";
import { detectProvidersWithAuth } from "../src/providers/index.ts";
import { detectRex } from "../src/rex.ts";
import { TioApp } from "../src/tui/app.ts";
import {
  DEMO_SCENARIOS,
  type DemoScenario,
  normalizeDemoScenario,
} from "../src/tui/demo.ts";
import type { WorkerPermissionMode } from "../src/types.ts";

function readPackageVersion(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../package.json", "../../package.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(thisDir, rel), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return "0.0.0";
}

const VERSION = readPackageVersion();

function printHelp(): void {
  console.log(`tio v${VERSION} — fast TUI for headless multi-agent orchestration

Usage:
  tio [options]

Options:
  -c, --check                         Check detected subscription CLIs and API config
      --setup                         Launch the onboarding setup wizard
      --last                          Resume the most recent saved session for this repo
      --resume [id]                   Resume a saved session (latest if id omitted)
      --demo [full|tools|runs|stream]
                                      Launch into a simulated UI fixture (no API cost)
  -m, --model <id>                    Anthropic API model for the interactive orchestrator
                                      (default: claude-sonnet-4-6, or TIO_MODEL)
      --cwd <path>                    Workspace directory (default: current directory)
      --permission <auto|read-only|default>
                                      Default run permission mode (default: auto)
  -v, --version                       Show version
  -h, --help                          Show this help

Environment:
  ANTHROPIC_API_KEY                   Required for the interactive orchestrator agent
  TIO_MODEL                           Override orchestrator model

Subscription Runs:
  claude (Claude Code)                Uses Claude Pro/Max subscription (ANTHROPIC_API_KEY stripped)
  codex  (OpenAI Codex CLI)           Uses ChatGPT Plus/Pro subscription (OPENAI_API_KEY stripped)
  grok   (Grok CLI)                   Uses SuperGrok / X Premium+ subscription (XAI_API_KEY stripped)
`);
}

function parseArgs(argv: string[]) {
  let check = false;
  let setup = false;
  let resumeSessionId: string | undefined;
  let demoScenario: DemoScenario | undefined;
  let help = false;
  let version = false;
  let model: string | undefined;
  let cwd: string | undefined;
  let permissionMode: WorkerPermissionMode | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-c" || arg === "--check") {
      check = true;
    } else if (arg === "--setup" || arg === "--onboarding") {
      setup = true;
    } else if (arg === "--last") {
      resumeSessionId = "last";
    } else if (arg === "--resume") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        resumeSessionId = next;
        i++;
      } else {
        resumeSessionId = "last";
      }
    } else if (arg === "--demo") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        const normalized = normalizeDemoScenario(next);
        if (normalized) {
          demoScenario = normalized;
          i++;
        } else {
          console.error(
            `Invalid --demo scenario "${next}". Expected ${DEMO_SCENARIOS.join("|")}.`,
          );
          process.exit(1);
        }
      } else {
        demoScenario = "full";
      }
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-v" || arg === "--version") {
      version = true;
    } else if ((arg === "-m" || arg === "--model") && argv[i + 1]) {
      model = argv[++i];
    } else if (arg === "--cwd" && argv[i + 1]) {
      cwd = argv[++i];
    } else if (arg === "--permission" && argv[i + 1]) {
      const val = argv[++i];
      if (val === "auto" || val === "read-only" || val === "default") {
        permissionMode = val;
      } else {
        console.error(`Invalid --permission value "${val}". Expected auto|read-only|default.`);
        process.exit(1);
      }
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  return { check, setup, resumeSessionId, demoScenario, help, version, model, cwd, permissionMode };
}

async function runCheck(config: ReturnType<typeof loadConfig>): Promise<void> {
  const providers = await detectProvidersWithAuth(config);
  console.log(`tio v${VERSION}`);
  console.log(`Session cwd:  ${config.cwd}`);
  console.log(`Repos root:   ${config.reposRoot ?? "not configured (run /setup)"}`);
  console.log(`GitHub:       ${config.github.username ? `@${config.github.username}` : "not configured (run /setup)"}`);
  console.log(`Onboarding:   ${config.onboardingCompleted ? "completed" : "pending (run /setup)"}`);
  const designCtx = loadDesignContext(config.cwd);
  console.log(`User config:  ${getUserConfigPath()}`);
  console.log(`Repo config:  ${getProjectConfigPath(config.cwd)}`);
  console.log(
    `Grammar:      ${designCtx.personalGrammarPath ? `personal (${designCtx.personalGrammarPath})` : `none (optional: ${getPersonalGrammarPath()})`}${designCtx.designDocPath ? ` · project (${designCtx.designDocPath})` : ""}`,
  );
  const rexEnv = detectRex();
  console.log(
    `Rex:          ${rexEnv.blockId ? `connected (block ${rexEnv.blockId})` : rexEnv.available ? `installed (${rexEnv.cliPath}, not in a Rex pane)` : "not installed"}`,
  );
  console.log("");
  console.log("Interactive Orchestrator (Anthropic API):");
  console.log(
    `  ANTHROPIC_API_KEY: ${config.orchestrator.apiKey ? `configured (${config.orchestrator.apiKeySource})` : "NOT SET"}`,
  );
  console.log(`  Model:             ${config.orchestrator.model}`);
  console.log(`  Base URL:          ${config.orchestrator.baseUrl}`);
  console.log("");
  console.log("Headless Subscription Runs (API keys stripped per provider):");
  for (const p of providers) {
    const excluded = p.enabled ? "" : " [excluded]";
    let status: string;
    if (p.authStatus === "authenticated") {
      const info = p.authDetail ? ` (${p.authDetail})` : "";
      status = `● signed in${info}${excluded}  [${p.resolvedPath}]`;
    } else if (p.authStatus === "unauthenticated") {
      status = `◐ not signed in${excluded}  [${p.resolvedPath}]`;
    } else if (p.authStatus === "unknown") {
      status = `● installed (auth unknown)${excluded}  [${p.resolvedPath}]`;
    } else {
      status = `○ "${p.binary}" not on PATH${excluded}`;
    }
    console.log(`  ${p.id.padEnd(8)} (${p.label.padEnd(14)}) ${status}`);
    if (p.enabled && (p.authStatus === "unauthenticated" || p.authStatus === "missing")) {
      console.log(`           ${p.authHint}`);
    }
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  printHelp();
  process.exit(0);
}
if (args.version) {
  console.log(VERSION);
  process.exit(0);
}

const config = loadConfig({
  cwd: args.cwd,
  model: args.model,
  permissionMode: args.permissionMode,
  allowDoppler: true,
});

if (args.check) {
  await runCheck(config);
  process.exit(0);
}

if (!process.stdout.isTTY) {
  console.error("tio requires an interactive TTY. Run `tio --check` for non-interactive diagnostics.");
  process.exit(1);
}

const app = new TioApp(config, {
  openSetup: args.setup,
  demoScenario: args.demoScenario,
  resumeSessionId: args.resumeSessionId,
});
app.start();
