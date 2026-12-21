import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TioSkillsConfig } from "./types.ts";

export type SkillScope = "project" | "global";

export interface SkillEntry {
  name: string;
  description: string;
  filePath: string;
  scope: SkillScope;
  sourceLabel: string;
  active: boolean;
}

export interface SkillRoot {
  dir: string;
  scope: SkillScope;
  sourceLabel: string;
}

export function getDefaultSkillRoots(cwd: string): SkillRoot[] {
  const home = os.homedir();
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  return [
    { dir: path.join(cwd, "skills"), scope: "project", sourceLabel: "project/skills" },
    { dir: path.join(cwd, ".agents", "skills"), scope: "project", sourceLabel: "project/.agents" },
    { dir: path.join(cwd, ".claude", "skills"), scope: "project", sourceLabel: "project/.claude" },
    { dir: path.join(xdg, "tio", "skills"), scope: "global", sourceLabel: "~/.config/tio" },
    { dir: path.join(home, ".gemini", "config", "skills"), scope: "global", sourceLabel: "~/.gemini" },
    { dir: path.join(home, ".agents", "skills"), scope: "global", sourceLabel: "~/.agents" },
    { dir: path.join(home, ".claude", "skills"), scope: "global", sourceLabel: "~/.claude" },
  ];
}

function unquoteYaml(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Lightweight zero-dependency frontmatter parser for SKILL.md files.
 * Supports single-line strings, quoted values, and folded/literal blocks (`>`, `>-`, `|`, `|-`).
 */
export function parseSkillFrontmatter(raw: string): {
  name?: string;
  description?: string;
} {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};

  const lines = match[1].split(/\r?\n/);
  let name: string | undefined;
  let description: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyMatch) continue;
    const key = keyMatch[1].toLowerCase();
    const rest = keyMatch[2].trim();

    if (key !== "name" && key !== "description") continue;

    if (rest === ">" || rest === ">-" || rest === "|" || rest === "|-") {
      const blockLines: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j];
        if (/^[ \t]+/.test(nextLine)) {
          blockLines.push(nextLine.trim());
          i = j;
        } else if (nextLine.trim() === "") {
          blockLines.push("");
          i = j;
        } else {
          break;
        }
      }
      const joined = blockLines.join(" ").replace(/\s+/g, " ").trim();
      if (key === "name" && joined) name = joined;
      if (key === "description" && joined) description = joined;
    } else {
      const cleaned = unquoteYaml(rest).replace(/\s+/g, " ").trim();
      if (key === "name" && cleaned) name = cleaned;
      if (key === "description" && cleaned) description = cleaned;
    }
  }

  return { name, description };
}

export function isSkillActive(
  scope: SkillScope,
  name: string,
  skillsConfig: TioSkillsConfig,
): boolean {
  const key = name.toLowerCase();
  const isDisabled = skillsConfig.disabled.some((n) => n.toLowerCase() === key);
  if (isDisabled) return false;
  if (scope === "project") return true;
  return skillsConfig.enabled.some((n) => n.toLowerCase() === key);
}

export function toggleSkillInConfig(
  skill: Pick<SkillEntry, "name" | "scope" | "active">,
  skillsConfig: TioSkillsConfig,
): TioSkillsConfig {
  const key = skill.name.toLowerCase();
  const nextActive = !skill.active;
  const enabled = skillsConfig.enabled.filter((n) => n.toLowerCase() !== key);
  const disabled = skillsConfig.disabled.filter((n) => n.toLowerCase() !== key);

  if (nextActive) {
    if (skill.scope === "global") {
      enabled.push(skill.name);
      enabled.sort((a, b) => a.localeCompare(b));
    }
  } else {
    if (skill.scope === "project") {
      disabled.push(skill.name);
      disabled.sort((a, b) => a.localeCompare(b));
    }
  }

  return { enabled, disabled };
}

export function discoverSkills(
  cwd: string,
  skillsConfig: TioSkillsConfig,
  roots: readonly SkillRoot[] = getDefaultSkillRoots(cwd),
): SkillEntry[] {
  const seen = new Set<string>();
  const found: SkillEntry[] = [];

  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const entryDir = path.join(root.dir, entry.name);
      const skillMdPath = path.join(entryDir, "SKILL.md");

      try {
        if (!fs.statSync(skillMdPath).isFile()) continue;
      } catch {
        continue;
      }

      let raw = "";
      try {
        const fd = fs.openSync(skillMdPath, "r");
        try {
          const buf = Buffer.alloc(4096);
          const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
          raw = buf.subarray(0, bytes).toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        continue;
      }

      const parsed = parseSkillFrontmatter(raw);
      const name = (parsed.name || entry.name).trim();
      const key = name.toLowerCase();
      if (!name || seen.has(key)) continue;
      seen.add(key);

      found.push({
        name,
        description: parsed.description || "(no description)",
        filePath: skillMdPath,
        scope: root.scope,
        sourceLabel: root.sourceLabel,
        active: isSkillActive(root.scope, name, skillsConfig),
      });
    }
  }

  return found.sort(
    (a, b) =>
      Number(b.active) - Number(a.active) ||
      Number(b.scope === "project") - Number(a.scope === "project") ||
      a.name.localeCompare(b.name),
  );
}

export function filterSkills(
  skills: readonly SkillEntry[],
  query: string,
): SkillEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...skills];
  return skills.filter(
    (s) =>
      s.name.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      s.scope.includes(q) ||
      s.sourceLabel.toLowerCase().includes(q),
  );
}

export function formatSkillsPromptSection(
  activeSkills: readonly SkillEntry[],
): string {
  if (activeSkills.length === 0) return "";
  const lines = activeSkills.map((s) => {
    const desc =
      s.description.length > 140
        ? `${s.description.slice(0, 139)}…`
        : s.description;
    return `- ${s.name} (${s.filePath}): ${desc}`;
  });
  return [
    "Active Local Skills (when a skill matches the request, read its SKILL.md via `file_read` before proceeding):",
    ...lines,
  ].join("\n");
}

export function estimateSkillsTokens(
  activeSkills: readonly SkillEntry[],
): number {
  const text = formatSkillsPromptSection(activeSkills);
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}
