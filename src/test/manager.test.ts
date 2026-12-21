import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../config.ts";
import { collectNewPopLogs } from "../tui/app.ts";
import { WorkerManager } from "../workers/manager.ts";

test("WorkerManager spawns headless subprocesses, streams JSONL, strips API key, and waits", async () => {
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-should-be-stripped";

  try {
    const config = loadConfig();
    // Override claude binary with a tiny inline Node script that prints Claude-style stream-json
    const mockScript = `
      const hasKey = Boolean(process.env.ANTHROPIC_API_KEY);
      console.log(JSON.stringify({ type: "system", subtype: "init", model: "mock-sonnet", session_id: "sess-1" }));
      console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "working..." }] } }));
      console.log(JSON.stringify({ type: "result", result: "done hasApiKey=" + hasKey, is_error: false }));
    `;
    config.providers.claude = {
      command: process.execPath,
      extraArgs: [],
      useApiKey: false,
    };

    // Monkey-patch buildInvocation test via config? Instead, write a temporary tiny script via node -e?
    // Even simpler: pass `-e <script> --` in extraArgs? No, claudeProvider puts `-p` first.
    // Let's create a real executable temp script so spawn runs it exactly like a real CLI binary!
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-test-"));
    const fakeBin = path.join(tmpDir, "fake-claude");
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}\n${mockScript}\n`,
      { mode: 0o755 },
    );

    config.providers.claude.command = fakeBin;

    const manager = new WorkerManager(config);
    const worker = manager.spawn({
      provider: "claude",
      prompt: "say hello",
      name: "test-worker",
    });

    assert.equal(worker.id, "R1");
    assert.equal(worker.provider, "claude");
    assert.equal(manager.get("r1")?.id, "R1");

    const results = await manager.waitFor([worker.id], 5000);
    assert.equal(results.length, 1);
    assert.equal(results[0].status, "completed");
    assert.equal(results[0].model, "mock-sonnet");
    assert.equal(results[0].sessionId, "sess-1");
    // Verifies ANTHROPIC_API_KEY was stripped for subscription isolation!
    assert.equal(results[0].finalOutput, "done hasApiKey=false");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
  }
});

test("WorkerManager can kill a long-running worker cleanly", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-kill-"));
  const fakeBin = path.join(tmpDir, "fake-gemini");
  fs.writeFileSync(
    fakeBin,
    `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`,
    { mode: 0o755 },
  );

  try {
    const config = loadConfig();
    config.providers.google.command = fakeBin;

    const manager = new WorkerManager(config);
    const w = manager.spawn({ provider: "google", prompt: "sleep forever" });
    assert.equal(w.status, "running");

    const killed = manager.kill(w.id);
    assert.equal(killed, true);

    const [done] = await manager.waitFor([w.id], 5000);
    assert.equal(done.status, "killed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WorkerManager.createSimulated supports logs, completion, and kill cleanup", () => {
  const config = loadConfig();
  const manager = new WorkerManager(config);

  let killedHookCalled = false;
  const sim1 = manager.createSimulated({
    provider: "claude",
    name: "sim-audit",
    prompt: "audit",
    onKill: () => {
      killedHookCalled = true;
    },
  });

  sim1.log("tool", "[tool] Read src/tui/layout.ts");
  assert.equal(sim1.record.id, "R1");
  assert.equal(sim1.record.status, "running");
  assert.equal(manager.runningCount(), 1);
  assert.equal(manager.kill("r1"), true);
  assert.equal(killedHookCalled, true);
  assert.equal(sim1.record.status, "killed");

  const sim2 = manager.createSimulated({
    provider: "codex",
    name: "sim-tests",
    prompt: "tests",
  });
  assert.equal(sim2.record.id, "R2");
  sim2.log("text", "All checks passed");
  sim2.complete();
  assert.equal(sim2.record.status, "completed");
  assert.equal(sim2.record.finalOutput, "All checks passed");
  assert.equal(manager.runningCount(), 0);
});

test("WorkerManager escalates SIGKILL on SIGTERM-resistant processes, emits single exit on ENOENT, and preserves monotonic log seq", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-sigterm-"));
  const stubbornBin = path.join(tmpDir, "stubborn-worker");
  // Ignores SIGTERM completely; prints "ready" once signal handler is installed
  fs.writeFileSync(
    stubbornBin,
    `#!${process.execPath}
process.on("SIGTERM", () => {});
console.log(JSON.stringify({ type: "message", role: "assistant", content: "ready" }));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );

  try {
    const config = loadConfig({ cwd: tmpDir });
    config.workers.maxOutputLines = 3;
    config.providers.google.command = stubbornBin;
    config.providers.claude.command = path.join(tmpDir, "definitely-missing-binary");

    const manager = new WorkerManager(config);
    const w = manager.spawn({ provider: "google", prompt: "ignore sigterm" });
    assert.equal(w.status, "running");

    // Wait until child has installed its SIGTERM handler
    await new Promise<void>((resolve) => {
      const check = () => {
        if (w.logs.some((l) => l.text.includes("ready"))) {
          manager.off("change", check);
          resolve();
        }
      };
      manager.on("change", check);
      check();
    });

    // Kill with short graceMs so SIGKILL triggers promptly
    assert.equal(manager.kill(w.id, { graceMs: 120 }), true);
    // Must stay in "stopping" until the OS process actually terminates!
    assert.equal(w.status, "stopping");
    assert.equal(manager.runningCount(), 1);

    const t0 = Date.now();
    const [done] = await manager.waitFor([w.id], 5000);
    assert.equal(done.status, "killed");
    assert.equal(done.signal, "SIGKILL");
    assert.ok(Date.now() - t0 >= 80, "waitFor must not return before process exits");
    assert.equal(manager.runningCount(), 0);

    // Missing executable must emit exactly ONE exit event
    let exitCount = 0;
    manager.on("exit", (rec) => {
      if (rec.id === "R2") exitCount++;
    });
    const missing = manager.spawn({ provider: "claude", prompt: "missing bin" });
    const [failed] = await manager.waitFor([missing.id], 3000);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(failed.status, "failed");
    assert.equal(exitCount, 1);

    // Monotonic log seq must keep forwarding lines after maxOutputLines (3) rolls over
    const sim = manager.createSimulated({ provider: "codex", name: "rollover", prompt: "logs" });
    sim.log("text", "line 1");
    sim.log("text", "line 2");
    sim.log("text", "line 3");
    const first = collectNewPopLogs(sim.record.logs, 0);
    assert.deepEqual(first.lines, ["line 1", "line 2", "line 3"]);

    sim.log("text", "line 4");
    sim.log("text", "line 5");
    assert.equal(sim.record.logs.length, 3);
    const second = collectNewPopLogs(sim.record.logs, first.lastWrittenSeq);
    assert.deepEqual(second.lines, ["line 4", "line 5"]);
    assert.ok(second.lastWrittenSeq > first.lastWrittenSeq);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
