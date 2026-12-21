import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig, saveUserConfig } from "../config.ts";
import { stripAnsi, visibleLength } from "../tui/ansi.ts";
import {
  addPatchToBank,
  deletePatchFromBank,
  loadPatchBank,
  savePatchBank,
  updatePatchInBank,
} from "../tui/banner-patches.ts";
import {
  extractFocusEvents,
  extractMouseEvents,
  moveWordLeft,
  moveWordRight,
  offsetForDisplayCol,
  sanitizePastedText,
} from "../tui/app.ts";
import {
  CAMERA_PRESETS,
  computeMotionViewport,
  generateTextPixelGrid,
  MARK_PRESETS,
  PALETTE_PRESETS,
  serializeBannerConfigTs,
  SPIN_SEQUENCES,
  SPIN_SPEED_STEPS,
} from "../tui/banner-studio.ts";
import { getEmblemDimensions, renderEmblemLines } from "../tui/banner.ts";
import { BANNER_CONFIG } from "../tui/banner-config.ts";
import {
  renderIndicatorFrame,
  SPINNER_CONFIG,
  SPINNER_STYLES,
  styleActivityLabel,
} from "../tui/spinner.ts";
import { loadSpinnerPatchBank } from "../tui/spinner-patches.ts";
import { serializeSpinnerConfigTs } from "../tui/spinner-studio.ts";
import {
  buildLiveFrame,
  computeViewportScroll,
  formatCommittedEntry,
  formatStartupBanner,
  type InlineRenderState,
  layoutComposer,
} from "../tui/layout.ts";

function baseState(overrides?: Partial<InlineRenderState>): InlineRenderState {
  return {
    cols: 100,
    rows: 30,
    version: "0.1.0",
    model: "claude-sonnet-4-6",
    permissionMode: "auto",
    hasApiKey: true,
    orchestratorBusy: false,
    streamingText: "",
    activeTools: [],
    usage: { inputTokens: 420, outputTokens: 110, cacheReadTokens: 0, cacheCreationTokens: 0 },
    providers: [
      { id: "claude", label: "Claude Code", binary: "claude", resolvedPath: "/opt/homebrew/bin/claude", available: true, enabled: true, authStatus: "authenticated", authDetail: "max · claude.ai", models: [], authHint: "", installHint: "", loginArgs: ["auth", "login"] },
      { id: "codex", label: "OpenAI Codex", binary: "codex", resolvedPath: "/usr/local/bin/codex", available: true, enabled: true, authStatus: "unauthenticated", authDetail: "not signed in", models: [], authHint: "Run `codex login`", installHint: "", loginArgs: ["login"] },
      { id: "grok", label: "Grok CLI", binary: "grok", resolvedPath: null, available: false, enabled: true, authStatus: "missing", models: [], authHint: "", installHint: "", loginArgs: ["login"] },
      { id: "google", label: "Google (agy)", binary: "agy", resolvedPath: "/usr/local/bin/agy", available: true, enabled: true, authStatus: "authenticated", authDetail: "Google OAuth", models: [], authHint: "", installHint: "", loginArgs: ["login"] },
    ],
    workers: [
      {
        id: "R1",
        name: "audit auth",
        provider: "claude",
        model: "sonnet",
        prompt: "audit auth",
        cwd: "/tmp/demo",
        command: "claude",
        args: [],
        status: "running",
        startedAt: Date.now() - 4000,
        logs: [
          { timestamp: Date.now(), kind: "system", text: "spawned: claude" },
          { timestamp: Date.now(), kind: "tool", text: "[tool] Read src/auth.ts" },
        ],
        finalOutput: "",
      },
    ],
    inputText: "",
    inputCursor: 0,
    drawer: "none",
    drawerIndex: 0,
    helpCategoryIndex: 0,
    inspectScrollOffset: 0,
    selectedWorkerId: "R1",
    spinnerTick: 1,
    ...overrides,
  };
}

