#!/usr/bin/env node
import { BenchApp } from "../src/bench/bench-app.ts";

function parseArgs(argv: string[]) {
  let cwd = process.cwd();
  let bridgeDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--cwd" && argv[i + 1]) {
      cwd = argv[++i];
    } else if ((arg === "--bridge" || arg === "--socket") && argv[i + 1]) {
      bridgeDir = argv[++i];
    }
  }

  return { cwd, bridgeDir };
}

const args = parseArgs(process.argv.slice(2));
const app = new BenchApp({
  cwd: args.cwd,
  bridgeDir: args.bridgeDir,
});
app.start();
