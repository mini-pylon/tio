import dns from "node:dns/promises";
import net from "node:net";

export interface WebFetchResult {
  ok: true;
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title?: string;
  text: string;
  truncated: boolean;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 tio/0.1";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
  middot: "·",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g,
    (match, body: string) => {
      if (body.startsWith("#x") || body.startsWith("#X")) {
        const cp = Number.parseInt(body.slice(2), 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      if (body.startsWith("#")) {
        const cp = Number.parseInt(body.slice(1), 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? match;
    },
  );
}

/**
 * Converts HTML into clean, readable plain text with zero external dependencies.
 */
export function htmlToReadableText(html: string): {
  title?: string;
  text: string;
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim() || undefined
    : undefined;

  let body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)[^>]*>[\s\S]*?<\/\1>/gi, " ");

  // Preserve structural breaks before stripping tags
  body = body
    .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|main|header|footer|li|tr|h[1-6]|pre|blockquote|dd|dt)>/gi, "\n")
    .replace(/<(?:li)[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, " ");

  const decoded = decodeHtmlEntities(body);
  const lines = decoded
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim());

  const collapsed: string[] = [];
  for (const line of lines) {
    if (line === "" && (collapsed.length === 0 || collapsed[collapsed.length - 1] === "")) {
      continue;
    }
    collapsed.push(line);
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") {
    collapsed.pop();
  }

  return { title, text: collapsed.join("\n") };
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  const cleaned = ip.trim().toLowerCase();
  if (!cleaned) return true;
  if (net.isIPv4(cleaned)) {
    const parts = cleaned.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }
  if (net.isIPv6(cleaned)) {
    const mapped = cleaned.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateOrLoopbackIp(mapped[1]);
    if (cleaned === "::" || cleaned === "::1") return true;
    if (cleaned.startsWith("fc") || cleaned.startsWith("fd")) return true; // ULA
    if (/^fe[89ab]/.test(cleaned)) return true; // link-local fe80::/10
    return false;
  }
  return false;
}

export async function validatePublicFetchUrl(
  url: URL,
  options?: {
    skipDns?: boolean;
    lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>;
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      error: `Unsupported URL scheme "${url.protocol}". Only http and https are allowed.`,
    };
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return {
      ok: false,
      error: `Blocked non-public host "${url.hostname}". web_fetch only allows public HTTP/HTTPS hosts.`,
    };
  }
  if (net.isIP(host)) {
    if (isPrivateOrLoopbackIp(host)) {
      return {
        ok: false,
        error: `Blocked private/loopback IP "${host}". web_fetch only allows public HTTP/HTTPS hosts.`,
      };
    }
    return { ok: true };
  }
  if (options?.skipDns && !options?.lookupImpl) {
    return { ok: true };
  }
  try {
    const lookupFn =
      options?.lookupImpl ??
      ((h: string) => dns.lookup(h, { all: true }));
    const records = await lookupFn(host);
    if (!records || records.length === 0) {
      return { ok: false, error: `Could not resolve host "${url.hostname}".` };
    }
    for (const rec of records) {
      if (isPrivateOrLoopbackIp(rec.address)) {
        return {
          ok: false,
          error: `Blocked "${url.hostname}" (resolves to private/loopback IP ${rec.address}).`,
        };
      }
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `DNS lookup failed for "${url.hostname}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
): Promise<string> {
  if (!res.body) {
    return (await res.text()).slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value.byteLength >= remaining) {
        out += decoder.decode(value.subarray(0, remaining), { stream: false });
        total = maxBytes;
        await reader.cancel().catch(() => {});
        break;
      }
      out += decoder.decode(value, { stream: true });
      total += value.byteLength;
    }
    if (total < maxBytes) {
      out += decoder.decode();
    }
    return out;
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

export async function webFetch(
  rawUrl: string,
  options?: {
    maxChars?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>;
  },
): Promise<WebFetchResult | { ok: false; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: `Invalid URL: "${rawUrl}"` };
  }

  if (options?.signal?.aborted) {
    return { ok: false, error: `Fetch aborted for ${parsed.toString()}.` };
  }

  const skipDns = Boolean(options?.fetchImpl) && !options?.lookupImpl;
  const initialCheck = await validatePublicFetchUrl(parsed, {
    skipDns,
    lookupImpl: options?.lookupImpl,
  });
  if (!initialCheck.ok) {
    return initialCheck;
  }

  const timeoutMs = Math.max(2000, Math.min(30_000, options?.timeoutMs ?? 15_000));
  const maxChars = Math.max(500, Math.min(32_000, options?.maxChars ?? 14_000));
  const MAX_BODY_BYTES = 300_000;
  const MAX_REDIRECTS = 5;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (options?.signal?.aborted) {
    controller.abort();
  } else {
    options?.signal?.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  try {
    const fn = options?.fetchImpl ?? fetch;
    let currentUrl = parsed;
    let res: Response | null = null;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fn(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": DEFAULT_USER_AGENT,
          accept: "text/html, text/markdown, text/plain, application/json;q=0.9, */*;q=0.5",
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) break;
        if (hop >= MAX_REDIRECTS) {
          return { ok: false, error: `Too many redirects fetching ${parsed.toString()}.` };
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          return { ok: false, error: `Invalid redirect location "${location}".` };
        }
        const hopCheck = await validatePublicFetchUrl(nextUrl, {
          skipDns,
          lookupImpl: options?.lookupImpl,
        });
        if (!hopCheck.ok) return hopCheck;
        currentUrl = nextUrl;
        continue;
      }
      break;
    }

    if (!res) {
      return { ok: false, error: `Fetch failed for ${parsed.toString()}: empty response.` };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        error: `HTTP ${res.status} ${res.statusText} fetching ${currentUrl.toString()}`,
      };
    }

    const contentType = (res.headers.get("content-type") ?? "text/plain").toLowerCase();
    const rawText = await readResponseTextBounded(res, MAX_BODY_BYTES);

    let title: string | undefined;
    let extracted: string;
    if (contentType.includes("html")) {
      const converted = htmlToReadableText(rawText);
      title = converted.title;
      extracted = converted.text;
    } else {
      extracted = rawText.trim();
    }

    const truncated = extracted.length > maxChars;
    const text = truncated
      ? `${extracted.slice(0, maxChars)}\n\n[...truncated at ${maxChars} chars]`
      : extracted;

    return {
      ok: true,
      url: parsed.toString(),
      finalUrl: res.url || currentUrl.toString(),
      status: res.status,
      contentType: contentType.split(";")[0].trim(),
      title,
      text,
      truncated,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Fetch failed for ${parsed.toString()}: ${msg}` };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref.trim());
  try {
    const full = decoded.startsWith("//") ? `https:${decoded}` : decoded;
    const u = new URL(full, "https://duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg) return uddg;
    return u.toString();
  } catch {
    return decoded;
  }
}