test("inline layout renders minimal fx-style composer and status footer", () => {
  const banner = formatStartupBanner({
    version: "0.1.0",
    cols: 90,
    cwd: "/tmp/project",
    model: "claude-sonnet-4-6",
    permissionMode: "auto",
    hasApiKey: true,
    rexConnected: true,
  });
  assert.equal(banner.length, getEmblemDimensions(BANNER_CONFIG).rows + 2); // leading blank + emblem rows + trailing blank
  const plainBanner = banner.map(stripAnsi).join("\n");
  assert.match(plainBanner, /tio 0\.1\.0/);
  assert.match(plainBanner, /claude-sonnet-4-6 · auto/);
  assert.match(plainBanner, /rex/);
  assert.match(plainBanner, /\/tmp\/project/);
  // Truecolor half-block emblem present and width-safe
  assert.ok(banner.some((l) => l.includes("\x1b[38;2;") && l.includes("▀")));
  for (const line of banner) {
    assert.ok(visibleLength(line) <= 90);
  }
  // Narrow terminal fallback stays strictly within width
  const narrowBanner = formatStartupBanner({ version: "0.1.0", cols: 32 });
  for (const line of narrowBanner) {
    assert.ok(visibleLength(line) <= 32);
  }

  // Boot Graphic Studio presets, camera presets, spin sequences, text-to-mark, and serializer
  assert.ok(MARK_PRESETS.length >= 6);
  assert.ok(PALETTE_PRESETS.length >= 6);
  assert.ok(CAMERA_PRESETS.length >= 10);
  assert.ok(SPIN_SEQUENCES.length >= 8);
  assert.ok(SPIN_SPEED_STEPS.length >= 7);

  // Verify wide mark ("wings", 28x10) fits with zero border clipping across figure-8 motion frames
  const wingsGrid = generateTextPixelGrid("wings");
  assert.equal(wingsGrid[0].length, 28);
  const fig8 = SPIN_SEQUENCES.find((s) => s.name === "figure-8")!;
  const wingsBase = {
    name: "wings",
    paletteName: "pearl + vermilion",
    grid: wingsGrid,
    letterStops: PALETTE_PRESETS[0].letterStops,
    accentStops: PALETTE_PRESETS[0].accentStops,
    gradientMode: "diagonal" as const,
    gutter: 4,
    titleStyle: "white" as const,
    perspective: 45,
  };
  const fit = computeMotionViewport(wingsBase, fig8, 90, 32);
  for (let step = 0; step < 24; step++) {
    const phase = (step / 24) * Math.PI * 2;
    const pose = { ...wingsBase, ...fit, ...fig8.sample(phase, wingsBase) };
    const rendered = renderEmblemLines(pose).map(stripAnsi);
    // Top row and bottom row should not touch hard top/bottom edge on all columns, and left/right columns stay clear
    const leftEdgeFilled = rendered.some((r) => r[0] !== " ");
    const rightEdgeFilled = rendered.some((r) => r[r.length - 1] !== " ");
    assert.equal(leftEdgeFilled, false, `figure-8 clipped left edge at step ${step}`);
    assert.equal(rightEdgeFilled, false, `figure-8 clipped right edge at step ${step}`);
  }
  for (const seq of SPIN_SEQUENCES) {
    const sample = seq.sample(1.25, wingsBase);
    assert.equal(typeof sample.yaw, "number");
    assert.equal(typeof sample.pitch, "number");
  }

  // Patch bank: loads valid persisted bank and supports save/update/delete cleanly
  const seeded = loadPatchBank();
  assert.ok(seeded.patches.length >= 1);
  assert.ok(seeded.patches.some((p) => p.id === seeded.activePatchId));

  const tmpPatches = path.join(os.tmpdir(), `tio-patches-test-${process.pid}.json`);
  try {
    const added = addPatchToBank(seeded, {
      label: "test prism",
      design: { ...wingsBase, depth: 4 },
      motionName: "figure-8",
      motionSpeed: 1.5,
    });
    assert.equal(added.bank.activePatchId, added.patch.id);
    const updated = updatePatchInBank(added.bank, added.patch.id, {
      design: { ...wingsBase, depth: 5 },
      motionSpeed: 2.0,
    });
    savePatchBank(updated, tmpPatches);
    const reloaded = loadPatchBank(tmpPatches);
    const found = reloaded.patches.find((p) => p.id === added.patch.id);
    assert.equal(found?.design.depth, 5);
    assert.equal(found?.motionSpeed, 2.0);
    const afterDel = deletePatchFromBank(reloaded, added.patch.id);
    assert.equal(afterDel.deleted, true);
    assert.equal(afterDel.bank.patches.length, seeded.patches.length);
  } finally {
    try {
      fs.unlinkSync(tmpPatches);
    } catch {
      // ignore
    }
  }

  // Activity Indicator engine: all 12 styles render exact dimensions + valid patch bank + serializer
  assert.equal(SPINNER_STYLES.length, 12);
  for (const styleDef of SPINNER_STYLES) {
    const cfg = {
      ...SPINNER_CONFIG,
      style: styleDef.id,
      width: styleDef.defaultWidth,
      height: styleDef.defaultHeight,
    };
    const frame = renderIndicatorFrame(5, cfg);
    assert.equal(frame.length, styleDef.defaultHeight);
    for (const row of frame) {
      assert.equal(visibleLength(row), styleDef.defaultWidth);
    }
  }
  assert.ok(stripAnsi(styleActivityLabel("thinking…", 4, SPINNER_CONFIG)) === "thinking…");
  const spinnerBank = loadSpinnerPatchBank();
  assert.ok(spinnerBank.patches.length >= 5);
  assert.match(serializeSpinnerConfigTs(SPINNER_CONFIG), /export const SPINNER_CONFIG/);
  const generated = generateTextPixelGrid("tio");
  assert.equal(generated.length, 10);
  assert.ok(generated.some((r) => r.includes("@"))); // i-dot accent
  const serialized = serializeBannerConfigTs({
    name: "tio",
    paletteName: "pearl + vermilion",
    grid: generated,
    letterStops: PALETTE_PRESETS[0].letterStops,
    accentStops: PALETTE_PRESETS[0].accentStops,
    gradientMode: "radial",
    gutter: 4,
    titleStyle: "accent",
    width: 22,
    height: 8,
    scale: 0.9,
    yaw: -20,
    pitch: 15,
    roll: -5,
    depth: 3,
    perspective: 50,
  });
  assert.match(serialized, /export const BANNER_CONFIG/);
  assert.match(serialized, /gradientMode: "radial"/);
  assert.match(serialized, /width: 22/);
  assert.match(serialized, /height: 8/);
  assert.match(serialized, /yaw: -20/);
  assert.match(serialized, /depth: 3/);

  // 3D extruded + custom-dimension banner renders exact row count and stays within cols
  const banner3d = formatStartupBanner({
    version: "0.1.0",
    cols: 90,
    cwd: "/tmp/project",
    model: "claude-sonnet-4-6",
    permissionMode: "auto",
    hasApiKey: true,
    design: {
      name: "tio",
      paletteName: "pearl + vermilion",
      grid: MARK_PRESETS[0].grid,
      letterStops: PALETTE_PRESETS[0].letterStops,
      accentStops: PALETTE_PRESETS[0].accentStops,
      gradientMode: "diagonal",
      gutter: 4,
      titleStyle: "white",
      width: 22,
      height: 8,
      scale: 0.9,
      yaw: -22,
      pitch: 14,
      roll: -4,
      depth: 3,
      perspective: 45,
    },
  });
  assert.equal(banner3d.length, 10); // leading blank + 8 emblem rows + trailing blank
  assert.ok(banner3d.some((l) => l.includes("\x1b[38;2;") && (l.includes("▀") || l.includes("▄"))));
  for (const line of banner3d) {
    assert.ok(visibleLength(line) <= 90);
  }

  const frame = buildLiveFrame(baseState({ workers: [] }));
  assert.equal(frame.lines.length, 3); // composer, blank, status footer
  assert.match(stripAnsi(frame.lines[0]), /^› /);
  assert.equal(frame.cursor?.row, 0);
  assert.equal(frame.cursor?.col, 2);
  assert.match(stripAnsi(frame.lines[2]), /auto · sonnet-4-6/);
  for (const line of frame.lines) {
    assert.ok(visibleLength(line) <= 100);
  }

  // Transient bottom-bar alert renders cleanly without opening an empty drawer
  const alertFrame = buildLiveFrame(
    baseState({
      workers: [],
      footerAlert: { text: "no active runs", tone: "warn" },
    }),
  );
  assert.equal(alertFrame.lines.length, 3);
  assert.match(stripAnsi(alertFrame.lines[2]), /no active runs/);
});

