import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  renderBenchTabBar,
  renderCompareColumns,
  renderEvalRows,
  renderImageStageLines,
  renderKnobsRows,
} from "../bench/bench-app.ts";
import {
  encodeKittyImageSequence,
  fitImageToCells,
  readImageDimensions,
  resolveBenchImages,
  supportsKittyGraphics,
} from "../bench/image.ts";
import {
  BenchBridgeClient,
  BenchBridgeServer,
  type BenchCommand,
  type BenchEvent,
  type BenchSurfaceSpec,
  sendBenchEvent,
} from "../bench/bridge.ts";
import {
  adjustKnobItem,
  formatEvalFixPrompt,
  loadKnobsDeck,
  saveKnobsDeck,
} from "../bench/surfaces.ts";
import { loadConfig } from "../config.ts";
import { executeOrchestratorTool } from "../orchestrator/tools.ts";
import { WorkerManager } from "../workers/manager.ts";
import {
  buildCommentModalCard,
  buildNotesModalCard,
  buildSendModalCard,
  compositeOverlayCard,
  formatStyledRowWithGutter,
  renderBenchFooter,
  renderBenchHeader,
  renderHelpModalCard,
} from "../bench/chrome.ts";
import {
  extractDiffExcerpt,
  loadGitUnifiedDiff,
  parseUnifiedDiff,
} from "../bench/diff.ts";
import {
  discoverMarkdownFiles,
  extractSourceExcerpt,
  renderMarkdownDocument,
} from "../bench/markdown.ts";
import {
  addAnnotationToBatch,
  createReviewBatch,
  formatReviewBatch,
} from "../bench/review.ts";
import { stripAnsi, visibleLength } from "../tui/ansi.ts";

