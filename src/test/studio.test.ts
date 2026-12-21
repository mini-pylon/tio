import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../config.ts";
import {
  extractImagePathsFromMessage,
  loadDesignContext,
  loadImageBlock,
} from "../context.ts";
import {
  classifyToolCall,
  formatLiveToolStatus,
  summarizeToolBatch,
} from "../orchestrator/activity.ts";
import { OrchestratorAgent } from "../orchestrator/agent.ts";
import { executeOrchestratorTool } from "../orchestrator/tools.ts";
import { resolveVoiceSpec } from "../orchestrator/voice.ts";
import { stripAnsi, styleAssistantLine } from "../tui/ansi.ts";
import { buildLiveFrame } from "../tui/layout.ts";
import { WorkerManager } from "../workers/manager.ts";

// Valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

function makeSseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(ev));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("loadDesignContext discovers DESIGN.md and knobs.values.json", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-design-ctx-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "DESIGN.md"),
      "# Aesthetic\nQuiet editorial restraint. Never use purple gradients.\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, "knobs.values.json"),
      JSON.stringify({ "layout.density": "compact", "motion.ms": 160 }),
    );

    const ctx = loadDesignContext(tmpDir);
    assert.equal(ctx.designDocPath, "DESIGN.md");
    assert.match(ctx.designDocContent ?? "", /Quiet editorial restraint/);
    assert.equal(ctx.knobsValuesPath, "knobs.values.json");
    assert.match(ctx.knobsValuesContent ?? "", /layout\.density/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("view_image and drag-and-drop image extraction handle macOS escaped paths", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-img-"));
  try {
    const imgFile = path.join(tmpDir, "Screenshot 2026-12-11.png");
    fs.writeFileSync(imgFile, TINY_PNG);

    const escaped = imgFile.replace(/ /g, "\\ ");
    const found = extractImagePathsFromMessage(
      `Look at the spacing here ${escaped} please`,
      tmpDir,
    );
    assert.deepEqual(found, [imgFile]);

    const loaded = loadImageBlock(escaped, tmpDir);
    assert.equal(loaded.ok, true);
    if (loaded.ok) {
      assert.equal(loaded.image.mediaType, "image/png");
      assert.equal(loaded.image.block.source.data, TINY_PNG.toString("base64"));
    }

    const config = loadConfig({ cwd: tmpDir });
    const workers = new WorkerManager(config);
    const toolRes = await executeOrchestratorTool(
      "view_image",
      { path: escaped },
      { config, workers },
    );
    assert.equal(toolRes.isError, undefined);
    assert.ok(Array.isArray(toolRes.output));
    assert.equal(toolRes.output[1]?.type, "image");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("OrchestratorAgent injects DESIGN.md into system prompt and auto-attaches dropped screenshots", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-vision-agent-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "DESIGN.md"),
      "Restrained monochrome typography. Ban drop shadows.\n",
    );
    const shot = path.join(tmpDir, "shot 1.png");
    fs.writeFileSync(shot, TINY_PNG);

    const config = loadConfig({ cwd: tmpDir });
    config.orchestrator.apiKey = "sk-ant-test";
    const workers = new WorkerManager(config);

    let capturedBody: { system: string; messages: Array<{ role: string; content: unknown }> } | null =
      null;

    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body));
      return makeSseResponse([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 50 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Looks tight." } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } })}\n\n`,
      ]);
    };

    const agent = new OrchestratorAgent(config, workers, { fetchImpl: mockFetch });
    const escapedShot = shot.replace(/ /g, "\\ ");
    await agent.sendUserMessage(`Critique ${escapedShot}`);

    assert.ok(capturedBody);
    assert.match(capturedBody.system, /seasoned design-engineer agent/);
    assert.doesNotMatch(capturedBody.system, /four desks down/i);
    assert.doesNotMatch(capturedBody.system, /Anthropic API tokens/);
    assert.match(capturedBody.system, /Always refer to yourself as an agent/);
    assert.match(capturedBody.system, /Voice & Register/);
    assert.match(capturedBody.system, /Restrained monochrome typography/);

    const firstMsgContent = capturedBody.messages[0].content as Array<{ type: string }>;
    assert.ok(Array.isArray(firstMsgContent));
    assert.equal(firstMsgContent[0].type, "text");
    assert.equal(firstMsgContent[1].type, "image");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("spawn_run composes structured design brief with role, direction, avoid, and DESIGN.md", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-brief-"));
  const fakeBin = path.join(tmpDir, "fake-claude");
  fs.writeFileSync(
    fakeBin,
    `#!${process.execPath}\nconsole.log(JSON.stringify({ type: "result", result: "ok" }));\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(tmpDir, "DESIGN.md"), "Keep surfaces quiet.\n");

  try {
    const config = loadConfig({ cwd: tmpDir });
    config.providers.claude.command = fakeBin;
    const workers = new WorkerManager(config);

    const res = await executeOrchestratorTool(
      "spawn_run",
      {
        provider: "claude",
        role: "critique",
        name: "hierarchy-audit",
        direction: "High contrast typographic hierarchy",
        avoid: "Cards inside cards, unmotivated borders",
        prompt: "Review the header spacing.",
      },
      { config, workers },
    );

    assert.equal(res.isError, false);
    const run = workers.get("R1");
    assert.ok(run);
    assert.equal(run.role, "critique");
    assert.match(run.prompt, /Run role: critique/);
    assert.match(run.prompt, /High contrast typographic hierarchy/);
    assert.match(run.prompt, /Cards inside cards/);
    assert.match(run.prompt, /Keep surfaces quiet/);
    // Critique role defaults to read-only (no --dangerously-skip-permissions)
    assert.ok(!run.args.includes("--dangerously-skip-permissions"));

    const frame = buildLiveFrame({
      cols: 80,
      rows: 24,
      version: "0.1.0",
      model: "claude-sonnet-4-6",
      permissionMode: "auto",
      hasApiKey: true,
      orchestratorBusy: false,
      streamingText: "",
      activeTools: [],
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
      providers: [],
      workers: [run],
      inputText: "",
      inputCursor: 0,
      drawer: "workers",
      drawerIndex: 0,
      helpCategoryIndex: 0,
      inspectScrollOffset: 0,
      selectedWorkerId: run.id,
      spinnerTick: 0,
    });
    assert.match(frame.lines.map(stripAnsi).join("\n"), /\[critique\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("search_files and run_command work locally and strip provider API keys", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-hands-"));
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";

  try {
    fs.writeFileSync(path.join(tmpDir, "tokens.css"), ":root { --accent: #ff5500; }\n");
    fs.writeFileSync(path.join(tmpDir, "notes.txt"), "--accent appears here too\n");

    const config = loadConfig({ cwd: tmpDir });
    const workers = new WorkerManager(config);

    const searchRes = await executeOrchestratorTool(
      "search_files",
      { pattern: "--accent", extension: ".css" },
      { config, workers },
    );
    assert.equal(typeof searchRes.output, "string");
    assert.match(String(searchRes.output), /tokens\.css:1:/);
    assert.doesNotMatch(String(searchRes.output), /notes\.txt/);

    const cmdRes = await executeOrchestratorTool(
      "run_command",
      { command: 'printf "key=%s" "$ANTHROPIC_API_KEY"' },
      { config, workers },
    );
    assert.equal(cmdRes.isError, false);
    assert.match(String(cmdRes.output), /key=$/m);
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("macOS screenshot filenames with U+202F narrow no-break spaces resolve from plain ASCII spaces", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-u202f-"));
  try {
    const actualFile = path.join(tmpDir, "Screenshot 2026-12-10 at 11.30.52\u202fAM.png");
    fs.writeFileSync(actualFile, TINY_PNG);

    const typedPath = path.join(tmpDir, "Screenshot 2026-12-10 at 11.30.52 AM.png");
    const found = extractImagePathsFromMessage(
      `critique the visual hierarchy in ${typedPath}`,
      tmpDir,
    );
    assert.deepEqual(found, [actualFile]);

    const loaded = loadImageBlock(typedPath, tmpDir);
    assert.equal(loaded.ok, true);
    if (loaded.ok) {
      assert.equal(loaded.image.resolvedPath, actualFile);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tool activity collapses retries and shell lookups into clean single-line labels", () => {
  const events = [
    classifyToolCall("1", "view_image", { path: "~/Desktop/Screenshot 2026-12-10.png" }),
    classifyToolCall("2", "run_command", { command: "ls ~/Desktop/*.png" }),
    classifyToolCall("3", "run_command", { command: "find ~/Desktop -name '*11.30*'" }),
    classifyToolCall("4", "view_image", { path: "/tmp/critique_target.png" }),
  ];

  // While running, multiple calls in same category collapse to one line each
  const live = formatLiveToolStatus(events);
  assert.equal(live.length, 2);
  assert.match(live[0], /^Viewing image/);
  assert.match(live[1], /^Checking workspace/);

  // Simulate retry failure then eventual success
  events[0].status = "error";
  events[1].status = "ok";
  events[2].status = "ok";
  events[3].status = "ok";

  const summary = summarizeToolBatch(events);
  assert.ok(summary);
  assert.equal(summary.isError, false);
  assert.equal(summary.text, "Viewed critique_target.png");
});

test("styleAssistantLine formats bold, inline code, and headings without raw markers", () => {
  const boldLine = styleAssistantLine("- **Fix:** Increase `gap` to 24px.");
  assert.equal(stripAnsi(boldLine), "- Fix: Increase gap to 24px.");
  assert.match(boldLine, /\x1b\[1m/);

  const heading = styleAssistantLine("## 3. Card-level hierarchy");
  assert.equal(stripAnsi(heading), "3. Card-level hierarchy");
});

test("3-tier grammar loads personal ~/.config/tio/grammar.md and project DESIGN.md with precedence", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-grammar-"));
  const xdgDir = path.join(tmpDir, "xdg");
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(path.join(xdgDir, "tio"), { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdgDir;

  try {
    fs.writeFileSync(
      path.join(xdgDir, "tio", "grammar.md"),
      "- Uniform type size: establish hierarchy via spacing, color, and markers rather than size jumps.\n",
    );
    fs.writeFileSync(
      path.join(repoDir, "DESIGN.md"),
      "- Plank project grid: strict 14px monospace across hero and cards.\n",
    );

    const ctx = loadDesignContext(repoDir);
    assert.ok(ctx.personalGrammarPath?.endsWith(path.join("tio", "grammar.md")));
    assert.match(ctx.personalGrammarContent ?? "", /Uniform type size/);
    assert.equal(ctx.designDocPath, "DESIGN.md");

    const config = loadConfig({ cwd: repoDir });
    config.orchestrator.apiKey = "sk-ant-test";
    const workers = new WorkerManager(config);

    let capturedSystem = "";
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { system: string };
      capturedSystem = body.system;
      return makeSseResponse([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 20 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "ok" } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`,
      ]);
    };

    const agent = new OrchestratorAgent(config, workers, { fetchImpl: mockFetch });
    await agent.sendUserMessage("Critique this");

    assert.match(capturedSystem, /Critique & Taste Calibration/);
    assert.match(capturedSystem, /Internalize the piece's aesthetic grammar silently/);
    assert.match(capturedSystem, /Uniform type size/);
    assert.match(capturedSystem, /strict 14px monospace/);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("bundled fixtures/studio-landing environment loads DESIGN.md, knobs.values.json, and screenshot.png", () => {
  const fixtureDir = path.resolve(process.cwd(), "fixtures/studio-landing");
  const ctx = loadDesignContext(fixtureDir);
  assert.equal(ctx.designDocPath, "DESIGN.md");
  assert.match(ctx.designDocContent ?? "", /Uniform 14px monospace/);
  assert.equal(ctx.knobsValuesPath, "knobs.values.json");
  assert.match(ctx.knobsValuesContent ?? "", /heroToActionsGap/);

  const extracted = extractImagePathsFromMessage(
    "Critique fixtures/studio-landing/screenshot.png against fixtures/studio-landing/DESIGN.md",
    process.cwd(),
  );
  assert.equal(extracted.length, 1);
  const loaded = loadImageBlock("fixtures/studio-landing/screenshot.png", process.cwd());
  assert.equal(loaded.ok, true);
  if (loaded.ok) {
    assert.equal(loaded.image.mediaType, "image/png");
    assert.ok(loaded.image.bytes > 10_000);
  }
});

test("voice presets switch system prompt register and support custom voice.md with fallback", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-voice-"));
  const voiceFile = path.join(tmpDir, "voice.md");
  try {
    const desk = resolveVoiceSpec("desk-mate");
    assert.match(desk.identityLine, /seasoned design-engineer agent/);
    assert.doesNotMatch(desk.identityLine + desk.voiceLines.join("\n"), /four desks down/i);

    const dry = resolveVoiceSpec("dry");
    assert.match(dry.voiceLines.join("\n"), /Deadpan, observant, spare/);

    const classic = resolveVoiceSpec("classic");
    assert.match(classic.identityLine, /Staff Design Engineer and Creative Director/);

    // Missing custom file falls back cleanly to desk-mate
    const missingCustom = resolveVoiceSpec("custom", { voicePath: voiceFile });
    assert.equal(missingCustom.customLoaded, false);
    assert.match(missingCustom.identityLine, /seasoned design-engineer agent/);

    // Existing custom voice.md overrides voice instructions live
    fs.writeFileSync(voiceFile, "Keep replies under 4 lines and end with a dry question.\n");
    const loadedCustom = resolveVoiceSpec("custom", { voicePath: voiceFile });
    assert.equal(loadedCustom.customLoaded, true);
    assert.match(loadedCustom.voiceLines.join("\n"), /end with a dry question/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("OrchestratorAgent binds turns to original workspace snapshot and ignores stale callbacks after clear()", async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "tio-turn-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "tio-turn-b-"));
  fs.writeFileSync(path.join(dirA, "marker.txt"), "from-dir-A\n");
  fs.writeFileSync(path.join(dirB, "marker.txt"), "from-dir-B\n");

  try {
    const config = loadConfig({ cwd: dirA });
    config.orchestrator.apiKey = "sk-ant-test";
    const workers = new WorkerManager(config);

    let turnCall = 0;
    let sawToolResult = "";
    const mockFetch: typeof fetch = async (_url, init) => {
      turnCall++;
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> };
      if (turnCall === 1) {
        // Mutate live config.cwd to dirB right before the tool runs — turn must stay bound to dirA!
        config.cwd = dirB;
        return makeSseResponse([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "read_file" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"file_path":"marker.txt"}' } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ]);
      }
      if (turnCall === 2) {
        sawToolResult = JSON.stringify(body.messages[body.messages.length - 1]);
        return makeSseResponse([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 12 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Done." } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ]);
      }
      // Next conversation after clear() must NOT contain any orphaned tool_result blocks
      const serialized = JSON.stringify(body.messages);
      assert.doesNotMatch(serialized, /tool_result/);
      return makeSseResponse([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Fresh." } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ]);
    };

    const agent = new OrchestratorAgent(config, workers, { fetchImpl: mockFetch });
    await agent.sendUserMessage("read marker");
    assert.match(sawToolResult, /from-dir-A/);

    // Now test clear() mid-flight during a tool turn: must not corrupt next turn's history
    let resolveGate!: () => void;
    const gate = new Promise<void>((r) => {
      resolveGate = r;
    });
    const slowFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> };
      if (JSON.stringify(body.messages).includes("trigger-clear")) {
        return makeSseResponse([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t-clear", name: "run_command" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"sleep 0.2"}' } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ]);
      }
      resolveGate();
      assert.doesNotMatch(JSON.stringify(body.messages), /t-clear|tool_result/);
      return makeSseResponse([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Clean after clear." } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ]);
    };

    const agent2 = new OrchestratorAgent(config, workers, { fetchImpl: slowFetch });
    const inflight = agent2.sendUserMessage("trigger-clear");
    await new Promise((r) => setTimeout(r, 30));
    agent2.clear();
    await inflight;
    await agent2.sendUserMessage("after clear");
    await gate;
    assert.ok(agent2.getChatEntries().some((e) => e.text === "Clean after clear."));
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});