test("inline slash command drawer filters commands and stays within width", () => {
  const frame = buildLiveFrame(
    baseState({
      inputText: "/sp",
      inputCursor: 3,
      drawer: "slash",
    }),
  );
  const plain = frame.lines.map(stripAnsi).join("\n");
  assert.match(plain, /\/spawn/);
  assert.doesNotMatch(plain, /\/quit/);
  for (const line of frame.lines) {
    assert.ok(visibleLength(line) <= 100);
  }
});

test("inline runs drawer shows active runs and live preview lines", () => {
  const frame = buildLiveFrame(
    baseState({
      drawer: "workers",
      drawerIndex: 0,
    }),
  );
  const plain = frame.lines.map(stripAnsi).join("\n");
  assert.match(plain, /Runs 1/);
  assert.match(plain, /R1/);
  assert.match(plain, /audit auth/);
  assert.match(plain, /Read src\/auth\.ts/);
  assert.equal(frame.cursor, undefined);
  for (const line of frame.lines) {
    assert.ok(visibleLength(line) <= 100);
  }
});

test("committed user and assistant entries format cleanly for native scrollback", () => {
  const userLines = formatCommittedEntry(
    { id: "c1", role: "user", text: "Hello orchestrator", timestamp: Date.now() },
    80,
  );
  assert.match(stripAnsi(userLines[0]), /^› Hello orchestrator$/);

  const toolLines = formatCommittedEntry(
    { id: "c2", role: "tool", text: "spawn_worker(claude)", meta: "ok", timestamp: Date.now() },
    80,
  );
  assert.match(stripAnsi(toolLines[0]), /✓ spawn_worker\(claude\)/);
});

