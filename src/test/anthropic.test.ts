import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../config.ts";
import { describePreparingToolLabel } from "../orchestrator/activity.ts";
import { OrchestratorAgent } from "../orchestrator/agent.ts";
import { streamAnthropicMessage } from "../orchestrator/anthropic.ts";
import { hasLiveActivity } from "../tui/layout.ts";
import { WorkerManager } from "../workers/manager.ts";

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("streamAnthropicMessage parses text deltas, tool_use blocks, and token usage", async () => {
  const sseChunks = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: { usage: { input_tokens: 120, output_tokens: 0 } },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Spawning " },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "workers." },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "toolu_1", name: "spawn_worker" },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"provider":"codex",' },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '"prompt":"check tests"}' },
    })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 45 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];

  let capturedUrl = "";
  let capturedApiKey = "";
  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    const headers = init?.headers as Record<string, string>;
    capturedApiKey = headers["x-api-key"];
    return makeSseResponse(sseChunks);
  };

  const streamed: string[] = [];
  const result = await streamAnthropicMessage({
    apiKey: "sk-ant-test",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4-6",
    maxTokens: 1024,
    system: "test",
    messages: [{ role: "user", content: "hi" }],
    onTextDelta: (d) => streamed.push(d),
    fetchImpl: mockFetch,
  });

  assert.equal(capturedUrl, "https://api.anthropic.com/v1/messages");
  assert.equal(capturedApiKey, "sk-ant-test");
  assert.equal(streamed.join(""), "Spawning workers.");
  assert.equal(result.stopReason, "tool_use");
  assert.equal(result.usage.inputTokens, 120);
  assert.equal(result.usage.outputTokens, 45);
  assert.equal(result.content.length, 2);
  assert.deepEqual(result.content[0], { type: "text", text: "Spawning workers." });
  assert.deepEqual(result.content[1], {
    type: "tool_use",
    id: "toolu_1",
    name: "spawn_worker",
    input: { provider: "codex", prompt: "check tests" },
  });
});

