import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalPath } from "./config.ts";
import type {
  ApiMessage,
  ChatEntry,
  ContentBlock,
  TokenUsage,
  ToolResultPart,
  WorkerRecord,
} from "./types.ts";

export interface SessionRecord {
  version: 1;
  id: string;
  cwd: string;
  repoName: string;
  branch?: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  turnCount: number;
  preview: string;
  usage: TokenUsage;
  history: ApiMessage[];
  chatEntries: ChatEntry[];
}

export interface SessionSummary {
  id: string;
  cwd: string;
  repoName: string;
  branch?: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  turnCount: number;
  preview: string;
  filePath: string;
}

export function getSessionsDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "tio", "sessions");
}

export function getHandoffsDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "tio", "handoffs");
}

export function createSessionId(now = Date.now()): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const rand = crypto.randomBytes(3).toString("hex");
  return `${stamp}-${rand}`;
}

function sanitizeToolResultPart(part: ToolResultPart): ToolResultPart {
  if (part.type === "image") {
    return { type: "text", text: "[image omitted from saved session]" };
  }
  return part;
}

function sanitizeContentBlock(block: ContentBlock): ContentBlock {
  if (block.type === "image") {
    return { type: "text", text: "[attached image omitted from saved session]" };
  }
  if (block.type === "tool_result" && Array.isArray(block.content)) {
    return {
      ...block,
      content: block.content.map(sanitizeToolResultPart),
    };
  }
  return block;
}

/**
 * Strips base64 image payloads from API history before persisting so session
 * files stay compact and fast to reload.
 */
export function sanitizeHistoryForPersistence(
  history: readonly ApiMessage[],
): ApiMessage[] {
  return history.map((msg) => {
    if (typeof msg.content === "string") {
      return { role: msg.role, content: msg.content };
    }
    return {
      role: msg.role,
      content: msg.content.map(sanitizeContentBlock),
    };
  });
}

export function deriveSessionPreview(chatEntries: readonly ChatEntry[]): string {
  const firstUser = chatEntries.find((e) => e.role === "user" && e.text.trim());
  if (!firstUser) return "(empty session)";
  const clean = firstUser.text.replace(/\s+/g, " ").trim();
  return clean.length > 90 ? `${clean.slice(0, 89)}…` : clean;
}