test("status footer hides provider dots from main UI while /providers drawer shows them", () => {
  const frame = buildLiveFrame(baseState({ workers: [], cols: 100 }));
  const footer = stripAnsi(frame.lines[2]);
  assert.match(footer, /^auto · sonnet-4-6/);
  assert.doesNotMatch(footer, /claude|codex|grok|agy/);

  const providersFrame = buildLiveFrame(baseState({ drawer: "providers", cols: 100 }));
  const drawerPlain = providersFrame.lines.map(stripAnsi).join("\n");
  assert.match(drawerPlain, /claude/);
  assert.match(drawerPlain, /google \(agy\)/);
});

test("live tools and workers render below composer and swap cleanly with drawers or collapse", () => {
  const activeFrame = buildLiveFrame(
    baseState({
      orchestratorBusy: true,
      activeTools: ['list_files({"path":"src"})', 'read_file({"path":"src/tui/layout.ts"})'],
      drawer: "none",
      activityCollapsed: false,
    }),
  );
  const activePlain = activeFrame.lines.map(stripAnsi);
  // Composer stays anchored at row 0; tools and workers render below it
  assert.match(activePlain[0], /^› /);
  assert.equal(activeFrame.cursor?.row, 0);
  const belowPrompt = activePlain.slice(1).join("\n");
  assert.match(belowPrompt, /list_files/);
  assert.match(belowPrompt, /audit auth/);
  assert.match(belowPrompt, /\^t hide/);

  // Opening a drawer (e.g., typing /) swaps out the live activity panel
  const slashFrame = buildLiveFrame(
    baseState({
      orchestratorBusy: true,
      activeTools: ['list_files({"path":"src"})'],
      inputText: "/h",
      inputCursor: 2,
      drawer: "slash",
    }),
  );
  const slashPlain = slashFrame.lines.map(stripAnsi);
  assert.match(slashPlain[0], /^› \/h/);
  const slashBelow = slashPlain.slice(1).join("\n");
  assert.match(slashBelow, /\/help/);
  assert.doesNotMatch(slashBelow, /list_files/);

  // Collapsing activity shrinks below-prompt slot to compact status footer
  const collapsedFrame = buildLiveFrame(
    baseState({
      orchestratorBusy: true,
      activeTools: ['list_files({"path":"src"})', 'read_file({"path":"src/tui/layout.ts"})'],
      drawer: "none",
      activityCollapsed: true,
    }),
  );
  assert.equal(collapsedFrame.lines.length, 3);
  assert.match(stripAnsi(collapsedFrame.lines[0]), /^› /);
  const collapsedFooter = stripAnsi(collapsedFrame.lines[2]);
  assert.match(collapsedFooter, /2 tools/);
  assert.match(collapsedFooter, /\^t show activity/);
});

