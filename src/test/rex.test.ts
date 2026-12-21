import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../config.ts";
import {
  classifyToolCall,
  getToolDisplayName,
  summarizeToolBatch,
  TOOL_DISPLAY_NAMES,
} from "../orchestrator/activity.ts";
import { executeOrchestratorTool, ORCHESTRATOR_TOOLS } from "../orchestrator/tools.ts";
import { buildWorkerEnv, PROVIDERS } from "../providers/index.ts";
import {
  buildOsc7501,
  buildOsc7577Clear,
  buildOsc7577Resume,
} from "../rex.ts";
import { filterSlashCommands } from "../tui/drawers.ts";
import { WorkerManager } from "../workers/manager.ts";

test("OSC 7501 encodes root status, blocked kind, and clear sequences per spec", () => {
  assert.equal(
    buildOsc7501({ state: "working", app: "tio" }),
    "\x1b]7501;state=working:app=tio\x1b\\",
  );
  assert.equal(
    buildOsc7501({
      state: "blocked",
      app: "tio",
      kind: "auth",
      msg: "Waiting for GitHub login",
    }),
    `\x1b]7501;state=blocked:kind=auth:app=tio:msg=${Buffer.from("Waiting for GitHub login", "utf8").toString("base64")}\x1b\\`,
  );
  assert.equal(
    buildOsc7501({ state: "clear" }),
    "\x1b]7501;state=clear\x1b\\",
  );
});

test("OSC 7501 encodes hierarchical child Run records and strips forbidden control chars", () => {
  const seq = buildOsc7501({
    state: "working",
    id: "runs/R1",
    title: "claude [study]\nHero layout\x07",
    msg: "Scanning tokens\r\n\tpage.tsx",
    progress: 42,
  });

  const expectedTitle = Buffer.from("claude [study] Hero layout", "utf8").toString("base64");
  const expectedMsg = Buffer.from("Scanning tokens page.tsx", "utf8").toString("base64");

  assert.equal(
    seq,
    `\x1b]7501;state=working:id=runs/R1:title=${expectedTitle}:progress=42:msg=${expectedMsg}\x1b\\`,
  );

  // progress is omitted for done/error/idle states
  const doneSeq = buildOsc7501({
    state: "done",
    id: "runs/R1",
    progress: 100,
    msg: "Completed",
  });
  assert.ok(!doneSeq.includes("progress="));
});

test("OSC 7577 matches official Rex Program Resume SHA-256 test vectors", () => {
  const token = "dummy-token-replace-me";

  // Vector 1: Basic report
  const v1 = buildOsc7577Resume({
    pid: 74877,
    timeSec: 1795543200,
    argv: ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"],
    token,
  });
  assert.equal(
    v1,
    "\x1b]7577;pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b\x1b\\",
  );

  // Vector 2: Clear report
  const v2 = buildOsc7577Clear({
    pid: 74877,
    timeSec: 1795543200,
    token,
  });
  assert.equal(
    v2,
    "\x1b]7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\x1b\\",
  );

  // Vector 3: Report with cwd
  const v3 = buildOsc7577Resume({
    pid: 74877,
    timeSec: 1795543200,
    argv: ["lazygit"],
    cwd: "/home/user/src/project",
    token,
  });
  assert.equal(
    v3,
    "\x1b]7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1\x1b\\",
  );

  // Without token, returns null
  const prevToken = process.env.OSC7577_TOKEN;
  delete process.env.OSC7577_TOKEN;
  try {
    assert.equal(buildOsc7577Resume({ argv: ["tio"] }), null);
    assert.equal(buildOsc7577Clear(), null);
  } finally {
    if (prevToken !== undefined) process.env.OSC7577_TOKEN = prevToken;
  }
});

test("buildWorkerEnv strips OSC7577_TOKEN from headless Runs", () => {
  const prev = process.env.OSC7577_TOKEN;
  process.env.OSC7577_TOKEN = "secret-rex-token";
  try {
    const env = buildWorkerEnv(PROVIDERS.claude, { enabled: true });
    assert.equal(env.OSC7577_TOKEN, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
  } finally {
    if (prev === undefined) delete process.env.OSC7577_TOKEN;
    else process.env.OSC7577_TOKEN = prev;
  }
});

test("Rex tools, slash commands, and activity summaries are wired cleanly", async () => {
  const toolNames = ORCHESTRATOR_TOOLS.map((t) => t.name);
  assert.ok(toolNames.includes("pane_list"));
  assert.ok(toolNames.includes("pane_read"));
  assert.ok(toolNames.includes("pane_ports"));
  assert.ok(toolNames.includes("pane_open"));
  assert.ok(toolNames.includes("file_edit"));
  assert.ok(toolNames.includes("file_write"));
  assert.ok(toolNames.includes("web_fetch"));
  assert.ok(toolNames.includes("web_search"));
  assert.ok(toolNames.includes("bench_open"));
  assert.equal(toolNames.length, 24);
  for (const name of toolNames) {
    assert.ok(
      TOOL_DISPLAY_NAMES[name],
      `every canonical tool must have a TUI display name: missing "${name}"`,
    );
  }

  const popMatches = filterSlashCommands("pop", "All").map((c) => c.name);
  const floatMatches = filterSlashCommands("float", "All").map((c) => c.name);
  assert.ok(popMatches.includes("pop"));
  assert.ok(floatMatches.includes("float"));

  const evPorts = classifyToolCall("t1", "pane_ports", {});
  assert.equal(evPorts.displayName, "Scan Ports");
  assert.equal(evPorts.activeLabel, "Scanning ports");
  evPorts.status = "ok";
  assert.equal(summarizeToolBatch([evPorts])?.text, "Scanned ports");

  const evFloat = classifyToolCall("t2", "pane_open", { action: "float", label: "diff" });
  assert.equal(evFloat.displayName, "Open Pane");
  assert.equal(evFloat.activeLabel, "Opening overlay");
  evFloat.status = "ok";
  assert.equal(summarizeToolBatch([evFloat])?.text, "Opened overlay");
  assert.equal(getToolDisplayName("studio_eval"), "Visual Eval");

  // shell_exec also strips OSC7577_TOKEN
  const prev = process.env.OSC7577_TOKEN;
  process.env.OSC7577_TOKEN = "do-not-leak";
  try {
    const config = loadConfig({ cwd: process.cwd() });
    const workers = new WorkerManager(config);
    const res = await executeOrchestratorTool(
      "shell_exec",
      { command: 'printf "tok=%s" "$OSC7577_TOKEN"' },
      { config, workers },
    );
    assert.equal(res.isError, false);
    assert.ok(typeof res.output === "string" && res.output.includes("tok="));
    assert.ok(!String(res.output).includes("do-not-leak"));
  } finally {
    if (prev === undefined) delete process.env.OSC7577_TOKEN;
    else process.env.OSC7577_TOKEN = prev;
  }
});