test("OrchestratorAgent runs full tool-use loop: spawn_run -> wait_for_runs -> final answer", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-orch-"));
  const fakeGrok = path.join(tmpDir, "fake-grok");
  fs.writeFileSync(
    fakeGrok,
    `#!${process.execPath}\nconsole.log(JSON.stringify({ type: "result", text: "Grok found 0 bugs." }));\n`,
    { mode: 0o755 },
  );

  try {
    const config = loadConfig({ cwd: tmpDir });
    config.orchestrator.apiKey = "sk-ant-orchestrator-test";
    config.providers.grok.command = fakeGrok;

    const workers = new WorkerManager(config);

    let turn = 0;
    const mockFetch: typeof fetch = async (_input, init) => {
      turn++;
      if (turn === 1) {
        return makeSseResponse([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 100 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "spawn_run" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"provider":"grok","prompt":"scan for bugs"}' } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } })}\n\n`,
        ]);
      }
      if (turn === 2) {
        return makeSseResponse([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 150 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t2", name: "wait_for_runs" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"run_ids":["R1"]}' } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 15 } })}\n\n`,
        ]);
      }

      // Turn 3: verify the tool_result contained Grok's worker output!
      const reqBody = JSON.parse(String(init?.body)) as { messages: Array<{ content: unknown }> };
      const lastMsg = JSON.stringify(reqBody.messages[reqBody.messages.length - 1]);
      assert.match(lastMsg, /Grok found 0 bugs\./);

      return makeSseResponse([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 200 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Grok completed with 0 bugs." } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } })}\n\n`,
      ]);
    };

    const agent = new OrchestratorAgent(config, workers, { fetchImpl: mockFetch });
    await agent.sendUserMessage("Have grok scan for bugs");

    assert.equal(turn, 3);
    assert.equal(agent.usage.inputTokens, 450);
    assert.equal(agent.usage.outputTokens, 45);
    assert.equal(workers.list().length, 1);
    assert.equal(workers.list()[0].status, "completed");
    assert.equal(workers.list()[0].finalOutput, "Grok found 0 bugs.");

    const assistantMessages = agent
      .getChatEntries()
      .filter((e) => e.role === "assistant");
    assert.equal(assistantMessages[assistantMessages.length - 1]?.text, "Grok completed with 0 bugs.");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("streamAnthropicMessage retries once on transient fetch failure and surfaces cause on persistent error", async () => {
  // 1. Transient failure on attempt 1 -> automatic retry succeeds on attempt 2
  let attempts = 0;
  const flakyFetch: typeof fetch = async () => {
    attempts++;
    if (attempts === 1) {
      const err = new TypeError("fetch failed") as TypeError & { cause?: unknown };
      err.cause = { code: "ECONNRESET", message: "socket hang up" };
      throw err;
    }
    return makeSseResponse([
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "recovered" } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`,
    ]);
  };

  const ok = await streamAnthropicMessage({
    apiKey: "sk-ant-test",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4-6",
    maxTokens: 128,
    system: "test",
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: flakyFetch,
  });
  assert.equal(attempts, 2);
  assert.deepEqual(ok.content[0], { type: "text", text: "recovered" });

  // 2. Persistent failure surfaces underlying cause and rolls back OrchestratorAgent history
  const config = loadConfig();
  config.orchestrator.apiKey = "sk-ant-test";
  const workers = new WorkerManager(config);

  let sentMessageCounts: number[] = [];
  let failOnce = true;
  const failThenPass: typeof fetch = async (_url, init) => {
    const parsed = JSON.parse(String(init?.body)) as { messages: unknown[] };
    sentMessageCounts.push(parsed.messages.length);
    if (failOnce) {
      const err = new TypeError("fetch failed") as TypeError & { cause?: unknown };
      err.cause = { code: "ECONNRESET", message: "connection reset" };
      throw err;
    }
    return makeSseResponse([
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "clean retry" } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`,
    ]);
  };

  const agent = new OrchestratorAgent(config, workers, { fetchImpl: failThenPass });
  await agent.sendUserMessage("first try");
  const errEntry = agent.getChatEntries().find((e) => e.role === "error");
  assert.ok(errEntry);
  assert.match(errEntry.text, /ECONNRESET/);

  // Next send must only have 1 message (not 2 stacked user messages from failed first try)
  failOnce = false;
  sentMessageCounts = [];
  await agent.sendUserMessage("second try");
  assert.deepEqual(sentMessageCounts, [1]);
});