test("streaming assistant reply stays above composer while active workers sit below composer", () => {
  const frame = buildLiveFrame(
    baseState({
      orchestratorBusy: true,
      streamingText: "Summarizing results from both workers...",
      drawer: "none",
      activityCollapsed: false,
    }),
  );
  const plain = frame.lines.map(stripAnsi);
  const composerIdx = plain.findIndex((l) => l.startsWith("› "));
  assert.ok(composerIdx > 0, "streaming text should appear above composer");
  assert.match(plain.slice(0, composerIdx).join("\n"), /Summarizing results/);
  assert.match(plain.slice(composerIdx + 1).join("\n"), /audit auth/);
  assert.equal(frame.cursor?.row, composerIdx);
});

test("assistant numbered lists get blank line separation and hanging indents", () => {
  const lines = formatCommittedEntry(
    {
      id: "c9",
      role: "assistant",
      text:
        "Summary:\n1. First item that is long enough to wrap onto a second line cleanly.\n2. Second item right after the first.",
      timestamp: Date.now(),
    },
    54,
  ).map(stripAnsi);

  const idx1 = lines.findIndex((l) => l.startsWith("1. "));
  const idx2 = lines.findIndex((l) => l.startsWith("2. "));
  assert.ok(idx1 > 0, "numbered list should follow summary");
  assert.equal(lines[idx1 - 1], "", "blank line before numbered list");
  assert.ok(idx2 > idx1 + 1, "first item wrapped and separated from second");
  assert.equal(lines[idx2 - 1], "", "blank line between item 1 and item 2");
  assert.match(lines[idx1 + 1], /^   \S/, "wrapped continuation has hanging indent");
  assert.equal(lines[lines.length - 1], "", "trailing blank line after assistant entry");
});

test("leadingSpacer adds breathing room above composer after tight tool/worker lines", () => {
  const frame = buildLiveFrame(baseState({ workers: [], leadingSpacer: true }));
  const plain = frame.lines.map(stripAnsi);
  assert.equal(plain[0], "");
  assert.match(plain[1], /^› /);
  assert.equal(frame.cursor?.row, 1);
});

test("all drawers stay strictly within narrow terminal widths to prevent ghost carets", () => {
  const narrowCols = 60;
  const drawers = [
    baseState({ cols: narrowCols, workers: [], drawer: "workers" }),
    baseState({ cols: narrowCols, drawer: "workers" }),
    baseState({ cols: narrowCols, drawer: "inspect" }),
    baseState({ cols: narrowCols, drawer: "providers" }),
    baseState({ cols: narrowCols, drawer: "repos", repos: [] }),
    baseState({ cols: narrowCols, drawer: "config" }),
    baseState({
      cols: narrowCols,
      drawer: "skills",
      skills: [
        {
          name: "ambient-evals",
          description: "Lock in UX paper-cuts, boundary bugs, and regressions with one fast black-box eval.",
          filePath: "/tmp/skills/ambient-evals/SKILL.md",
          scope: "project",
          sourceLabel: "project/skills",
          active: true,
        },
        {
          name: "copywriting-super-long-name-example",
          description: "Write or improve marketing copy for landing pages, pricing pages, and feature pages.",
          filePath: "/tmp/.agents/skills/copywriting/SKILL.md",
          scope: "global",
          sourceLabel: "~/.agents",
          active: false,
        },
      ],
      skillsFilter: "",
    }),
    baseState({
      cols: narrowCols,
      drawer: "sessions",
      sessions: [
        {
          id: "20261221-140000-abc123",
          cwd: "/tmp/demo",
          repoName: "demo-very-long-repository-name",
          branch: "feat/polish",
          model: "claude-sonnet-4-6",
          createdAt: Date.now() - 3600_000,
          updatedAt: Date.now() - 120_000,
          turnCount: 4,
          preview: "Critique the hero layout and tighten the spacing rhythm across narrow viewports",
          filePath: "/tmp/sessions/20261221-140000-abc123.json",
        },
      ],
    }),
    baseState({ cols: narrowCols, drawer: "help" }),
    baseState({ cols: narrowCols, drawer: "slash", inputText: "/", inputCursor: 1 }),
    baseState({ cols: narrowCols, drawer: "welcome", hasApiKey: false }),
  ];

  for (const state of drawers) {
    const frame = buildLiveFrame(state);
    for (const line of frame.lines) {
      assert.ok(
        visibleLength(line) <= narrowCols,
        `drawer "${state.drawer}" exceeded ${narrowCols} cols: "${stripAnsi(line)}" (${visibleLength(line)})`,
      );
    }
  }
});