export function saveSession(
  record: SessionRecord,
  sessionsDir: string = getSessionsDir(),
): string {
  fs.mkdirSync(sessionsDir, { recursive: true });
  const safeId = record.id.replace(/[^A-Za-z0-9_.-]/g, "-");
  const filePath = path.join(sessionsDir, `${safeId}.json`);
  const tmpPath = path.join(
    sessionsDir,
    `.${safeId}.tmp-${process.pid}-${Date.now()}`,
  );

  const sanitized: SessionRecord = {
    ...record,
    version: 1,
    history: sanitizeHistoryForPersistence(record.history),
    chatEntries: record.chatEntries.map((e) => ({
      ...e,
      streaming: false,
    })),
  };

  try {
    fs.writeFileSync(tmpPath, JSON.stringify(sanitized, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return filePath;
}

export function loadSession(
  idOrPath: string,
  sessionsDir: string = getSessionsDir(),
): SessionRecord | null {
  const trimmed = idOrPath.trim();
  if (!trimmed) return null;

  const candidates: string[] = [];
  if (trimmed.endsWith(".json") && fs.existsSync(trimmed)) {
    candidates.push(trimmed);
  } else {
    const exact = path.join(sessionsDir, `${trimmed}.json`);
    if (fs.existsSync(exact)) {
      candidates.push(exact);
    } else if (fs.existsSync(sessionsDir)) {
      try {
        const files = fs
          .readdirSync(sessionsDir)
          .filter((f) => f.endsWith(".json") && !f.startsWith("."))
          .sort()
          .reverse();
        const match = files.find(
          (f) => f.startsWith(trimmed) || f.includes(trimmed),
        );
        if (match) candidates.push(path.join(sessionsDir, match));
      } catch {
        // ignore
      }
    }
  }

  for (const filePath of candidates) {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SessionRecord>;
      if (
        parsed &&
        parsed.version === 1 &&
        typeof parsed.id === "string" &&
        Array.isArray(parsed.history) &&
        Array.isArray(parsed.chatEntries)
      ) {
        return {
          version: 1,
          id: parsed.id,
          cwd: typeof parsed.cwd === "string" ? parsed.cwd : process.cwd(),
          repoName:
            typeof parsed.repoName === "string"
              ? parsed.repoName
              : path.basename(parsed.cwd || process.cwd()),
          branch: typeof parsed.branch === "string" ? parsed.branch : undefined,
          model:
            typeof parsed.model === "string" ? parsed.model : "claude-sonnet-4-6",
          createdAt:
            typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
          updatedAt:
            typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
          turnCount:
            typeof parsed.turnCount === "number"
              ? parsed.turnCount
              : parsed.chatEntries.filter((e) => e.role === "user").length,
          preview:
            typeof parsed.preview === "string"
              ? parsed.preview
              : deriveSessionPreview(parsed.chatEntries),
          usage: {
            inputTokens: parsed.usage?.inputTokens ?? 0,
            outputTokens: parsed.usage?.outputTokens ?? 0,
            cacheReadTokens: parsed.usage?.cacheReadTokens ?? 0,
            cacheCreationTokens: parsed.usage?.cacheCreationTokens ?? 0,
          },
          history: parsed.history,
          chatEntries: parsed.chatEntries.map((e) => ({
            ...e,
            streaming: false,
          })),
        };
      }
    } catch {
      // ignore corrupted file
    }
  }

  return null;
}

export function listSessions(
  currentCwd?: string,
  sessionsDir: string = getSessionsDir(),
  limit = 40,
): SessionSummary[] {
  let files: string[];
  try {
    files = fs
      .readdirSync(sessionsDir)
      .filter((f) => f.endsWith(".json") && !f.startsWith("."));
  } catch {
    return [];
  }

  const summaries: SessionSummary[] = [];
  for (const file of files) {
    const filePath = path.join(sessionsDir, file);
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SessionRecord>;
      if (!parsed || typeof parsed.id !== "string") continue;
      const entries = Array.isArray(parsed.chatEntries) ? parsed.chatEntries : [];
      const turnCount =
        typeof parsed.turnCount === "number"
          ? parsed.turnCount
          : entries.filter((e) => e.role === "user").length;
      if (turnCount === 0 && entries.length === 0) continue;

      const cwd = typeof parsed.cwd === "string" ? parsed.cwd : "";
      summaries.push({
        id: parsed.id,
        cwd,
        repoName:
          typeof parsed.repoName === "string"
            ? parsed.repoName
            : path.basename(cwd) || "workspace",
        branch: typeof parsed.branch === "string" ? parsed.branch : undefined,
        model: typeof parsed.model === "string" ? parsed.model : "",
        createdAt:
          typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
        updatedAt:
          typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
        turnCount,
        preview:
          typeof parsed.preview === "string"
            ? parsed.preview
            : deriveSessionPreview(entries),
        filePath,
      });
    } catch {
      // skip invalid file
    }
  }

  const targetCanon = currentCwd ? canonicalPath(currentCwd) : null;
  summaries.sort((a, b) => {
    if (targetCanon) {
      const aMatch = a.cwd ? canonicalPath(a.cwd) === targetCanon : false;
      const bMatch = b.cwd ? canonicalPath(b.cwd) === targetCanon : false;
      if (aMatch !== bMatch) return Number(bMatch) - Number(aMatch);
    }
    return b.updatedAt - a.updatedAt;
  });

  return summaries.slice(0, limit);
}

export function formatRelativeSessionTime(ts: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d ago`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function writeHandoffFile(
  snapshot: {
    id: string;
    cwd: string;
    branch?: string;
    model: string;
    chatEntries: readonly ChatEntry[];
    workers?: readonly WorkerRecord[];
    usage?: TokenUsage;
  },
  handoffsDir: string = getHandoffsDir(),
): string {
  fs.mkdirSync(handoffsDir, { recursive: true });
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const dateTag = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const repoSlug = (path.basename(snapshot.cwd) || "workspace")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "workspace";
  const shortId = snapshot.id.slice(-6).replace(/[^A-Za-z0-9]/g, "") || "handoff";
  const filePath = path.join(handoffsDir, `${dateTag}-${repoSlug}-${shortId}.md`);

  const userTurns = snapshot.chatEntries.filter((e) => e.role === "user");
  const assistantTurns = snapshot.chatEntries.filter((e) => e.role === "assistant");
  const toolSummaries = snapshot.chatEntries.filter((e) => e.role === "tool");

  const lines: string[] = [
    `# tio Handoff — ${path.basename(snapshot.cwd) || snapshot.cwd}`,
    "",
    `- **Session ID:** \`${snapshot.id}\``,
    `- **Resume command:** \`tio --resume ${snapshot.id}\``,
    `- **Workspace:** \`${snapshot.cwd}\``,
    ...(snapshot.branch ? [`- **Branch:** \`${snapshot.branch}\``] : []),
    `- **Model:** \`${snapshot.model}\``,
    `- **Saved:** ${now.toISOString()}`,
    `- **Turns:** ${userTurns.length} user · ${assistantTurns.length} assistant`,
    "",
  ];

  if (snapshot.workers && snapshot.workers.length > 0) {
    lines.push("## Runs", "");
    for (const w of snapshot.workers) {
      const role = w.role ? ` [${w.role}]` : "";
      const wt = w.branch ? ` · branch \`${w.branch}\`` : "";
      const diff = w.diffSummary ? ` · ${w.diffSummary}` : "";
      lines.push(`- **${w.id}** (${w.provider}${role}) — ${w.name} — \`${w.status}\`${wt}${diff}`);
    }
    lines.push("");
  }

  if (toolSummaries.length > 0) {
    lines.push("## Recent Actions", "");
    for (const t of toolSummaries.slice(-12)) {
      lines.push(`- ${t.meta === "error" ? "✗" : "✓"} ${t.text}`);
    }
    lines.push("");
  }

  lines.push("## Conversation", "");
  const relevant = snapshot.chatEntries
    .filter((e) => e.role === "user" || e.role === "assistant")
    .slice(-16);

  if (relevant.length === 0) {
    lines.push("_No conversation turns recorded yet._", "");
  } else {
    for (const entry of relevant) {
      const heading = entry.role === "user" ? "### User" : "### tio";
      const body =
        entry.text.length > 1600
          ? `${entry.text.slice(0, 1599)}…`
          : entry.text;
      lines.push(heading, "", body.trim(), "");
    }
  }

  fs.writeFileSync(filePath, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
  return filePath;
}
