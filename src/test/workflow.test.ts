import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, saveUserConfig } from "../config.ts";
import { resolveImageTargets } from "../context.ts";
import {
  detectDevCommand,
  formatWorkspaceLabel,
  injectPortIntoDevCommand,
  pickFreePort,
  readGitBranchFast,
} from "../dev.ts";
import {
  buildKnobsApplyPrompt,
  formatKnobsSummary,
  inspectKnobsDiff,
} from "../knobs.ts";
import { classifyToolCall, summarizeToolBatch } from "../orchestrator/activity.ts";
import { OrchestratorAgent } from "../orchestrator/agent.ts";
import {
  executeOrchestratorTool,
  getActiveOrchestratorTools,
  ORCHESTRATOR_TOOLS,
} from "../orchestrator/tools.ts";
import {
  createSessionId,
  listSessions,
  loadSession,
  sanitizeHistoryForPersistence,
  saveSession,
  writeHandoffFile,
} from "../sessions.ts";
import {
  discoverSkills,
  estimateSkillsTokens,
  filterSkills,
  formatSkillsPromptSection,
  parseSkillFrontmatter,
  toggleSkillInConfig,
} from "../skills.ts";
import { htmlToReadableText, parseDuckDuckGoHtml, webFetch, webSearch } from "../web.ts";
import {
  buildReviewBrief,
  buildSweepBrief,
  pickCrossFamilyProvider,
} from "../workflows.ts";
import { WorkerManager } from "../workers/manager.ts";