test("word navigation and bracketed paste sanitization behave cleanly", () => {
  const text = "critique the visual spacing";
  // From end (27): word left -> start of "spacing" (20), then "visual" (13), then "the" (9), then "critique" (0)
  assert.equal(moveWordLeft(text, 27), 20);
  assert.equal(moveWordLeft(text, 20), 13);
  assert.equal(moveWordLeft(text, 13), 9);
  assert.equal(moveWordLeft(text, 9), 0);
  assert.equal(moveWordLeft(text, 0), 0);

  // From start (0): word right -> end of "critique" (8), end of "the" (12), end of "visual" (19), end of "spacing" (27)
  assert.equal(moveWordRight(text, 0), 8);
  assert.equal(moveWordRight(text, 8), 12);
  assert.equal(moveWordRight(text, 12), 19);
  assert.equal(moveWordRight(text, 19), 27);

  // Bracketed paste strips trailing newlines and preserves internal newlines in multiline composer
  assert.equal(sanitizePastedText("hello world\r\n"), "hello world");
  assert.equal(sanitizePastedText("line one\nline two\n\n"), "line one\nline two");
  assert.equal(sanitizePastedText("line one\nline two\n\n", false), "line one line two");
});

test("multiline composer wraps long text and handles explicit newlines with accurate cursor", () => {
  const longText = "critique the visual hierarchy and spacing in this screenshot";
  const comp = layoutComposer(longText, longText.length, 28);
  assert.ok(comp.rows.length >= 2, "long prompt should wrap onto multiple rows");
  assert.equal(comp.cursorRow, comp.rows.length - 1);
  assert.equal(comp.cursorCol, comp.rows[comp.cursorRow].text.length);

  const frame = buildLiveFrame(
    baseState({
      cols: 34,
      workers: [],
      inputText: "first line\nsecond line",
      inputCursor: 11, // start of "second line"
    }),
  );
  const plain = frame.lines.map(stripAnsi);
  assert.equal(plain[0], "› first line");
  assert.equal(plain[1], "  second line");
  assert.equal(frame.cursor?.row, 1);
  assert.equal(frame.cursor?.col, 2);
});

