# tio

Zero-dependency terminal UI for design-first multi-agent orchestration and headless subscription runs.

## What tio does

- **Full-Viewport Terminal Studio**: Alternate-screen TUI with a sticky-bottom multiline `›` composer, trapped scroll wheel, static zero-scroll streaming with `Space` pagination, a live 3D truecolor half-block boot graphic + idle screensaver, customizable activity indicators, and live granular tool-drafting progress (`Drafting styles.css · 42 lines`).
- **Design-First Orchestrator**: Talks directly to the Anthropic Messages API (`ANTHROPIC_API_KEY`, `~/.config/tio/config.json`, or opt-in Doppler) with passive planning, opaque 3-tier taste calibration (`piece > DESIGN.md > ~/.config/tio/grammar.md`), customizable voice presets (`desk-mate`, `dry`, `classic`, or `~/.config/tio/voice.md`), direct multi-image vision (`image_view` + drag-and-drop screenshot auto-attachment), per-skill toggles (`/skills`), and zero-token tool toggles (`/edits`, `/web`).
- **Headless Subscription Runs (`R1`, `R2`, …)**: Dispatches parallel runs (`study`, `sketch`, `build`, `critique`, `polish`, `research`) across local subscription CLIs with **provider API keys stripped by default** so runs bill against subscriptions rather than API credits:
  - **`claude`** — Claude Code (`claude -p ... --output-format stream-json`), strips `ANTHROPIC_API_KEY`
  - **`codex`** — OpenAI Codex CLI (`codex exec --json --ephemeral -`), strips `OPENAI_API_KEY`
  - **`grok`** — Grok CLI (`grok --output-format streaming-json ...`), strips `XAI_API_KEY` / `GROK_API_KEY`
- **Built-in Interactive Studios**: Customize the 3D boot mark (`/banner`) and animated waiting indicator (`/spinner`) live with patch banks saved to `~/.config/tio/`.
- **Rex Terminal Integration (optional)**: Native **OSC 7501** hierarchical status (`runs/R1`), signed **OSC 7577** program resume, auto-renamed sessions on `/repo` switch, port-aware `/dev` server splits, and sibling pane inspection (`pane_list`, `pane_read`, `pane_ports`, `pane_open`). Works cleanly in any standard macOS or Linux terminal when Rex is not present.

## Quick Start

Requires **Node.js >= 22.18** (macOS or Linux; zero external runtime dependencies).

### Install via npm

```bash
npm install -g @mini-pylon/tio
# or run without installing globally:
npx @mini-pylon/tio
```

### Run from source

```bash
git clone https://github.com/mini-pylon/tio.git
cd tio

# Check detected subscription CLIs and API key status
npm run check

# Export your Anthropic API key (or run /setup inside tio)
export ANTHROPIC_API_KEY="sk-ant-..."

# Launch tio directly (runs TypeScript natively, no build step needed in dev)
npm start
```

### CLI Options

```text
tio [options]

  -c, --check                         Check detected subscription CLIs and API config
      --setup                         Launch the onboarding setup wizard
      --last                          Resume the most recent saved session for this repo
      --resume [id]                   Resume a saved session (latest if id omitted)
      --demo [full|tools|runs|stream] Launch into a simulated UI fixture (no API cost)
  -m, --model <id>                    Anthropic API model (default: claude-sonnet-4-6, or TIO_MODEL)
      --cwd <path>                    Workspace directory (default: current directory)
      --permission <auto|read-only|default>
                                      Default run permission mode (default: auto)
  -v, --version                       Show version
  -h, --help                          Show help
```

## Controls & Slash Commands

### Keybindings
- `/` — live-filtered inline slash command picker below the `›` composer
- `↓` (on empty composer) — open inline **Runs** drawer (`↑`/`↓` preview, `Enter` full log, `p` pop into Rex split, `k` kill)
- `Space` (while reading a long streaming reply) — advance cleanly to the next page
- `Ctrl+T` — collapse or expand live activity below the composer
- `Ctrl+O` — toggle full scrollable output inspector for the selected run
- `Tab` — autocomplete in `/` picker, or switch categories in `/help`
- `Esc` — close drawer, or press twice while busy to cancel the active turn
- `Ctrl+C` — cancel active turn, close drawer, clear line, or exit cleanly

