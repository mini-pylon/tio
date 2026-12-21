import type { TioFeaturesConfig } from "../types.ts";

export type CommandCategory = "All" | "Runs" | "Session" | "Model";

export const COMMAND_CATEGORIES: readonly CommandCategory[] = [
  "All",
  "Runs",
  "Session",
  "Model",
] as const;

export interface SlashCommandDef {
  name: string;
  usage: string;
  description: string;
  category: Exclude<CommandCategory, "All">;
  /** When true, selecting from picker inserts `/name ` into composer instead of running immediately */
  takesArgs?: boolean;
  requiresFeature?: "bench" | "studio" | "bench+studio";
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  {
    name: "config",
    usage: "/config",
    description: "toggle UI & session settings (direct edits, footer, voice, motion, defaults)",
    category: "Session",
  },
  {
    name: "edits",
    usage: "/edits [on|off]",
    description: "toggle direct file_edit/file_write tools (0 tokens when off)",
    category: "Model",
  },
  {
    name: "web",
    usage: "/web [on|off]",
    description: "toggle web_fetch & web_search tools (0 tokens when off)",
    category: "Model",
  },
  {
    name: "skills",
    usage: "/skills",
    description: "browse and toggle individual local SKILL.md skills with live token cost",
    category: "Session",
  },
  {
    name: "review",
    usage: "/review [base-ref]",
    description: "launch a read-only cross-family code & craft review on current diff",
    category: "Runs",
  },
  {
    name: "sweep",
    usage: "/sweep <lens> [scope]",
    description: "fan out a read-only defect sweep (races, a11y, overflow, errors, security, copy)",
    category: "Runs",
    takesArgs: true,
  },
  {
    name: "shots",
    usage: "/shots <dir|glob> [prompt]",
    description: "compare a folder or glob of screenshots in one visual pass",
    category: "Session",
    takesArgs: true,
  },
  {
    name: "knobs",
    usage: "/knobs [bench|apply|revert]",
    description: "diff knobs.values.json, open live Knobs Bench, or bake deltas into source",
    category: "Session",
    requiresFeature: "studio",
  },
  {
    name: "bench",
    usage: "/bench",
    description: "open or focus the persistent second-pane Bench beside chat",
    category: "Session",
    requiresFeature: "bench",
  },
  {
    name: "doc",
    usage: "/doc [file|dir]",
    description: "open a Markdown doc or plan in the Bench pane with live comment → tio loop",
    category: "Session",
    requiresFeature: "bench",
  },
  {
    name: "diff",
    usage: "/diff [run-id|ref]",
    description: "open working-tree, ref, or Run worktree diff in the Bench pane",
    category: "Runs",
    requiresFeature: "bench",
  },
  {
    name: "image",
    usage: "/image [file|dir|glob]",
    description: "review screenshots/images inline (Kitty Graphics + split compare + notes) in Bench",
    category: "Session",
    requiresFeature: "bench",
  },
  {
    name: "compare",
    usage: "/compare [R1] [R2]",
    description: "compare two parallel Runs side by side in the Bench pane",
    category: "Runs",
    requiresFeature: "bench",
  },
  {
    name: "eval-view",
    usage: "/eval-view",
    description: "inspect the latest studio_eval findings checklist in the Bench pane",
    category: "Session",
    requiresFeature: "bench+studio",
  },
  {
    name: "resume",
    usage: "/resume [session-id]",
    description: "restore a saved tio conversation from ~/.config/tio/sessions",
    category: "Session",
  },
  {
    name: "handoff",
    usage: "/handoff",
    description: "write a clean markdown handoff snapshot to ~/.config/tio/handoffs",
    category: "Session",
  },
  {
    name: "dev",
    usage: "/dev [command]",
    description: "launch project dev server in a Rex split with port-collision check",
    category: "Session",
  },
  {
    name: "setup",
    usage: "/setup",
    description: "run onboarding wizard (repos root, GitHub, API key, providers)",
    category: "Session",
  },
  {
    name: "repo",
    usage: "/repo [name|path]",
    description: "switch active session directory from your repos root",
    category: "Session",
  },
  {
    name: "help",
    usage: "/help",
    description: "show available slash commands",
    category: "Session",
  },
  {
    name: "runs",
    usage: "/runs",
    description: "list headless runs and preview live output (↓)",
    category: "Runs",
  },
  {
    name: "spawn",
    usage: "/spawn <claude|codex|grok> <prompt>",
    description: "launch a headless subscription run directly",
    category: "Runs",
    takesArgs: true,
  },
  {
    name: "inspect",
    usage: "/inspect <run-id>",
    description: "open full live output view for a run (e.g. R1)",
    category: "Runs",
    takesArgs: true,
  },
  {
    name: "pop",
    usage: "/pop [run-id|command]",
    description: "pop a run's live log or command into a Rex split pane beside tio",
    category: "Runs",
    takesArgs: true,
  },
  {
    name: "float",
    usage: "/float <command>",
    description: "open a transient Rex floating layer running a command",
    category: "Session",
    takesArgs: true,
  },
  {
    name: "banner",
    usage: "/banner",
    description: "open the interactive 3D Boot Graphic Studio in a Rex split pane",
    category: "Session",
  },
  {
    name: "spinner",
    usage: "/spinner",
    description: "open the interactive Activity Indicator Studio in a Rex split pane",
    category: "Session",
  },
  {
    name: "kill",
    usage: "/kill <run-id|all>",
    description: "stop an active run or all runs",
    category: "Runs",
    takesArgs: true,
  },
  {
    name: "providers",
    usage: "/providers",
    description: "show subscription CLIs (claude, codex, grok) and auth status",
    category: "Runs",
  },
  {
    name: "model",
    usage: "/model [id]",
    description: "show or switch the Anthropic API orchestrator model",
    category: "Model",
    takesArgs: true,
  },
  {
    name: "demo",
    usage: "/demo [full|tools|runs|stream|stop]",
    description: "simulate live tools, runs, and streaming UI flows",
    category: "Session",
    takesArgs: true,
  },
  {
    name: "clear",
    usage: "/clear",
    description: "start a fresh conversation while keeping active runs",
    category: "Session",
  },
  {
    name: "quit",
    usage: "/quit",
    description: "stop active runs and exit tio",
    category: "Session",
  },
];

