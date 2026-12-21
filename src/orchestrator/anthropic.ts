import type {
  ApiMessage,
  ContentBlock,
  TokenUsage,
  ToolDefinition,
} from "../types.ts";

export interface StreamMessageParams {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens: number;
  system: string;
  messages: ApiMessage[];
  tools?: ToolDefinition[];
  signal?: AbortSignal;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  onTextDelta?: (delta: string) => void;
  onToolUseStart?: (tool: { id: string; name: string }) => void;
  onToolInputDelta?: (tool: {
    id: string;
    name: string;
    bytes: number;
    partialJson: string;
    delta: string;
  }) => void;
  fetchImpl?: typeof fetch;
}

export interface StreamMessageResult {
  content: ContentBlock[];
  stopReason: string;
  usage: TokenUsage;
}

interface PendingBlock {
  type: "text" | "tool_use";
  text?: string;
  id?: string;
  name?: string;
  inputJson?: string;
}

function formatFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const c = cause as { code?: string; message?: string };
    const detail = [c.code, c.message].filter(Boolean).join(": ");
    if (detail && !err.message.includes(detail)) {
      return `${err.message} (${detail})`;
    }
  }
  return err.message;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 529;
}

export async function streamAnthropicMessage(
  params: StreamMessageParams,
): Promise<StreamMessageResult> {
  const url = `${params.baseUrl.replace(/\/+$/, "")}/v1/messages`;
  const body: Record<string, unknown> = {
    model: params.model,
    max_tokens: params.maxTokens,
    system: params.system,
    messages: params.messages,
    stream: true,
  };
  if (params.tools && params.tools.length > 0) {
    body.tools = params.tools;
  }

  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const serializedBody = JSON.stringify(body);
  const connectTimeoutMs = Math.max(1000, params.connectTimeoutMs ?? 45_000);
  const idleTimeoutMs = Math.max(1000, params.idleTimeoutMs ?? 90_000);

  const linkSignal = (timeoutMs: number, reason: string) => {
    const ctrl = new AbortController();
    const onParentAbort = () => ctrl.abort(params.signal?.reason ?? new Error("Aborted"));
    if (params.signal?.aborted) {
      ctrl.abort(params.signal.reason ?? new Error("Aborted"));
    } else {
      params.signal?.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = setTimeout(() => ctrl.abort(new Error(reason)), timeoutMs);
    timer.unref();
    return {
      signal: ctrl.signal,
      cleanup: () => {
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onParentAbort);
      },
    };
  };

  let res: Response | null = null;
  const maxAttempts = 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const reqTimeout = linkSignal(
      connectTimeoutMs,
      `Anthropic request timed out after ${Math.round(connectTimeoutMs / 1000)}s`,
    );
    try {
      const candidate = await fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": params.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: serializedBody,
        signal: reqTimeout.signal,
      });
      reqTimeout.cleanup();
      if (!candidate.ok && isRetryableStatus(candidate.status) && attempt < maxAttempts) {
        await candidate.body?.cancel().catch(() => {});
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      res = candidate;
      break;
    } catch (err) {
      reqTimeout.cleanup();
      if (params.signal?.aborted) throw err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      throw new Error(`Anthropic request failed: ${formatFetchError(err)}`);
    }
  }

  if (!res) {
    throw new Error("Anthropic request failed: no response received.");
  }

  if (!res.ok) {
    let errBody = "";
    try {
      const errTimer = setTimeout(() => {
        void res!.body?.cancel().catch(() => {});
      }, 10_000);
      errTimer.unref();
      try {
        errBody = (await res.text()).slice(0, 16_384);
      } finally {
        clearTimeout(errTimer);
      }
    } catch {
      // ignore
    }
    let detail = errBody;
    try {
      const parsed = JSON.parse(errBody) as { error?: { message?: string } };
      if (parsed?.error?.message) {
        detail = parsed.error.message;
      }
    } catch {
      // keep raw text
    }
    throw new Error(`Anthropic API error (${res.status}): ${detail || res.statusText}`);
  }

  if (!res.body) {
    throw new Error("Anthropic API returned an empty response body.");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = "";

  const blocks = new Map<number, PendingBlock>();
  const usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
  let stopReason: string | null = null;
  let sawMessageStop = false;

  const processEvent = (rawEvent: string): void => {
    const lines = rawEvent.split(/\r?\n/);
    let eventName = "";
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith(":")) continue; // SSE comment / keepalive
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) return;
    const dataStr = dataLines.join("\n");
    if (!dataStr || dataStr === "[DONE]") return;

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(dataStr);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Expected JSON object");
      }
      payload = parsed as Record<string, unknown>;
    } catch (err) {
      throw new Error(
        `Anthropic stream returned malformed JSON event (${err instanceof Error ? err.message : String(err)}).`,
      );
    }

    const type = (typeof payload.type === "string" ? payload.type : eventName) || "";

    if (type === "message_stop") {
      sawMessageStop = true;
      return;
    }

    if (type === "error") {
      const errObj = payload.error as Record<string, unknown> | undefined;
      const msg =
        typeof errObj?.message === "string"
          ? errObj.message
          : JSON.stringify(payload);
      throw new Error(`Anthropic stream error: ${msg}`);
    }

    if (type === "message_start") {
      const msg = payload.message as Record<string, unknown> | undefined;
      const u = msg?.usage as Record<string, unknown> | undefined;
      if (u) {
        if (typeof u.input_tokens === "number") usage.inputTokens += u.input_tokens;
        if (typeof u.output_tokens === "number") usage.outputTokens += u.output_tokens;
        if (typeof u.cache_read_input_tokens === "number") {
          usage.cacheReadTokens += u.cache_read_input_tokens;
        }
        if (typeof u.cache_creation_input_tokens === "number") {
          usage.cacheCreationTokens += u.cache_creation_input_tokens;
        }
      }
      return;
    }

    if (type === "content_block_start") {
      const idx = typeof payload.index === "number" ? payload.index : blocks.size;
      const cb = payload.content_block as Record<string, unknown> | undefined;
      if (!cb) return;
      if (cb.type === "text") {
        const initial = typeof cb.text === "string" ? cb.text : "";
        blocks.set(idx, { type: "text", text: initial });
        if (initial) params.onTextDelta?.(initial);
      } else if (cb.type === "tool_use") {
        const id = typeof cb.id === "string" ? cb.id : `tool_${idx}`;
        const name = typeof cb.name === "string" ? cb.name : "unknown";
        blocks.set(idx, {
          type: "tool_use",
          id,
          name,
          inputJson: "",
        });
        params.onToolUseStart?.({ id, name });
      }
      return;
    }

    if (type === "content_block_delta") {
      const idx = typeof payload.index === "number" ? payload.index : -1;
      const block = blocks.get(idx);
      const delta = payload.delta as Record<string, unknown> | undefined;
      if (!block || !delta) return;

      if (delta.type === "text_delta" && typeof delta.text === "string") {
        block.text = (block.text ?? "") + delta.text;
        params.onTextDelta?.(delta.text);
      } else if (
        delta.type === "input_json_delta" &&
        typeof delta.partial_json === "string"
      ) {
        block.inputJson = (block.inputJson ?? "") + delta.partial_json;
        params.onToolInputDelta?.({
          id: block.id ?? `tool_${idx}`,
          name: block.name ?? "unknown",
          bytes: block.inputJson.length,
          partialJson: block.inputJson,
          delta: delta.partial_json,
        });
      }
      return;
    }

    if (type === "message_delta") {
      const delta = payload.delta as Record<string, unknown> | undefined;
      if (typeof delta?.stop_reason === "string") {
        stopReason = delta.stop_reason;
      }
      const u = payload.usage as Record<string, unknown> | undefined;
      if (u && typeof u.output_tokens === "number") {
        // Anthropic message_delta reports cumulative output_tokens for the message
        usage.outputTokens = Math.max(usage.outputTokens, u.output_tokens);
      }
    }
  };

  const drainEvents = (): void => {
    while (true) {
      const match = sseBuffer.match(/\r?\n\r?\n/);
      if (!match || match.index === undefined) break;
      const rawEvent = sseBuffer.slice(0, match.index);
      sseBuffer = sseBuffer.slice(match.index + match[0].length);
      if (rawEvent.trim()) {
        processEvent(rawEvent);
      }
    }
  };

  const readWithIdleTimeout = async (): Promise<{ done: boolean; value?: Uint8Array }> => {
    if (params.signal?.aborted) {
      throw new Error("Anthropic stream aborted.");
    }
    let idleTimer: NodeJS.Timeout | null = null;
    let onAbort: (() => void) | null = null;
    try {
      return await new Promise<{ done: boolean; value?: Uint8Array }>((resolve, reject) => {
        idleTimer = setTimeout(() => {
          reject(
            new Error(
              `Anthropic stream stalled (no data received for ${Math.round(idleTimeoutMs / 1000)}s).`,
            ),
          );
        }, idleTimeoutMs);
        idleTimer.unref();

        onAbort = () => reject(new Error("Anthropic stream aborted."));
        params.signal?.addEventListener("abort", onAbort, { once: true });

        reader.read().then(resolve, reject);
      });
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (onAbort) params.signal?.removeEventListener("abort", onAbort);
    }
  };

  try {
    while (true) {
      const { done, value } = await readWithIdleTimeout();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      drainEvents();
    }

    sseBuffer += decoder.decode();
    drainEvents();
    if (sseBuffer.trim()) {
      processEvent(sseBuffer);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore if already released
    }
  }

  if (!sawMessageStop && !stopReason) {
    throw new Error(
      "Anthropic stream ended prematurely before completion (missing message_stop / stop_reason).",
    );
  }

  const orderedIndices = Array.from(blocks.keys()).sort((a, b) => a - b);
  const content: ContentBlock[] = [];

  for (const idx of orderedIndices) {
    const b = blocks.get(idx);
    if (!b) continue;
    if (b.type === "text") {
      content.push({ type: "text", text: b.text ?? "" });
    } else if (b.type === "tool_use") {
      let parsedInput: Record<string, unknown> = {};
      if (b.inputJson && b.inputJson.trim()) {
        try {
          const parsed = JSON.parse(b.inputJson);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("tool input must be a JSON object");
          }
          parsedInput = parsed as Record<string, unknown>;
        } catch (err) {
          throw new Error(
            `Anthropic stream returned incomplete or invalid tool input JSON for "${b.name ?? "unknown"}" (${err instanceof Error ? err.message : String(err)}).`,
          );
        }
      }
      content.push({
        type: "tool_use",
        id: b.id ?? `tool_${idx}`,
        name: b.name ?? "unknown",
        input: parsedInput,
      });
    }
  }

  return { content, stopReason: stopReason ?? "end_turn", usage };
}
