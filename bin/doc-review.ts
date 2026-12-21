#!/usr/bin/env node
import { DocReviewerApp } from "../src/bench/doc-app.ts";

function parseArgs(argv: string[]) {
  let target: string | undefined;
  let cwd = process.cwd();
  let socketPath: string | undefined;
  let line: number | undefined;
  let stdoutMode = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cwd" && argv[i + 1]) {
      cwd = argv[++i];
    } else if (arg === "--socket" && argv[i + 1]) {
      socketPath = argv[++i];
    } else if (arg === "--line" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isInteger(parsed) && parsed > 0) line = parsed;
    } else if (arg === "--stdout") {
      stdoutMode = true;
    } else if (!arg.startsWith("-") && !target) {
      target = arg;
    }
  }

  return { target, cwd, socketPath, line, stdoutMode };
}

const args = parseArgs(process.argv.slice(2));
const app = new DocReviewerApp({
  cwd: args.cwd,
  initialFile: args.target,
  initialLine: args.line,
  socketPath: args.socketPath,
  stdoutMode: args.stdoutMode,
});
app.start();