test("streamAnthropicMessage handles CRLF framing and rejects premature EOF or malformed tool JSON", async () => {
  // 1. Valid CRLF-delimited SSE stream split across chunk boundaries
  const crlfChunks = [
    `event: message_start\r\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 12 } } })}\r\n\r`,
    `\nevent: content_block_start\r\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\r\n\r\n`,
    `event: content_block_delta\r\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello crlf" } })}\r\n\r\n`,
    `event: message_delta\r\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\r\n\r\n`,
    `event: message_stop\r\ndata: ${JSON.stringify({ type: "message_stop" })}\r\n\r\n`,
  ];
  const crlfRes = await streamAnthropicMessage({
    apiKey: "sk-ant-test",
    baseUrl: "https://api.anthropic.com",
    model: "claude-sonnet-4-6",
    maxTokens: 128,
    system: "test",
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: async () => makeSseResponse(crlfChunks),
  });
  assert.deepEqual(crlfRes.content, [{ type: "text", text: "hello crlf" }]);

  // 2. Premature EOF (no message_delta / message_stop) must reject instead of returning partial text
  await assert.rejects(
    () =>
      streamAnthropicMessage({
        apiKey: "sk-ant-test",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-6",
        maxTokens: 128,
        system: "test",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () =>
          makeSseResponse([
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "cut off mid" } })}\n\n`,
          ]),
      }),
    /prematurely/i,
  );

  // 3. Truncated / malformed tool_use input JSON must reject instead of fabricating { _raw }
  await assert.rejects(
    () =>
      streamAnthropicMessage({
        apiKey: "sk-ant-test",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet-4-6",
        maxTokens: 128,
        system: "test",
        messages: [{ role: "user", content: "hi" }],
        fetchImpl: async () =>
          makeSseResponse([
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "read_file" } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path": "unterminated' } })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ]),
      }),
    /tool input JSON/i,
  );
});

test("OrchestratorAgent surfaces granular live activity labels while streaming tool_use arguments", async () => {
  const cfg = loadConfig();
  cfg.orchestrator.apiKey = "sk-ant-test";
  const workers = new WorkerManager(cfg);

  const observedLabels: string[][] = [];
  let releaseToolStream: (() => void) | null = null;
  let turn = 0;

  const mockFetch: typeof fetch = async () => {
    turn++;
    if (turn === 1) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 50 } } })}\n\n` +
                `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
                `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Here's the plan:" } })}\n\n` +
                `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t_bench", name: "bench_open" } })}\n\n` +
                `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"surface":"doc","title":"Knobs + Plank Plan","markdown":"## Spacing Rhythm\\n- gap\\n- lead\\n' } })}\n\n`,
            ),
          );
          releaseToolStream = () => {
            controller.enqueue(
              encoder.encode(
                `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '## Minimal Plank Check\\n- contrast\\n- overflow"}' } })}\n\n` +
                  `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 60 } })}\n\n` +
                  `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
              ),
            );
            controller.close();
          };
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }

    return makeSseResponse([
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 60 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Opened in bench." } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ]);
  };

  const agent = new OrchestratorAgent(cfg, workers, {
    fetchImpl: mockFetch,
    bench: {
      openSurface: async () => ({ ok: true, detail: "Opened doc in bench." }),
    },
  });

  agent.on("change", () => {
    const labels = agent.getActiveToolLabels();
    if (labels.length > 0) {
      observedLabels.push([...labels]);
      if (
        labels.some((l) => l.includes("Knobs + Plank Plan") && l.includes("Spacing Rhythm")) &&
        releaseToolStream
      ) {
        const fn = releaseToolStream;
        releaseToolStream = null;
        setImmediate(fn);
      }
    }
  });

  await agent.sendUserMessage("Propose a knobs panel");

  const flat = observedLabels.flat();
  assert.ok(
    flat.some((l) => l === "Drafting bench surface"),
    `expected initial bench drafting label, saw: ${JSON.stringify(flat)}`,
  );
  assert.ok(
    flat.some((l) => l.includes("Drafting Knobs + Plank Plan · Spacing Rhythm · 3 lines")),
    `expected section + line count during first chunk, saw: ${JSON.stringify(flat)}`,
  );
  assert.ok(
    flat.some((l) => l.includes("Drafting Knobs + Plank Plan · Minimal Plank Check · 6 lines")),
    `expected updated section heading during second chunk, saw: ${JSON.stringify(flat)}`,
  );

  // Never flashes a half-typed heading or half-typed title before completion
  assert.equal(
    describePreparingToolLabel(
      "bench_open",
      80,
      '{"surface":"doc","title":"Knobs + Pl',
    ),
    "Drafting bench doc",
  );
  assert.equal(
    describePreparingToolLabel(
      "bench_open",
      120,
      '{"surface":"doc","title":"Knobs Plan","markdown":"## First\\nbody\\n## Sec',
    ),
    "Drafting Knobs Plan · First · 3 lines",
  );
  assert.equal(
    describePreparingToolLabel("bench_open", 40, '{"surface":"diff","run_id":"R2"'),
    "Preparing bench diff · R2",
  );
  assert.equal(
    describePreparingToolLabel("bench_open", 40, '{"surface":"image","file_path":"shots/hero.png"'),
    "Loading bench images · hero.png",
  );
  assert.equal(
    describePreparingToolLabel("file_write", 90, '{"file_path":"src/styles.css","content":"a\\nb\\nc'),
    "Drafting styles.css · 3 lines",
  );
  assert.equal(
    describePreparingToolLabel("run_start", 80, '{"provider":"codex","role":"critique","name":"Contrast audit"'),
    "Drafting critique brief · Contrast audit",
  );

  // Active tool labels must keep the live indicator visible even when streaming intro text exists
  assert.equal(
    hasLiveActivity({
      orchestratorBusy: true,
      streamingText: "Here's the plan:",
      streamingLines: ["Here's the plan:"],
      activeTools: ["Drafting Knobs + Plank Plan · Minimal Plank Check · 6 lines"],
      workers: [],
    }),
    true,
  );
  // Clears cleanly once turn completes
  assert.deepEqual(agent.getActiveToolLabels(), []);
});
