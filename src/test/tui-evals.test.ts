import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  moveWordLeft,
  moveWordRight,
  nextGraphemeEnd,
  prevGraphemeStart,
  sanitizePastedText,
} from "../tui/app.ts";
import { layoutComposer } from "../tui/layout.ts";

/**
 * Living TUI Interaction Eval Suite for tio.
 * Add one focused case here whenever a terminal interaction paper-cut is fixed
 * so keychords, paste, graphemes, wrapping, and terminal hygiene never regress.
 */

function runPtyScript(script: string): {
  exitCode: number | null;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync("python3", ["-c", script], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 15_000,
  });
  return {
    exitCode: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

test("eval: grapheme-safe cursor and width handling across emoji, ZWJ, accents, and CJK", () => {
  const sample = "hi 🚀 👨‍👩‍👧 👍🏽 e\u0301 漢字";

  // Walk forward from 0 to end by graphemes — must never split a surrogate pair or ZWJ cluster
  const stops: number[] = [0];
  let cur = 0;
  while (cur < sample.length) {
    const next = nextGraphemeEnd(sample, cur);
    assert.ok(next > cur);
    const slice = sample.slice(cur, next);
    assert.ok(!/[\uD800-\uDFFF]/.test(slice) || slice.length >= 2, "must not split surrogate pair");
    stops.push(next);
    cur = next;
  }

  // Walk backward from end to 0 — must land on the exact same grapheme boundaries
  const backStops: number[] = [sample.length];
  cur = sample.length;
  while (cur > 0) {
    const prev = prevGraphemeStart(sample, cur);
    assert.ok(prev < cur);
    backStops.push(prev);
    cur = prev;
  }
  assert.deepEqual(backStops.reverse(), stops);

  // Visual column after wide emoji ("hi 🚀 " = 2 + 1 + 2 + 1 = 6 cols)
  const comp = layoutComposer("hi 🚀 ok", "hi 🚀 ".length, 40);
  assert.equal(comp.cursorRow, 0);
  assert.equal(comp.cursorCol, 6);
});

test("eval: PTY keychords (Option+arrows, Cmd+arrows, Shift/Option+Enter, Emoji Backspace)", () => {
  // Use a throwaway HOME so onboarding doesn't block and user config isn't touched
  const script = `
import fcntl, json, os, pty, select, shutil, struct, subprocess, tempfile, termios, time

tmp_home = tempfile.mkdtemp(prefix="tio-eval-")
cfg_dir = os.path.join(tmp_home, ".config", "tio")
os.makedirs(cfg_dir, exist_ok=True)
with open(os.path.join(cfg_dir, "config.json"), "w") as f:
    json.dump({"onboardingCompleted": True}, f)

env = dict(os.environ)
env["HOME"] = tmp_home
env["XDG_CONFIG_HOME"] = os.path.join(tmp_home, ".config")
env.pop("ANTHROPIC_API_KEY", None)

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 64, 0, 0))
proc = subprocess.Popen(["node", "./bin/tio.ts"], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)

def drain(secs):
    buf = b""
    end = time.time() + secs
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.06)
        if r:
            try: buf += os.read(master, 16384)
            except OSError: break
    return buf.decode("utf-8", errors="ignore")

try:
    init = drain(0.5)
    # Dismiss welcome drawer
    os.write(master, b"\\x1b")
    drain(0.15)

    # 1. Multi-chunk bracketed paste with CRLF must preserve lines and NOT submit
    os.write(master, b"\\x1b[200~alpha beta\\r\\n")
    time.sleep(0.05)
    os.write(master, b"gamma delta\\n\\x1b[201~")
    after_paste = drain(0.25)

    # 2. Option+Left (ESC b) jumps before "delta", insert "X " -> "gamma X delta"
    os.write(master, b"\\x1bbX ")
    after_opt_left = drain(0.2)

    # 3. Cmd+Left (CSI 1;9D) jumps to start of line 2 (before "gamma"), insert "> " -> "> gamma X delta"
    os.write(master, b"\\x1b[1;9D> ")
    after_cmd_left = drain(0.2)

    # 4. Cmd+Right (CSI 1;9C) jumps to end of line 2, type emoji + Backspace -> must delete whole emoji cleanly
    os.write(master, "\\x1b[1;9C 🚀\\x7f!".encode("utf-8"))
    after_emoji_bs = drain(0.2)

    # 5. Shift+Enter (Kitty CSI u) inserts newline without submitting
    os.write(master, b"\\x1b[13;2uthird")
    after_shift_enter = drain(0.2)

    # Exit cleanly (Ctrl+C clears input, Ctrl+C exits)
    os.write(master, b"\\x03")
    drain(0.15)
    os.write(master, b"\\x03")
    teardown = drain(0.4)

    os.close(master)
    rc = proc.wait(timeout=3)

    print(json.dumps({
        "exit": rc,
        "paste_preserved": "alpha beta" in after_paste and "gamma delta" in after_paste,
        "opt_left_ok": "gamma X delta" in after_opt_left,
        "cmd_left_ok": "> gamma X delta" in after_cmd_left,
        "emoji_bs_clean": "> gamma X delta !" in after_emoji_bs and "\\ufffd" not in after_emoji_bs,
        "shift_enter_ok": "third" in after_shift_enter,
        "alt_screen_entered_and_exited": "\\x1b[?1049h" in init and "\\x1b[?1049l" in teardown,
        "mouse_scroll_trapped": "\\x1b[?1000h" in init and "\\x1b[?1006h" in init and "\\x1b[?1000l" in teardown and "\\x1b[?1006l" in teardown,
        "no_scrollback_wipe": "\\x1b[3J" not in (init + teardown),
        "paste_enabled_and_disabled": "\\x1b[?2004h" in init and "\\x1b[?2004l" in teardown,
        "cursor_set_and_restored": "\\x1b[5 q" in init and "\\x1b[0 q" in teardown and "\\x1b[?25h" in teardown,
    }))
finally:
    shutil.rmtree(tmp_home, ignore_errors=True)
`;

  const res = runPtyScript(script);
  assert.equal(res.exitCode, 0, `PTY eval failed: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
  assert.equal(parsed.exit, 0);
  assert.equal(parsed.paste_preserved, true);
  assert.equal(parsed.opt_left_ok, true);
  assert.equal(parsed.cmd_left_ok, true);
  assert.equal(parsed.emoji_bs_clean, true);
  assert.equal(parsed.shift_enter_ok, true);
  assert.equal(parsed.alt_screen_entered_and_exited, true);
  assert.equal(parsed.mouse_scroll_trapped, true);
  assert.equal(parsed.no_scrollback_wipe, true);
  assert.equal(parsed.paste_enabled_and_disabled, true);
  assert.equal(parsed.cursor_set_and_restored, true);
});

test("eval: narrow-pane demo streaming & drawer hygiene (zero overflow, zero truncation box)", () => {
  const script = `
import fcntl, json, os, pty, re, select, struct, subprocess, termios, time

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 22, 68, 0, 0))
proc = subprocess.Popen(["node", "./bin/tio.ts", "--demo", "stream"], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)

def drain(secs):
    buf = b""
    end = time.time() + secs
    while time.time() < end:
        r, _, _ = select.select([master], [], [], 0.06)
        if r:
            try: buf += os.read(master, 16384)
            except OSError: break
    return buf.decode("utf-8", errors="ignore")

raw = drain(1.4)
# Open Runs drawer with Down arrow, then close with Up arrow at top
os.write(master, b"\\x1b[B")
raw += drain(0.3)
os.write(master, b"\\x1b[A")
raw += drain(0.2)
# Stop demo + exit
os.write(master, b"\\x03")
raw += drain(0.15)
os.write(master, b"\\x03")
raw += drain(0.4)
os.close(master)
rc = proc.wait(timeout=3)

ansi_re = re.compile(r"\\x1b(?:\\][^\\x1b]*\\x1b\\\\|\\[[0-9;?]*[ -/]*[@-~])")
max_width = 0
for frame in raw.split("\\x1b[?2026h")[1:]:
    body = frame.split("\\x1b[?2026l")[0]
    for seg in body.split("\\r\\n"):
        plain = ansi_re.sub("", seg).strip("\\r")
        if len(plain) > max_width:
            max_width = len(plain)

print(json.dumps({
    "exit": rc,
    "no_truncation_box": "earlier lines streaming" not in raw,
    "within_68_cols": max_width <= 68,
    "max_width": max_width,
}))
`;

  const res = runPtyScript(script);
  assert.equal(res.exitCode, 0, `PTY eval failed: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
  assert.equal(parsed.exit, 0);
  assert.equal(parsed.no_truncation_box, true);
  assert.equal(parsed.within_68_cols, true, `max_width was ${String(parsed.max_width)}`);
});

test("eval: word jumps and paste normalization helpers", () => {
  assert.equal(moveWordLeft("one two  three", 14), 9);
  assert.equal(moveWordRight("one two  three", 0), 3);
  assert.equal(sanitizePastedText("\n  keep indent\nline 2\r\n\r\n"), "  keep indent\nline 2");

  // Normalizes whitespace-only lines, collapses multiple blank lines, and trims edges
  assert.equal(
    sanitizePastedText("   \n\n  alpha   \n   \n   \n  beta  \n   \n"),
    "alpha\n\nbeta",
  );

  // Strips uniform continuation indent from terminal drag-selection copies
  assert.equal(
    sanitizePastedText(
      "Critique fixtures/studio-landing/screenshot.png against\n  fixtures/studio-landing/DESIGN.md\n  visual fixes.",
    ),
    "Critique fixtures/studio-landing/screenshot.png against\nfixtures/studio-landing/DESIGN.md\nvisual fixes.",
  );

  // Preserves genuine nested code indentation while removing common outer margin
  assert.equal(
    sanitizePastedText("  function f() {\n    return 1;\n  }"),
    "function f() {\n  return 1;\n}",
  );
});