test("review batch formats single-file and multi-file notes in structured, compact, and json modes", () => {
  const batch = createReviewBatch("docs/auth-plan.md");
  addAnnotationToBatch(
    batch,
    {
      documentPath: "docs/auth-plan.md",
      startLine: 18,
      endLine: 22,
      text: "Refresh tokens live in localStorage.\nRotated on every 401.",
      preview: "Refresh tokens live in localStorage. Rotated on every 401.",
      section: "## Token Refresh",
    },
    "Move refresh tokens to an HttpOnly cookie.",
  );

  const structured = formatReviewBatch(batch, "structured");
  assert.match(structured, /^Review feedback on `docs\/auth-plan\.md`:/);
  assert.match(structured, /1\. \*\*L18-L22\*\* \(## Token Refresh\)/);
  assert.match(structured, /> Refresh tokens live in localStorage\./);
  assert.match(structured, /Comment: Move refresh tokens to an HttpOnly cookie\./);

  const compact = formatReviewBatch(batch, "compact");
  assert.match(compact, /Feedback on `docs\/auth-plan\.md`:/);
  assert.match(compact, /- L18-L22/);

  const jsonSingle = JSON.parse(formatReviewBatch(batch, "json")) as {
    document_path: string;
    annotations: Array<{ start_line: number; comment: string }>;
  };
  assert.equal(jsonSingle.document_path, "docs/auth-plan.md");
  assert.equal(jsonSingle.annotations[0].start_line, 18);

  // Add second file to test multi-file grouping
  addAnnotationToBatch(
    batch,
    {
      documentPath: "DESIGN.md",
      startLine: 4,
      endLine: 4,
      text: "Uniform 14px type.",
      preview: "Uniform 14px type.",
    },
    "",
  );
  const multiStructured = formatReviewBatch(batch, "structured");
  assert.match(multiStructured, /^Review feedback on 2 files:/);
  assert.match(multiStructured, /## `docs\/auth-plan\.md`/);
  assert.match(multiStructured, /## `DESIGN\.md`/);
  assert.match(multiStructured, /\(Highlighted for attention\)/);

  const jsonMulti = JSON.parse(formatReviewBatch(batch, "json")) as {
    documents: Array<{ document_path: string }>;
  };
  assert.equal(jsonMulti.documents.length, 2);
});

test("BenchBridgeServer delivers review payloads atomically and cleans up on stop", async () => {
  const bridgeDir = path.join(os.tmpdir(), `tio-bench-test-${process.pid}-${Date.now()}`);
  const received: BenchEvent[] = [];
  const server = new BenchBridgeServer((ev) => received.push(ev), bridgeDir);

  try {
    await server.start();
    const res = await sendBenchEvent(bridgeDir, {
      type: "submit_review",
      source: "doc",
      format: "structured",
      text: "Review feedback on `PLAN.md`:\n\n1. **L4**\n> Ship it\n\nComment: Tighten scope.",
      noteCount: 1,
      documents: ["PLAN.md"],
      autoSubmit: true,
    });
    assert.equal(res.ok, true);
    server.drain();
    assert.equal(received.length, 1);
    assert.equal(received[0].type, "submit_review");
    if (received[0].type === "submit_review") {
      assert.equal(received[0].noteCount, 1);
      assert.deepEqual(received[0].documents, ["PLAN.md"]);
    }
  } finally {
    server.stop();
  }
  assert.equal(fs.existsSync(bridgeDir), false);
});

test("Markdown renderer anchors source lines, block scopes, tables, TOC, and discovers files", () => {
  const md = [
    "# Studio Spec",
    "",
    "Intro paragraph line one.",
    "Intro paragraph line two.",
    "",
    "## Layout",
    "",
    "| Token | Value |",
    "| --- | --- |",
    "| gap | 12px |",
    "",
    "```ts",
    "const gap = 12;",
    "```",
  ].join("\n");

  const rendered = renderMarkdownDocument(md, 64, "rendered");
  assert.equal(rendered.toc.length, 2);
  assert.equal(rendered.toc[0].title, "Studio Spec");
  assert.equal(rendered.toc[1].sourceLine, 6);

  const paraRow = rendered.rows.find((r) => r.plain.includes("Intro paragraph line one"))!;
  assert.equal(paraRow.startLine, 3);
  assert.equal(paraRow.blockStartLine, 3);
  assert.equal(paraRow.blockEndLine, 4);

  const tableRow = rendered.rows.find((r) => r.plain.includes("12px"))!;
  assert.equal(tableRow.blockKind, "table");
  assert.equal(tableRow.blockStartLine, 8);
  assert.equal(tableRow.blockEndLine, 10);

  const excerpt = extractSourceExcerpt(rendered, "SPEC.md", 3, 4);
  assert.equal(excerpt.section, "# Studio Spec");
  assert.match(excerpt.text, /Intro paragraph line one/);

  const raw = renderMarkdownDocument(md, 64, "raw");
  assert.equal(raw.rows.some((r) => r.plain === "## Layout"), true);

  // Markdown discovery puts README.md first in name sort
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-doc-browser-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "z-notes.md"), "# Z");
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Readme");
    const files = discoverMarkdownFiles(tmpDir, "name");
    assert.equal(files.length, 2);
    assert.equal(files[0].relPath, "README.md");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("shared bench chrome and modals fit cleanly within narrow split pane widths", () => {
  const cols = 60;
  const rows = 24;
  const header = renderBenchHeader({
    toolLabel: "tio doc",
    title: "docs/very-long-architecture-specification.md",
    modeTag: "rendered",
    noteCount: 3,
    rightMeta: "L18/140 · 13%",
    cols,
  });
  const footer = renderBenchFooter({
    hints: "Enter select/comment · Tab block · a notes · s send · ? help",
    cols,
  });
  const row = formatStyledRowWithGutter({
    styledContent: "Sample line with enough text to test narrow split truncation safely",
    plainContent: "Sample line with enough text to test narrow split truncation safely",
    sourceLine: 18,
    showLineNumbers: true,
    isAnnotated: true,
    isCursor: true,
    isSelected: false,
    isSearchMatch: false,
    cols,
  });

  for (const line of [...header, row, ...footer]) {
    assert.ok(
      visibleLength(line) <= cols,
      `bench chrome exceeded ${cols} cols: "${stripAnsi(line)}" (${visibleLength(line)})`,
    );
  }

  const batch = createReviewBatch("PLAN.md");
  addAnnotationToBatch(
    batch,
    {
      documentPath: "PLAN.md",
      startLine: 10,
      endLine: 12,
      text: "Excerpt line",
      preview: "Excerpt line",
      section: "## Plan",
    },
    "Keep it crisp.",
  );

  const base = Array.from({ length: rows }, () => "");
  const cards = [
    buildCommentModalCard({
      excerpt: {
        documentPath: "PLAN.md",
        startLine: 10,
        endLine: 12,
        text: "Excerpt line",
        preview: "Excerpt line",
        section: "## Plan",
      },
      commentText: "Keep it crisp.",
      commentCursor: 14,
      connectedToTio: true,
      cols,
    }),
    buildSendModalCard({
      batch,
      format: "structured",
      autoSubmit: true,
      connectedToTio: true,
      cols,
      rows,
    }),
    buildNotesModalCard({
      annotations: batch.annotations,
      selectedIndex: 0,
      cols,
      rows,
    }),
    renderHelpModalCard("tio doc"),
  ];

  for (const card of cards) {
    const composited = compositeOverlayCard(base, cols, rows, card);
    for (const line of composited.lines) {
      assert.ok(
        visibleLength(line) <= cols,
        `modal "${card.title}" exceeded ${cols} cols: "${stripAnsi(line)}" (${visibleLength(line)})`,
      );
    }
  }
});

test("unified diff parser anchors files, line numbers, hunk scopes, and multi-file diff annotations", () => {
  const sampleDiff = [
    "diff --git a/src/auth.ts b/src/auth.ts",
    "index 1111111..2222222 100644",
    "--- a/src/auth.ts",
    "+++ b/src/auth.ts",
    "@@ -10,4 +10,5 @@ export function refresh() {",
    " const token = readCookie();",
    "-localStorage.setItem('rt', token);",
    "+setHttpOnlyCookie('rt', token);",
    "+emitAuditLog('refresh');",
    " return token;",
    "diff --git a/src/ui.css b/src/ui.css",
    "index 3333333..4444444 100644",
    "--- a/src/ui.css",
    "+++ b/src/ui.css",
    "@@ -2,3 +2,3 @@",
    " .hero {",
    "-  gap: 2px;",
    "+  gap: 16px;",
    " }",
  ].join("\n");

  const parsed = parseUnifiedDiff(sampleDiff, 72);
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.files[0].path, "src/auth.ts");
  assert.equal(parsed.files[0].added, 2);
  assert.equal(parsed.files[0].removed, 1);
  assert.equal(parsed.totalAdded, 3);
  assert.equal(parsed.totalRemoved, 2);

  const addRowIdx = parsed.rows.findIndex((r) => r.plain.includes("setHttpOnlyCookie"));
  assert.ok(addRowIdx > 0);
  const addRow = parsed.rows[addRowIdx];
  assert.equal(addRow.sourceLine, 11);
  assert.equal(addRow.documentPath, "src/auth.ts");
  assert.ok(addRow.hunkEndRow > addRow.hunkStartRow);

  const excerpt = extractDiffExcerpt(parsed, addRow.hunkStartRow, addRow.hunkEndRow)!;
  assert.equal(excerpt.documentPath, "src/auth.ts");
  assert.match(excerpt.section ?? "", /^@@ -10,4 \+10,5 @@/);
  assert.match(excerpt.text, /\+setHttpOnlyCookie/);

  const batch = createReviewBatch("src/auth.ts");
  addAnnotationToBatch(batch, excerpt, "Also rotate CSRF token here.");
  const cssIdx = parsed.rows.findIndex((r) => r.plain.includes("gap: 16px"));
  addAnnotationToBatch(
    batch,
    extractDiffExcerpt(parsed, cssIdx, cssIdx)!,
    "Nice rhythm bump.",
  );

  const formatted = formatReviewBatch(batch, "structured");
  assert.match(formatted, /^Review feedback on 2 files:/);
  assert.match(formatted, /## `src\/auth\.ts`/);
  assert.match(formatted, /## `src\/ui\.css`/);
  assert.match(formatted, /Comment: Also rotate CSRF token here\./);

  // Non-git directory returns clean error without throwing
  const tmpNonGit = fs.mkdtempSync(path.join(os.tmpdir(), "tio-nongit-"));
  try {
    const res = loadGitUnifiedDiff(tmpNonGit);
    assert.equal(res.ok, false);
  } finally {
    fs.rmSync(tmpNonGit, { recursive: true, force: true });
  }
});

test("bidirectional BenchBridge pushes commands to live BenchApp client and tracks heartbeat", async () => {
  const bridgeDir = path.join(os.tmpdir(), `tio-bench-bidir-${process.pid}-${Date.now()}`);
  const receivedEvents: BenchEvent[] = [];
  const receivedCommands: BenchCommand[] = [];
  const server = new BenchBridgeServer((ev) => receivedEvents.push(ev), bridgeDir);
  const client = new BenchBridgeClient(bridgeDir, (cmd) => receivedCommands.push(cmd));

  try {
    await server.start();
    assert.equal(server.isBenchAlive(), false);

    client.start();
    assert.equal(server.isBenchAlive(), true);

    const pushRes = server.pushCommand({
      type: "open_surface",
      spec: {
        kind: "doc",
        title: "Plan Brief",
        markdown: "# Plan\n\nShip the bench pane.",
      },
      toast: "tio opened: Plan Brief",
    });
    assert.equal(pushRes.ok, true);
    client.drain();
    assert.equal(receivedCommands.length, 1);
    assert.equal(receivedCommands[0].type, "open_surface");

    const evRes = await sendBenchEvent(bridgeDir, {
      type: "action",
      source: "eval",
      action: "rerun_eval",
      payload: { targetLabel: "localhost:3000" },
    });
    assert.equal(evRes.ok, true);
    server.drain();
    assert.equal(receivedEvents.length, 1);
  } finally {
    client.stop();
    assert.equal(server.isBenchAlive(), false);
    server.stop();
  }
});

test("compare, knobs, eval surfaces and bench_open tool render cleanly within narrow splits", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tio-bench-surfaces-"));
  try {
    // 1. Knobs deck load, adjust, save
    const knobsFile = path.join(tmpDir, "knobs.values.json");
    fs.writeFileSync(knobsFile, JSON.stringify({ gap: 12, dense: false, accent: "#bfb48f" }, null, 2));
    const loaded = loadKnobsDeck(tmpDir);
    assert.equal(loaded.ok, true);
    if (loaded.ok) {
      assert.equal(loaded.deck.items.length, 3);
      assert.equal(adjustKnobItem(loaded.deck, 0, 1, false), true);
      assert.equal(loaded.deck.items[0].value, 14);
      assert.equal(adjustKnobItem(loaded.deck, 1, 1, false), true);
      assert.equal(loaded.deck.items[1].value, true);
      saveKnobsDeck(loaded.deck);
      const saved = JSON.parse(fs.readFileSync(knobsFile, "utf8")) as { gap: number; dense: boolean };
      assert.equal(saved.gap, 14);
      assert.equal(saved.dense, true);

      const knobsLines = renderKnobsRows({
        deck: loaded.deck,
        selectedIndex: 0,
        cols: 60,
        height: 16,
      });
      for (const l of knobsLines) assert.ok(visibleLength(l) <= 60);
    }

    // 2. Tab bar, compare columns, and eval checklist all stay <= 60 cols
    const tabBar = renderBenchTabBar({
      tabs: [
        { kind: "doc", title: "ARCHITECTURE_PLAN.md" },
        { kind: "diff", title: "R1" },
        { kind: "compare", title: "R1 vs R2" },
      ],
      activeIndex: 2,
      noteCount: 2,
      rightMeta: "2 runs",
      cols: 60,
    });
    for (const l of tabBar) assert.ok(visibleLength(l) <= 60);

    const compareLines = renderCompareColumns({
      runs: [
        {
          id: "R1",
          name: "minimal hairline layout",
          provider: "claude",
          role: "study",
          status: "completed",
          branch: "wings/r1",
          cwd: tmpDir,
          elapsed: "18s",
          diffStat: "2 files changed, 24 insertions(+)",
          changedFiles: ["M styles.css", "M index.html"],
          summary: "Stripped outer card borders and tightened spacing.",
        },
        {
          id: "R2",
          name: "editorial grid study",
          provider: "codex",
          role: "study",
          status: "completed",
          branch: "wings/r2",
          cwd: tmpDir,
          elapsed: "22s",
          diffStat: "3 files changed, 40 insertions(+)",
          changedFiles: ["M styles.css"],
          summary: "Introduced asymmetric two-column header.",
        },
      ],
      focusedCol: 0,
      scrollOffset: 0,
      cols: 60,
      height: 16,
    });
    for (const l of compareLines) assert.ok(visibleLength(l) <= 60);

    const evalReport = {
      runId: "eval-1",
      targetLabel: "http://127.0.0.1:3000",
      outcomeLabel: "findings",
      totalChecks: 8,
      passingChecks: 6,
      findings: [
        {
          id: "f1",
          identity: "desktop/contrast",
          status: "fail",
          outcome: "regression",
          severity: "high",
          title: "Low contrast footnote text",
          details: "Ratio 2.1:1 below 4.5:1 minimum on #0e0f12",
        },
      ],
      screenshotPaths: ["/tmp/desktop.png"],
      summary: "6/8 passed",
      timestamp: Date.now(),
    };
    const evalLines = renderEvalRows({
      report: evalReport,
      selectedIndex: 0,
      pinnedIds: new Set(["f1"]),
      cols: 60,
      height: 16,
    });
    for (const l of evalLines) assert.ok(visibleLength(l) <= 60);
    assert.match(
      formatEvalFixPrompt(evalReport, evalReport.findings, "Keep dark muted tone"),
      /Low contrast footnote text/,
    );

    // 3. Agent-supplied bench_open tool dispatches inline Markdown doc & eval report cleanly
    const pushedSpecs: BenchSurfaceSpec[] = [];
    const cfg = loadConfig({
      cwd: tmpDir,
      userConfigPath: path.join(tmpDir, "cfg.json"),
      features: { bench: true, studio: true },
    });
    const workers = new WorkerManager(cfg);
    const benchHooks = {
      openSurface: async (spec: BenchSurfaceSpec) => {
        pushedSpecs.push(spec);
        return { ok: true, detail: `Opened ${spec.kind}` };
      },
      getLastEvalReport: () => evalReport,
    };

    const docCall = await executeOrchestratorTool(
      "bench_open",
      { surface: "doc", title: "Refactor Plan", markdown: "# Plan\n\nStep 1" },
      { config: cfg, workers, bench: benchHooks },
    );
    assert.equal(docCall.isError, false);
    assert.equal(pushedSpecs[0]?.kind, "doc");
    assert.match(String(docCall.output), /Do NOT summarize, bullet, or repeat its contents in chat/i);

    const evalCall = await executeOrchestratorTool(
      "bench_open",
      { surface: "eval" },
      { config: cfg, workers, bench: benchHooks },
    );
    assert.equal(evalCall.isError, false);
    assert.equal(pushedSpecs[1]?.kind, "eval");

    const imageCall = await executeOrchestratorTool(
      "bench_open",
      { surface: "image", file_path: "fixtures/studio-landing/screenshot.png", compare: true },
      { config: cfg, workers, bench: benchHooks },
    );
    assert.equal(imageCall.isError, false);
    assert.equal(pushedSpecs[2]?.kind, "image");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("image bench parses PNG dimensions, fits aspect ratio, encodes Kitty chunks, and renders single/split stages", () => {
  // Valid 1x1 PNG buffer
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  assert.deepEqual(readImageDimensions(tinyPng), { width: 1, height: 1 });

  // Real bundled fixture screenshot
  const fixturePath = path.resolve(process.cwd(), "fixtures/studio-landing/screenshot.png");
  const fixtureRes = resolveBenchImages({
    cwd: process.cwd(),
    filePath: fixturePath,
  });
  assert.equal(fixtureRes.ok, true);
  if (fixtureRes.ok) {
    assert.equal(fixtureRes.images.length, 1);
    assert.ok((fixtureRes.images[0].width ?? 0) > 100);
    assert.ok((fixtureRes.images[0].height ?? 0) > 100);
  }

  // Aspect ratio fit stays within maxCols x maxRows
  const fit = fitImageToCells(1440, 900, 60, 20);
  assert.ok(fit.cols <= 60 && fit.cols >= 2);
  assert.ok(fit.rows <= 20 && fit.rows >= 2);

  // Kitty Graphics encoder emits proper header, C=1 non-moving cursor, and terminal chunk m=0
  const seq = encodeKittyImageSequence(tinyPng, {
    imageId: 100,
    row: 5,
    col: 4,
    cols: 30,
    rows: 12,
  });
  assert.match(seq, /^\x1b\[5;4H\x1b_Ga=T,f=100,q=2,C=1,i=100,c=30,r=12,m=0;/);
  assert.ok(seq.endsWith("\x1b\\"));

  // Rex env enables Kitty Graphics automatically
  assert.equal(supportsKittyGraphics({ REX_BLOCK: "blk-1" }), true);
  assert.equal(supportsKittyGraphics({ TIO_KITTY_GRAPHICS: "0", REX_BLOCK: "blk-1" }), false);

  // Single and split-compare stage layouts stay strictly within cols=60
  const imgA = {
    filePath: "/tmp/01-before.png",
    relPath: "shots/01-before.png",
    basename: "01-before.png",
    bytes: 42_000,
    mtimeMs: 1,
    width: 1440,
    height: 900,
    ext: ".png",
  };
  const imgB = {
    filePath: "/tmp/02-after.png",
    relPath: "shots/02-after.png",
    basename: "02-after.png",
    bytes: 48_000,
    mtimeMs: 2,
    width: 1440,
    height: 900,
    ext: ".png",
  };
  const singleStage = renderImageStageLines({
    images: [imgA, imgB],
    currentIndex: 0,
    baselineIndex: null,
    splitCompare: false,
    noteCountForCurrent: 1,
    kittyEnabled: true,
    cols: 60,
    height: 18,
  });
  assert.equal(singleStage.placements.length, 1);
  for (const l of singleStage.lines) assert.ok(visibleLength(l) <= 60);

  const splitStage = renderImageStageLines({
    images: [imgA, imgB],
    currentIndex: 1,
    baselineIndex: 0,
    splitCompare: true,
    noteCountForCurrent: 0,
    kittyEnabled: true,
    cols: 60,
    height: 18,
  });
  assert.equal(splitStage.placements.length, 2);
  for (const l of splitStage.lines) assert.ok(visibleLength(l) <= 60);
});