export function parseDuckDuckGoHtml(
  html: string,
  maxResults = 6,
): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = [];
  const blocks = html.split(/class="result\b[^>]*>/i).slice(1);

  for (const block of blocks) {
    if (items.length >= maxResults) break;
    const linkMatch = block.match(
      /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!linkMatch) continue;
    const url = unwrapDuckDuckGoUrl(linkMatch[1]);
    const title = decodeHtmlEntities(linkMatch[2].replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim();
    if (!title || !url) continue;

    const snipMatch = block.match(
      /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i,
    );
    const snippet = snipMatch
      ? decodeHtmlEntities(snipMatch[1].replace(/<[^>]+>/g, ""))
          .replace(/\s+/g, " ")
          .trim()
      : "";

    items.push({ title, url, snippet });
  }

  return items;
}

export async function webSearch(
  query: string,
  options?: {
    maxResults?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  },
): Promise<
  | { ok: true; query: string; results: WebSearchResultItem[] }
  | { ok: false; error: string }
> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { ok: false, error: "Search query cannot be empty." };
  }

  if (options?.signal?.aborted) {
    return { ok: false, error: "Web search aborted." };
  }

  const maxResults = Math.max(1, Math.min(10, options?.maxResults ?? 6));
  const timeoutMs = Math.max(2000, Math.min(20_000, options?.timeoutMs ?? 12_000));
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (options?.signal?.aborted) {
    controller.abort();
  } else {
    options?.signal?.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  try {
    const fn = options?.fetchImpl ?? fetch;
    const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(trimmed)}`;
    const res = await fn(endpoint, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "user-agent": DEFAULT_USER_AGENT,
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      },
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        error: `Search request failed (HTTP ${res.status}).`,
      };
    }

    const html = await readResponseTextBounded(res, 300_000);
    if (/anomaly-modal|captcha|verify you are human/i.test(html)) {
      return {
        ok: false,
        error: "Search endpoint returned a human-verification challenge; try web_fetch on a direct URL instead.",
      };
    }

    const results = parseDuckDuckGoHtml(html, maxResults);
    return { ok: true, query: trimmed, results };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Web search failed: ${msg}` };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
  }
}