export function isSlashCommandEnabled(
  cmd: SlashCommandDef,
  features?: TioFeaturesConfig,
): boolean {
  if (!cmd.requiresFeature) return true;
  if (!features) return false;
  if (cmd.requiresFeature === "bench") return features.bench;
  if (cmd.requiresFeature === "studio") return features.studio;
  return features.bench && features.studio;
}

export function filterSlashCommands(
  query: string,
  category: CommandCategory = "All",
  features?: TioFeaturesConfig,
): SlashCommandDef[] {
  const q = query.trim().replace(/^\//, "").toLowerCase();
  const filtered = SLASH_COMMANDS.filter((cmd) => {
    if (!isSlashCommandEnabled(cmd, features)) return false;
    if (category !== "All" && cmd.category !== category) return false;
    if (!q) return true;
    return (
      cmd.name.toLowerCase().includes(q) ||
      cmd.description.toLowerCase().includes(q) ||
      cmd.category.toLowerCase().includes(q)
    );
  }).map((cmd) => {
    if (features?.studio && cmd.name === "spawn") {
      return { ...cmd, usage: "/spawn <claude|codex|grok|google> <prompt>" };
    }
    if (features?.studio && cmd.name === "providers") {
      return {
        ...cmd,
        description: "show subscription CLIs (claude, codex, grok, google) and auth status",
      };
    }
    return cmd;
  });

  if (!q) return filtered;

  const rank = (cmd: SlashCommandDef): number => {
    const name = cmd.name.toLowerCase();
    if (name === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.includes(q)) return 2;
    return 3;
  };

  return [...filtered].sort((a, b) => rank(a) - rank(b));
}
