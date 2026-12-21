import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../config.ts";
import {
  detectProvidersWithAuth,
  normalizeProviderAlias,
  PROVIDERS,
} from "../providers/index.ts";
import { buildWorkerEnv } from "../workers/manager.ts";

test("provider aliases normalize properly", () => {
  assert.equal(normalizeProviderAlias("claude"), "claude");
  assert.equal(normalizeProviderAlias("codex"), "codex");
  assert.equal(normalizeProviderAlias("openai"), "codex");
  assert.equal(normalizeProviderAlias("grok"), "grok");
  assert.equal(normalizeProviderAlias("xai"), "grok");
  assert.equal(normalizeProviderAlias("google"), "google");
  assert.equal(normalizeProviderAlias("agy"), "google");
  assert.equal(normalizeProviderAlias("antigravity"), "google");
  assert.equal(normalizeProviderAlias("gemini"), "google");
  assert.equal(normalizeProviderAlias("unknown"), null);
});

test("claude adapter builds headless stream-json invocation and strips ANTHROPIC_API_KEY", () => {
  const inv = PROVIDERS.claude.buildInvocation(
    { provider: "claude", prompt: "audit auth", model: "opus", permissionMode: "auto" },
    { command: "claude", useApiKey: false },
  );
  assert.equal(inv.command, "claude");
  assert.deepEqual(inv.args, [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--model",
    "opus",
    "--permission-mode",
    "bypassPermissions",
    "--",
    "audit auth",
  ]);

  const env = buildWorkerEnv(
    PROVIDERS.claude,
    { useApiKey: false },
    { ANTHROPIC_API_KEY: "sk-ant-secret", PATH: "/usr/bin" },
  );
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.PATH, "/usr/bin");

  const parsedInit = PROVIDERS.claude.parseLine(
    JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-4-6", session_id: "s1" }),
  );
  assert.equal(parsedInit?.kind, "system");
  assert.equal(parsedInit?.model, "claude-sonnet-4-6");
  assert.equal(parsedInit?.sessionId, "s1");

  const parsedResult = PROVIDERS.claude.parseLine(
    JSON.stringify({ type: "result", result: "All checks passed", is_error: false }),
  );
  assert.equal(parsedResult?.isFinalResult, true);
  assert.equal(parsedResult?.text, "All checks passed");
});

test("codex adapter pipes prompt via stdin and strips OPENAI_API_KEY", () => {
  const inv = PROVIDERS.codex.buildInvocation(
    { provider: "codex", prompt: "write tests", model: "gpt-5.4", permissionMode: "read-only" },
    { command: "codex", useApiKey: false },
  );
  assert.equal(inv.command, "codex");
  assert.equal(inv.stdin, "write tests");
  assert.deepEqual(inv.args, [
    "-a",
    "never",
    "exec",
    "--json",
    "--ephemeral",
    "-m",
    "gpt-5.4",
    "-s",
    "read-only",
    "-",
  ]);

  const env = buildWorkerEnv(
    PROVIDERS.codex,
    { useApiKey: false },
    { OPENAI_API_KEY: "sk-openai-secret" },
  );
  assert.equal(env.OPENAI_API_KEY, undefined);

  const parsedMsg = PROVIDERS.codex.parseLine(
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "Tests added." },
    }),
  );
  assert.equal(parsedMsg?.isFinalResult, true);
  assert.equal(parsedMsg?.text, "Tests added.");
});

test("grok adapter builds headless streaming-json invocation and strips XAI/GROK keys", () => {
  const inv = PROVIDERS.grok.buildInvocation(
    { provider: "grok", prompt: "review diff", model: "grok-build", permissionMode: "auto" },
    { command: "grok", useApiKey: false },
  );
  assert.equal(inv.command, "grok");
  assert.deepEqual(inv.args, [
    "--no-auto-update",
    "--output-format",
    "streaming-json",
    "--always-approve",
    "-m",
    "grok-build",
    "-p",
    "review diff",
  ]);

  const env = buildWorkerEnv(
    PROVIDERS.grok,
    { useApiKey: false },
    { XAI_API_KEY: "xai-123", GROK_API_KEY: "grok-456" },
  );
  assert.equal(env.XAI_API_KEY, undefined);
  assert.equal(env.GROK_API_KEY, undefined);

  const parsed = PROVIDERS.grok.parseLine(
    JSON.stringify({ type: "result", text: "Looks good" }),
  );
  assert.equal(parsed?.isFinalResult, true);
  assert.equal(parsed?.text, "Looks good");
});

