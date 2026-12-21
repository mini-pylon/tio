#!/usr/bin/env node
import { DiffBenchApp } from "../src/bench/diff-app.ts";

function parseArgs(argv: string[]) {
  let cwd = process.cwd();
  let ref: string | undefined;
  let runId: string | undefined;
  let runBranch: string | undefined;
  let socketPath: string | undefined;
  let stdoutMode = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cwd" && argv[i + 1]) {
      cwd = argv[++i];
    } else if (arg === "--ref" && argv[i + 1]) {
      ref = argv[++i];
    } else if (arg === "--run-id" && argv[i + 1]) {
      runId = argv[++i];
    } else if (arg === "--branch" && argv[i + 1]) {
      runBranch = argv[++i];
    } else if (arg === "--socket" && argv[i + 1]) {
      socketPath = argv[++i];
    } else if (arg === "--stdout") {
      stdoutMode = true;
    } else if (!arg.startsWith("-") && !ref) {
      ref = arg;
    }
  }

  return { cwd, ref, runId, runBranch, socketPath, stdoutMode };
}

const args = parseArgs(process.argv.slice(2));
const app = new DiffBenchApp({
  cwd: args.cwd,
  ref: args.ref,
  runId: args.runId,
  runBranch: args.runBranch,
  socketPath: args.socketPath,
  stdoutMode: args.stdoutMode,
});
app.start();