### Slash Commands
- `/spawn <claude|codex|grok> <prompt>` — launch a headless subscription run directly
- `/review [ref]` — launch a read-only cross-family code & craft review on your current diff
- `/sweep <lens> [scope]` — run a focused read-only defect sweep (`races`, `a11y`, `overflow`, `errors`, `security`, `copy`)
- `/shots <dir|glob> [prompt]` — inspect and compare multiple screenshots together via vision
- `/runs` · `/inspect <id>` · `/kill <id|all>` — manage and inspect active headless runs
- `/dev [command]` — start a port-aware dev server (auto-shifts on IPv4/IPv6 or Rex port collisions)
- `/edits [on|off]` — toggle direct `file_edit` / `file_write` tools (`0` tokens when off)
- `/web [on|off]` — toggle `web_fetch` / `web_search` tools (`0` tokens when off)
- `/skills [filter]` — toggle discovered local & global `SKILL.md` skills individually with live token cost
- `/resume [id]` — resume a saved session (auto-saved per repo)
- `/handoff` — write a clean markdown handoff snapshot to `~/.config/tio/handoffs/`
- `/banner` · `/spinner` — open the interactive 3D Boot Graphic Studio or Activity Indicator Studio
- `/pop [run-id|command]` · `/float <command>` — pop runs or commands into Rex splits / floating layers
- `/config` — configure footer display, voice preset, idle screensaver, direct edits, and web tools
- `/setup` · `/repo [name|path]` · `/providers` · `/model [id]` · `/demo` · `/help` · `/clear` · `/quit`

## Showcase & Test Fixture Prompts

All prompts below are runnable directly inside this repo using the bundled [fixtures/studio-landing/](fixtures/studio-landing/) fixture (`index.html`, `styles.css`, `DESIGN.md`, `screenshot.png`, and `serve.mjs`):

### 1. Zero-API UI Fixtures
```text
/demo full
/demo runs
/demo tools
/demo stream
```

### 2. Vision & Opaque Taste Calibration
```text
Critique fixtures/studio-landing/screenshot.png against fixtures/studio-landing/DESIGN.md — give me the 3 highest-leverage visual fixes native to its grammar.
```

### 3. Parallel Divergent `study` Runs
```text
Inspect fixtures/studio-landing/ and launch two parallel read-only study runs (R1 and R2) with genuinely contrasting aesthetic stances for refining the hero and install strip—respect the 14px uniform type constraint in DESIGN.md, include explicit direction and avoid lists, and synthesize the trade-offs when both finish.
```

### 4. Boot Graphic & Activity Indicator Studios
Launch via `/banner` (`npm run banner:studio`) or `/spinner` (`npm run spinner:studio`). Customizations and patch banks save to `~/.config/tio/` so they persist across upgrades even when installed globally from npm.

## Configuration

Create `~/.config/tio/config.json` (or `.tio.json` inside a repo for safe project-scoped defaults):

```json
{
  "orchestrator": {
    "model": "claude-sonnet-4-6",
    "maxTokens": 4096,
    "voice": "desk-mate",
    "allowDirectEdits": true,
    "allowWebTools": true
  },
  "workers": {
    "defaultPermissionMode": "auto",
    "maxConcurrent": 8
  },
  "providers": {
    "claude": { "command": "claude", "defaultModel": "sonnet" },
    "codex": { "command": "codex", "defaultModel": "gpt-5.4" },
    "grok": { "command": "grok", "defaultModel": "grok-build" }
  }
}
```

- **Personal grammar & custom voice:** Drop standing visual preferences into `~/.config/tio/grammar.md`, or customize the agent's voice in `~/.config/tio/voice.md` (selected via `/config`).
- **Optional Doppler integration:** To load `ANTHROPIC_API_KEY` from Doppler when no env var or config key is set, configure `"dopplerProject"` (and optional `"dopplerConfig"`, default `"prd"`) under `"orchestrator"` in `~/.config/tio/config.json`, export `TIO_DOPPLER_PROJECT`, or place a `doppler.yaml` in your workspace.

## Development & Tests

```bash
npm run build      # Compile bin/ + src/ to dist/ using Node's built-in type stripper
npm test           # Run full unit + integration + security + PTY eval suite
npm run eval:tui   # Run PTY keyboard/layout evals only
```

## License

[MIT](LICENSE)