test("file_edit and file_write work atomically and incur 0 tool schema tokens when disabled", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-edits-test-"));
  try {
    const config = loadConfig({
      cwd: tmpDir,
      userConfigPath: path.join(tmpDir, "cfg.json"),
      features: { bench: true, studio: true },
    });
    const workers = new WorkerManager(config);

    // Enabled by default: both tools included
    assert.equal(config.orchestrator.allowDirectEdits, true);
    const activeOn = getActiveOrchestratorTools(config).map((t) => t.name);
    assert.ok(activeOn.includes("file_edit"));
    assert.ok(activeOn.includes("file_write"));
    assert.equal(activeOn.length, ORCHESTRATOR_TOOLS.length);

    // file_write creates file + parent dirs, refuses accidental overwrite
    const writeNew = await executeOrchestratorTool(
      "file_write",
      { file_path: "nested/demo.txt", content: "alpha\nbeta\ngamma\n" },
      { config, workers },
    );
    assert.equal(writeNew.isError, undefined);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, "nested/demo.txt"), "utf8"),
      "alpha\nbeta\ngamma\n",
    );

    const writeClobber = await executeOrchestratorTool(
      "file_write",
      { file_path: "nested/demo.txt", content: "nope" },
      { config, workers },
    );
    assert.equal(writeClobber.isError, true);

    // file_edit applies exact surgical replacement + rejects ambiguous matches
    const editOk = await executeOrchestratorTool(
      "file_edit",
      { file_path: "nested/demo.txt", target: "beta", replacement: "BETA_2" },
      { config, workers },
    );
    assert.equal(editOk.isError, undefined);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, "nested/demo.txt"), "utf8"),
      "alpha\nBETA_2\ngamma\n",
    );

    // Multi-edit fails atomically if any edit misses
    const editFail = await executeOrchestratorTool(
      "file_edit",
      {
        file_path: "nested/demo.txt",
        edits: [
          { target: "alpha", replacement: "ALPHA" },
          { target: "missing", replacement: "NOPE" },
        ],
      },
      { config, workers },
    );
    assert.equal(editFail.isError, true);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, "nested/demo.txt"), "utf8"),
      "alpha\nBETA_2\ngamma\n",
    );

    // Activity summary classifies edit/write cleanly
    const ev = classifyToolCall("e1", "file_edit", { file_path: "nested/demo.txt" });
    assert.equal(ev.displayName, "Edit File");
    ev.status = "ok";
    assert.equal(summarizeToolBatch([ev])?.text, "Edited demo.txt");

    // Disabled: completely omitted from API tools array (0 tokens) and blocked on execution
    config.orchestrator.allowDirectEdits = false;
    const activeOff = getActiveOrchestratorTools(config).map((t) => t.name);
    assert.ok(!activeOff.includes("file_edit"));
    assert.ok(!activeOff.includes("file_write"));
    assert.equal(activeOff.length, ORCHESTRATOR_TOOLS.length - 2);

    const blockedEdit = await executeOrchestratorTool(
      "file_edit",
      { file_path: "nested/demo.txt", target: "alpha", replacement: "nope" },
      { config, workers },
    );
    assert.equal(blockedEdit.isError, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("skills registry defaults project skills ON, global skills OFF, and toggles individually", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-skills-test-"));
  const projRoot = path.join(tmpDir, "proj", "skills");
  const globRoot = path.join(tmpDir, "global", "skills");
  const cfgPath = path.join(tmpDir, "config.json");
  try {
    fs.mkdirSync(path.join(projRoot, "knobs"), { recursive: true });
    fs.writeFileSync(
      path.join(projRoot, "knobs", "SKILL.md"),
      `---\nname: knobs\ndescription: >-\n  Add a live control drawer to a web prototype.\n---\nBody`,
    );

    fs.mkdirSync(path.join(globRoot, "ambient-evals"), { recursive: true });
    fs.writeFileSync(
      path.join(globRoot, "ambient-evals", "SKILL.md"),
      `---\nname: ambient-evals\ndescription: "Lock in UX paper-cuts with one fast eval."\n---\nBody`,
    );

    // Duplicate name in global should be shadowed by project-local skill
    fs.mkdirSync(path.join(globRoot, "knobs"), { recursive: true });
    fs.writeFileSync(
      path.join(globRoot, "knobs", "SKILL.md"),
      `---\nname: knobs\ndescription: "Global fallback knobs"\n---\nBody`,
    );

    const parsed = parseSkillFrontmatter(
      `---\nname: test\ndescription: >-\n  Line one\n  line two\n---\n`,
    );
    assert.equal(parsed.name, "test");
    assert.equal(parsed.description, "Line one line two");

    const roots = [
      { dir: projRoot, scope: "project" as const, sourceLabel: "project/skills" },
      { dir: globRoot, scope: "global" as const, sourceLabel: "~/.agents" },
    ];

    const initialCfg = { enabled: [], disabled: [] };
    const discovered = discoverSkills(tmpDir, initialCfg, roots);
    assert.equal(discovered.length, 2);

    const knobs = discovered.find((s) => s.name === "knobs")!;
    const evals = discovered.find((s) => s.name === "ambient-evals")!;
    assert.equal(knobs.scope, "project");
    assert.equal(knobs.active, true);
    assert.equal(evals.scope, "global");
    assert.equal(evals.active, false);

    // Token estimate counts only active skills
    const tok1 = estimateSkillsTokens(discovered.filter((s) => s.active));
    assert.ok(tok1 > 0);
    assert.equal(estimateSkillsTokens([]), 0);
    assert.equal(formatSkillsPromptSection([]), "");

    // Enable global skill + disable project skill and persist via config.json
    const afterEnable = toggleSkillInConfig(evals, initialCfg);
    assert.deepEqual(afterEnable.enabled, ["ambient-evals"]);
    const afterDisable = toggleSkillInConfig(knobs, afterEnable);
    assert.deepEqual(afterDisable.disabled, ["knobs"]);

    saveUserConfig({ skills: afterDisable }, cfgPath);
    const reloaded = loadConfig({ cwd: tmpDir, userConfigPath: cfgPath });
    const redisco = discoverSkills(tmpDir, reloaded.skills, roots);
    assert.equal(redisco.find((s) => s.name === "knobs")?.active, false);
    assert.equal(redisco.find((s) => s.name === "ambient-evals")?.active, true);

    assert.equal(filterSkills(redisco, "eval").length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("session persistence strips base64 images, restores agent state, and writes clean handoff markdown", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-sessions-test-"));
  const sessionsDir = path.join(tmpDir, "sessions");
  const handoffsDir = path.join(tmpDir, "handoffs");
  const repoA = path.join(tmpDir, "repo-a");
  const repoB = path.join(tmpDir, "repo-b");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  try {
    const idA = createSessionId(1700000000000);
    const idB = createSessionId(1700000050000);

    const historyWithImg = sanitizeHistoryForPersistence([
      {
        role: "user",
        content: [
          { type: "text", text: "Critique this screenshot" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "AAAA".repeat(100) },
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Tighten the spacing." }] },
    ]);
    assert.equal(
      JSON.stringify(historyWithImg).includes("AAAA"),
      false,
      "base64 image payloads must be stripped before saving",
    );

    saveSession(
      {
        version: 1,
        id: idA,
        cwd: repoA,
        repoName: "repo-a",
        branch: "main",
        model: "claude-sonnet-4-6",
        createdAt: 1700000000000,
        updatedAt: 1700000001000,
        turnCount: 1,
        preview: "Critique this screenshot",
        usage: { inputTokens: 200, outputTokens: 80, cacheReadTokens: 0, cacheCreationTokens: 0 },
        history: historyWithImg,
        chatEntries: [
          { id: "c1", role: "user", text: "Critique this screenshot", timestamp: 1700000000000 },
          { id: "c2", role: "assistant", text: "Tighten the spacing.", timestamp: 1700000001000 },
        ],
      },
      sessionsDir,
    );

    saveSession(
      {
        version: 1,
        id: idB,
        cwd: repoB,
        repoName: "repo-b",
        model: "claude-sonnet-4-6",
        createdAt: 1700000050000,
        updatedAt: 1700000055000,
        turnCount: 1,
        preview: "Audit auth flow",
        usage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 0, cacheCreationTokens: 0 },
        history: [{ role: "user", content: "Audit auth flow" }],
        chatEntries: [
          { id: "c1", role: "user", text: "Audit auth flow", timestamp: 1700000050000 },
        ],
      },
      sessionsDir,
    );

    // Listing for repoA prioritizes repoA even though repoB is newer
    const listForA = listSessions(repoA, sessionsDir);
    assert.equal(listForA.length, 2);
    assert.equal(listForA[0].id, idA);

    const loaded = loadSession(idA, sessionsDir)!;
    assert.equal(loaded.id, idA);
    assert.equal(loaded.chatEntries.length, 2);

    // Agent restoreState hydrates history, entries, and usage cleanly
    const cfg = loadConfig({ cwd: repoA, userConfigPath: path.join(tmpDir, "cfg.json") });
    const agent = new OrchestratorAgent(cfg, new WorkerManager(cfg));
    agent.restoreState({
      history: loaded.history,
      chatEntries: loaded.chatEntries,
      usage: loaded.usage,
    });
    assert.equal(agent.getChatEntries().length, 2);
    assert.equal(agent.usage.inputTokens, 200);
    assert.equal(agent.exportState().history.length, 2);

    // Handoff markdown writes outside the repo and includes resume command
    const handoffPath = writeHandoffFile(
      {
        id: idA,
        cwd: repoA,
        branch: "main",
        model: "claude-sonnet-4-6",
        chatEntries: loaded.chatEntries,
      },
      handoffsDir,
    );
    const md = fs.readFileSync(handoffPath, "utf8");
    assert.match(md, new RegExp(`tio --resume ${idA}`));
    assert.match(md, /Critique this screenshot/);
    assert.match(md, /Tighten the spacing/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("fast git branch reader and port-aware dev launcher detect collisions cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-dev-test-"));
  try {
    // 1. Standard .git/HEAD branch detection
    const subDir = path.join(tmpDir, "packages", "web");
    fs.mkdirSync(path.join(tmpDir, ".git"), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".git", "HEAD"), "ref: refs/heads/feat/studio\n");
    assert.equal(readGitBranchFast(subDir), "feat/studio");
    assert.equal(formatWorkspaceLabel(subDir), "web @ feat/studio");

    // 2. Vite project dev script detection + port shift injection
    fs.writeFileSync(
      path.join(subDir, "package.json"),
      JSON.stringify({ scripts: { dev: "vite" } }),
    );
    const detected = detectDevCommand(subDir)!;
    assert.equal(detected.command, "npm run dev");
    assert.equal(detected.preferredPort, 5173);
    assert.equal(detected.framework, "vite");

    const picked = await pickFreePort(5173, [5173, 5174], async () => true);
    assert.equal(picked.port, 5175);
    assert.equal(picked.shifted, true);
    assert.equal(picked.conflict, 5173);

    assert.equal(
      injectPortIntoDevCommand(detected.command, 5175, detected.framework),
      "PORT=5175 npm run dev -- --port 5175",
    );
    assert.equal(
      injectPortIntoDevCommand("vite --port 5173", 5175, "vite"),
      "vite --port 5175",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("web_fetch and web_search parse clean text/results and cost 0 tokens when disabled", async () => {
  const converted = htmlToReadableText(
    "<html><head><title>Rex &amp; tio</title><style>body{}</style></head><body><h1>Hello</h1><script>evil()</script><p>Line &mdash; one</p><li>Item A</li></body></html>",
  );
  assert.equal(converted.title, "Rex & tio");
  assert.match(converted.text, /Hello/);
  assert.match(converted.text, /Line — one/);
  assert.match(converted.text, /- Item A/);
  assert.doesNotMatch(converted.text, /evil/);

  const fetched = await webFetch("https://example.com/docs", {
    fetchImpl: (async () =>
      new Response("<html><title>Docs</title><body><p>Clean docs body</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch,
  });
  assert.equal(fetched.ok, true);
  if (fetched.ok) {
    assert.equal(fetched.title, "Docs");
    assert.match(fetched.text, /Clean docs body/);
  }

  const ddgHtml = `
    <div class="result results_links">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Frex">Rex Docs</a>
      <a class="result__snippet">Terminal multiplexer with OSC 7501 &amp; 7577.</a>
    </div>
  `;
  const parsed = parseDuckDuckGoHtml(ddgHtml, 5);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].url, "https://example.com/rex");
  assert.equal(parsed[0].title, "Rex Docs");
  assert.match(parsed[0].snippet, /OSC 7501 & 7577/);

  const searched = await webSearch("rex terminal", {
    fetchImpl: (async () => new Response(ddgHtml, { status: 200 })) as typeof fetch,
  });
  assert.equal(searched.ok, true);
  if (searched.ok) assert.equal(searched.results.length, 1);

  // Disabled web tools are completely omitted from active API tool definitions
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-web-cfg-"));
  try {
    const cfg = loadConfig({
      cwd: tmpDir,
      userConfigPath: path.join(tmpDir, "cfg.json"),
      features: { bench: true, studio: true },
    });
    cfg.orchestrator.allowWebTools = false;
    const names = getActiveOrchestratorTools(cfg).map((t) => t.name);
    assert.ok(!names.includes("web_fetch"));
    assert.ok(!names.includes("web_search"));
    assert.equal(names.length, ORCHESTRATOR_TOOLS.length - 2);

    const workers = new WorkerManager(cfg);
    const blocked = await executeOrchestratorTool(
      "web_fetch",
      { url: "https://example.com" },
      { config: cfg, workers },
    );
    assert.equal(blocked.isError, true);

    const ev = classifyToolCall("w1", "web_fetch", { url: "https://superlogical.com/rex" });
    assert.equal(ev.displayName, "Fetch URL");
    ev.status = "ok";
    assert.equal(summarizeToolBatch([ev])?.text, "Fetched superlogical.com");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("image_view resolves directories and globs to return multiple vision blocks in one call", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-shots-test-"));
  // Valid 1x1 PNG header bytes
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  try {
    const shotsDir = path.join(tmpDir, "shots");
    fs.mkdirSync(shotsDir, { recursive: true });
    fs.writeFileSync(path.join(shotsDir, "01-desktop.png"), tinyPng);
    fs.writeFileSync(path.join(shotsDir, "02-mobile.png"), tinyPng);
    fs.writeFileSync(path.join(shotsDir, "notes.txt"), "ignore me");

    const dirRes = resolveImageTargets("shots", tmpDir);
    assert.equal(dirRes.ok, true);
    if (dirRes.ok) {
      assert.equal(dirRes.mode, "dir");
      assert.equal(dirRes.paths.length, 2);
      assert.equal(path.basename(dirRes.paths[0]), "01-desktop.png");
    }

    const globRes = resolveImageTargets("shots/*mobile*.png", tmpDir);
    assert.equal(globRes.ok, true);
    if (globRes.ok) {
      assert.equal(globRes.mode, "glob");
      assert.equal(globRes.paths.length, 1);
    }

    const cfg = loadConfig({
      cwd: tmpDir,
      userConfigPath: path.join(tmpDir, "cfg.json"),
      features: { bench: true, studio: true },
    });
    const exec = await executeOrchestratorTool(
      "image_view",
      { path: "shots", limit: 4 },
      { config: cfg, workers: new WorkerManager(cfg) },
    );
    assert.equal(exec.isError, undefined);
    assert.ok(Array.isArray(exec.output));
    const images = exec.output.filter((p) => p.type === "image");
    assert.equal(images.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("/review, /sweep, and /knobs diff helpers compose sharp briefs and detect knob deltas", () => {
  const picked = pickCrossFamilyProvider([
    { id: "claude", label: "Claude", binary: "claude", resolvedPath: "/bin/claude", available: true, enabled: true, authStatus: "authenticated", models: [], authHint: "", installHint: "", loginArgs: [] },
    { id: "codex", label: "Codex", binary: "codex", resolvedPath: "/bin/codex", available: true, enabled: true, authStatus: "authenticated", models: [], authHint: "", installHint: "", loginArgs: [] },
  ]);
  assert.equal(picked, "codex");

  const rev = buildReviewBrief(process.cwd(), "HEAD~1");
  assert.equal(rev.name, "review vs HEAD~1");
  assert.match(rev.prompt, /top 5 highest-leverage/i);

  const sw = buildSweepBrief("races", "src/tui");
  assert.equal(sw.name, "sweep: races");
  assert.match(sw.prompt, /src\/tui/);

  // Test knobs diff against git HEAD in a temporary git repo
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-knobs-test-"));
  try {
    spawnSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir, stdio: "ignore" });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: tmpDir, stdio: "ignore" });
    const knobsFile = path.join(tmpDir, "knobs.values.json");
    fs.writeFileSync(knobsFile, JSON.stringify({ heroGap: 12, accent: "#ff5a36" }, null, 2));
    spawnSync("git", ["add", "knobs.values.json"], { cwd: tmpDir, stdio: "ignore" });
    spawnSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });

    // Tweak a dial value
    fs.writeFileSync(knobsFile, JSON.stringify({ heroGap: 20, accent: "#ff5a36", dense: true }, null, 2));
    const inspected = inspectKnobsDiff(tmpDir);
    assert.equal(inspected.ok, true);
    if (inspected.ok) {
      assert.equal(inspected.info.hasBaseline, true);
      assert.equal(inspected.info.changes.length, 2);
      const summary = formatKnobsSummary(inspected.info);
      assert.match(summary, /heroGap: 12 → 20/);
      assert.match(summary, /\+ dense: true/);
      assert.match(buildKnobsApplyPrompt(inspected.info), /Bake the saved prototype dial choices/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("loadConfig resolves ANTHROPIC_API_KEY from Doppler only when explicitly configured", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-doppler-test-"));
  const cfgPath = path.join(tmpDir, "config.json");
  const prevEnv = process.env.ANTHROPIC_API_KEY;
  const prevProj = process.env.TIO_DOPPLER_PROJECT;
  const prevCfg = process.env.TIO_DOPPLER_CONFIG;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.TIO_DOPPLER_PROJECT;
  delete process.env.TIO_DOPPLER_CONFIG;
  try {
    // 1. Default (tests/offline): does not invoke Doppler
    let called = false;
    const withoutDoppler = loadConfig({
      cwd: tmpDir,
      userConfigPath: cfgPath,
      dopplerReader: () => {
        called = true;
        return "sk-ant-doppler";
      },
    });
    assert.equal(called, false);
    assert.equal(withoutDoppler.orchestrator.apiKeySource, "none");

    // 2. allowDoppler without dopplerProject / env / doppler.yaml: still skips Doppler (safe for external users)
    const unconfigured = loadConfig({
      cwd: tmpDir,
      userConfigPath: cfgPath,
      allowDoppler: true,
      dopplerReader: () => {
        called = true;
        return "sk-ant-doppler";
      },
    });
    assert.equal(called, false);
    assert.equal(unconfigured.orchestrator.apiKeySource, "none");

    // 3. With local doppler.yaml (including list-item `- project:` syntax): resolves project/config
    fs.writeFileSync(
      path.join(tmpDir, "doppler.yaml"),
      "setup:\n  - project: tio\n    config: prd\n",
      "utf8",
    );
    let seenProject = "";
    let seenConfig = "";
    const withDopplerYaml = loadConfig({
      cwd: tmpDir,
      userConfigPath: cfgPath,
      allowDoppler: true,
      dopplerReader: (_name, project, cfg) => {
        seenProject = project;
        seenConfig = cfg;
        return "sk-ant-from-doppler";
      },
    });
    assert.equal(seenProject, "tio");
    assert.equal(seenConfig, "prd");
    assert.equal(withDopplerYaml.orchestrator.apiKey, "sk-ant-from-doppler");
    assert.equal(withDopplerYaml.orchestrator.apiKeySource, "doppler");

    // 4. Env overrides Doppler cleanly
    process.env.ANTHROPIC_API_KEY = "sk-ant-from-env";
    const fromEnv = loadConfig({
      cwd: tmpDir,
      userConfigPath: cfgPath,
      allowDoppler: true,
      dopplerReader: () => "sk-ant-from-doppler",
    });
    assert.equal(fromEnv.orchestrator.apiKey, "sk-ant-from-env");
    assert.equal(fromEnv.orchestrator.apiKeySource, "env");
  } finally {
    if (prevEnv === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevEnv;
    if (prevProj === undefined) delete process.env.TIO_DOPPLER_PROJECT;
    else process.env.TIO_DOPPLER_PROJECT = prevProj;
    if (prevCfg === undefined) delete process.env.TIO_DOPPLER_CONFIG;
    else process.env.TIO_DOPPLER_CONFIG = prevCfg;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