test("google adapter builds agy headless stream-json invocation and strips GEMINI/GOOGLE keys", () => {
  const inv = PROVIDERS.google.buildInvocation(
    { provider: "google", prompt: "draft docs", model: "gemini-4-neon-high", permissionMode: "auto" },
    { command: "agy", useApiKey: false },
  );
  assert.equal(inv.command, "agy");
  assert.deepEqual(inv.args, [
    "-p",
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--dangerously-skip-permissions",
    "--model",
    "gemini-4-neon-high",
    "--",
    "draft docs",
  ]);

  const env = buildWorkerEnv(
    PROVIDERS.google,
    { useApiKey: false },
    { GEMINI_API_KEY: "gem-123", GOOGLE_API_KEY: "goog-456" },
  );
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.GOOGLE_API_KEY, undefined);

  const parsedInit = PROVIDERS.google.parseLine(
    JSON.stringify({ type: "init", conversation_id: "conv-42", model: "gemini-4-neon-high" }),
  );
  assert.equal(parsedInit?.kind, "system");
  assert.equal(parsedInit?.sessionId, "conv-42");

  const parsedMsg = PROVIDERS.google.parseLine(
    JSON.stringify({ type: "message", role: "assistant", content: "Draft ready." }),
  );
  assert.equal(parsedMsg?.kind, "text");
  assert.equal(parsedMsg?.text, "Draft ready.");
});

test("provider auth status parsers handle signed-in and signed-out states", () => {
  assert.deepEqual(
    PROVIDERS.claude.parseAuthStatus(
      0,
      JSON.stringify({ loggedIn: true, subscriptionType: "max", authMethod: "claude.ai" }),
      "",
    ),
    { status: "authenticated", detail: "max · claude.ai" },
  );
  assert.equal(
    PROVIDERS.claude.parseAuthStatus(0, JSON.stringify({ loggedIn: false }), "").status,
    "unauthenticated",
  );

  assert.deepEqual(
    PROVIDERS.codex.parseAuthStatus(0, "Logged in using ChatGPT\n", ""),
    { status: "authenticated", detail: "ChatGPT" },
  );
  assert.equal(
    PROVIDERS.codex.parseAuthStatus(1, "Not logged in", "").status,
    "unauthenticated",
  );

  assert.deepEqual(
    PROVIDERS.grok.parseAuthStatus(0, "✓ Logged in as dev@example.com\n", ""),
    { status: "authenticated", detail: "dev@example.com" },
  );
  assert.equal(
    PROVIDERS.grok.parseAuthStatus(1, "Not logged in", "").status,
    "unauthenticated",
  );

  assert.deepEqual(
    PROVIDERS.google.parseAuthStatus(0, "Signed in as dev@example.com (Google OAuth).\n", ""),
    { status: "authenticated", detail: "dev@example.com · Google OAuth" },
  );
  assert.equal(
    PROVIDERS.google.parseAuthStatus(1, "Not signed in", "").status,
    "unauthenticated",
  );
});

test("detectProvidersWithAuth runs checks in parallel and strips API keys", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-auth-"));
  const fakeClaude = path.join(tmpDir, "fake-claude");
  const fakeCodex = path.join(tmpDir, "fake-codex");

  fs.writeFileSync(
    fakeClaude,
    `#!${process.execPath}\nconsole.log(JSON.stringify({ loggedIn: !process.env.ANTHROPIC_API_KEY, subscriptionType: "pro", authMethod: "claude.ai" }));\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    fakeCodex,
    `#!${process.execPath}\nconsole.error("Not logged in"); process.exit(1);\n`,
    { mode: 0o755 },
  );

  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";

  try {
    const config = loadConfig({ cwd: tmpDir, features: { studio: true } });
    config.providers.claude.command = fakeClaude;
    config.providers.codex.command = fakeCodex;
    config.providers.grok.command = path.join(tmpDir, "nonexistent-grok");
    config.providers.google.command = path.join(tmpDir, "nonexistent-agy");

    const results = await detectProvidersWithAuth(config);
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));

    assert.equal(byId.claude.authStatus, "authenticated");
    assert.equal(byId.claude.authDetail, "pro · claude.ai");
    assert.equal(byId.codex.authStatus, "unauthenticated");
    assert.equal(byId.grok.authStatus, "missing");
    assert.equal(byId.google.authStatus, "missing");
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
