#!/usr/bin/env node
import { SpinnerStudioApp } from "../src/tui/spinner-studio.ts";

if (!process.stdout.isTTY) {
  console.error("tio activity indicator studio requires an interactive TTY.");
  process.exit(1);
}

const app = new SpinnerStudioApp();
app.start();
