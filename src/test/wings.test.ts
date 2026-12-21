import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../config.ts";
import { loadDesignContext } from "../context.ts";
import {
  classifyToolCall,
  refineActivityFromResult,
  summarizeToolBatch,
} from "../orchestrator/activity.ts";
import { executeOrchestratorTool } from "../orchestrator/tools.ts";
import { stripAnsi } from "../tui/ansi.ts";
import { formatWorkerCompletionLine } from "../tui/layout.ts";
import { WorkerManager } from "../workers/manager.ts";
import {
  buildWingsRunArgs,
  detectWingsRuntime,
  extractPortalUrl,
  mapRoleToWingsWorkflow,
  parsePlankReport,
  parseWingsChecksOutput,
  parseWingsDispatchOutput,
  parseWingsLogsOutput,
  parseWingsResultOutput,
  parseWingsShowOutput,
  synthesizePlankConfig,
} from "../wings.ts";

// Valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

function withTempEnv(
  vars: Record<string, string | undefined>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

test("wings CLI argument construction and parsers handle design workflows and JSON/plain formats", () => {
  assert.equal(mapRoleToWingsWorkflow("study"), "study");
  assert.equal(mapRoleToWingsWorkflow("sketch"), "sketch");
  assert.equal(mapRoleToWingsWorkflow("critique"), "critique");
  assert.equal(mapRoleToWingsWorkflow("polish"), "polish");
  assert.equal(mapRoleToWingsWorkflow("research"), "critique");
  assert.equal(mapRoleToWingsWorkflow("build"), "build");
  assert.equal(mapRoleToWingsWorkflow(undefined), "build");

  const args = buildWingsRunArgs({
    cwd: "/tmp/app",
    workflow: "critique",
    briefPath: "/tmp/brief.md",
    author: "claude:claude-opus-5-5",
    driver: "claude",
    base: "HEAD~1",
  });
  assert.deepEqual(args, [
    "run",
    "--repo",
    "/tmp/app",
    "--workflow",
    "critique",
    "--author",
    "claude:claude-opus-5-5",
    "--driver",
    "claude",
    "--base",
    "HEAD~1",
    "--json",
    "/tmp/brief.md",
  ]);

  assert.deepEqual(parseWingsDispatchOutput("20261212-120000-ab12\n"), {
    runId: "20261212-120000-ab12",
  });
  assert.deepEqual(
    parseWingsDispatchOutput(JSON.stringify({ run_id: "20261212-120001-cd34" })),
    { runId: "20261212-120001-cd34" },
  );

  const logsMultiPage = parseWingsLogsOutput(
    JSON.stringify({
      schema: "wings.run/1",
      logs: [
        {
          events: [
            { seq: 1, stream: "stdout", text: "Explored layout tokens" },
            { seq: 2, stream: "stderr", text: "warning: minor lint" },
          ],
          done: false,
        },
        {
          events: [{ seq: 3, stream: "stdout", text: "Finished study A" }],
          done: true,
        },
      ],
    }),
  );
  assert.equal(logsMultiPage.length, 3);
  assert.equal(logsMultiPage[0].kind, "text");
  assert.equal(logsMultiPage[1].kind, "stderr");
  assert.equal(logsMultiPage[2].text, "Finished study A");

  const shown = parseWingsShowOutput(
    JSON.stringify({
      schema: "wings.run/1",
      run: {
        run_id: "20261212-120000-ab12",
        state: "succeeded",
        worktree: "/tmp/app/.worktrees/20261212-120000-ab12",
        branch: "wings/work/20261212-120000-ab12",
        admission: { choice: { cli: "codex", model: "gpt-6-astra", thinking: "high" } },
        outputs: { closing_note: "Critique complete." },
      },
    }),
  );
  assert.equal(shown?.state, "succeeded");
  assert.equal(shown?.worktreePath, "/tmp/app/.worktrees/20261212-120000-ab12");
  assert.equal(shown?.model, "gpt-6-astra");

  const result = parseWingsResultOutput(
    JSON.stringify({
      schema: "wings.run/1",
      result: {
        branch: "wings/work/20261212-120000-ab12",
        origin: "abc123",
        commits: [{ sha: "def456", subject: "Study A: quiet density" }],
        changed_files: ["src/App.tsx", "src/tokens.css"],
        closing_note: "Explored tight hairline layout.",
        commands: ["git diff abc123 wings/work/20261212-120000-ab12"],
      },
    }),
  );
  assert.equal(result?.branch, "wings/work/20261212-120000-ab12");
  assert.equal(result?.diffSummary, "1 commit · 2 files (src/App.tsx, src/tokens.css)");
  assert.equal(result?.closingNote, "Explored tight hairline layout.");

  const checksFindings = parseWingsChecksOutput(
    JSON.stringify({
      schema: "wings.checks.run/1",
      results: [
        { name: "typecheck", kind: "gate", status: "pass", exit: 0, job_id: "j1", reason: null, note: null },
        { name: "contrast", kind: "advisory", status: "fail", exit: 1, job_id: "j2", reason: "low ratio", note: null },
      ],
      passed: false,
    }),
    6,
  );
  assert.equal(checksFindings.ok, true);
  assert.equal(checksFindings.passed, false);
  assert.match(checksFindings.summary, /1\/2 passed, 1 failing/);
  assert.match(checksFindings.summary, /\[fail\] contrast \(advisory\): low ratio/);

  assert.equal(
    extractPortalUrl('{"url":"https://portal.example.dev/p/abc123"}'),
    "https://portal.example.dev/p/abc123",
  );
  assert.equal(
    extractPortalUrl("Published artifact -> https://portal.example.dev/live/42\n"),
    "https://portal.example.dev/live/42",
  );
});

test("spawn_run delegates isolated and cross_family runs through wings, streams logs, surfaces worktree metadata, and cleans up", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-wings-run-"));
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(repoDir);
  spawnSync("git", ["init", "-q", repoDir], { stdio: "ignore" });
  spawnSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"], { stdio: "ignore" });
  spawnSync("git", ["-C", repoDir, "config", "user.name", "Test"], { stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "index.html"), "<h1>Hi</h1>\n");
  spawnSync("git", ["-C", repoDir, "add", "index.html"], { stdio: "ignore" });
  spawnSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"], { stdio: "ignore" });

  const callsLog = path.join(tmpDir, "wings-calls.log");
  const fakeWings = path.join(tmpDir, "fake-wings");
  fs.writeFileSync(
    fakeWings,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + "\\n");

if (args[0] === "run" && args[1] === "logs") {
  const id = args[2];
  console.log(JSON.stringify({
    schema: "wings.run/1",
    logs: {
      events: [
        { seq: 1, stream: "stdout", text: "Building isolated direction for " + id },
        { seq: 2, stream: "stdout", text: "Adjusted vertical spacing rhythm" }
      ],
      gaps: [],
      next: 2,
      done: true
    }
  }));
  process.exit(0);
}
if (args[0] === "run" && args[1] === "show") {
  const id = args[2];
  console.log(JSON.stringify({
    schema: "wings.run/1",
    run: {
      run_id: id,
      state: "succeeded",
      worktree: ${JSON.stringify(repoDir)} + "/.worktrees/" + id,
      branch: "wings/work/" + id,
      admission: { choice: { cli: "codex", model: "gpt-6-astra", thinking: "high" } },
      outputs: { closing_note: "Isolated study finished cleanly." }
    }
  }));
  process.exit(0);
}
if (args[0] === "run" && args[1] === "result") {
  const id = args[2];
  console.log(JSON.stringify({
    schema: "wings.run/1",
    result: {
      branch: "wings/work/" + id,
      origin: "0000000",
      commits: [{ sha: "1111111", subject: "Study A prototype" }],
      changed_files: ["index.html", "styles.css"],
      closing_note: "Isolated study finished cleanly.",
      commands: []
    }
  }));
  process.exit(0);
}
if (args[0] === "run" && args[1] === "clean") {
  console.log("removed worktree for " + args[2]);
  process.exit(0);
}
if (args[0] === "run") {
  console.log("20261212-120000-studya");
  process.exit(0);
}
process.exit(1);
`,
    { mode: 0o755 },
  );

  try {
    await withTempEnv({ TIO_WINGS_BIN: fakeWings }, async () => {
      const config = loadConfig({ cwd: repoDir, features: { studio: true } });
      const workers = new WorkerManager(config);

      const spawned = await executeOrchestratorTool(
        "spawn_run",
        {
          provider: "claude",
          role: "study",
          name: "editorial study",
          prompt: "Explore an editorial single-column layout.",
          isolated: true,
        },
        { config, workers },
      );

      assert.equal(spawned.isError, false);
      const payload = JSON.parse(String(spawned.output));
      assert.equal(payload.id, "R1");
      assert.equal(payload.backend, "wings");

      const [done] = await workers.waitFor(["R1"], 5000);
      assert.equal(done.status, "completed");
      assert.equal(done.backend, "wings");
      assert.equal(done.wingsRunId, "20261212-120000-studya");
      assert.equal(done.branch, "wings/work/20261212-120000-studya");
      assert.equal(done.worktreePath, `${repoDir}/.worktrees/20261212-120000-studya`);
      assert.equal(done.diffSummary, "1 commit · 2 files (index.html, styles.css)");
      assert.equal(done.finalOutput, "Isolated study finished cleanly.");
      assert.ok(done.logs.some((l) => l.text.includes("Adjusted vertical spacing rhythm")));

      // Verify get_run_output and TUI completion line surface branch/worktree/diff metadata
      const outRes = await executeOrchestratorTool(
        "get_run_output",
        { run_id: "R1" },
        { config, workers },
      );
      const outText = String(outRes.output);
      assert.match(outText, /Backend: wings \(run 20261212-120000-studya\)/);
      assert.match(outText, /Branch: wings\/work\/20261212-120000-studya/);
      assert.match(outText, /Diff: 1 commit · 2 files/);

      const completionLine = stripAnsi(formatWorkerCompletionLine(done, 140)[0]);
      assert.match(completionLine, /wings\/work\/20261212-120000-studya/);
      assert.match(completionLine, /1 commit · 2 files/);

      // Verify clean_run cleans the wings worktree and clears worktreePath
      const cleanRes = await executeOrchestratorTool(
        "clean_run",
        { run_id: "R1" },
        { config, workers },
      );
      assert.equal(cleanRes.isError, false);
      assert.match(String(cleanRes.output), /removed worktree for 20261212-120000-studya/);
      assert.equal(done.worktreePath, undefined);

      // Verify cross_family run passes --workflow critique and --author
      await executeOrchestratorTool(
        "spawn_run",
        {
          provider: "codex",
          role: "critique",
          prompt: "Critique typography hierarchy.",
          cross_family: true,
        },
        { config, workers },
      );
      await workers.waitFor(["R2"], 5000);

      const recordedCalls = fs
        .readFileSync(callsLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      const critiqueCall = recordedCalls.find(
        (argv) => argv[0] === "run" && argv.includes("critique"),
      );
      assert.ok(critiqueCall, "expected wings run --workflow critique call");
      assert.ok(critiqueCall.includes("--author"), "expected --author on cross_family critique");
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("spawn_run enforces isolation by default and only falls back when allow_fallback is true", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-non-git-"));
  const fakeClaude = path.join(tmpDir, "fake-claude");
  fs.writeFileSync(
    fakeClaude,
    `#!${process.execPath}
console.log(JSON.stringify({ type: "result", result: "direct fallback ok", is_error: false }));
`,
    { mode: 0o755 },
  );

  try {
    const config = loadConfig({ cwd: tmpDir });
    config.providers.claude.command = fakeClaude;
    const workers = new WorkerManager(config);

    // 1. Default isolated: true in non-git dir must fail explicitly (never silently share workspace)
    const rejected = await executeOrchestratorTool(
      "spawn_run",
      {
        provider: "claude",
        role: "study",
        prompt: "Explore spacing",
        isolated: true,
      },
      { config, workers },
    );
    assert.equal(rejected.isError, true);
    assert.match(String(rejected.output), /Cannot start isolated worktree run/i);
    assert.equal(workers.list().length, 0);

    // 2. Explicit allow_fallback: true opts in and activity reflects actual fallback (not "worktree")
    const input = {
      provider: "claude",
      role: "study",
      prompt: "Explore spacing",
      isolated: true,
      allow_fallback: true,
    };
    const activity = classifyToolCall("t-fb", "spawn_run", input);
    const spawned = await executeOrchestratorTool("spawn_run", input, { config, workers });
    activity.status = spawned.isError ? "error" : "ok";
    refineActivityFromResult(activity, spawned.output, spawned.isError);

    assert.equal(spawned.isError, false);
    const payload = JSON.parse(String(spawned.output));
    assert.equal(payload.backend, "direct");
    assert.match(String(payload.fallbackNote), /fell back to direct runner/i);
    const summary = summarizeToolBatch([activity]);
    assert.ok(summary);
    assert.doesNotMatch(summary.text, /worktree/i);
    assert.match(summary.text, /direct \(fallback\)/i);

    const [done] = await workers.waitFor(["R1"], 5000);
    assert.equal(done.status, "completed");
    assert.equal(done.finalOutput, "direct fallback ok");
    assert.match(workers.getOutputSummary("R1"), /Note: .*fell back to direct runner/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("plank_eval synthesizes config, parses report.json, and attaches screenshot vision blocks", async () => {
  // 1. Unit test config synthesis for single target + baseline/candidate + tokenContracts
  const singleCfg = synthesizePlankConfig({
    url: "http://127.0.0.1:4173",
    routes: ["/", "/settings"],
    selectors: ["main", "header"],
    tokenPairs: [
      { id: "body-text", foreground: "--fg", background: "--bg", minimum: 4.5 },
    ],
  });
  assert.match(singleCfg, /"mode": "none"/);
  assert.match(singleCfg, /"use": "layoutBounds"/);
  assert.match(singleCfg, /"use": "axe"/);
  assert.match(singleCfg, /"use": "tokenContracts"/);
  assert.match(singleCfg, /"id": "settings"/);

  const pairCfg = synthesizePlankConfig({
    baselineDirectory: "/tmp/base",
    directory: "/tmp/cand",
  });
  assert.match(pairCfg, /"mode": "regressions"/);
  assert.match(pairCfg, /"directory": "\/tmp\/base"/);
  assert.match(pairCfg, /"directory": "\/tmp\/cand"/);

  // 2. End-to-end tool test with mock plank CLI writing report.json + screenshot.png
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-plank-test-"));
  const fakePlank = path.join(tmpDir, "fake-plank.js");
  fs.writeFileSync(
    fakePlank,
    `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outDir = args[outIdx + 1];
const runDir = path.join(outDir, "run-20261212-001");
const evDir = path.join(runDir, "evidence", "candidate-home-desktop");
fs.mkdirSync(evDir, { recursive: true });
fs.writeFileSync(path.join(evDir, "screenshot.png"), Buffer.from(${JSON.stringify(TINY_PNG.toString("base64"))}, "base64"));
const report = {
  schemaVersion: 1,
  run: { id: "run-20261212-001" },
  outcome: { exit: 0, label: "passed", blocking: [], incomplete: [] },
  cases: [
    {
      revision: "candidate",
      scenario: "home",
      variant: "desktop",
      evaluator: "layoutBounds",
      status: "ok",
      evidenceDir: "evidence/candidate-home-desktop"
    }
  ],
  checks: [
    {
      identity: "layoutBounds:home:desktop:document-overflow",
      outcome: "unchanged",
      blocking: false,
      candidate: { id: "document-overflow", title: "No horizontal document scroll", status: "pass", severity: "error", details: "" }
    },
    {
      identity: "axe:home:desktop:color-contrast",
      outcome: "new failure",
      blocking: true,
      candidate: { id: "axe:color-contrast", title: "Elements must meet minimum color contrast", status: "fail", severity: "error", details: "1 failing element(s): .muted-caption" }
    }
  ]
};
fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
console.log("plank run complete");
`,
  );

  try {
    await withTempEnv({ TIO_PLANK_BIN: fakePlank }, async () => {
      const config = loadConfig({ cwd: tmpDir, features: { studio: true } });
      const workers = new WorkerManager(config);

      const res = await executeOrchestratorTool(
        "plank_eval",
        {
          url: "http://127.0.0.1:4173",
          selectors: ["main"],
        },
        { config, workers },
      );

      assert.equal(res.isError, undefined);
      assert.ok(Array.isArray(res.output), "expected text + image blocks from plank_eval");
      const textPart = res.output[0];
      assert.equal(textPart.type, "text");
      if (textPart.type === "text") {
        assert.match(textPart.text, /1\/2 checks passed, 1 finding/);
        assert.match(textPart.text, /color-contrast/);
        assert.match(textPart.text, /Attached vision screenshots/);
      }
      const imagePart = res.output[1];
      assert.equal(imagePart?.type, "image");
      if (imagePart?.type === "image") {
        assert.equal(imagePart.source.media_type, "image/png");
        assert.equal(imagePart.source.data, TINY_PNG.toString("base64"));
      }
    });

    // 3. Stale passing report in .plank/runs must NEVER be returned when the current run fails
    const staleRunDir = path.join(tmpDir, ".plank", "runs", "2026-old-passing");
    fs.mkdirSync(staleRunDir, { recursive: true });
    fs.writeFileSync(
      path.join(staleRunDir, "report.json"),
      JSON.stringify({ runId: "stale-pass", outcomeLabel: "pass", exitCode: 0, checks: [] }),
    );
    fs.writeFileSync(path.join(tmpDir, "plank.config.mjs"), "export default {};\n");
    const failingPlank = path.join(tmpDir, "failing-plank.mjs");
    fs.writeFileSync(failingPlank, `console.error("browser launch failed"); process.exit(1);\n`);

    await withTempEnv({ TIO_PLANK_BIN: failingPlank }, async () => {
      const config = loadConfig({ cwd: tmpDir, features: { studio: true } });
      const workers = new WorkerManager(config);
      const failedRes = await executeOrchestratorTool(
        "plank_eval",
        {},
        { config, workers },
      );
      assert.equal(failedRes.isError, true);
      assert.match(String(failedRes.output), /browser launch failed/i);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("wings_checks and wings_portal handle available and unavailable runtimes gracefully", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-wings-tools-"));
  const fakeWings = path.join(tmpDir, "fake-wings");
  fs.writeFileSync(
    fakeWings,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "checks" && args[1] === "run") {
  console.log(JSON.stringify({
    schema: "wings.checks.run/1",
    results: [
      { name: "lint", kind: "gate", status: "pass", exit: 0, job_id: "j1", reason: null, note: null },
      { name: "a11y", kind: "advisory", status: "fail", exit: 1, job_id: "j2", reason: "1 warning", note: null }
    ],
    passed: false
  }));
  process.exit(6);
}
if (args[0] === "--which" && args[1] === "portal") {
  process.exit(1);
}
process.exit(1);
`,
    { mode: 0o755 },
  );

  const fakePortal = path.join(tmpDir, "fake-portal");
  fs.writeFileSync(
    fakePortal,
    `#!${process.execPath}
console.log(JSON.stringify({ url: "https://portal.wings.local/art/99", status: "published" }));
`,
    { mode: 0o755 },
  );

  try {
    // 1. wings_checks returns structured non-blocking findings even on exit code 6
    await withTempEnv(
      { TIO_WINGS_BIN: fakeWings, TIO_WINGS_PORTAL_BIN: undefined },
      async () => {
        const config = loadConfig({ cwd: tmpDir, features: { studio: true } });
        const workers = new WorkerManager(config);

        const checksRes = await executeOrchestratorTool(
          "wings_checks",
          { kind: "advisory" },
          { config, workers },
        );
        assert.equal(checksRes.isError, undefined);
        assert.match(String(checksRes.output), /wings checks: findings \(1\/2 passed, 1 failing\)/);
        assert.match(String(checksRes.output), /\[fail\] a11y \(advisory\): 1 warning/);

        // 2. wings_portal returns clear unavailable message when wings-portal isn't installed
        const rt = detectWingsRuntime(tmpDir, {
          resolveBin: (cmd) => (cmd === "wings" ? fakeWings : null),
          env: { PATH: "", HOME: tmpDir },
        });
        assert.equal(rt.hasWingsCli, true);
        assert.equal(rt.hasWingsPortal, false);
      },
    );

    // 3. wings_portal parses URL cleanly when portal binary is available
    await withTempEnv(
      { TIO_WINGS_BIN: fakeWings, TIO_WINGS_PORTAL_BIN: fakePortal },
      async () => {
        const config = loadConfig({ cwd: tmpDir, features: { studio: true } });
        const workers = new WorkerManager(config);

        const ctx = loadDesignContext(tmpDir);
        assert.equal(ctx.hasWingsCli, true);
        assert.equal(ctx.hasWingsPortal, true);

        const portalRes = await executeOrchestratorTool(
          "wings_portal",
          { action: "publish", target: "dist/index.html", title: "Study A" },
          { config, workers },
        );
        assert.equal(portalRes.isError, undefined);
        assert.match(String(portalRes.output), /Portal URL: https:\/\/portal\.wings\.local\/art\/99/);
      },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tool activity classifies and collapses studio_eval, studio_check, studio_share, and isolated runs quietly", () => {
  const e1 = classifyToolCall("1", "studio_eval", { url: "http://127.0.0.1:3000" });
  e1.status = "ok";
  const e2 = classifyToolCall("2", "studio_check", { kind: "gate" });
  e2.status = "ok";
  const e3 = classifyToolCall("3", "studio_share", { action: "publish", target: "dist/app.html" });
  e3.status = "ok";
  const e4 = classifyToolCall("4", "run_start", {
    provider: "claude",
    role: "study",
    isolated: true,
    name: "mono",
  });
  e4.status = "ok";

  assert.equal(e1.displayName, "Visual Eval");
  assert.equal(e1.activeLabel, "Running visual eval");
  assert.equal(e2.displayName, "Studio Check");
  assert.equal(e2.activeLabel, "Running studio checks");
  assert.equal(e3.displayName, "Share Artifact");
  assert.equal(e3.activeLabel, "Sharing artifact");
  assert.equal(e4.displayName, "Start Run");
  assert.equal(e4.activeLabel, "Starting isolated run");

  const summary = summarizeToolBatch([e1, e2, e3, e4]);
  assert.ok(summary);
  assert.match(summary.text, /Evaluated http:\/\/127\.0\.0\.1:3000/);
  assert.match(summary.text, /Ran studio checks/);
  assert.match(summary.text, /Shared app\.html/);
  assert.match(summary.text, /Started claude \[study\] worktree mono/);

  // Direct parsePlankReport helper coverage on empty report
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-plank-parse-"));
  try {
    const reportPath = path.join(tmpDir, "report.json");
    fs.writeFileSync(
      reportPath,
      JSON.stringify({ schemaVersion: 1, run: { id: "r0" }, outcome: { exit: 0, label: "passed" }, cases: [], checks: [] }),
    );
    const parsed = parsePlankReport(reportPath, tmpDir);
    assert.equal(parsed.totalChecks, 0);
    assert.equal(parsed.screenshotPaths.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