test("/config drawer renders settings, hides footer model info when toggled off, and persists", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-config-test-"));
  const cfgPath = path.join(tmpDir, "config.json");
  try {
    const initial = loadConfig({ cwd: tmpDir, userConfigPath: cfgPath });
    assert.equal(initial.ui.showFooterModel, true);

    const openFrame = buildLiveFrame(
      baseState({
        cols: 96,
        workers: [],
        config: initial,
        drawer: "config",
        drawerIndex: 0,
      }),
    );
    const openPlain = openFrame.lines.map(stripAnsi).join("\n");
    assert.match(openPlain, /Direct file edits/);
    assert.match(openPlain, /Footer workspace/);
    assert.match(openPlain, /Footer model info/);
    assert.match(openPlain, /Voice/);
    assert.match(openPlain, /desk-mate/);
    assert.match(openPlain, /auto/);
    assert.match(openPlain, /sonnet-4-6/);

    // Workspace pill is hidden by default so the footer stays clean on launch,
    // and appears when explicitly enabled in /config.
    assert.equal(initial.ui.showFooterWorkspace, false);
    const wsDefaultHidden = buildLiveFrame(
      baseState({
        cols: 96,
        workers: [],
        config: initial,
        workspaceLabel: "pylon @ main",
      }),
    );
    assert.doesNotMatch(stripAnsi(wsDefaultHidden.lines[2] ?? ""), /pylon @ main/);

    saveUserConfig(
      {
        ui: {
          ...initial.ui,
          showFooterModel: false,
          showFooterWorkspace: true,
          idleScreensaverMinutes: 10,
        },
        orchestrator: {
          voice: "dry",
          allowDirectEdits: false,
        },
      },
      cfgPath,
    );
    const reloaded = loadConfig({ cwd: tmpDir, userConfigPath: cfgPath });
    assert.equal(reloaded.ui.showFooterModel, false);
    assert.equal(reloaded.ui.showFooterWorkspace, true);
    assert.equal(reloaded.ui.idleScreensaverMinutes, 10);
    assert.equal(reloaded.orchestrator.voice, "dry");
    assert.equal(reloaded.orchestrator.allowDirectEdits, false);

    const toggledFooterFrame = buildLiveFrame(
      baseState({
        cols: 96,
        workers: [],
        config: reloaded,
        workspaceLabel: "pylon @ main",
        drawer: "none",
      }),
    );
    const footerLine = stripAnsi(
      toggledFooterFrame.lines[toggledFooterFrame.lines.length - 1] ?? "",
    );
    assert.doesNotMatch(footerLine, /sonnet-4-6/);
    assert.doesNotMatch(footerLine, /\bauto\b/);
    assert.match(footerLine, /pylon @ main/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("static streaming canvas pads empty rows for zero-scroll streaming and collapses when drawer opens", () => {
  const frame = buildLiveFrame(
    baseState({
      cols: 80,
      rows: 24,
      workers: [],
      orchestratorBusy: true,
      streamingLines: ["First line", "Second line"],
      streamCanvasRows: 10,
      heldStreamCount: 12,
      drawer: "none",
    }),
  );
  const plain = frame.lines.map(stripAnsi);
  // 2 content lines + 8 canvas padding lines + 1 blank separator = composer at row 11
  const composerIdx = plain.findIndex((l) => l.startsWith("› "));
  assert.equal(composerIdx, 11);
  assert.match(plain[plain.length - 1] ?? "", /12 more lines streaming/);

  // Opening a drawer omits canvas padding so the drawer remains compact
  const drawerFrame = buildLiveFrame(
    baseState({
      cols: 80,
      rows: 24,
      workers: [],
      orchestratorBusy: true,
      streamingLines: ["First line", "Second line"],
      streamCanvasRows: 10,
      drawer: "config",
    }),
  );
  const drawerComposerIdx = drawerFrame.lines
    .map(stripAnsi)
    .findIndex((l) => l.startsWith("› "));
  assert.equal(drawerComposerIdx, 3);
});

test("extractFocusEvents parses DECSET 1004 focus-in/out without mangling keys or SS3 arrows", () => {
  assert.deepEqual(extractFocusEvents("\x1b[O"), { focusChange: false, rest: "" });
  assert.deepEqual(extractFocusEvents("\x1b[I"), { focusChange: true, rest: "" });
  assert.deepEqual(extractFocusEvents("\x1b[O\x1b[Ihello"), {
    focusChange: true,
    rest: "hello",
  });
  assert.deepEqual(extractFocusEvents("\x1bOA\x1b[A"), {
    focusChange: null,
    rest: "\x1bOA\x1b[A",
  });
});

test("sticky-bottom viewport flows short content from top and pins dock to bottom when tall", () => {
  // Short transcript (5 lines) + 3-line dock <= 20 rows -> flows from row 0
  const shortTranscript = ["line 1", "line 2", "line 3", "line 4", "line 5"];
  const shortFrame = buildLiveFrame(
    baseState({
      cols: 80,
      rows: 20,
      workers: [],
      transcriptLines: shortTranscript,
      followBottom: true,
    }),
  );
  const shortPlain = shortFrame.lines.map(stripAnsi);
  assert.equal(shortPlain[0], "line 1");
  assert.match(shortPlain[5] ?? "", /^› /);
  assert.equal(shortFrame.cursor?.row, 5);

  // Tall transcript (40 lines) -> composer + footer pin solidly to bottom of 20-row viewport
  const tallTranscript = Array.from({ length: 40 }, (_, i) => `row ${i + 1}`);
  const tallFrame = buildLiveFrame(
    baseState({
      cols: 80,
      rows: 20,
      workers: [],
      transcriptLines: tallTranscript,
      followBottom: true,
    }),
  );
  const tallPlain = tallFrame.lines.map(stripAnsi);
  assert.equal(tallPlain.length, 20);
  // Dock is 3 rows (composer, blank, footer) -> viewportHeight = 17, composer at row 17
  assert.equal(tallPlain[0], "row 24");
  assert.equal(tallPlain[16], "row 40");
  assert.match(tallPlain[17] ?? "", /^› /);
  assert.equal(tallFrame.cursor?.row, 17);
  assert.equal(tallFrame.hiddenBelow, 0);

  // Scrolled up by 10 lines -> shows scroll indicator first in footer and keeps dock pinned
  const scrolledFrame = buildLiveFrame(
    baseState({
      cols: 62,
      rows: 20,
      workers: [],
      transcriptLines: tallTranscript,
      followBottom: false,
      transcriptScrollTop: 13,
    }),
  );
  const scrolledPlain = scrolledFrame.lines.map(stripAnsi);
  assert.equal(scrolledPlain.length, 20);
  assert.equal(scrolledPlain[0], "row 14");
  assert.equal(scrolledFrame.hiddenBelow, 10);
  assert.match(scrolledPlain[19] ?? "", /↓ 10 more lines below/);
});

test("extractMouseEvents traps SGR wheel ticks and strips clicks without leaking chars", () => {
  assert.deepEqual(extractMouseEvents("\x1b[<64;12;8M"), {
    wheelDelta: -3,
    hadMouseEvent: true,
    rest: "",
  });
  assert.deepEqual(extractMouseEvents("\x1b[<65;12;8M\x1b[<65;12;8M"), {
    wheelDelta: 6,
    hadMouseEvent: true,
    rest: "",
  });
  assert.deepEqual(extractMouseEvents("\x1b[<0;10;5M\x1b[<0;10;5mhi"), {
    wheelDelta: 0,
    hadMouseEvent: true,
    rest: "hi",
  });
});

test("computeViewportScroll bounds stale stream anchors on resize and offsetForDisplayCol preserves emoji boundaries", () => {
  // Simulates widening terminal (40 -> 140 cols) where 60-line transcript reflows to 17 lines
  const reflowed = computeViewportScroll({
    totalLines: 17,
    viewportHeight: 20,
    scrollTop: 44,
    followBottom: false,
    streamPinnedTop: 44,
  });
  assert.equal(reflowed.top, 0);
  assert.equal(reflowed.hiddenBelow, 0);

  // Narrower viewport where totalLines > viewportHeight still bounds anchor < totalLines
  const partialReflow = computeViewportScroll({
    totalLines: 25,
    viewportHeight: 15,
    scrollTop: 44,
    followBottom: false,
    streamPinnedTop: 44,
  });
  assert.equal(partialReflow.top, 24);

  // Vertical display-col mapping over wide emoji must NEVER split a UTF-16 surrogate pair
  const emojiRow = "hi 🚀 👨‍👩‍👧 ok";
  for (let col = 0; col <= 15; col++) {
    const off = offsetForDisplayCol(emojiRow, col);
    const before = emojiRow.slice(0, off);
    const after = emojiRow.slice(off);
    // Neither slice may end/start with an unpaired surrogate
    assert.ok(!/[\uD800-\uDBFF]$/.test(before), `split high surrogate at col ${col}`);
    assert.ok(!/^[\uDC00-\uDFFF]/.test(after), `split low surrogate at col ${col}`);
  }
  // Display col 3 is right at "🚀" (cols 3..4); col 4 must stay before "🚀", col 5 advances past it
  assert.equal(offsetForDisplayCol(emojiRow, 3), 3);
  assert.equal(offsetForDisplayCol(emojiRow, 4), 3);
  assert.equal(offsetForDisplayCol(emojiRow, 5), 5);
});
