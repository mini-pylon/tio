export function tryParseJson(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

export function compactSummary(value: unknown, maxLen = 120): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") {
    const single = value.replace(/\s+/g, " ").trim();
    return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
  }
  try {
    const str = JSON.stringify(value);
    return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
  } catch {
    return String(value);
  }
}

export function extractTextField(obj: Record<string, unknown>): string {
  const directKeys = ["text", "content", "delta", "message", "output", "result"];
  for (const key of directKeys) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  return "";
}
